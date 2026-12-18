// "Confirmar N facturas" (Bloque B.3): sube los archivos, Claude los lee y acá se revisan antes de guardar.
// Si el emisor no se conoce, se elige (y queda como regla). Las de mercadería se aplican a lo más viejo
// primero, salvo que se elijan las órdenes de compra.
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { fmtPesos } from "@/lib/format";
import { FileText } from "lucide-react";
import { IMX_CSS } from "./estilos";
import { ddmm, fmtCuit, jfetch, montoNum, nombreComp, NOMBRE_TIPO, TIPOS_NC } from "./comun";
import { ElegirCompras, invalidarImpuestos } from "./proveedor-dialogs";

type Cat = "MERCADERIA" | "COMBUSTIBLE" | "OTRA" | "EXCLUIDA";
type Datos = {
  cuitEmisor: string | null; nombreEmisor: string; tipoCodigo: number | null; puntoVenta: number | null; numero: number | null; fecha: string | null; cae: string | null;
  neto105: number; iva105: number; neto21: number; iva21: number; netoOtros: number; ivaOtros: number; noGravado: number; exento: number; otrosTributos: number; total: number | null;
};
type Leido = {
  nombre: string; archivoId?: number; error?: string; duplicado?: boolean; errorLectura?: string; datos?: Datos | null;
  sugerencia?: { categoria: Cat | null; supplierId: number | null; concepto: string | null; motivo: "regla" | "cuit" | "combustible" | null };
  existente?: { id: number; total: number; totalIva: number; enArca: boolean; archivos: number } | null; avisos?: string[];
};
type Item = Leido & {
  d: Datos; categoria: Cat | null; supplierId: number | null; concepto: string; guardarRegla: boolean;
  modo: "fifo" | "elegir"; elegidas: number[]; corregir: boolean;
};
const VACIO: Datos = { cuitEmisor: null, nombreEmisor: "", tipoCodigo: 1, puntoVenta: null, numero: null, fecha: null, cae: null, neto105: 0, iva105: 0, neto21: 0, iva21: 0, netoOtros: 0, ivaOtros: 0, noGravado: 0, exento: 0, otrosTributos: 0, total: null };
const CAT_TXT: Record<Cat, string> = { MERCADERIA: "Mercadería", COMBUSTIBLE: "Combustible", OTRA: "Otra", EXCLUIDA: "No va (excluida)" };
const ivaDe = (d: Datos) => d.iva105 + d.iva21 + d.ivaOtros;

function listo(it: Item): string | null {
  if (it.error || it.duplicado || !it.archivoId) return it.error ?? "No se puede cargar";
  const d = it.d;
  if (String(d.cuitEmisor ?? "").replace(/\D/g, "").length !== 11) return "Falta el CUIT del emisor";
  if (!d.tipoCodigo || d.puntoVenta == null || !d.numero || !d.fecha || !/^\d{4}-\d{2}-\d{2}$/.test(d.fecha) || !(d.total && d.total > 0)) return "Faltan datos del comprobante";
  if (!it.categoria) return "Elegí qué es";
  if (it.categoria === "MERCADERIA" && !it.supplierId) return "Elegí el proveedor";
  if (it.categoria === "OTRA" && !it.concepto.trim()) return "Escribí el concepto";
  return null;
}

/** Guarda lo tipeado como texto: si se convierte a número en cada tecla, la coma se pierde ("1210,5" quedaba 12105). */
function CampoMonto({ valor, onCambio }: { valor: number | null; onCambio: (n: number | null) => void }) {
  const [texto, setTexto] = useState(valor == null ? "" : String(valor).replace(".", ","));
  return <input inputMode="decimal" value={texto} onChange={(e) => {
    const t = e.target.value.replace(/[^\d.,]/g, ""); setTexto(t);
    const n = montoNum(t); onCambio(t === "" || Number.isNaN(n) ? null : n);
  }} />;
}

export function ConfirmarDialog({ files, presetSupplierId, onClose }: { files: File[] | null; presetSupplierId?: number | null; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);
  const { data: suppliers } = useQuery<any[]>({ queryKey: ["/api/suppliers"], enabled: !!files });
  const provs = useMemo(() => (suppliers ?? []).filter((s) => s.active !== false).sort((a, b) => a.name.localeCompare(b.name)), [suppliers]);
  const nombreProv = (id: number | null) => provs.find((s) => s.id === id)?.name;

  useEffect(() => {
    if (!files?.length) { setItems(null); setError(null); return; }
    let vivo = true;
    (async () => {
      try {
        const fd = new FormData(); files.forEach((f) => fd.append("files", f));
        const r = await fetch("/api/impuestos/facturas/leer", { method: "POST", body: fd, credentials: "include" });
        const j = await r.json().catch(() => null);
        if (!r.ok) throw new Error(j?.error || "No se pudieron leer los archivos");
        if (!vivo) return;
        setItems((j as Leido[]).map((x) => {
          const s = x.sugerencia;
          const conocido = !!s?.motivo && s.motivo !== "combustible";
          const cat: Cat | null = s?.categoria ?? (presetSupplierId ? "MERCADERIA" : null);
          return {
            ...x, d: { ...VACIO, ...(x.datos ?? {}) },
            categoria: cat, supplierId: s?.supplierId ?? (cat === "MERCADERIA" ? presetSupplierId ?? null : null), concepto: s?.concepto ?? "",
            guardarRegla: !conocido, modo: "fifo", elegidas: [], corregir: !x.datos && !x.error,
          };
        }));
      } catch (e: any) { if (vivo) setError(e.message); }
    })();
    return () => { vivo = false; };
  }, [files, presetSupplierId]);

  const set = (i: number, p: Partial<Item>) => setItems((xs) => xs!.map((x, k) => (k === i ? { ...x, ...p } : x)));
  const setD = (i: number, p: Partial<Datos>) => setItems((xs) => xs!.map((x, k) => (k === i ? { ...x, d: { ...x.d, ...p } } : x)));
  const validos = (items ?? []).filter((x) => !listo(x));
  const descartados = (items ?? []).filter((x) => x.error || x.duplicado).length;

  async function guardar() {
    if (!validos.length) return;
    setGuardando(true);
    try {
      const body = validos.map((x) => ({
        archivoId: x.archivoId!, cuit: String(x.d.cuitEmisor), nombre: x.d.nombreEmisor || "",
        tipo: x.d.tipoCodigo!, puntoVenta: x.d.puntoVenta!, numero: x.d.numero!, fecha: x.d.fecha!, cae: x.d.cae,
        neto105: x.d.neto105, iva105: x.d.iva105, neto21: x.d.neto21, iva21: x.d.iva21, netoOtros: x.d.netoOtros, ivaOtros: x.d.ivaOtros,
        noGravado: x.d.noGravado, exento: x.d.exento, otrosTributos: x.d.otrosTributos, total: x.d.total!,
        categoria: x.categoria!, supplierId: x.categoria === "MERCADERIA" ? x.supplierId : null, concepto: x.categoria === "OTRA" ? x.concepto.trim() : null,
        guardarRegla: x.guardarRegla, purchaseIds: x.categoria === "MERCADERIA" && x.modo === "elegir" && x.elegidas.length ? x.elegidas : null,
      }));
      const r = await jfetch<{ resultados: any[] }>("/api/impuestos/facturas/confirmar", { method: "POST", json: { items: body } });
      invalidarImpuestos(qc);
      const adj = r.resultados.filter((x) => x.accion === "adjuntar").length;
      toast({ title: `${r.resultados.length} factura${r.resultados.length === 1 ? "" : "s"} guardada${r.resultados.length === 1 ? "" : "s"}`, description: adj ? `${adj} ya estaba${adj === 1 ? "" : "n"} en ARCA: se agregó el archivo` : undefined });
      onClose();
    } catch (e: any) { toast({ title: "No se pudo guardar", description: e.message, variant: "destructive" }); }
    finally { setGuardando(false); }
  }

  const n = files?.length ?? 0;
  return (
    <Dialog open={!!files} onOpenChange={(v) => !v && !guardando && onClose()}>
      <DialogContent className="max-w-[860px] max-h-[92vh] overflow-y-auto p-6" style={{ background: "#f4f4f1" }}>
        <style>{IMX_CSS}</style>
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Confirmar {items ? items.length : n} factura{(items ? items.length : n) === 1 ? "" : "s"}</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Revisá lo que leímos. Si no reconocimos el proveedor, elegilo. Las de mercadería se aplican a lo más viejo primero, salvo que elijas las órdenes de compra.</p></DialogDescription>
          </div>
          {error && <div className="imd-warn">{error}</div>}
          {!items && !error && (
            <div className="imd-list">
              {Array.from({ length: n }).map((_, i) => <div key={i} className="imd-row"><Skeleton className="h-[46px] w-[38px] rounded-md" /><Skeleton className="h-[40px] flex-1 rounded-lg" /></div>)}
              <div className="imd-row"><div className="imd-msg">Leyendo {n} archivo{n === 1 ? "" : "s"}… puede tardar unos segundos por factura.</div></div>
            </div>
          )}
          {items && (
            <div className="imd-list">
              {items.map((it, i) => {
                const falta = listo(it);
                const nc = TIPOS_NC.has(it.d.tipoCodigo ?? 0);
                const conocido = !!it.sugerencia?.motivo && it.sugerencia.motivo !== "combustible";
                const titulo = it.categoria === "MERCADERIA" && it.supplierId ? nombreProv(it.supplierId) ?? it.d.nombreEmisor : it.d.nombreEmisor || it.nombre;
                const badge = it.error || it.duplicado ? <span className="imd-badge err">{it.duplicado ? "Ya está cargada" : "No se puede cargar"}</span>
                  : it.existente ? <span className="imd-badge">{it.existente.enArca ? "Ya está en ARCA · se agrega el PDF" : "Ya estaba cargada · se agrega el archivo"}</span>
                  : falta ? <span className="imd-badge warn">{falta}</span>
                  : <span className="imd-badge gray">Nueva · todavía no está en ARCA</span>;
                return (
                  <div key={i} style={{ borderTop: i ? "1px solid #f0f0ec" : 0 }}>
                    <div className="imd-row" style={{ borderTop: 0 }}>
                      <span className="imd-doc" aria-hidden="true"><FileText className="h-4 w-4" /></span>
                      <div className="imd-c1">
                        <div className="n">{titulo}</div>
                        <div className="s">
                          {it.error || it.duplicado ? it.error
                            : conocido && it.categoria ? `${CAT_TXT[it.categoria]}${it.categoria === "OTRA" && it.concepto ? ` · ${it.concepto}` : ""} · reconocido`
                            : `Leímos: ${it.d.nombreEmisor || "—"}${it.d.cuitEmisor ? ` · CUIT ${fmtCuit(it.d.cuitEmisor)}` : ""}`}
                        </div>
                      </div>
                      <div className="imd-c2">
                        <div className="t">{it.d.tipoCodigo && it.d.numero ? nombreComp(it.d.tipoCodigo, it.d.puntoVenta ?? 0, it.d.numero) : "Comprobante sin número"}{it.d.fecha ? ` · ${ddmm(it.d.fecha)}` : ""}</div>
                        <div className="s" title={it.nombre}>{it.nombre}</div>
                      </div>
                      <div className="imd-c3"><div className="t">{it.d.total != null ? fmtPesos(it.d.total) : "—"}</div><div className="s">IVA {fmtPesos(ivaDe(it.d))}</div></div>
                      <div style={{ flex: "0 0 auto", display: "flex" }}>{badge}</div>
                    </div>
                    {!it.error && !it.duplicado && (
                      <div className="imd-sub">
                        {/* Qué es (si no lo conocemos) */}
                        {!conocido && (
                          <>
                            <div className="imd-subh">
                              <span className="q">¿Qué es?</span>
                              {(["MERCADERIA", "COMBUSTIBLE", "OTRA", "EXCLUIDA"] as Cat[]).map((c) => (
                                <button key={c} type="button" className="imd-pill" aria-pressed={it.categoria === c} onClick={() => set(i, { categoria: c })}>{CAT_TXT[c]}</button>
                              ))}
                            </div>
                            {it.categoria === "MERCADERIA" && (
                              <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                                <span className="imd-or">Proveedor</span>
                                <select className={`imd-sel${it.supplierId ? "" : " need"}`} value={it.supplierId ?? ""} onChange={(e) => set(i, { supplierId: e.target.value ? Number(e.target.value) : null, modo: "fifo", elegidas: [] })}>
                                  <option value="">Elegir proveedor…</option>
                                  {provs.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                                </select>
                              </label>
                            )}
                            {it.categoria === "OTRA" && <input className="imd-txt" placeholder="Concepto (ej. Peajes, Alquiler)" value={it.concepto} onChange={(e) => set(i, { concepto: e.target.value })} />}
                            {it.categoria && <div className="imd-msg" style={{ color: "#666b60" }}>Queda guardado para este CUIT: las próximas facturas suyas se reconocen solas.</div>}
                          </>
                        )}
                        {/* A qué compras corresponde */}
                        {it.categoria === "MERCADERIA" && it.supplierId && !nc && (
                          <>
                            <div className="imd-subh">
                              <span className="q">¿A qué compras corresponde?</span>
                              <button type="button" className="imd-pill" aria-pressed={it.modo === "fifo"} onClick={() => set(i, { modo: "fifo", elegidas: [] })}>Lo más viejo primero</button>
                              <button type="button" className="imd-pill" aria-pressed={it.modo === "elegir"} onClick={() => set(i, { modo: "elegir" })}>Elegir órdenes de compra</button>
                            </div>
                            {it.modo === "elegir" && (
                              <ElegirCompras supplierId={it.supplierId} excluirComprobanteId={it.existente?.id ?? null} total={it.d.total ?? 0} elegidas={it.elegidas} onChange={(ids) => set(i, { elegidas: ids })} />
                            )}
                          </>
                        )}
                        {nc && it.categoria === "MERCADERIA" && <div className="imd-msg" style={{ color: "#666b60" }}>Nota de crédito: resta de lo facturado por este proveedor.</div>}
                        {/* Avisos y corrección */}
                        {it.errorLectura && <div className="imd-msg">{it.errorLectura}</div>}
                        {(it.avisos ?? []).map((a, k) => <div key={k} className="imd-msg">{a}</div>)}
                        <div><button type="button" className="imd-mini" onClick={() => set(i, { corregir: !it.corregir })}>{it.corregir ? "Listo, ocultar datos" : "Corregir datos leídos"}</button></div>
                        {it.corregir && (
                          <div className="imd-fix">
                            <label>CUIT emisor<input value={it.d.cuitEmisor ?? ""} onChange={(e) => setD(i, { cuitEmisor: e.target.value.replace(/\D/g, "").slice(0, 11) })} /></label>
                            <label style={{ gridColumn: "span 2" }}>Razón social<input value={it.d.nombreEmisor} onChange={(e) => setD(i, { nombreEmisor: e.target.value })} /></label>
                            <label>Tipo<select value={it.d.tipoCodigo ?? ""} onChange={(e) => setD(i, { tipoCodigo: e.target.value ? Number(e.target.value) : null })}>
                              {Object.entries(NOMBRE_TIPO).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                            </select></label>
                            <label>Punto de venta<input inputMode="numeric" value={it.d.puntoVenta ?? ""} onChange={(e) => setD(i, { puntoVenta: e.target.value === "" ? null : Number(e.target.value.replace(/\D/g, "")) })} /></label>
                            <label>Número<input inputMode="numeric" value={it.d.numero ?? ""} onChange={(e) => setD(i, { numero: e.target.value === "" ? null : Number(e.target.value.replace(/\D/g, "")) })} /></label>
                            <label>Fecha<input type="date" value={it.d.fecha ?? ""} onChange={(e) => setD(i, { fecha: e.target.value || null })} /></label>
                            {([["neto105", "Neto 10,5%"], ["iva105", "IVA 10,5%"], ["neto21", "Neto 21%"], ["iva21", "IVA 21%"], ["netoOtros", "Neto otras alíc."], ["ivaOtros", "IVA otras alíc."], ["noGravado", "No gravado"], ["exento", "Exento"], ["otrosTributos", "Percepciones y otros"], ["total", "Total"]] as [keyof Datos, string][]).map(([k, l]) => (
                              <label key={k}>{l}<CampoMonto valor={it.d[k] as number | null} onCambio={(n) => setD(i, { [k]: n ?? (k === "total" ? null : 0) } as any)} /></label>
                            ))}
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
            <span className="n">{items ? `${validos.length} de ${items.length} lista${items.length === 1 ? "" : "s"} para guardar${descartados ? ` · ${descartados} no se carga${descartados === 1 ? "" : "n"}` : ""}` : ""}</span>
            <div style={{ display: "flex", gap: 10 }}>
              <button type="button" className="imd-btn" disabled={guardando} onClick={onClose}>Cancelar</button>
              <button type="button" className="imd-btn pri" disabled={guardando || !validos.length} onClick={guardar}>
                {guardando ? "Guardando…" : `Guardar ${validos.length} factura${validos.length === 1 ? "" : "s"}`}
              </button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
