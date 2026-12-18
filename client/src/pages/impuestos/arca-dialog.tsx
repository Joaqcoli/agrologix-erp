// Diálogo "Subir archivos de ARCA" (Bloque A.4). Al elegir un archivo se hace un dry-run (no escribe);
// al Guardar / Terminar después se importa de verdad y se guardan las categorías elegidas (como reglas).
import { useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { fmtPesos } from "@/lib/format";
import { FileSpreadsheet, AlertCircle, Check } from "lucide-react";

type Dir = "EMITIDO" | "RECIBIDO";
type Fila = { fecha: string; tipo: number; puntoVenta: number; numero: number; totalIva: number; total: number };
type Grupo = { direccion: Dir; cuit: string; nombre: string; filas: Fila[] };
type Preview = {
  direccion: Dir; filas: number; reconocidas: number; nuevas: number; actualizadas: number; iguales: number; repetidasEnArchivo: number;
  avisos: string[]; yaNoVienen: { fecha: string; puntoVenta: number; numero: number; nombre: string; total: number }[];
  sinCategoria: { cuit: string; nombre: string; filas: Fila[] }[];
};
type Archivo = { file: File; loading: boolean; preview?: Preview; error?: string };
type Eleccion = { categoria?: "MERCADERIA" | "COMBUSTIBLE" | "OTRA" | "EXCLUIDA" | "VENTA"; supplierId?: number; nuevoProveedor?: string; customerId?: number; concepto?: string };

const TIPOS_CREDITO = new Set([1, 2, 3, 63, 81]);
const TIPOS_C = new Set([11, 12, 13, 15, 111, 114, 211, 212, 213]);
const NOMBRE_TIPO: Record<number, [string, string]> = {
  1: ["factura A", "facturas A"], 2: ["nota de débito A", "notas de débito A"], 3: ["nota de crédito A", "notas de crédito A"],
  6: ["factura B", "facturas B"], 7: ["nota de débito B", "notas de débito B"], 8: ["nota de crédito B", "notas de crédito B"],
  11: ["factura C", "facturas C"], 12: ["nota de débito C", "notas de débito C"], 13: ["nota de crédito C", "notas de crédito C"],
  63: ["liquidación A", "liquidaciones A"], 81: ["tique factura A", "tiques factura A"], 82: ["tique factura B", "tiques factura B"], 111: ["tique factura C", "tiques factura C"],
};
const ddmm = (s: string) => `${s.slice(8, 10)}/${s.slice(5, 7)}`;
const fmtCuit = (c: string) => (c.length === 11 ? `${c.slice(0, 2)}-${c.slice(2, 10)}-${c.slice(10)}` : c);

function describir(g: Grupo): string {
  const porTipo = new Map<number, number>();
  for (const f of g.filas) porTipo.set(f.tipo, (porTipo.get(f.tipo) ?? 0) + 1);
  const partes = Array.from(porTipo.entries()).map(([t, n]) => { const nm = NOMBRE_TIPO[t] ?? [`comprobante tipo ${t}`, `comprobantes tipo ${t}`]; return `${n} ${n === 1 ? nm[0] : nm[1]}`; });
  const tipos = partes.length > 1 ? partes.slice(0, -1).join(", ") + " y " + partes[partes.length - 1] : partes[0];
  const fechas = Array.from(new Set(g.filas.map((f) => f.fecha))).sort();
  const cuando = fechas.length <= 2 ? fechas.map(ddmm).join(" y ") : `del ${ddmm(fechas[0])} al ${ddmm(fechas[fechas.length - 1])}`;
  const pvs = Array.from(new Set(g.filas.map((f) => f.puntoVenta)));
  const pv = g.direccion === "EMITIDO" && pvs.length === 1 && pvs[0] !== 4 ? ` · punto de venta ${pvs[0]}` : "";
  const doc = g.cuit && !/^0+$/.test(g.cuit) ? ` · CUIT ${fmtCuit(g.cuit)}` : " · sin CUIT";
  return `${tipos} · ${cuando}${pv}${doc}`;
}

function completa(d: Dir, e?: Eleccion): boolean {
  if (!e?.categoria) return false;
  if (e.categoria === "MERCADERIA") return !!e.supplierId || !!e.nuevoProveedor?.trim();
  if (e.categoria === "VENTA") return !!e.customerId;
  if (e.categoria === "OTRA") return !!e.concepto?.trim();
  return d === "RECIBIDO" ? ["COMBUSTIBLE", "EXCLUIDA"].includes(e.categoria) : e.categoria === "EXCLUIDA";
}

export function ArcaDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [archivos, setArchivos] = useState<Partial<Record<Dir, Archivo>>>({});
  const [elecciones, setElecciones] = useState<Record<string, Eleccion>>({});
  const [guardando, setGuardando] = useState(false);
  const inputs = { EMITIDO: useRef<HTMLInputElement>(null), RECIBIDO: useRef<HTMLInputElement>(null) };

  const { data: pend } = useQuery<{ total: number; grupos: Grupo[] }>({ queryKey: ["/api/impuestos/pendientes"], enabled: open });
  const { data: suppliers } = useQuery<any[]>({ queryKey: ["/api/suppliers"], enabled: open });
  const { data: customers } = useQuery<any[]>({ queryKey: ["/api/customers"], enabled: open });
  const provs = useMemo(() => (suppliers ?? []).filter((s) => s.active !== false).sort((a, b) => a.name.localeCompare(b.name)), [suppliers]);
  const clis = useMemo(() => (customers ?? []).filter((c) => c.active !== false).sort((a, b) => a.name.localeCompare(b.name)), [customers]);
  const nombreProv = (id?: number) => provs.find((s) => s.id === id)?.name;
  const nombreCli = (id?: number) => clis.find((c) => c.id === id)?.name;

  // Lo que falta categorizar: lo de los archivos elegidos (dry-run) + lo que quedó pendiente de antes
  const grupos = useMemo(() => {
    const m = new Map<string, Grupo>();
    const add = (g: Grupo) => {
      const k = `${g.direccion}|${g.cuit}`; const prev = m.get(k);
      if (!prev) { m.set(k, { ...g, filas: [...g.filas] }); return; }
      const ya = new Set(prev.filas.map((f) => `${f.tipo}|${f.puntoVenta}|${f.numero}`));
      for (const f of g.filas) if (!ya.has(`${f.tipo}|${f.puntoVenta}|${f.numero}`)) prev.filas.push(f);
    };
    for (const d of ["RECIBIDO", "EMITIDO"] as Dir[]) for (const g of archivos[d]?.preview?.sinCategoria ?? []) add({ ...g, direccion: d });
    for (const g of pend?.grupos ?? []) add(g);
    return Array.from(m.values());
  }, [archivos, pend]);

  const cerrar = () => { setArchivos({}); setElecciones({}); onOpenChange(false); };

  async function elegirArchivo(d: Dir, file?: File | null) {
    if (!file) return;
    setArchivos((a) => ({ ...a, [d]: { file, loading: true } }));
    try {
      const fd = new FormData(); fd.append("file", file);
      const r = await fetch(`/api/impuestos/arca/importar?direccion=${d}&dryRun=1`, { method: "POST", body: fd, credentials: "include" });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || "No se pudo leer el archivo");
      setArchivos((a) => ({ ...a, [d]: { file, loading: false, preview: j } }));
    } catch (e: any) {
      setArchivos((a) => ({ ...a, [d]: { file, loading: false, error: e.message } }));
    }
  }

  const setE = (k: string, e: Partial<Eleccion>) => setElecciones((x) => ({ ...x, [k]: { ...x[k], ...e } }));

  async function guardar() {
    setGuardando(true);
    try {
      let importados = 0;
      for (const d of ["EMITIDO", "RECIBIDO"] as Dir[]) {
        const a = archivos[d];
        if (!a?.preview) continue;
        const fd = new FormData(); fd.append("file", a.file);
        const r = await fetch(`/api/impuestos/arca/importar?direccion=${d}`, { method: "POST", body: fd, credentials: "include" });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error || "No se pudo importar el archivo");
        importados += j.filas ?? 0;
      }
      let categorizados = 0;
      for (const g of grupos) {
        const k = `${g.direccion}|${g.cuit}`, e = elecciones[k];
        if (!completa(g.direccion, e)) continue;
        let supplierId = e!.supplierId;
        if (e!.categoria === "MERCADERIA" && !supplierId) {
          const r = await fetch("/api/suppliers", { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: e!.nuevoProveedor!.trim(), cuit: g.cuit ? fmtCuit(g.cuit) : null }) });
          const j = await r.json();
          if (!r.ok) throw new Error(j?.error || "No se pudo crear el proveedor");
          supplierId = j.id;
        }
        const r = await fetch("/api/impuestos/categorizar", {
          method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ direccion: g.direccion, cuit: g.cuit, categoria: e!.categoria, supplierId: supplierId ?? null, customerId: e!.customerId ?? null, concepto: e!.concepto ?? null }),
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error || "No se pudo guardar la categoría");
        categorizados++;
      }
      qc.invalidateQueries({ queryKey: ["/api/impuestos/resumen"] });
      qc.invalidateQueries({ queryKey: ["/api/impuestos/pendientes"] });
      qc.invalidateQueries({ queryKey: ["/api/suppliers"] });
      if (importados || categorizados) toast({ title: "Listo", description: [importados ? `${importados} comprobantes de ARCA guardados` : "", categorizados ? `${categorizados} emisor${categorizados === 1 ? "" : "es"} categorizado${categorizados === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ") });
      cerrar();
    } catch (e: any) {
      toast({ title: "No se pudo guardar", description: e.message, variant: "destructive" });
      qc.invalidateQueries({ queryKey: ["/api/impuestos/pendientes"] });
    } finally { setGuardando(false); }
  }

  const leyendo = Object.values(archivos).some((a) => a?.loading);
  const avisos = (["EMITIDO", "RECIBIDO"] as Dir[]).flatMap((d) => {
    const p = archivos[d]?.preview; if (!p) return [];
    const lado = d === "EMITIDO" ? "emitidos" : "recibidos";
    return [
      ...p.avisos.map((a) => a),
      ...(p.repetidasEnArchivo ? [`El archivo de ${lado} trae ${p.repetidasEnArchivo} comprobante(s) repetido(s): se toma uno.`] : []),
      ...p.yaNoVienen.map((y) => `Ya no viene en ARCA (${lado}): ${y.nombre || "sin nombre"} ${y.puntoVenta}-${y.numero} del ${ddmm(y.fecha)} por ${fmtPesos(y.total)}. No se borra.`),
    ];
  });

  const caja = (d: Dir, titulo: string) => {
    const a = archivos[d];
    return (
      <button type="button" className="imd-file" onClick={() => inputs[d].current?.click()} data-testid={`button-archivo-${d.toLowerCase()}`}>
        <span style={{ color: a?.error ? "#b0553f" : "#5f8020", display: "flex" }}>{a?.error ? <AlertCircle className="h-5 w-5" /> : <FileSpreadsheet className="h-5 w-5" />}</span>
        <div style={{ minWidth: 0 }}>
          <div className="t">{titulo} · {a?.file?.name ?? "elegí el archivo"}</div>
          <div className={`s${a?.error ? " err" : ""}`}>
            {!a ? "CSV o Excel de Mis Comprobantes" : a.loading ? "Leyendo…" : a.error ? a.error
              : `${a.preview!.filas} comprobantes · reconocimos ${a.preview!.reconocidas}${a.preview!.nuevas !== a.preview!.filas ? ` · ${a.preview!.nuevas} nuevos` : ""}`}
          </div>
        </div>
        <input ref={inputs[d]} type="file" accept=".csv,.xlsx,.xls,text/csv" hidden onChange={(e) => { elegirArchivo(d, e.target.files?.[0]); e.target.value = ""; }} />
      </button>
    );
  };

  const item = (g: Grupo) => {
    const k = `${g.direccion}|${g.cuit}`, e = elecciones[k] ?? {};
    const total = g.filas.reduce((s, f) => s + f.total, 0);
    const ivaCredito = g.filas.filter((f) => TIPOS_CREDITO.has(f.tipo)).reduce((s, f) => s + f.totalIva, 0);
    const ivaEm = g.filas.reduce((s, f) => s + f.totalIva, 0);
    const nc = g.filas.filter((f) => f.total < 0).reduce((s, f) => s + f.total, 0);
    const esC = g.filas.every((f) => TIPOS_C.has(f.tipo));
    const ok = completa(g.direccion, e);
    const pills: [NonNullable<Eleccion["categoria"]>, string][] = g.direccion === "RECIBIDO"
      ? [["MERCADERIA", "Mercadería"], ["COMBUSTIBLE", "Combustible"], ["OTRA", "Otra factura"], ["EXCLUIDA", "No es de la empresa"]]
      : [["VENTA", "Venta a cliente"], ["OTRA", "Otro concepto"], ["EXCLUIDA", "No es de la empresa"]];
    let efecto = "";
    if (g.direccion === "RECIBIDO") {
      const prov = e.supplierId ? nombreProv(e.supplierId) : e.nuevoProveedor?.trim();
      if (!e.categoria) efecto = esC ? "Es factura C: suma al monto recibido pero no al IVA." : `Mientras no lo elijas, igual suma ${fmtPesos(ivaCredito)} al IVA que descontás.`;
      else if (e.categoria === "EXCLUIDA") efecto = "Listo: no suma a nada, ni al IVA ni a lo que te facturaron.";
      else if (e.categoria === "MERCADERIA" && !prov) efecto = "Falta elegir el proveedor.";
      else if (e.categoria === "OTRA" && !e.concepto?.trim()) efecto = "Falta escribir el concepto.";
      else {
        const destino = e.categoria === "MERCADERIA" ? ` a lo facturado por ${prov}` : e.categoria === "COMBUSTIBLE" ? " a Combustible" : " a Otras facturas";
        efecto = esC ? `Listo: es factura C, suma ${fmtPesos(total)}${destino} pero no al IVA.` : `Listo: suma ${fmtPesos(ivaCredito)} al IVA que descontás y ${fmtPesos(total)}${destino}.`;
      }
    } else {
      const cli = nombreCli(e.customerId);
      const ncTxt = nc < 0 ? ` (la nota de crédito ya resta ${fmtPesos(-nc)})` : "";
      if (!e.categoria) efecto = `Mientras no lo elijas, igual suma ${fmtPesos(ivaEm)} al IVA facturado${ncTxt}.`;
      else if (e.categoria === "EXCLUIDA") efecto = "Listo: no suma a nada, ni al IVA ni a lo que facturaste.";
      else if (e.categoria === "VENTA" && !cli) efecto = `Al elegir el cliente: suma ${fmtPesos(ivaEm)} al IVA facturado${ncTxt}.`;
      else if (e.categoria === "OTRA" && !e.concepto?.trim()) efecto = "Falta escribir el concepto.";
      else efecto = `Listo: suma ${fmtPesos(ivaEm)} al IVA facturado y ${fmtPesos(total)} a lo que facturaste${cli ? ` a ${cli}` : ""}${ncTxt}.`;
    }
    return (
      <div key={k} className="imd-item" data-testid={`item-sin-categoria-${g.cuit}`}>
        <div className="imd-head">
          <span className={`imd-ic${ok ? " ok" : ""}`} aria-hidden="true">{ok ? <Check className="h-4 w-4" /> : <AlertCircle className="h-4 w-4" />}</span>
          <div style={{ flex: "1 1 260px", minWidth: 0 }}><div className="imd-name">{g.nombre || "Sin nombre"}</div><div className="imd-meta">{describir(g)}</div></div>
          <div className="imd-amt">{fmtPesos(total)}{g.direccion === "RECIBIDO" && esC ? <div className="g">sin IVA</div> : <div>IVA {fmtPesos(g.direccion === "RECIBIDO" ? ivaCredito : ivaEm)}</div>}</div>
        </div>
        <div className="imd-in">
          {pills.map(([c, l]) => <button key={c} type="button" className="imd-pill" aria-pressed={e.categoria === c} onClick={() => setE(k, { categoria: c })}>{l}</button>)}
        </div>
        {e.categoria === "MERCADERIA" && (
          <div className="imd-in g10">
            {e.nuevoProveedor !== undefined ? (
              <>
                <input className="imd-txt" value={e.nuevoProveedor} onChange={(ev) => setE(k, { nuevoProveedor: ev.target.value })} aria-label="Nombre del proveedor nuevo" placeholder="Nombre del proveedor" />
                <button type="button" className="imd-lnk" onClick={() => setE(k, { nuevoProveedor: undefined })}>Elegir uno existente</button>
              </>
            ) : (
              <>
                <select className={`imd-sel${e.supplierId ? "" : " need"}`} aria-label="Elegir proveedor" value={e.supplierId ?? ""} onChange={(ev) => setE(k, { supplierId: ev.target.value ? Number(ev.target.value) : undefined })}>
                  <option value="">Elegir proveedor…</option>
                  {provs.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
                <span className="imd-or">o</span>
                <button type="button" className="imd-lnk" onClick={() => setE(k, { supplierId: undefined, nuevoProveedor: g.nombre })}>+ Crear proveedor nuevo</button>
              </>
            )}
          </div>
        )}
        {e.categoria === "VENTA" && (
          <div className="imd-in g10">
            <select className={`imd-sel${e.customerId ? "" : " need"}`} aria-label="Elegir cliente" value={e.customerId ?? ""} onChange={(ev) => setE(k, { customerId: ev.target.value ? Number(ev.target.value) : undefined })}>
              <option value="">Elegir cliente…</option>
              {clis.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
        )}
        {e.categoria === "OTRA" && (
          <div className="imd-in g10">
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "#666b60" }}>Concepto
              <input className="imd-txt" value={e.concepto ?? ""} onChange={(ev) => setE(k, { concepto: ev.target.value })} placeholder={g.direccion === "RECIBIDO" ? "Ej.: Honorarios" : "Ej.: Venta de un equipo"} />
            </label>
          </div>
        )}
        <div className={`imd-eff${ok ? " ok" : ""}`}>{efecto}</div>
      </div>
    );
  };

  const recibidos = grupos.filter((g) => g.direccion === "RECIBIDO"), emitidos = grupos.filter((g) => g.direccion === "EMITIDO");
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !guardando) cerrar(); }}>
      <DialogContent className="max-w-[820px] w-[calc(100vw-24px)] max-h-[92vh] overflow-y-auto rounded-[20px] border-0 bg-[#f7f7f4] p-[26px_28px_22px] sm:rounded-[20px]">
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Subir archivos de ARCA</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Subí los dos archivos de Mis Comprobantes, en CSV o Excel. Lo que no reconozcamos te lo preguntamos acá abajo.</p></DialogDescription>
          </div>
          <div className="imd-files">{caja("EMITIDO", "Emitidos")}{caja("RECIBIDO", "Recibidos")}</div>
          {avisos.length > 0 && (
            <div className="imd-warn"><strong>Para revisar</strong><ul>{avisos.slice(0, 12).map((a, i) => <li key={i}>{a}</li>)}</ul>{avisos.length > 12 && <div>… y {avisos.length - 12} más.</div>}</div>
          )}
          {recibidos.length > 0 && (
            <section className="imd-sec">
              <h2>No reconocimos estos recibidos</h2>
              <p>Decinos qué es cada uno. Queda guardado: la próxima vez se categoriza solo.</p>
              {recibidos.map(item)}
            </section>
          )}
          {emitidos.length > 0 && (
            <section className="imd-sec">
              <h2>No reconocimos estos emitidos</h2>
              <p>Comprobantes hechos fuera del sistema. Elegí a qué cliente corresponden.</p>
              {emitidos.map(item)}
            </section>
          )}
          <div className="imd-foot">
            <div className="n">Si terminás después, el botón de ARCA queda con un ! hasta que completes. Lo que falte igual suma al IVA.</div>
            <div style={{ display: "flex", gap: 10 }}>
              <button type="button" className="imd-btn" onClick={guardar} disabled={guardando || leyendo} data-testid="button-terminar-despues">Terminar después</button>
              <button type="button" className="imd-btn pri" onClick={guardar} disabled={guardando || leyendo} data-testid="button-guardar-arca">{guardando ? "Guardando…" : "Guardar"}</button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
