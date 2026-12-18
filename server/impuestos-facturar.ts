// ─── Impuestos Bloque B (17/12/2026): lo que falta que te facturen ─────────────────
// Cálculo EN VIVO, como _supplierPurchaseStates de la CC de proveedores:
//   1. Primero las imputaciones elegidas a mano (factura_compra_links).
//   2. Lo facturado sin imputar del proveedor (sus NC restan) se aplica a lo más viejo primero:
//      ajustes y compras por fecha, desde la fecha de inicio de CADA proveedor (suppliers.facturar_desde,
//      por defecto 01/04/2026). Compras y facturas anteriores a esa fecha no cuentan.
//   3. Lo que sobra es "facturado de más".
// Foto al cierre del mes elegido: compras, comprobantes y ajustes con fecha hasta fin de ese mes.
// Regla madre: NO toca compras, CC, pagos ni nada fuera de sus tablas (factura_compra_links,
// proveedor_saldo_ajuste) y suppliers.hace_factura / facturar_desde (el switch y la fecha de la fila).
import { sql } from "drizzle-orm";
import { db } from "./db";

/** Lo más atrás que se sigue (antes faltan compras cargadas). Cada proveedor arranca en su facturar_desde. */
export const CORTE = "2026-04-01";
/** Sin facturas A en 6 meses: se estima con 10,5% incluido en el precio. */
export const TASA_DEFAULT = 10.5 / 110.5;
/** Comprobantes A (los que traen IVA discriminado): factura, ND, NC y tique factura A. */
const TIPOS_A = sql.raw(`tipo IN (1,2,3,81)`);

const c = (n: any) => Math.round(Number(n ?? 0) * 100); // pesos → centavos
const p = (n: number) => n / 100;                          // centavos → pesos
const pad = (n: number) => String(n).padStart(2, "0");

export function rangoMes(anio: number, mes: number) {
  const desde = `${anio}-${pad(mes)}-01`;
  const hasta = mes === 12 ? `${anio + 1}-01-01` : `${anio}-${pad(mes + 1)}-01`; // exclusivo
  const m6 = mes - 6 <= 0 ? { a: anio - 1, m: mes + 6 } : { a: anio, m: mes - 6 };
  const desde6 = `${m6.a}-${pad(m6.m)}-01`; // 6 meses hacia atrás (incluye el mes elegido)
  return { desde, hasta, desde6 };
}

type Compra = { id: number; supplierId: number; folio: string; fecha: string; total: number };
type Ajuste = { id: number; supplierId: number; fecha: string; monto: number; nota: string };
/** Deja solo lo que cuenta para un proveedor: compras y facturas desde su fecha de inicio (los ajustes son a mano: van todos). */
const recortar = (d: Datos, inicio: string): Datos => ({ ...d, compras: d.compras.filter((x) => x.fecha >= inicio), comprobantes: d.comprobantes.filter((x) => x.fecha >= inicio) });

type Comp = { id: number; supplierId: number; fecha: string; tipo: number; puntoVenta: number; numero: number; total: number; totalIva: number; origen: string; enArca: boolean; tienePdf: boolean };
type Link = { comprobanteId: number; purchaseId: number; amount: number };
export type Datos = { compras: Compra[]; ajustes: Ajuste[]; comprobantes: Comp[]; links: Link[] };

/** Carga todo lo necesario (en centavos) para los proveedores pedidos, con fecha < hasta. */
async function cargar(hasta: string, supplierId?: number): Promise<Map<number, Datos>> {
  const filtroS = supplierId ? sql`AND supplier_id = ${supplierId}` : sql``;
  const [compras, ajustes, comps, links] = await Promise.all([
    db.execute(sql`SELECT id, supplier_id, folio, to_char(purchase_date, 'YYYY-MM-DD') AS fecha, total::text AS total
      FROM purchases WHERE supplier_id IS NOT NULL AND purchase_date >= ${CORTE}::timestamp AND purchase_date < ${hasta}::timestamp ${filtroS}
      ORDER BY purchase_date, id`),
    db.execute(sql`SELECT id, supplier_id, fecha, monto::text AS monto, nota FROM proveedor_saldo_ajuste
      WHERE fecha < ${hasta} ${filtroS} ORDER BY fecha, id`),
    db.execute(sql`SELECT cf.id, cf.supplier_id, cf.fecha, cf.tipo, cf.punto_venta, cf.numero, cf.total::text AS total, cf.total_iva::text AS total_iva,
        cf.origen, cf.en_arca, EXISTS (SELECT 1 FROM impuestos_archivos a WHERE a.comprobante_id = cf.id) AS tiene_pdf
      FROM comprobantes_fiscales cf
      WHERE cf.direccion = 'RECIBIDO' AND cf.categoria = 'MERCADERIA' AND cf.supplier_id IS NOT NULL
        AND cf.fecha >= ${CORTE} AND cf.fecha < ${hasta} ${supplierId ? sql`AND cf.supplier_id = ${supplierId}` : sql``}
      ORDER BY cf.fecha, cf.id`),
    db.execute(sql`SELECT l.comprobante_id, l.purchase_id, l.amount_applied::text AS amount FROM factura_compra_links l
      ${supplierId ? sql`JOIN purchases pu ON pu.id = l.purchase_id WHERE pu.supplier_id = ${supplierId}` : sql``}`),
  ]);
  const out = new Map<number, Datos>();
  const de = (sid: number) => { let d = out.get(sid); if (!d) { d = { compras: [], ajustes: [], comprobantes: [], links: [] }; out.set(sid, d); } return d; };
  for (const r of compras.rows as any[]) de(Number(r.supplier_id)).compras.push({ id: Number(r.id), supplierId: Number(r.supplier_id), folio: String(r.folio), fecha: r.fecha, total: c(r.total) });
  for (const r of ajustes.rows as any[]) de(Number(r.supplier_id)).ajustes.push({ id: Number(r.id), supplierId: Number(r.supplier_id), fecha: r.fecha, monto: c(r.monto), nota: r.nota });
  const compOf = new Map<number, number>();
  for (const r of comps.rows as any[]) {
    const sid = Number(r.supplier_id); compOf.set(Number(r.id), sid);
    de(sid).comprobantes.push({ id: Number(r.id), supplierId: sid, fecha: r.fecha, tipo: Number(r.tipo), puntoVenta: Number(r.punto_venta), numero: Number(r.numero), total: c(r.total), totalIva: c(r.total_iva), origen: r.origen, enArca: !!r.en_arca, tienePdf: !!r.tiene_pdf });
  }
  for (const r of links.rows as any[]) {
    const sid = compOf.get(Number(r.comprobante_id));
    if (sid != null) de(sid).links.push({ comprobanteId: Number(r.comprobante_id), purchaseId: Number(r.purchase_id), amount: c(r.amount) });
  }
  return out;
}

/** Datos de un proveedor hasta hoy, ya recortados a su fecha de inicio. */
async function cargarProveedor(supplierId: number): Promise<{ inicio: string; datos: Datos }> {
  const [todo, s] = await Promise.all([cargar("9999-12-31", supplierId), db.execute(sql`SELECT facturar_desde FROM suppliers WHERE id = ${supplierId}`)]);
  const inicio = String((s.rows[0] as any)?.facturar_desde ?? CORTE);
  return { inicio, datos: recortar(todo.get(supplierId) ?? { compras: [], ajustes: [], comprobantes: [], links: [] }, inicio) };
}

export type Resultado = {
  credito: Map<number, number>;        // compra → centavos facturados
  ajustePend: Map<number, number>;     // ajuste (positivo) → centavos sin facturar
  aplicadoManual: Map<number, number>; // comprobante → centavos imputados a mano
  deMas: number;                       // facturado de más (centavos)
};

/** El corazón: reparte lo facturado sobre los ajustes y las compras. Puro, sin base. */
export function calcular(d: Datos): Resultado {
  const totalCompra = new Map(d.compras.map((x) => [x.id, x.total]));
  const credito = new Map<number, number>();
  const aplicadoManual = new Map<number, number>();
  const compIds = new Set(d.comprobantes.map((x) => x.id));
  // 1. Imputaciones a mano (topeadas a lo que le queda a cada compra; el sobrante vuelve al pozo)
  for (const l of d.links) {
    if (!compIds.has(l.comprobanteId) || !totalCompra.has(l.purchaseId) || l.amount <= 0) continue;
    const lugar = Math.max(0, (totalCompra.get(l.purchaseId) ?? 0) - (credito.get(l.purchaseId) ?? 0));
    const a = Math.min(l.amount, lugar);
    if (a > 0) { credito.set(l.purchaseId, (credito.get(l.purchaseId) ?? 0) + a); aplicadoManual.set(l.comprobanteId, (aplicadoManual.get(l.comprobanteId) ?? 0) + a); }
  }
  // 2. Pozo: lo facturado sin imputar (las NC vienen negativas y restan) + ajustes negativos
  let pozo = 0;
  for (const x of d.comprobantes) pozo += x.total - (aplicadoManual.get(x.id) ?? 0);
  for (const a of d.ajustes) if (a.monto < 0) pozo += -a.monto;
  // Más NC que facturas sueltas: se descuenta de lo ya cubierto, de lo más nuevo a lo más viejo
  if (pozo < 0) {
    const porFecha = [...d.compras].reverse();
    for (const x of porFecha) {
      if (pozo >= 0) break;
      const cub = credito.get(x.id) ?? 0, saca = Math.min(cub, -pozo);
      if (saca > 0) { credito.set(x.id, cub - saca); pozo += saca; }
    }
  }
  // 3. Lo más viejo primero: ajustes positivos y compras por fecha (el ajuste antes que la compra del mismo día)
  const items = [
    ...d.ajustes.filter((a) => a.monto > 0).map((a) => ({ k: "a" as const, id: a.id, fecha: a.fecha, total: a.monto, orden: 0 })),
    ...d.compras.map((x) => ({ k: "c" as const, id: x.id, fecha: x.fecha, total: x.total, orden: 1 })),
  ].sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.orden - b.orden || a.id - b.id));
  const ajustePend = new Map<number, number>();
  for (const it of items) {
    const ya = it.k === "c" ? credito.get(it.id) ?? 0 : 0;
    const lugar = Math.max(0, it.total - ya);
    const a = Math.min(Math.max(0, pozo), lugar);
    pozo -= a;
    if (it.k === "c") credito.set(it.id, ya + a); else ajustePend.set(it.id, it.total - a);
  }
  return { credito, ajustePend, aplicadoManual, deMas: Math.max(0, pozo) };
}

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const nombreMes = (ym: string) => MESES[Number(ym.slice(5, 7)) - 1] ?? ym;

/** Fila de un proveedor para el mes: lo de la tabla "Proveedores de mercadería". */
function filaProveedor(d: Datos, r: Resultado, desde: string, tasa: { tasa: number; fuente: "mix" | "default"; n: number }) {
  const delMes = d.compras.filter((x) => x.fecha >= desde);
  const previas = d.compras.filter((x) => x.fecha < desde);
  const pend = (x: Compra) => Math.max(0, x.total - (r.credito.get(x.id) ?? 0));
  const porMes = new Map<string, number>();
  for (const v of Array.from(r.ajustePend.values())) if (v > 0) {
    porMes.set("ajustes", (porMes.get("ajustes") ?? 0) + v);
  }
  for (const x of previas) { const v = pend(x); if (v > 0) porMes.set(x.fecha.slice(0, 7), (porMes.get(x.fecha.slice(0, 7)) ?? 0) + v); }
  const faltaMes = delMes.reduce((s, x) => s + pend(x), 0);
  const anteriores = Array.from(porMes.values()).reduce((s, v) => s + v, 0);
  const compsMes = d.comprobantes.filter((x) => x.fecha >= desde);
  return {
    compradoMes: p(delMes.reduce((s, x) => s + x.total, 0)),
    comprasMes: delMes.length,
    facturadoMes: p(compsMes.reduce((s, x) => s + x.total, 0)),
    facturasMes: compsMes.filter((x) => x.total > 0).length,
    ultimaFactura: compsMes.length ? compsMes[compsMes.length - 1].fecha : null,
    faltaMes: p(faltaMes),
    anteriores: p(anteriores),
    anterioresDetalle: Array.from(porMes.entries()).sort(([a], [b]) => (a === "ajustes" ? 1 : b === "ajustes" ? -1 : a < b ? -1 : 1))
      .map(([k, v]) => ({ mes: k, nombre: k === "ajustes" ? "ajustes" : nombreMes(k), monto: p(v) })),
    totalReclamar: p(faltaMes + anteriores),
    facturadoDeMas: p(r.deMas),
    tasa: tasa.tasa, tasaFuente: tasa.fuente, tasaComprobantes: tasa.n,
    ivaSuma: Math.round(p(faltaMes + anteriores) * tasa.tasa * 100) / 100,
    ajustes: d.ajustes.length,
  };
}

/** Mix de IVA de cada proveedor: IVA ÷ total de sus comprobantes A de los últimos 6 meses. */
async function tasas(desde6: string, hasta: string): Promise<Map<number, { tasa: number; fuente: "mix" | "default"; n: number }>> {
  const rows = (await db.execute(sql`SELECT supplier_id, count(*)::int AS n, sum(total_iva)::text AS iva, sum(total)::text AS total
    FROM comprobantes_fiscales WHERE direccion = 'RECIBIDO' AND categoria = 'MERCADERIA' AND supplier_id IS NOT NULL AND ${TIPOS_A}
      AND fecha >= ${desde6} AND fecha < ${hasta} GROUP BY supplier_id`)).rows as any[];
  const m = new Map<number, { tasa: number; fuente: "mix" | "default"; n: number }>();
  for (const r of rows) {
    const tot = Number(r.total), iva = Number(r.iva);
    if (tot > 0 && iva >= 0) m.set(Number(r.supplier_id), { tasa: iva / tot, fuente: "mix", n: Number(r.n) });
  }
  return m;
}

/** Tabla "Proveedores de mercadería" + "No hacen factura" + totales del mes. */
export async function proveedoresMes(anio: number, mes: number) {
  const { desde, hasta, desde6 } = rangoMes(anio, mes);
  if (hasta <= CORTE) return { anio, mes, desde, antesDelCorte: true as const, corte: CORTE, facturan: [], noFacturan: [], totales: null };
  const [datos, tasaPor, provs] = await Promise.all([
    cargar(hasta), tasas(desde6, hasta),
    db.execute(sql`SELECT id, name, hace_factura, facturar_desde, active FROM suppliers ORDER BY name`),
  ]);
  const vacio: Datos = { compras: [], ajustes: [], comprobantes: [], links: [] };
  const facturan: any[] = [], noFacturan: any[] = [];
  for (const s of provs.rows as any[]) {
    const id = Number(s.id), d = datos.get(id) ?? vacio;
    const tasa = tasaPor.get(id) ?? { tasa: TASA_DEFAULT, fuente: "default" as const, n: 0 };
    if (s.hace_factura === true) {
      if (!s.active && d.compras.length === 0 && d.comprobantes.length === 0 && d.ajustes.length === 0) continue;
      const inicio = String(s.facturar_desde), dp = recortar(d, inicio);
      facturan.push({ supplierId: id, nombre: s.name, haceFactura: true, facturarDesde: inicio, antesDeInicio: hasta <= inicio, ...filaProveedor(dp, calcular(dp), desde, tasa) });
    } else {
      const delMes = d.compras.filter((x) => x.fecha >= desde);
      if (delMes.length === 0) continue;
      noFacturan.push({ supplierId: id, nombre: s.name, haceFactura: s.hace_factura === false ? false : null, compradoMes: p(delMes.reduce((acc, x) => acc + x.total, 0)), comprasMes: delMes.length });
    }
  }
  facturan.sort((a, b) => b.compradoMes - a.compradoMes || b.totalReclamar - a.totalReclamar);
  noFacturan.sort((a, b) => b.compradoMes - a.compradoMes);
  const sum = (arr: any[], k: string) => Math.round(arr.reduce((s, x) => s + (x[k] ?? 0), 0) * 100) / 100;
  return {
    anio, mes, desde, antesDelCorte: false as const, corte: CORTE, facturan, noFacturan,
    totales: {
      compradoMes: sum(facturan, "compradoMes"), facturadoMes: sum(facturan, "facturadoMes"), faltaMes: sum(facturan, "faltaMes"),
      anteriores: sum(facturan, "anteriores"), totalReclamar: sum(facturan, "totalReclamar"), ivaSuma: sum(facturan, "ivaSuma"),
      sinFactura: sum(noFacturan, "compradoMes"), proveedoresSinFactura: noFacturan.length,
    },
  };
}

/** Estado de UN proveedor hasta hoy (para elegir órdenes de compra y ver sus imputaciones).
 *  excluirComprobanteId: muestra las compras como si ESA factura no estuviera (para re-imputarla). */
export async function estadoProveedor(supplierId: number, opts?: { excluirComprobanteId?: number; cargado?: { inicio: string; datos: Datos } }) {
  const { inicio, datos: d0 } = opts?.cargado ?? (await cargarProveedor(supplierId));
  const ex = opts?.excluirComprobanteId;
  const d: Datos = ex ? { ...d0, comprobantes: d0.comprobantes.filter((x) => x.id !== ex), links: d0.links.filter((l) => l.comprobanteId !== ex) } : d0;
  const r = calcular(d);
  return {
    desde: inicio, datos: d0, resultado: r,
    compras: d.compras.map((x) => ({ id: x.id, folio: x.folio, fecha: x.fecha, total: p(x.total), facturado: p(r.credito.get(x.id) ?? 0), sinFacturar: p(Math.max(0, x.total - (r.credito.get(x.id) ?? 0))) })),
    ajustes: d.ajustes.map((a) => ({ id: a.id, fecha: a.fecha, monto: p(a.monto), nota: a.nota, sinFacturar: p(r.ajustePend.get(a.id) ?? 0) })),
    facturadoDeMas: p(r.deMas),
  };
}

/** Reparte el total de una factura SOLO sobre las compras elegidas (la más vieja primero, parcial la última),
 *  sobre lo que les queda sin facturar por el resto. Devuelve los links y el antes/después de cada compra. */
export async function planImputacion(comprobanteId: number, purchaseIds: number[] | null, totalOverride?: { supplierId: number; total: number; fecha: string }) {
  let supplierId: number, total: number;
  if (totalOverride) ({ supplierId, total } = totalOverride);
  else {
    const row = (await db.execute(sql`SELECT supplier_id, total::text AS total, categoria FROM comprobantes_fiscales WHERE id = ${comprobanteId} AND direccion = 'RECIBIDO'`)).rows[0] as any;
    if (!row) throw new Error("Comprobante no encontrado");
    if (row.categoria !== "MERCADERIA" || !row.supplier_id) throw new Error("Solo las facturas de mercadería se imputan a compras");
    supplierId = Number(row.supplier_id); total = Number(row.total);
  }
  if (total <= 0) throw new Error("Las notas de crédito no se imputan: restan solas de lo facturado");
  const cargado = await cargarProveedor(supplierId), datos = cargado.datos;
  // Antes: como está hoy. Base: sin esta factura (ni sus links) → lo que les queda a las compras.
  const antes = calcular(datos);
  const sinEsta = await estadoProveedor(supplierId, { excluirComprobanteId: comprobanteId, cargado });
  const links: { purchaseId: number; amount: number }[] = [];
  if (purchaseIds && purchaseIds.length) {
    const elegidas = sinEsta.compras.filter((x) => purchaseIds.includes(x.id)).sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : a.id - b.id));
    if (elegidas.length !== new Set(purchaseIds).size) throw new Error("Alguna compra elegida no es de este proveedor o es anterior a su fecha de inicio");
    // Lugar de cada elegida: su total menos lo que le imputaron A MANO otras facturas. Lo que el resto cubría
    // "lo más viejo primero" se corre solo a las compras siguientes (como en la CC de proveedores).
    const manualOtras = new Map<number, number>();
    for (const l of datos.links) if (l.comprobanteId !== comprobanteId) manualOtras.set(l.purchaseId, (manualOtras.get(l.purchaseId) ?? 0) + l.amount);
    let resto = c(total);
    for (const x of elegidas) {
      if (resto <= 0) break;
      const a = Math.min(resto, Math.max(0, c(x.total) - (manualOtras.get(x.id) ?? 0)));
      if (a > 0) { links.push({ purchaseId: x.id, amount: a }); resto -= a; }
    }
  }
  // Después: con la factura y los links nuevos (si es modo FIFO, sin links)
  const comp = datos.comprobantes.find((x) => x.id === comprobanteId);
  const dDespues: Datos = {
    ...datos,
    comprobantes: comp ? datos.comprobantes : [...datos.comprobantes, { id: comprobanteId, supplierId, fecha: totalOverride?.fecha ?? "9999-12-31", tipo: 1, puntoVenta: 0, numero: 0, total: c(total), totalIva: 0, origen: "PDF", enArca: false, tienePdf: false }],
    links: [...datos.links.filter((l) => l.comprobanteId !== comprobanteId), ...links.map((l) => ({ comprobanteId, purchaseId: l.purchaseId, amount: l.amount }))],
  };
  const despues = calcular(dDespues);
  const filas = datos.compras.map((x) => ({
    id: x.id, folio: x.folio, fecha: x.fecha, total: p(x.total),
    antes: p(Math.max(0, x.total - (antes.credito.get(x.id) ?? 0))), despues: p(Math.max(0, x.total - (despues.credito.get(x.id) ?? 0))),
  }));
  return {
    supplierId, total, links: links.map((l) => ({ purchaseId: l.purchaseId, amount: p(l.amount) })), elegido: p(links.reduce((s, l) => s + l.amount, 0)),
    sinFacturarAntes: p(datos.compras.reduce((s, x) => s + Math.max(0, x.total - (antes.credito.get(x.id) ?? 0)), 0)),
    sinFacturarDespues: p(datos.compras.reduce((s, x) => s + Math.max(0, x.total - (despues.credito.get(x.id) ?? 0)), 0)),
    deMasAntes: p(antes.deMas), deMasDespues: p(despues.deMas), filas,
  };
}

/** Guarda la imputación: borra la anterior de ESA factura e inserta la nueva (vacía = lo más viejo primero). */
export async function imputar(comprobanteId: number, purchaseIds: number[] | null, opts: { dryRun: boolean; userId?: number | null }) {
  const plan = await planImputacion(comprobanteId, purchaseIds);
  if (opts.dryRun) return { ...plan, dryRun: true as const };
  await db.transaction(async (tx) => {
    await tx.execute(sql`DELETE FROM factura_compra_links WHERE comprobante_id = ${comprobanteId}`);
    for (const l of plan.links) await tx.execute(sql`INSERT INTO factura_compra_links (comprobante_id, purchase_id, amount_applied, user_id)
      VALUES (${comprobanteId}, ${l.purchaseId}, ${l.amount.toFixed(2)}, ${opts.userId ?? null})`);
  });
  return { ...plan, dryRun: false as const };
}

/** "Quitar imputación": la factura vuelve a repartirse lo más viejo primero. */
export async function quitarImputacion(comprobanteId: number) {
  const r = await db.execute(sql`DELETE FROM factura_compra_links WHERE comprobante_id = ${comprobanteId}`);
  return { borrados: (r as any).rowCount ?? 0 };
}

/** Facturas del proveedor desde su fecha de inicio, con a qué compras quedó cada una. */
export async function facturasProveedor(supplierId: number) {
  const est = await estadoProveedor(supplierId);
  const d = est.datos;
  // Para mostrar el FIFO por factura: se reparte cada factura sin imputar en orden de fecha sobre lo que quedó libre
  const folio = new Map(d.compras.map((x) => [x.id, x]));
  const facturas = d.comprobantes.map((x) => {
    const manual = d.links.filter((l) => l.comprobanteId === x.id);
    return {
      id: x.id, fecha: x.fecha, tipo: x.tipo, puntoVenta: x.puntoVenta, numero: x.numero, total: p(x.total), totalIva: p(x.totalIva),
      origen: x.origen, enArca: x.enArca, tienePdf: x.tienePdf,
      modo: manual.length ? "elegida" as const : x.total < 0 ? "nc" as const : "fifo" as const,
      compras: manual.map((l) => ({ purchaseId: l.purchaseId, folio: folio.get(l.purchaseId)?.folio ?? `#${l.purchaseId}`, fecha: folio.get(l.purchaseId)?.fecha ?? "", monto: p(l.amount) })),
    };
  });
  return { supplierId, desde: est.desde, facturas, compras: est.compras, ajustes: est.ajustes, facturadoDeMas: est.facturadoDeMas };
}

// ─── Ajustes a mano (tabla propia) ────────────────────────────

export async function agregarAjuste(d: { supplierId: number; fecha: string; monto: number; nota: string }, userId?: number | null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.fecha)) throw new Error("Fecha inválida");
  if (!d.nota.trim()) throw new Error("La nota es obligatoria");
  if (!Number.isFinite(d.monto) || d.monto === 0) throw new Error("El monto no puede ser 0");
  const r = await db.execute(sql`INSERT INTO proveedor_saldo_ajuste (supplier_id, fecha, monto, nota, user_id)
    VALUES (${d.supplierId}, ${d.fecha}, ${d.monto.toFixed(2)}, ${d.nota.trim()}, ${userId ?? null}) RETURNING id`);
  return { id: Number((r.rows[0] as any).id) };
}

export async function borrarAjuste(id: number) {
  const r = await db.execute(sql`DELETE FROM proveedor_saldo_ajuste WHERE id = ${id}`);
  return { borrados: (r as any).rowCount ?? 0 };
}

export async function ajustesProveedor(supplierId: number) {
  return ((await db.execute(sql`SELECT id, fecha, monto::text AS monto, nota, created_at FROM proveedor_saldo_ajuste WHERE supplier_id = ${supplierId} ORDER BY fecha, id`)).rows as any[])
    .map((r) => ({ id: Number(r.id), fecha: r.fecha, monto: Number(r.monto), nota: r.nota }));
}

/** Switch "Hace factura" (solo suppliers.hace_factura). */
export async function setHaceFactura(supplierId: number, valor: boolean) {
  const r = await db.execute(sql`UPDATE suppliers SET hace_factura = ${valor} WHERE id = ${supplierId} RETURNING id`);
  if (!r.rows.length) throw new Error("Proveedor no encontrado");
  return { supplierId, haceFactura: valor };
}

/** Fecha de inicio del proveedor (solo suppliers.facturar_desde): antes de esa fecha no cuentan sus compras ni sus facturas. */
export async function setFacturarDesde(supplierId: number, desde: string) {
  const d = new Date(`${desde}T12:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== desde) throw new Error("Fecha inválida");
  if (desde < CORTE) throw new Error("La fecha de inicio no puede ser anterior al 01/04/2026: antes de esa fecha faltan compras cargadas");
  if (Number(desde.slice(0, 4)) > new Date().getFullYear() + 1) throw new Error("Fecha inválida");
  const r = await db.execute(sql`UPDATE suppliers SET facturar_desde = ${desde} WHERE id = ${supplierId} RETURNING id`);
  if (!r.rows.length) throw new Error("Proveedor no encontrado");
  return { supplierId, facturarDesde: desde };
}
