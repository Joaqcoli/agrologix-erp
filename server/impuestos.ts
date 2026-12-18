// ─── Impuestos (17/12/2026) — Bloque A ───────────────────────────────────────────
// Importación de "Mis Comprobantes" de ARCA (emitidos y recibidos), categorización y Resumen del mes.
// Regla madre: este módulo NO escribe en compras, CC, pagos, stock, caja, bancos ni facturación.
// Escribe solo en sus tablas (comprobantes_fiscales, reglas_contraparte, arca_importaciones) y en
// suppliers.hace_factura (NULL → true, nunca al revés).
import * as XLSX from "xlsx";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { normHeader, parseNumAr } from "./xlsx-helpers";

export type Direccion = "EMITIDO" | "RECIBIDO";
export type Categoria = "MERCADERIA" | "COMBUSTIBLE" | "OTRA" | "EXCLUIDA" | "VENTA" | "CONSUMIDOR_FINAL";

/** Notas de crédito (restan): A/B/C, M, tique, FCE. */
const TIPOS_NC = new Set([3, 8, 13, 53, 110, 112, 113, 114, 203, 208, 213]);
/** Comprobantes cuyo IVA es crédito fiscal (decisión 3): A (1, 2, 3), tique A (81) y liquidación A (63, comisiones del banco). */
const TIPOS_CREDITO = [1, 2, 3, 63, 81];
/** Comprobantes C: suman al total recibido pero no tienen IVA. */
const TIPOS_C = [11, 12, 13, 15, 111, 114, 211, 212, 213];

export interface FilaArca {
  direccion: Direccion; fecha: string; tipo: number; puntoVenta: number; numero: number;
  cae: string | null; tipoDoc: number | null; cuit: string; nombre: string;
  neto105: number; iva105: number; neto21: number; iva21: number; netoOtros: number; ivaOtros: number;
  noGravado: number; exento: number; otrosTributos: number; totalIva: number; total: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const claveDe = (f: { cuit: string; tipo: number; puntoVenta: number; numero: number }) => `${f.cuit}|${f.tipo}|${f.puntoVenta}|${f.numero}`;

// ─── Parser ─────────────────────────────────────────────────────────────────────

function splitCsv(line: string, d: string): string[] {
  const out: string[] = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === d && !q) { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** Fecha de celda → YYYY-MM-DD, sin pasar por zonas horarias. */
function fechaDe(v: any): string {
  if (typeof v === "number" && v > 20000 && v < 80000) {
    const p = XLSX.SSF.parse_date_code(v);
    if (p) return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
  }
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return "";
}

const numDe = (v: any): number => (typeof v === "number" ? v : parseNumAr(v));

/**
 * Lee el CSV o Excel de "Mis Comprobantes" (emitidos o recibidos). La dirección sale del encabezado:
 * "Denominación Emisor" = recibidos, "Denominación Receptor" = emitidos. Importes con signo (NC negativas).
 */
export function parseMisComprobantes(buf: Buffer): { direccion: Direccion; filas: FilaArca[] } {
  let rows: any[][];
  if (buf.slice(0, 2).toString("hex") === "504b") {
    const wb = XLSX.read(buf, { type: "buffer" });
    rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "", raw: true }) as any[][];
  } else {
    const text = buf.toString("utf-8").replace(/^﻿/, "");
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const d = (lines.find((l) => /tipo/i.test(l)) ?? lines[0] ?? "").includes(";") ? ";" : ",";
    rows = lines.map((l) => splitCsv(l, d));
  }
  // El Excel de ARCA trae un título arriba: el encabezado es la primera fila con "Tipo de Comprobante"
  const hi = rows.findIndex((r) => r.some((c) => normHeader(String(c)).startsWith("TIPO DE COMPROBANTE") || normHeader(String(c)) === "TIPO"));
  if (hi < 0) throw new Error("No parece un archivo de Mis Comprobantes de ARCA (no encontré la columna \"Tipo de Comprobante\").");
  const h = rows[hi].map((c) => normHeader(String(c)));
  const col = (...names: string[]) => { for (const n of names) { const i = h.indexOf(n); if (i >= 0) return i; } return -1; };
  let direccion: Direccion;
  if (col("DENOMINACION EMISOR") >= 0) direccion = "RECIBIDO";
  else if (col("DENOMINACION RECEPTOR") >= 0) direccion = "EMITIDO";
  else throw new Error("No pude saber si el archivo es de emitidos o de recibidos (falta \"Denominación Emisor/Receptor\").");
  const lado = direccion === "RECIBIDO" ? "EMISOR" : "RECEPTOR";
  const C = {
    fecha: col("FECHA DE EMISION", "FECHA"), tipo: col("TIPO DE COMPROBANTE", "TIPO"), pv: col("PUNTO DE VENTA"),
    nro: col("NUMERO DESDE", "NUMERO"), cae: col("COD. AUTORIZACION", "CAE"), tipoDoc: col(`TIPO DOC. ${lado}`),
    doc: col(`NRO. DOC. ${lado}`), nom: col(`DENOMINACION ${lado}`),
    n0: col("IMP. NETO GRAVADO IVA 0%"), i25: col("IVA 2,5%"), n25: col("IMP. NETO GRAVADO IVA 2,5%"), i5: col("IVA 5%"), n5: col("IMP. NETO GRAVADO IVA 5%"),
    i105: col("IVA 10,5%"), n105: col("IMP. NETO GRAVADO IVA 10,5%"), i21: col("IVA 21%"), n21: col("IMP. NETO GRAVADO IVA 21%"),
    i27: col("IVA 27%"), n27: col("IMP. NETO GRAVADO IVA 27%"), nTot: col("IMP. NETO GRAVADO TOTAL", "IMP. NETO GRAVADO"),
    noGrav: col("IMP. NETO NO GRAVADO"), exento: col("IMP. OP. EXENTAS"), otros: col("OTROS TRIBUTOS"), totIva: col("TOTAL IVA", "IVA"), total: col("IMP. TOTAL"),
  };
  for (const [k, i] of Object.entries({ fecha: C.fecha, tipo: C.tipo, "punto de venta": C.pv, "número": C.nro, "documento": C.doc, total: C.total }))
    if (i < 0) throw new Error(`Al archivo le falta la columna de ${k}.`);
  const porAlicuota = C.i105 >= 0 || C.i21 >= 0;
  const filas: FilaArca[] = [];
  rows.slice(hi + 1).forEach((r, k) => {
    if (!r.some((c) => String(c ?? "").trim())) return;
    const g = (i: number) => (i >= 0 ? r[i] : "");
    const n = (i: number) => (i >= 0 ? numDe(r[i]) : 0);
    const tipo = parseInt(String(g(C.tipo))), puntoVenta = parseInt(String(g(C.pv))), numero = parseInt(String(g(C.nro)).replace(/\D/g, ""));
    const fecha = fechaDe(g(C.fecha));
    if (!tipo || !Number.isFinite(puntoVenta) || !numero || !fecha) throw new Error(`Fila ${hi + k + 2}: no pude leer fecha, tipo, punto de venta o número.`);
    const sg = TIPOS_NC.has(tipo) ? -1 : 1;
    const s = (v: number) => r2(sg * (sg < 0 ? Math.abs(v) : v));
    let neto105 = n(C.n105), iva105 = n(C.i105), neto21 = n(C.n21), iva21 = n(C.i21);
    let netoOtros = n(C.n0) + n(C.n25) + n(C.n5) + n(C.n27), ivaOtros = n(C.i25) + n(C.i5) + n(C.i27);
    const totalIva = n(C.totIva);
    if (!porAlicuota) { // formato viejo sin columnas por alícuota: se ubica por la proporción IVA/neto
      const neto = n(C.nTot), q = neto ? totalIva / neto : 0;
      if (Math.abs(q - 0.105) < 0.01) { neto105 = neto; iva105 = totalIva; } else if (Math.abs(q - 0.21) < 0.01) { neto21 = neto; iva21 = totalIva; } else { netoOtros = neto; ivaOtros = totalIva; }
    }
    const tipoDoc = parseInt(String(g(C.tipoDoc)));
    filas.push({
      direccion, fecha, tipo, puntoVenta, numero,
      cae: String(g(C.cae) ?? "").trim() || null, tipoDoc: Number.isFinite(tipoDoc) ? tipoDoc : null,
      cuit: String(g(C.doc) ?? "").replace(/\D/g, ""), nombre: String(g(C.nom) ?? "").trim(),
      neto105: s(neto105), iva105: s(iva105), neto21: s(neto21), iva21: s(iva21), netoOtros: s(netoOtros), ivaOtros: s(ivaOtros),
      noGravado: s(n(C.noGrav)), exento: s(n(C.exento)), otrosTributos: s(n(C.otros)), totalIva: s(totalIva), total: s(n(C.total)),
    });
  });
  if (!filas.length) throw new Error("El archivo no tiene comprobantes.");
  return { direccion, filas };
}

// ─── Categorización automática ──────────────────────────────────────────────────

interface Asignacion { categoria: Categoria | null; supplierId: number | null; customerId: number | null; concepto: string | null; invoiceId: number | null; creditNoteId: number | null; motivo: string | null }

async function cargarContexto(direccion: Direccion) {
  const reglas = new Map<string, any>();
  for (const r of (await db.execute(sql`SELECT cuit, categoria, supplier_id, customer_id, concepto FROM reglas_contraparte WHERE direccion = ${direccion}`)).rows as any[]) reglas.set(r.cuit, r);
  const porCuit = new Map<string, number[]>();
  const q = direccion === "RECIBIDO"
    ? sql`SELECT id, regexp_replace(cuit, '\D', '', 'g') c FROM suppliers WHERE active AND cuit IS NOT NULL`
    : sql`SELECT id, regexp_replace(cuit, '\D', '', 'g') c FROM customers WHERE active AND cuit IS NOT NULL`;
  for (const r of (await db.execute(q)).rows as any[]) if (r.c) porCuit.set(r.c, [...(porCuit.get(r.c) ?? []), Number(r.id)]);
  // Emitidos del sistema por número: "A-0004-00000001" (FC) y "NC-A-0004-00000001" (NC)
  const delSistema = new Map<string, { invoiceId: number | null; creditNoteId: number | null; customerId: number }>();
  if (direccion === "EMITIDO") {
    const FC: Record<string, number> = { A: 1, B: 6, C: 11 }, NC: Record<string, number> = { A: 3, B: 8, C: 13 };
    for (const r of (await db.execute(sql`SELECT id, invoice_number n, customer_id FROM invoices`)).rows as any[]) {
      const m = /^([ABC])-(\d+)-(\d+)$/.exec(r.n); if (m) delSistema.set(`${FC[m[1]]}|${+m[2]}|${+m[3]}`, { invoiceId: Number(r.id), creditNoteId: null, customerId: Number(r.customer_id) });
    }
    for (const r of (await db.execute(sql`SELECT id, invoice_id, credit_note_number n, customer_id FROM credit_notes`)).rows as any[]) {
      const m = /^NC-([ABC])-(\d+)-(\d+)$/.exec(r.n); if (m) delSistema.set(`${NC[m[1]]}|${+m[2]}|${+m[3]}`, { invoiceId: Number(r.invoice_id), creditNoteId: Number(r.id), customerId: Number(r.customer_id) });
    }
  }
  return { reglas, porCuit, delSistema };
}

/** Orden (A.4): regla por CUIT → (emitidos) comprobante del sistema por número → CUIT de proveedor/cliente → consumidor final. */
function categorizar(f: FilaArca, ctx: Awaited<ReturnType<typeof cargarContexto>>): Asignacion {
  const a: Asignacion = { categoria: null, supplierId: null, customerId: null, concepto: null, invoiceId: null, creditNoteId: null, motivo: null };
  const sis = f.direccion === "EMITIDO" ? ctx.delSistema.get(`${f.tipo}|${f.puntoVenta}|${f.numero}`) : undefined;
  if (sis) { a.invoiceId = sis.invoiceId; a.creditNoteId = sis.creditNoteId; }
  const regla = ctx.reglas.get(f.cuit);
  if (regla) {
    Object.assign(a, { categoria: regla.categoria, supplierId: regla.supplier_id ?? null, customerId: regla.customer_id ?? null, concepto: regla.concepto ?? null, motivo: "regla" });
    if (sis && regla.categoria === "VENTA") a.customerId = sis.customerId; // el cliente sale de la factura
    return a;
  }
  if (sis) return { ...a, categoria: "VENTA", customerId: sis.customerId, motivo: "factura del sistema" };
  const ids = ctx.porCuit.get(f.cuit) ?? [];
  if (ids.length === 1) return f.direccion === "RECIBIDO"
    ? { ...a, categoria: "MERCADERIA", supplierId: ids[0], motivo: "CUIT del proveedor" }
    : { ...a, categoria: "VENTA", customerId: ids[0], motivo: "CUIT del cliente" };
  if (f.direccion === "EMITIDO" && (f.tipoDoc === 99 || !f.cuit || /^0+$/.test(f.cuit)))
    return { ...a, categoria: "CONSUMIDOR_FINAL", motivo: "consumidor final" };
  return a;
}

// ─── Importación ────────────────────────────────────────────────────────────────

const MONTOS = ["neto105", "iva105", "neto21", "iva21", "netoOtros", "ivaOtros", "noGravado", "exento", "otrosTributos", "totalIva", "total"] as const;
const COL: Record<(typeof MONTOS)[number], string> = { neto105: "neto_105", iva105: "iva_105", neto21: "neto_21", iva21: "iva_21", netoOtros: "neto_otros", ivaOtros: "iva_otros", noGravado: "no_gravado", exento: "exento", otrosTributos: "otros_tributos", totalIva: "total_iva", total: "total" };

export async function importarArca(buf: Buffer, opts: { direccionEsperada?: Direccion; nombreArchivo?: string; dryRun: boolean; userId?: number | null }) {
  const { direccion, filas: crudas } = parseMisComprobantes(buf);
  if (opts.direccionEsperada && opts.direccionEsperada !== direccion)
    throw new Error(`Este archivo es de comprobantes ${direccion === "EMITIDO" ? "emitidos" : "recibidos"}: subilo en el otro campo.`);
  // Una fila por clave (si ARCA repitiera una, vale la última)
  const porClave = new Map<string, FilaArca>();
  for (const f of crudas) porClave.set(claveDe(f), f);
  const filas = Array.from(porClave.values());
  const desde = filas.reduce((m, f) => (f.fecha < m ? f.fecha : m), filas[0].fecha);
  const hasta = filas.reduce((m, f) => (f.fecha > m ? f.fecha : m), filas[0].fecha);

  const existentes = new Map<string, any>();
  const ex = await db.execute(sql`
    SELECT c.* FROM comprobantes_fiscales c
    JOIN jsonb_to_recordset(${JSON.stringify(filas.map((f) => ({ cuit: f.cuit, tipo: f.tipo, pv: f.puntoVenta, nro: f.numero })))}::jsonb)
      AS k(cuit text, tipo int, pv int, nro int)
      ON c.cuit_contraparte = k.cuit AND c.tipo = k.tipo AND c.punto_venta = k.pv AND c.numero = k.nro
    WHERE c.direccion = ${direccion}`);
  for (const r of ex.rows as any[]) existentes.set(`${r.cuit_contraparte}|${r.tipo}|${r.punto_venta}|${r.numero}`, r);

  const ctx = await cargarContexto(direccion);
  let nuevas = 0, actualizadas = 0, iguales = 0;
  const avisos: string[] = [];
  const registros = filas.map((f) => {
    const prev = existentes.get(claveDe(f));
    const auto = categorizar(f, ctx);
    let aviso: string | null = prev?.aviso ?? null;
    if (!prev) nuevas++;
    else {
      const cambia = MONTOS.some((k) => r2(Number(prev[COL[k]])) !== f[k]);
      if (cambia || !prev.en_arca) actualizadas++; else iguales++;
      if (prev.origen !== "ARCA" && cambia) {
        aviso = `Los importes de ARCA no coinciden con los cargados desde ${prev.origen === "PDF" ? "el PDF" : "la carga manual"} (antes total ${Number(prev.total).toFixed(2)}, ARCA ${f.total.toFixed(2)}).`;
        avisos.push(`${f.nombre || f.cuit} ${f.puntoVenta}-${f.numero}: ${aviso}`);
      }
    }
    // Lo ya categorizado se conserva; la categoría automática solo se usa si no tenía
    const yaTiene = prev?.categoria != null;
    const cat = yaTiene ? { categoria: prev.categoria, supplierId: prev.supplier_id, customerId: prev.customer_id, concepto: prev.concepto } : auto;
    return { f, prev, auto, cat, aviso, invoiceId: prev?.invoice_id ?? auto.invoiceId, creditNoteId: prev?.credit_note_id ?? auto.creditNoteId };
  });

  // Lo que estaba importado de ARCA en el rango del archivo y ya no viene: se lista, no se borra
  const claves = new Set(filas.map(claveDe));
  const enRango = (await db.execute(sql`
    SELECT id, fecha, tipo, punto_venta, numero, cuit_contraparte, nombre_contraparte, total::text FROM comprobantes_fiscales
    WHERE direccion = ${direccion} AND en_arca AND fecha >= ${desde} AND fecha <= ${hasta} ORDER BY fecha, id`)).rows as any[];
  const yaNoVienen = enRango.filter((r) => !claves.has(`${r.cuit_contraparte}|${r.tipo}|${r.punto_venta}|${r.numero}`))
    .map((r) => ({ id: r.id, fecha: r.fecha, tipo: r.tipo, puntoVenta: r.punto_venta, numero: r.numero, nombre: r.nombre_contraparte, total: Number(r.total) }));

  // Sin categoría después de importar, agrupados por CUIT (para preguntarlos en el diálogo)
  const sinCat = new Map<string, { cuit: string; nombre: string; filas: any[] }>();
  for (const x of registros) if (!x.cat.categoria) {
    const g = sinCat.get(x.f.cuit) ?? { cuit: x.f.cuit, nombre: x.f.nombre, filas: [] };
    g.filas.push({ fecha: x.f.fecha, tipo: x.f.tipo, puntoVenta: x.f.puntoVenta, numero: x.f.numero, totalIva: x.f.totalIva, total: x.f.total });
    sinCat.set(x.f.cuit, g);
  }
  const suma = (k: "totalIva" | "total") => r2(filas.reduce((s, f) => s + f[k], 0));
  const resultado = {
    direccion, desde, hasta, filas: filas.length, repetidasEnArchivo: crudas.length - filas.length,
    nuevas, actualizadas, iguales, reconocidas: registros.filter((x) => x.cat.categoria).length,
    totalIva: suma("totalIva"), total: suma("total"), avisos, yaNoVienen,
    sinCategoria: Array.from(sinCat.values()),
    detalle: registros.map((x) => ({ fecha: x.f.fecha, tipo: x.f.tipo, puntoVenta: x.f.puntoVenta, numero: x.f.numero, cuit: x.f.cuit, nombre: x.f.nombre, totalIva: x.f.totalIva, total: x.f.total, estado: !x.prev ? "nueva" : "existente", categoria: x.cat.categoria, motivo: x.prev?.categoria ? "ya categorizado" : x.auto.motivo, supplierId: x.cat.supplierId ?? null, customerId: x.cat.customerId ?? null, concepto: x.cat.concepto ?? null })),
  };
  if (opts.dryRun) return { ...resultado, dryRun: true as const };

  await db.transaction(async (tx) => {
    const imp = await tx.execute(sql`INSERT INTO arca_importaciones (direccion, desde, hasta, nombre_archivo, filas, nuevas, actualizadas, user_id)
      VALUES (${direccion}, ${desde}, ${hasta}, ${opts.nombreArchivo ?? null}, ${filas.length}, ${nuevas}, ${actualizadas}, ${opts.userId ?? null}) RETURNING id`);
    const importacionId = Number((imp.rows[0] as any).id);
    const payload = registros.map((x) => ({
      fecha: x.f.fecha, tipo: x.f.tipo, pv: x.f.puntoVenta, nro: x.f.numero, cae: x.f.cae, tipo_doc: x.f.tipoDoc, cuit: x.f.cuit, nombre: x.f.nombre,
      n105: x.f.neto105, i105: x.f.iva105, n21: x.f.neto21, i21: x.f.iva21, no: x.f.netoOtros, io: x.f.ivaOtros, ng: x.f.noGravado, ex: x.f.exento, ot: x.f.otrosTributos, ti: x.f.totalIva, tot: x.f.total,
      cat: x.auto.categoria, sup: x.auto.supplierId, cus: x.auto.customerId, con: x.auto.concepto, inv: x.invoiceId, cn: x.creditNoteId, aviso: x.aviso,
    }));
    await tx.execute(sql`
      INSERT INTO comprobantes_fiscales (direccion, fecha, tipo, punto_venta, numero, cae, tipo_doc, cuit_contraparte, nombre_contraparte,
        neto_105, iva_105, neto_21, iva_21, neto_otros, iva_otros, no_gravado, exento, otros_tributos, total_iva, total,
        categoria, supplier_id, customer_id, concepto, invoice_id, credit_note_id, origen, en_arca, aviso, importacion_id, created_by)
      SELECT ${direccion}, k.fecha, k.tipo, k.pv, k.nro, k.cae, k.tipo_doc, k.cuit, k.nombre,
        k.n105, k.i105, k.n21, k.i21, k.no, k.io, k.ng, k.ex, k.ot, k.ti, k.tot,
        k.cat, k.sup, k.cus, k.con, k.inv, k.cn, 'ARCA', true, k.aviso, ${importacionId}, ${opts.userId ?? null}
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS k(fecha text, tipo int, pv int, nro int, cae text, tipo_doc int, cuit text, nombre text,
        n105 numeric, i105 numeric, n21 numeric, i21 numeric, no numeric, io numeric, ng numeric, ex numeric, ot numeric, ti numeric, tot numeric,
        cat text, sup int, cus int, con text, inv int, cn int, aviso text)
      ON CONFLICT (direccion, cuit_contraparte, tipo, punto_venta, numero) DO UPDATE SET
        fecha = EXCLUDED.fecha, cae = EXCLUDED.cae, tipo_doc = EXCLUDED.tipo_doc, nombre_contraparte = EXCLUDED.nombre_contraparte,
        neto_105 = EXCLUDED.neto_105, iva_105 = EXCLUDED.iva_105, neto_21 = EXCLUDED.neto_21, iva_21 = EXCLUDED.iva_21,
        neto_otros = EXCLUDED.neto_otros, iva_otros = EXCLUDED.iva_otros, no_gravado = EXCLUDED.no_gravado, exento = EXCLUDED.exento,
        otros_tributos = EXCLUDED.otros_tributos, total_iva = EXCLUDED.total_iva, total = EXCLUDED.total,
        en_arca = true, aviso = EXCLUDED.aviso, importacion_id = EXCLUDED.importacion_id, updated_at = now(),
        categoria   = COALESCE(comprobantes_fiscales.categoria, EXCLUDED.categoria),
        supplier_id = CASE WHEN comprobantes_fiscales.categoria IS NULL THEN EXCLUDED.supplier_id ELSE comprobantes_fiscales.supplier_id END,
        customer_id = CASE WHEN comprobantes_fiscales.categoria IS NULL THEN EXCLUDED.customer_id ELSE comprobantes_fiscales.customer_id END,
        concepto    = CASE WHEN comprobantes_fiscales.categoria IS NULL THEN EXCLUDED.concepto ELSE comprobantes_fiscales.concepto END,
        invoice_id  = COALESCE(comprobantes_fiscales.invoice_id, EXCLUDED.invoice_id),
        credit_note_id = COALESCE(comprobantes_fiscales.credit_note_id, EXCLUDED.credit_note_id)`);
    // Decisión 8: un proveedor con comprobantes recibidos pasa de "sin definir" a "hace factura". Nunca al revés.
    if (direccion === "RECIBIDO") await tx.execute(sql`
      UPDATE suppliers SET hace_factura = true WHERE hace_factura IS NULL AND id IN (
        SELECT supplier_id FROM comprobantes_fiscales WHERE direccion = 'RECIBIDO' AND importacion_id = ${importacionId} AND supplier_id IS NOT NULL)`);
  });
  return { ...resultado, dryRun: false as const };
}

// ─── Categorizar a mano (guarda la regla y la aplica al resto del emisor) ───────

const CATS: Record<Direccion, Categoria[]> = { RECIBIDO: ["MERCADERIA", "COMBUSTIBLE", "OTRA", "EXCLUIDA"], EMITIDO: ["VENTA", "OTRA", "EXCLUIDA"] };

export async function categorizarContraparte(d: { direccion: Direccion; cuit: string; categoria: Categoria; supplierId?: number | null; customerId?: number | null; concepto?: string | null }, userId?: number | null) {
  if (!CATS[d.direccion]?.includes(d.categoria)) throw new Error("Categoría inválida para esta dirección");
  if (d.categoria === "MERCADERIA" && !d.supplierId) throw new Error("Elegí el proveedor");
  if (d.categoria === "VENTA" && !d.customerId) throw new Error("Elegí el cliente");
  const concepto = d.concepto?.trim() || null;
  if (d.categoria === "OTRA" && !concepto) throw new Error("Escribí el concepto");
  const supplierId = d.categoria === "MERCADERIA" ? d.supplierId! : null;
  const customerId = d.categoria === "VENTA" ? d.customerId! : null;
  const cuit = String(d.cuit ?? "").replace(/\D/g, "");
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO reglas_contraparte (direccion, cuit, categoria, supplier_id, customer_id, concepto, created_by)
      VALUES (${d.direccion}, ${cuit}, ${d.categoria}, ${supplierId}, ${customerId}, ${concepto}, ${userId ?? null})
      ON CONFLICT (direccion, cuit) DO UPDATE SET categoria = EXCLUDED.categoria, supplier_id = EXCLUDED.supplier_id,
        customer_id = EXCLUDED.customer_id, concepto = EXCLUDED.concepto, updated_at = now()`);
    const upd = await tx.execute(sql`
      UPDATE comprobantes_fiscales SET categoria = ${d.categoria}, supplier_id = ${supplierId}, customer_id = ${customerId}, concepto = ${concepto}, updated_at = now()
      WHERE direccion = ${d.direccion} AND cuit_contraparte = ${cuit} AND categoria IS NULL`);
    if (supplierId) await tx.execute(sql`UPDATE suppliers SET hace_factura = true WHERE id = ${supplierId} AND hace_factura IS NULL`);
    return { comprobantes: upd.rowCount ?? 0 };
  });
}

/** Comprobantes sin categoría (los que dejan el "!" en el botón de ARCA), agrupados por emisor/receptor. */
export async function pendientes() {
  const rows = (await db.execute(sql`
    SELECT direccion, cuit_contraparte cuit, max(nombre_contraparte) nombre,
      json_agg(json_build_object('fecha', fecha, 'tipo', tipo, 'puntoVenta', punto_venta, 'numero', numero, 'totalIva', total_iva::float8, 'total', total::float8) ORDER BY fecha, numero) filas
    FROM comprobantes_fiscales WHERE categoria IS NULL GROUP BY direccion, cuit_contraparte ORDER BY direccion, max(nombre_contraparte)`)).rows as any[];
  return { total: rows.reduce((s, r) => s + r.filas.length, 0), grupos: rows };
}

// ─── Resumen del mes ────────────────────────────────────────────────────────────

const IMPUESTOS_RET = ["IVA", "GANANCIAS", "IIBB", "SIRTAC", "OTRO"] as const;
const EN_CREDITO = sql.raw(`tipo IN (${TIPOS_CREDITO.join(",")})`);
const EN_C = sql.raw(`tipo IN (${TIPOS_C.join(",")})`);

export async function resumenMes(anio: number, mes: number) {
  const desde = `${anio}-${String(mes).padStart(2, "0")}-01`;
  const sig = mes === 12 ? `${anio + 1}-01-01` : `${anio}-${String(mes + 1).padStart(2, "0")}-01`;
  const sumas = (direccion: Direccion) => db.execute(sql`
    SELECT count(*)::int n,
      coalesce(sum(total), 0)::float8 total,
      coalesce(sum(total_iva) FILTER (WHERE ${direccion} = 'EMITIDO' OR ${EN_CREDITO}), 0)::float8 iva,
      coalesce(sum(neto_105) FILTER (WHERE ${direccion} = 'EMITIDO' OR ${EN_CREDITO}), 0)::float8 neto105,
      coalesce(sum(iva_105)  FILTER (WHERE ${direccion} = 'EMITIDO' OR ${EN_CREDITO}), 0)::float8 iva105,
      coalesce(sum(neto_21)  FILTER (WHERE ${direccion} = 'EMITIDO' OR ${EN_CREDITO}), 0)::float8 neto21,
      coalesce(sum(iva_21)   FILTER (WHERE ${direccion} = 'EMITIDO' OR ${EN_CREDITO}), 0)::float8 iva21,
      coalesce(sum(total)    FILTER (WHERE ${EN_C}), 0)::float8 sin_iva,
      count(*) FILTER (WHERE categoria IS NULL)::int sin_categoria,
      max(fecha) ultima
    FROM comprobantes_fiscales
    WHERE direccion = ${direccion} AND fecha >= ${desde} AND fecha < ${sig} AND categoria IS DISTINCT FROM 'EXCLUIDA'`);
  const [em, re] = await Promise.all([sumas("EMITIDO"), sumas("RECIBIDO")]);
  let emitidos: any = em.rows[0], fuenteEmitidos: "ARCA" | "SISTEMA" = "ARCA";
  if (!emitidos.n) {
    // Decisión 4: sin ARCA del período, lo facturado según el sistema (facturas − notas de crédito).
    // Facturas sin desglose guardado (antes del 15/10): la alícuota sale de la proporción IVA/neto.
    fuenteEmitidos = "SISTEMA";
    const s = await db.execute(sql`
      WITH c AS (
        SELECT 1 sg, total, iva_amount, neto_105, iva_105, neto_21, iva_21, to_char(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires', 'YYYY-MM-DD') f FROM invoices
        UNION ALL
        SELECT -1, total, iva_amount, neto_105, iva_105, neto_21, iva_21, to_char(created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires', 'YYYY-MM-DD') FROM credit_notes
      ), d AS (
        SELECT sg, total, iva_amount,
          coalesce(neto_105, CASE WHEN total - iva_amount <> 0 AND iva_amount / (total - iva_amount) > 0.15 THEN 0 ELSE total - iva_amount END) n105,
          coalesce(iva_105,  CASE WHEN total - iva_amount <> 0 AND iva_amount / (total - iva_amount) > 0.15 THEN 0 ELSE iva_amount END) i105,
          coalesce(neto_21,  CASE WHEN total - iva_amount <> 0 AND iva_amount / (total - iva_amount) > 0.15 THEN total - iva_amount ELSE 0 END) n21,
          coalesce(iva_21,   CASE WHEN total - iva_amount <> 0 AND iva_amount / (total - iva_amount) > 0.15 THEN iva_amount ELSE 0 END) i21
        FROM c WHERE f >= ${desde} AND f < ${sig}
      )
      SELECT count(*) FILTER (WHERE sg = 1)::int n, coalesce(sum(sg * total), 0)::float8 total, coalesce(sum(sg * iva_amount), 0)::float8 iva,
        coalesce(sum(sg * n105), 0)::float8 neto105, coalesce(sum(sg * i105), 0)::float8 iva105,
        coalesce(sum(sg * n21), 0)::float8 neto21, coalesce(sum(sg * i21), 0)::float8 iva21, 0::float8 sin_iva, 0 sin_categoria, NULL ultima FROM d`);
    emitidos = s.rows[0];
  }
  const ret = (await db.execute(sql`
    SELECT CASE ${sql.raw(IMPUESTOS_RET.map((t) => `WHEN upper(trim(coalesce(notes, ''))) LIKE '${t}%' THEN '${t}'`).join(" "))} ELSE 'SIN_ESPECIFICAR' END impuesto,
      count(*)::int n, coalesce(sum(amount), 0)::float8 monto
    FROM payments WHERE method = 'RETENCION' AND date >= ${desde} AND date < ${sig} GROUP BY 1`)).rows as any[];
  const imp = (await db.execute(sql`
    SELECT direccion, max(hasta) hasta FROM arca_importaciones WHERE desde < ${sig} AND hasta >= ${desde} GROUP BY direccion`)).rows as any[];
  const pend = (await db.execute(sql`SELECT count(*)::int n FROM comprobantes_fiscales WHERE categoria IS NULL`)).rows[0] as any;
  const retIva = ret.find((r) => r.impuesto === "IVA");
  const ivaVentas = r2(emitidos.iva), ivaCompras = r2(re.rows[0] ? (re.rows[0] as any).iva : 0), retencionesIva = r2(retIva?.monto ?? 0);
  return {
    anio, mes, desde, hasta: sig,
    emitidos: { ...emitidos, fuente: fuenteEmitidos, arcaAl: imp.find((r) => r.direccion === "EMITIDO")?.hasta ?? null },
    recibidos: { ...(re.rows[0] as any), arcaAl: imp.find((r) => r.direccion === "RECIBIDO")?.hasta ?? null },
    retenciones: { total: r2(ret.reduce((s, r) => s + r.monto, 0)), certificados: ret.reduce((s, r) => s + r.n, 0), porImpuesto: ret },
    posicion: { ivaVentas, ivaCompras, retencionesIva, certificadosIva: retIva?.n ?? 0, aPagar: r2(ivaVentas - ivaCompras - retencionesIva) },
    pendientes: pend.n,
  };
}
