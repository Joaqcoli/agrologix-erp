// Pestaña "Retenciones" (Bloque C): total del mes por impuesto, certificados con su PDF, zona para
// arrastrar certificados y "Descargar todas en un PDF". La retención se crea con POST /api/payments
// (method RETENCION, notes "<IMPUESTO> — Cert. <número>", orderIds []), igual que "+ Retención" de la CC.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { fmtPesos } from "@/lib/format";
import { Download, FilePlus2, FileText, Upload } from "lucide-react";
import { IMX_CSS } from "./estilos";
import { ddmm, fmtCuit, jfetch, MESES } from "./comun";

type Imp = "IVA" | "GANANCIAS" | "IIBB" | "SIRTAC" | "OTRO";
const IMPS: Imp[] = ["IVA", "GANANCIAS", "IIBB", "SIRTAC", "OTRO"];
export const IMP_INFO: Record<string, { nombre: string; nota: string; bg: string; fg: string }> = {
  IVA: { nombre: "IVA", nota: "Baja el IVA del mes", bg: "#e9eff7", fg: "#2f5587" },
  GANANCIAS: { nombre: "Ganancias", nota: "A cuenta de Ganancias", bg: "#eef3e3", fg: "#4f6d1f" },
  IIBB: { nombre: "IIBB", nota: "A cuenta de Ingresos Brutos", bg: "#f6efd9", fg: "#7a5c0e" },
  SIRTAC: { nombre: "SIRTAC", nota: "A cuenta de Ingresos Brutos", bg: "#f1f2ee", fg: "#565b51" },
  OTRO: { nombre: "Otro", nota: "Otras retenciones", bg: "#f1f2ee", fg: "#565b51" },
  SIN_ESPECIFICAR: { nombre: "Sin especificar", nota: "No dice de qué impuesto es", bg: "#f8ede8", fg: "#b0553f" },
};
const Pill = ({ imp }: { imp: string }) => { const i = IMP_INFO[imp] ?? IMP_INFO.SIN_ESPECIFICAR; return <span className="imx-imp" style={{ background: i.bg, color: i.fg }}>{i.nombre}</span>; };

type Fila = { paymentId: number; fecha: string; monto: number; notes: string; customerId: number; cliente: string; impuesto: string; certificado: string; archivoId: number | null };
type Mes = { total: number; n: number; sinPdf: number; porImpuesto: { impuesto: string; n: number; monto: number }[]; filas: Fila[] };

function invalidar(qc: ReturnType<typeof useQueryClient>, customerIds: number[] = []) {
  for (const k of ["/api/impuestos/retenciones", "/api/impuestos/resumen", "/api/ar/cc", "/api/ar/cc/summary"]) qc.invalidateQueries({ queryKey: [k] });
  for (const id of customerIds) { qc.invalidateQueries({ queryKey: ["/api/ar/cc/customer", id] }); qc.invalidateQueries({ queryKey: ["/api/ar/pending-orders", id] }); }
}

export function RetencionesTab({ anio, mes }: { anio: number; mes: number }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError, error } = useQuery<Mes>({ queryKey: ["/api/impuestos/retenciones", anio, mes], queryFn: () => jfetch(`/api/impuestos/retenciones?anio=${anio}&mes=${mes}`) });
  const [archivos, setArchivos] = useState<File[] | null>(null);
  const [over, setOver] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const pdfPick = useRef<HTMLInputElement>(null);
  const pdfPara = useRef<number | null>(null);

  async function subirPdf(file?: File | null) {
    const id = pdfPara.current; if (!file || !id) return;
    try {
      const fd = new FormData(); fd.append("file", file);
      const r = await fetch(`/api/impuestos/retenciones/${id}/archivo`, { method: "POST", body: fd, credentials: "include" });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || "No se pudo subir");
      invalidar(qc); toast({ title: "PDF agregado" });
    } catch (e: any) { toast({ title: "No se pudo subir el PDF", description: e.message, variant: "destructive" }); }
  }

  return (
    <>
      {/* Total y por impuesto */}
      <section className="imx-card imx-retmes">
        {isLoading || !data ? <Skeleton className="h-[86px] w-full rounded-xl" /> : (
          <>
            <div className="imx-retmes-tot">
              <div className="imx-lab" style={{ fontSize: 12, letterSpacing: ".06em" }}>Te retuvieron en el mes</div>
              <div className="imx-big imx-bigger" style={{ marginTop: 6 }}>{fmtPesos(data.total)}</div>
              <div className="imx-note" style={{ marginTop: 4 }}>{data.n} certificado{data.n === 1 ? "" : "s"}{data.sinPdf ? ` · ${data.sinPdf} sin PDF` : ""}</div>
            </div>
            {data.porImpuesto.map((x) => (
              <div key={x.impuesto} className="imx-retmes-imp">
                <Pill imp={x.impuesto} />
                <div className="v">{fmtPesos(x.monto)}</div>
                <div className="imx-note" style={{ marginTop: 3, fontSize: 12 }}>{IMP_INFO[x.impuesto]?.nota}</div>
              </div>
            ))}
          </>
        )}
      </section>

      {/* Certificados del mes */}
      <section className="imx-card imx-sec">
        <div className="imx-cardhead imx-pad">
          <div>
            <h2 className="imx-h2">Certificados del mes</h2>
            <p className="imx-p">Las que cargás acá bajan la cuenta corriente del cliente; las cargadas desde Cuentas Corrientes aparecen acá.</p>
          </div>
          <div className="imx-btns">
            <button type="button" className="imx-btn" onClick={() => window.open(`/api/impuestos/retenciones/pdf-mes?anio=${anio}&mes=${mes}`, "_blank")}><Download className="h-4 w-4" /><span>Descargar todas en un PDF</span></button>
          </div>
        </div>
        <div className="imx-pad">
          <div className={`imx-drop${over ? " over" : ""}`}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); const fs = Array.from(e.dataTransfer.files ?? []); if (fs.length) setArchivos(fs); }}>
            <span className="imx-dropic" aria-hidden="true"><Upload className="h-5 w-5" /></span>
            <div className="imx-droptx">
              <div className="t">Arrastrá los PDF que te mandan los clientes</div>
              <div className="s">Leemos cliente, impuesto, número y monto. Vos confirmás antes de guardar.</div>
            </div>
            <div className="imx-btns"><button type="button" className="imx-btn" onClick={() => pick.current?.click()}><FilePlus2 className="h-4 w-4" /><span>Elegir archivos</span></button></div>
          </div>
        </div>
        <input ref={pick} type="file" multiple accept="application/pdf,image/jpeg,image/png" hidden onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ""; if (fs.length) setArchivos(fs); }} />
        <input ref={pdfPick} type="file" accept="application/pdf,image/jpeg,image/png" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; subirPdf(f); }} />
        {isError && <div className="imx-empty imx-neg">No se pudo cargar: {(error as Error).message}</div>}
        {!data ? <div className="imx-pad"><Skeleton className="h-[180px] w-full rounded-xl" /></div> : (
          <div className="imx-scroll">
            <table className="imx-t auto" style={{ minWidth: 720 }}>
              <thead><tr><th>Fecha</th><th>Cliente</th><th>Impuesto</th><th>Certificado</th><th className="r">Monto</th><th className="r">PDF</th></tr></thead>
              <tbody>
                {data.filas.length === 0 && <tr><td className="l" colSpan={6} style={{ color: "#666b60" }}>No hay retenciones en {MESES[mes - 1].toLowerCase()}.</td></tr>}
                {data.filas.map((f) => (
                  <tr key={f.paymentId}>
                    <td className="l" style={{ color: "#666b60" }}>{ddmm(f.fecha)}</td>
                    <th scope="row" style={{ fontWeight: 600 }}>{f.cliente}</th>
                    <td className="l"><Pill imp={f.impuesto} /></td>
                    <td className="l" style={{ color: "#4f544a", fontSize: 13 }} title={f.notes}>{f.certificado || <span className="imx-dash">—</span>}</td>
                    <td className="b">{fmtPesos(f.monto)}</td>
                    <td>{f.archivoId
                      ? <a className="imx-pdfgray" href={`/api/impuestos/archivos/${f.archivoId}`} target="_blank" rel="noreferrer">PDF</a>
                      : <button type="button" className="imx-pdfno" onClick={() => { pdfPara.current = f.paymentId; pdfPick.current?.click(); }}>Subir PDF</button>}</td>
                  </tr>
                ))}
              </tbody>
              {data.filas.length > 0 && <tfoot><tr><td className="l" /><td className="l">Total</td><td /><td /><td>{fmtPesos(data.total)}</td><td /></tr></tfoot>}
            </table>
          </div>
        )}
      </section>
      <ConfirmarRetencionesDialog files={archivos} onClose={() => setArchivos(null)} />
    </>
  );
}

// ─── Confirmar certificados ────────────────────────────────────────────────────

type Leido = {
  nombre: string; archivoId?: number; error?: string; duplicado?: boolean; errorLectura?: string; avisos?: string[];
  datos?: { cuitAgente: string | null; nombreAgente: string; impuesto: Imp; numeroCertificado: string | null; fecha: string | null; monto: number | null } | null;
  clientes?: { id: number; nombre: string }[];
};
type Chequeo = { bloqueado: { paymentId: number; fecha: string; monto: number; notes: string } | null; parecidas: { paymentId: number; fecha: string; monto: number; notes: string; tienePdf: boolean }[]; notes: string };
type Item = Leido & { impuesto: Imp | ""; numero: string; fecha: string; monto: string; customerId: number | null; chequeo?: Chequeo | null; chequeando?: boolean; vincularA: number | null; corregir: boolean };

const montoNum = (s: string) => Number(String(s).replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
function faltante(it: Item): string | null {
  if (it.error || it.duplicado || !it.archivoId) return it.error ?? "No se puede cargar";
  if (!it.customerId) return "Elegí el cliente";
  if (!it.impuesto) return "Elegí el impuesto";
  if (!it.numero.trim()) return "Falta el número de certificado";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(it.fecha)) return "Falta la fecha";
  if (!(montoNum(it.monto) > 0)) return "Falta el monto";
  if (it.chequeando || !it.chequeo) return "Revisando duplicados…";
  if (it.chequeo.bloqueado) return "Ese certificado ya está cargado";
  return null;
}

export function ConfirmarRetencionesDialog({ files, onClose }: { files: File[] | null; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const { data: customers } = useQuery<any[]>({ queryKey: ["/api/customers"], enabled: !!files });
  const clis = useMemo(() => (customers ?? []).filter((c) => c.active !== false).sort((a, b) => a.name.localeCompare(b.name)), [customers]);

  useEffect(() => {
    if (!files?.length) { setItems(null); setError(null); return; }
    let vivo = true;
    (async () => {
      try {
        const fd = new FormData(); files.forEach((f) => fd.append("files", f));
        const r = await fetch("/api/impuestos/retenciones/leer", { method: "POST", body: fd, credentials: "include" });
        const j = await r.json().catch(() => null);
        if (!r.ok) throw new Error(j?.error || "No se pudieron leer los archivos");
        if (!vivo) return;
        setItems((j as Leido[]).map((x) => ({
          ...x, impuesto: x.datos?.impuesto ?? "", numero: x.datos?.numeroCertificado ?? "", fecha: x.datos?.fecha ?? "",
          monto: x.datos?.monto != null ? String(x.datos.monto) : "", customerId: x.clientes?.length === 1 ? x.clientes[0].id : null,
          vincularA: null, corregir: !x.datos && !x.error,
        })));
      } catch (e: any) { if (vivo) setError(e.message); }
    })();
    return () => { vivo = false; };
  }, [files]);

  const set = (i: number, p: Partial<Item>) => setItems((xs) => xs!.map((x, k) => (k === i ? { ...x, ...p } : x)));
  // Anti-duplicado: se vuelve a chequear cada vez que cambian cliente, impuesto, número, monto o fecha
  const firma = (items ?? []).map((x) => `${x.customerId}|${x.impuesto}|${x.numero}|${x.monto}|${x.fecha}`).join(";");
  useEffect(() => {
    if (!items) return;
    items.forEach((it, i) => {
      if (it.error || it.duplicado || !it.customerId || !it.impuesto || !it.numero.trim() || !(montoNum(it.monto) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(it.fecha)) { if (it.chequeo) set(i, { chequeo: null }); return; }
      const clave = `${it.customerId}|${it.impuesto}|${it.numero}|${it.monto}|${it.fecha}`;
      set(i, { chequeando: true });
      jfetch<Chequeo>("/api/impuestos/retenciones/chequear", { method: "POST", json: { customerId: it.customerId, impuesto: it.impuesto, numero: it.numero, monto: montoNum(it.monto), fecha: it.fecha } })
        .then((c) => setItems((xs) => xs!.map((x, k) => (k === i && `${x.customerId}|${x.impuesto}|${x.numero}|${x.monto}|${x.fecha}` === clave
          ? { ...x, chequeo: c, chequeando: false, vincularA: c.parecidas.find((p) => !p.tienePdf)?.paymentId ?? null } : x))))
        .catch(() => set(i, { chequeando: false }));
    });
  }, [firma]); // eslint-disable-line react-hooks/exhaustive-deps

  const validos = (items ?? []).filter((x) => !faltante(x));

  async function guardar() {
    setGuardando(true);
    const hechos: number[] = [];
    try {
      for (const x of validos) {
        // Control final en el servidor justo antes de crear (por si se cargó mientras tanto)
        const c = await jfetch<Chequeo>("/api/impuestos/retenciones/chequear", { method: "POST", json: { customerId: x.customerId, impuesto: x.impuesto, numero: x.numero, monto: montoNum(x.monto), fecha: x.fecha } });
        if (c.bloqueado) throw new Error(`El certificado ${x.numero} ya está cargado para ese cliente`);
        let paymentId = x.vincularA;
        if (!paymentId) {
          // Igual que el botón "+ Retención" de la CC
          const p = await jfetch<{ id: number }>("/api/payments", { method: "POST", json: { customerId: x.customerId, date: x.fecha, amount: String(montoNum(x.monto)), method: "RETENCION", notes: c.notes, orderIds: [] } });
          paymentId = p.id;
        }
        await jfetch("/api/impuestos/retenciones/vincular", { method: "POST", json: { archivoId: x.archivoId, paymentId } });
        hechos.push(x.customerId!);
      }
      toast({ title: `${hechos.length} retención${hechos.length === 1 ? "" : "es"} guardada${hechos.length === 1 ? "" : "s"}` });
      onClose();
    } catch (e: any) { toast({ title: "No se pudo guardar", description: `${e.message}${hechos.length ? ` (se guardaron ${hechos.length})` : ""}`, variant: "destructive" }); }
    finally { invalidar(qc, hechos); setGuardando(false); }
  }

  const n = files?.length ?? 0;
  return (
    <Dialog open={!!files} onOpenChange={(v) => !v && !guardando && onClose()}>
      <DialogContent className="max-w-[820px] max-h-[92vh] overflow-y-auto p-6" style={{ background: "#f4f4f1" }}>
        <style>{IMX_CSS}</style>
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Confirmar {items ? items.length : n} certificado{(items ? items.length : n) === 1 ? "" : "s"}</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Revisá lo que leímos. Al guardar, cada retención baja la cuenta corriente del cliente (igual que "+ Retención") y queda con su PDF.</p></DialogDescription>
          </div>
          {error && <div className="imd-warn">{error}</div>}
          {!items && !error && (
            <div className="imd-list">
              {Array.from({ length: n }).map((_, i) => <div key={i} className="imd-row"><Skeleton className="h-[46px] w-[38px] rounded-md" /><Skeleton className="h-[40px] flex-1 rounded-lg" /></div>)}
              <div className="imd-row"><div className="imd-msg">Leyendo {n} archivo{n === 1 ? "" : "s"}…</div></div>
            </div>
          )}
          {items && (
            <div className="imd-list">
              {items.map((it, i) => {
                const falta = faltante(it);
                const cli = clis.find((c) => c.id === it.customerId);
                const opciones = it.clientes && it.clientes.length > 1 ? it.clientes : null;
                return (
                  <div key={i} style={{ borderTop: i ? "1px solid #f0f0ec" : 0 }}>
                    <div className="imd-row" style={{ borderTop: 0 }}>
                      <span className="imd-doc" aria-hidden="true"><FileText className="h-4 w-4" /></span>
                      <div className="imd-c1">
                        {it.error || it.duplicado ? <><div className="n">{it.nombre}</div><div className="s">{it.error}</div></> : (
                          <>
                            <label style={{ display: "block" }}><span className="sr-only">Cliente</span>
                              <select className={`imd-sel${it.customerId ? "" : " need"}`} style={{ minWidth: 0, width: "100%", maxWidth: 260 }} value={it.customerId ?? ""} onChange={(e) => set(i, { customerId: e.target.value ? Number(e.target.value) : null })}>
                                <option value="">Elegir cliente…</option>
                                {opciones && <optgroup label="Con este CUIT">{opciones.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}</optgroup>}
                                <optgroup label="Todos">{clis.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>
                              </select>
                            </label>
                            <div className="s">Leímos: {it.datos?.nombreAgente || "—"}{it.datos?.cuitAgente ? ` · CUIT ${fmtCuit(it.datos.cuitAgente)}` : ""}{opciones ? ` · ${opciones.length} clientes con este CUIT` : !it.clientes?.length && it.datos?.cuitAgente ? " · ningún cliente con este CUIT" : ""}</div>
                          </>
                        )}
                      </div>
                      <div className="imd-c2">
                        <div className="t">{it.impuesto ? <Pill imp={it.impuesto} /> : "Impuesto ?"} {it.numero ? `Cert. ${it.numero}` : ""}{it.fecha ? ` · ${ddmm(it.fecha)}` : ""}</div>
                        <div className="s" title={it.nombre}>{it.nombre}</div>
                      </div>
                      <div className="imd-c3"><div className="t">{montoNum(it.monto) > 0 ? fmtPesos(montoNum(it.monto)) : "—"}</div></div>
                      <div style={{ flex: "0 0 auto", display: "flex" }}>
                        {it.error || it.duplicado ? <span className="imd-badge err">{it.duplicado ? "Ya está cargado" : "No se puede cargar"}</span>
                          : falta ? <span className={`imd-badge ${it.chequeo?.bloqueado ? "err" : "warn"}`}>{falta}</span>
                          : it.vincularA ? <span className="imd-badge">Se vincula a la retención que ya está</span>
                          : <span className="imd-badge gray">Nueva · baja la CC{cli ? ` de ${cli.name}` : ""}</span>}
                      </div>
                    </div>
                    {!it.error && !it.duplicado && (
                      <div className="imd-sub">
                        {it.chequeo?.bloqueado && <div className="imd-msg err">Ya hay una retención con ese certificado para este cliente ({ddmm(it.chequeo.bloqueado.fecha)}, {fmtPesos(it.chequeo.bloqueado.monto)}, "{it.chequeo.bloqueado.notes}"): no se carga.</div>}
                        {!it.chequeo?.bloqueado && (it.chequeo?.parecidas ?? []).length > 0 && (
                          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                            <div className="imd-msg">Ya hay en la CC una retención de {IMP_INFO[it.impuesto]?.nombre} por el mismo monto en esos días. ¿Es esta?</div>
                            {it.chequeo!.parecidas.map((p) => (
                              <label key={p.paymentId} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
                                <input type="radio" name={`v${i}`} checked={it.vincularA === p.paymentId} disabled={p.tienePdf} onChange={() => set(i, { vincularA: p.paymentId })} />
                                Es esta: {ddmm(p.fecha)} · {fmtPesos(p.monto)} · "{p.notes}"{p.tienePdf ? " (ya tiene PDF)" : " → vincular PDF"}
                              </label>
                            ))}
                            <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
                              <input type="radio" name={`v${i}`} checked={!it.vincularA} onChange={() => set(i, { vincularA: null })} /> No, es otra: crear una retención nueva
                            </label>
                          </div>
                        )}
                        {it.errorLectura && <div className="imd-msg">{it.errorLectura}</div>}
                        {(it.avisos ?? []).map((a, k) => <div key={k} className="imd-msg">{a}</div>)}
                        <div><button type="button" className="imd-mini" onClick={() => set(i, { corregir: !it.corregir })}>{it.corregir ? "Listo, ocultar datos" : "Corregir datos leídos"}</button></div>
                        {it.corregir && (
                          <div className="imd-fix">
                            <label>Impuesto<select value={it.impuesto} onChange={(e) => set(i, { impuesto: e.target.value as Imp })}>
                              <option value="">Elegir…</option>{IMPS.map((x) => <option key={x} value={x}>{IMP_INFO[x].nombre}</option>)}
                            </select></label>
                            <label>Certificado<input value={it.numero} onChange={(e) => set(i, { numero: e.target.value })} /></label>
                            <label>Fecha<input type="date" value={it.fecha} onChange={(e) => set(i, { fecha: e.target.value })} /></label>
                            <label>Monto retenido<input inputMode="decimal" value={it.monto} onChange={(e) => set(i, { monto: e.target.value })} /></label>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <div className="imd-foot">
            <span className="n">{items ? `${validos.length} de ${items.length} list${validos.length === 1 ? "a" : "as"} para guardar` : ""}</span>
            <div style={{ display: "flex", gap: 10 }}>
              <button type="button" className="imd-btn" disabled={guardando} onClick={onClose}>Cancelar</button>
              <button type="button" className="imd-btn pri" disabled={guardando || !validos.length} onClick={guardar}>
                {guardando ? "Guardando…" : `Guardar ${validos.length} retención${validos.length === 1 ? "" : "es"}`}
              </button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
