// Diálogos del Bloque B sobre un proveedor: elegir órdenes de compra, facturas e imputación
// (Quitar imputación / Re-imputar), saldo inicial y ajustes, y "Cargar saldos iniciales" de todos juntos.
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { fmtPesos } from "@/lib/format";
import { FileText } from "lucide-react";
import { IMX_CSS } from "./estilos";
import { ddmm, hoyISO, jfetch, nombreComp, type CompraEstado, type FilaProveedor } from "./comun";

export function invalidarImpuestos(qc: ReturnType<typeof useQueryClient>) {
  for (const k of ["/api/impuestos/proveedores", "/api/impuestos/resumen", "/api/impuestos/comprobantes", "/api/impuestos/proveedor"]) qc.invalidateQueries({ queryKey: [k] });
}

/** Tabla de órdenes de compra con lo que les falta facturar + checkboxes ("Elegir órdenes de compra"). */
export function ElegirCompras({ supplierId, excluirComprobanteId, total, elegidas, onChange, mesActual }: {
  supplierId: number; excluirComprobanteId?: number | null; total: number; elegidas: number[]; onChange: (ids: number[]) => void; mesActual?: string;
}) {
  const { data, isLoading, isError } = useQuery<{ compras: CompraEstado[] }>({
    queryKey: ["/api/impuestos/proveedor", supplierId, "compras", excluirComprobanteId ?? 0],
    queryFn: () => jfetch(`/api/impuestos/proveedores/${supplierId}/compras${excluirComprobanteId ? `?excluir=${excluirComprobanteId}` : ""}`),
  });
  const filas = (data?.compras ?? []).filter((c) => c.sinFacturar > 0.5 || elegidas.includes(c.id));
  const suma = filas.filter((c) => elegidas.includes(c.id)).reduce((s, c) => s + c.sinFacturar, 0);
  const dif = Math.round(suma - total);
  const mesHoy = mesActual ?? hoyISO().slice(0, 7);
  const MES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
  if (isLoading) return <Skeleton className="h-[120px] w-full rounded-lg" />;
  if (isError) return <div className="imd-msg err">No se pudieron cargar las compras.</div>;
  if (!filas.length) return <div className="imd-msg">No hay compras sin facturar de este proveedor desde el 01/12/2026: se aplica a lo más viejo primero.</div>;
  return (
    <>
      <div style={{ overflowX: "auto" }}>
        <table className="imd-oc">
          <thead><tr><th style={{ width: 30 }}><span className="sr-only">Elegir</span></th><th>Orden de compra</th><th>Fecha</th><th className="r">Total</th><th className="r">Sin facturar</th></tr></thead>
          <tbody>
            {filas.map((c) => {
              const on = elegidas.includes(c.id);
              return (
                <tr key={c.id}>
                  <td><input type="checkbox" checked={on} aria-label={c.folio} onChange={() => onChange(on ? elegidas.filter((x) => x !== c.id) : [...elegidas, c.id])} /></td>
                  <th scope="row">{c.folio}{c.fecha.slice(0, 7) < mesHoy ? <span style={{ fontWeight: 400, color: "#666b60" }}> · {MES[Number(c.fecha.slice(5, 7)) - 1]}</span> : null}</th>
                  <td className="g">{ddmm(c.fecha)}</td>
                  <td className="r">{fmtPesos(c.total)}</td>
                  <td className="r" style={{ fontWeight: on ? 600 : 400 }}>{fmtPesos(c.sinFacturar)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {elegidas.length > 0 && (
        <div className={`imd-eleg${dif === 0 ? "" : " warn"}`}>
          Elegidas: {fmtPesos(suma)} · {Math.abs(dif) <= 1 ? "coincide con la factura" : dif < 0 ? `faltan ${fmtPesos(-dif)}: lo que sobra de la factura va a lo más viejo` : `la factura cubre ${fmtPesos(total)}; quedan ${fmtPesos(dif)} sin facturar`}
        </div>
      )}
    </>
  );
}

type FacturaProv = {
  id: number; fecha: string; tipo: number; puntoVenta: number; numero: number; total: number; totalIva: number; origen: string; enArca: boolean; tienePdf: boolean;
  modo: "elegida" | "fifo" | "nc"; compras: { purchaseId: number; folio: string; fecha: string; monto: number }[];
};

/** Facturas del proveedor con su imputación: "Quitar imputación" y "Re-imputar" (como en la CC). */
export function FacturasProveedorDialog({ fila, onClose }: { fila: { supplierId: number; nombre: string } | null; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const sid = fila?.supplierId ?? 0;
  const { data, isLoading } = useQuery<{ facturas: FacturaProv[]; compras: CompraEstado[]; facturadoDeMas: number }>({
    queryKey: ["/api/impuestos/proveedor", sid, "facturas"], queryFn: () => jfetch(`/api/impuestos/proveedores/${sid}/facturas`), enabled: !!fila,
  });
  const [reimp, setReimp] = useState<{ id: number; total: number; elegidas: number[] } | null>(null);
  const [ocupado, setOcupado] = useState(false);
  useEffect(() => { if (!fila) setReimp(null); }, [fila]);
  const pendientes = (data?.compras ?? []).filter((c) => c.sinFacturar > 0.5);

  async function quitar(id: number) {
    setOcupado(true);
    try { await jfetch(`/api/impuestos/comprobantes/${id}/imputacion`, { method: "DELETE" }); invalidarImpuestos(qc); toast({ title: "Imputación quitada", description: "La factura vuelve a aplicarse a lo más viejo primero." }); }
    catch (e: any) { toast({ title: "No se pudo quitar", description: e.message, variant: "destructive" }); }
    finally { setOcupado(false); }
  }
  async function guardarReimp() {
    if (!reimp) return;
    setOcupado(true);
    try {
      await jfetch(`/api/impuestos/comprobantes/${reimp.id}/imputar`, { method: "POST", json: { purchaseIds: reimp.elegidas.length ? reimp.elegidas : null } });
      invalidarImpuestos(qc); setReimp(null); toast({ title: "Factura re-imputada" });
    } catch (e: any) { toast({ title: "No se pudo re-imputar", description: e.message, variant: "destructive" }); }
    finally { setOcupado(false); }
  }

  return (
    <Dialog open={!!fila} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-[760px] max-h-[90vh] overflow-y-auto p-6" style={{ background: "#f4f4f1" }}>
        <style>{IMX_CSS}</style>
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Facturas de {fila?.nombre}</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Desde el 01/12/2026. Cada factura se aplica a lo más viejo primero, salvo que elijas sus órdenes de compra. No cambia la cuenta corriente del proveedor.</p></DialogDescription>
          </div>
          {isLoading || !data ? <Skeleton className="h-[160px] w-full rounded-2xl" /> : (
            <div className="imd-list">
              {data.facturas.length === 0 && <div className="imd-row"><div className="imd-msg">Todavía no hay facturas de este proveedor desde el corte.</div></div>}
              {data.facturas.map((f) => (
                <div key={f.id}>
                  <div className="imd-row">
                    <span className="imd-doc" aria-hidden="true"><FileText className="h-4 w-4" /></span>
                    <div className="imd-c2">
                      <div className="t">{nombreComp(f.tipo, f.puntoVenta, f.numero)} · {ddmm(f.fecha)}</div>
                      <div className="s" style={{ whiteSpace: "normal" }}>
                        {f.modo === "nc" ? "Nota de crédito: resta de lo facturado" : f.modo === "fifo" ? "Lo más viejo primero" : `Elegidas: ${f.compras.map((c) => `${c.folio} (${fmtPesos(c.monto)})`).join(", ")}`}
                        {f.enArca ? "" : " · todavía no está en ARCA"}
                      </div>
                    </div>
                    <div className="imd-c3"><div className="t">{fmtPesos(f.total)}</div><div className="s">IVA {fmtPesos(f.totalIva)}</div></div>
                    {f.modo !== "nc" && (
                      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                        {f.modo === "elegida" && <button type="button" className="imd-mini red" disabled={ocupado} onClick={() => quitar(f.id)}>Quitar imputación</button>}
                        <button type="button" className="imd-mini" disabled={ocupado} onClick={() => setReimp(reimp?.id === f.id ? null : { id: f.id, total: f.total, elegidas: f.compras.map((c) => c.purchaseId) })}>
                          {reimp?.id === f.id ? "Cerrar" : "Re-imputar"}
                        </button>
                      </div>
                    )}
                  </div>
                  {reimp?.id === f.id && (
                    <div className="imd-sub">
                      <div className="imd-subh"><span className="q">¿A qué compras corresponde?</span></div>
                      <ElegirCompras supplierId={sid} excluirComprobanteId={f.id} total={f.total} elegidas={reimp.elegidas} onChange={(ids) => setReimp({ ...reimp, elegidas: ids })} />
                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "4px 0 6px" }}>
                        <button type="button" className="imd-btn" disabled={ocupado} onClick={() => setReimp({ ...reimp, elegidas: [] })}>Lo más viejo primero</button>
                        <button type="button" className="imd-btn pri" disabled={ocupado} onClick={guardarReimp}>Guardar</button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
          {data && (
            <div className="imd-sec">
              <h2>Compras sin facturar</h2>
              <p>{pendientes.length ? `${pendientes.length} orden${pendientes.length === 1 ? "" : "es"} de compra desde el 01/12` : "Todo lo comprado desde el 01/12 está facturado."}{data.facturadoDeMas > 0.5 ? ` · facturado de más ${fmtPesos(data.facturadoDeMas)}` : ""}</p>
              {pendientes.length > 0 && (
                <div style={{ overflowX: "auto", paddingBottom: 10 }}>
                  <table className="imd-oc">
                    <thead><tr><th>Orden de compra</th><th>Fecha</th><th className="r">Total</th><th className="r">Facturado</th><th className="r">Sin facturar</th></tr></thead>
                    <tbody>{pendientes.map((c) => <tr key={c.id}><th scope="row">{c.folio}</th><td className="g">{ddmm(c.fecha)}</td><td className="r">{fmtPesos(c.total)}</td><td className="r">{fmtPesos(c.facturado)}</td><td className="r" style={{ fontWeight: 600, color: "#b0553f" }}>{fmtPesos(c.sinFacturar)}</td></tr>)}</tbody>
                  </table>
                </div>
              )}
            </div>
          )}
          <div className="imd-foot"><span className="n" /><button type="button" className="imd-btn" onClick={onClose}>Cerrar</button></div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Saldo inicial al 30/11 y ajustes posteriores de un proveedor (nota obligatoria). */
export function AjustesDialog({ fila, onClose }: { fila: { supplierId: number; nombre: string } | null; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const sid = fila?.supplierId ?? 0;
  const { data, isLoading } = useQuery<{ id: number; fecha: string; monto: number; nota: string }[]>({
    queryKey: ["/api/impuestos/proveedor", sid, "ajustes"], queryFn: () => jfetch(`/api/impuestos/proveedores/${sid}/ajustes`), enabled: !!fila,
  });
  const [fecha, setFecha] = useState(hoyISO());
  const [monto, setMonto] = useState("");
  const [nota, setNota] = useState("");
  const [ocupado, setOcupado] = useState(false);
  useEffect(() => { if (fila) { setFecha(hoyISO()); setMonto(""); setNota(""); } }, [fila]);
  const montoNum = Number(monto.replace(/\./g, "").replace(",", "."));

  async function agregar() {
    setOcupado(true);
    try {
      await jfetch("/api/impuestos/ajustes", { method: "POST", json: { supplierId: sid, fecha, monto: montoNum, nota } });
      invalidarImpuestos(qc); setMonto(""); setNota(""); toast({ title: "Ajuste guardado" });
    } catch (e: any) { toast({ title: "No se pudo guardar", description: e.message, variant: "destructive" }); }
    finally { setOcupado(false); }
  }
  async function borrar(id: number) {
    setOcupado(true);
    try { await jfetch(`/api/impuestos/ajustes/${id}`, { method: "DELETE" }); invalidarImpuestos(qc); }
    catch (e: any) { toast({ title: "No se pudo borrar", description: e.message, variant: "destructive" }); }
    finally { setOcupado(false); }
  }
  return (
    <Dialog open={!!fila} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-[620px] max-h-[90vh] overflow-y-auto p-6" style={{ background: "#f4f4f1" }}>
        <style>{IMX_CSS}</style>
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Saldo y ajustes · {fila?.nombre}</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Lo que te debían facturar al 30/11 (saldo inicial) y las correcciones posteriores. Suman a meses anteriores; un monto negativo lo baja.</p></DialogDescription>
          </div>
          <div className="imd-sec" style={{ paddingBottom: 12 }}>
            {isLoading ? <Skeleton className="h-[60px] w-full" /> : (data ?? []).length === 0 ? <p>Sin saldo inicial ni ajustes.</p> : (
              <table className="imd-oc">
                <thead><tr><th>Fecha</th><th>Nota</th><th className="r">Monto</th><th /></tr></thead>
                <tbody>{data!.map((a) => (
                  <tr key={a.id}><td className="g">{ddmm(a.fecha)}/{a.fecha.slice(0, 4)}</td><td>{a.nota}</td><td className="r" style={{ fontWeight: 600 }}>{fmtPesos(a.monto)}</td>
                    <td className="r"><button type="button" className="imd-mini red" disabled={ocupado} onClick={() => borrar(a.id)}>Borrar</button></td></tr>
                ))}</tbody>
              </table>
            )}
          </div>
          <div className="imd-sec" style={{ paddingBottom: 14 }}>
            <h2>Agregar ajuste</h2>
            <div className="imd-fix" style={{ marginTop: 8 }}>
              <label>Fecha<input type="date" value={fecha} onChange={(e) => setFecha(e.target.value)} /></label>
              <label>Monto<input inputMode="decimal" value={monto} onChange={(e) => setMonto(e.target.value)} placeholder="-150000 o 250000" /></label>
              <label style={{ gridColumn: "span 2" }}>Nota (obligatoria)<input value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Por qué se ajusta" /></label>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 10 }}>
              <button type="button" className="imd-btn pri" disabled={ocupado || !nota.trim() || !Number.isFinite(montoNum) || montoNum === 0 || !fecha} onClick={agregar}>Agregar</button>
            </div>
          </div>
          <div className="imd-foot"><span className="n" /><button type="button" className="imd-btn" onClick={onClose}>Cerrar</button></div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** "Cargar saldos iniciales": todos los que facturan, con un campo de monto al 30/11. */
export function SaldosInicialesDialog({ open, filas, onClose }: { open: boolean; filas: FilaProveedor[]; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [vals, setVals] = useState<Record<number, string>>({});
  const [ocupado, setOcupado] = useState(false);
  useEffect(() => { if (open) setVals(Object.fromEntries(filas.map((f) => [f.supplierId, f.saldoInicial ? String(Math.round(f.saldoInicial)) : ""]))); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const num = (s: string) => (s.trim() === "" ? 0 : Number(s.replace(/\./g, "").replace(",", ".")));
  const cambios = useMemo(() => filas.filter((f) => Number.isFinite(num(vals[f.supplierId] ?? "")) && Math.round(num(vals[f.supplierId] ?? "")) !== Math.round(f.saldoInicial)), [filas, vals]);
  const invalidos = filas.filter((f) => !Number.isFinite(num(vals[f.supplierId] ?? "")) || num(vals[f.supplierId] ?? "") < 0).length;

  async function guardar() {
    setOcupado(true);
    try {
      const r = await jfetch<{ cambios: any[] }>("/api/impuestos/saldos-iniciales", { method: "POST", json: { saldos: cambios.map((f) => ({ supplierId: f.supplierId, monto: num(vals[f.supplierId] ?? "") })) } });
      invalidarImpuestos(qc); toast({ title: "Saldos iniciales guardados", description: `${r.cambios.length} proveedor${r.cambios.length === 1 ? "" : "es"}` }); onClose();
    } catch (e: any) { toast({ title: "No se pudo guardar", description: e.message, variant: "destructive" }); }
    finally { setOcupado(false); }
  }
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-[560px] max-h-[90vh] overflow-y-auto p-6" style={{ background: "#f4f4f1" }}>
        <style>{IMX_CSS}</style>
        <div className="imd">
          <div>
            <DialogTitle asChild><h1>Cargar saldos iniciales</h1></DialogTitle>
            <DialogDescription asChild><p className="imd-intro">Lo que cada proveedor te debía facturar al 30/11/2026. Se aplica primero, antes que las compras de diciembre. Vacío o 0 = sin saldo.</p></DialogDescription>
          </div>
          <div className="imd-list">
            {filas.length === 0 && <div className="imd-row"><div className="imd-msg">No hay proveedores marcados como "Hace factura".</div></div>}
            {filas.map((f) => (
              <div key={f.supplierId} className="imd-row" style={{ padding: "10px 16px" }}>
                <div className="imd-c1"><div className="n">{f.nombre}</div>{f.saldoInicial ? <div className="s">Ahora: {fmtPesos(f.saldoInicial)}</div> : null}</div>
                <input className="imd-num" inputMode="decimal" aria-label={`Saldo inicial de ${f.nombre}`} placeholder="0" value={vals[f.supplierId] ?? ""} onChange={(e) => setVals((v) => ({ ...v, [f.supplierId]: e.target.value }))} />
              </div>
            ))}
          </div>
          <div className="imd-foot">
            <span className="n">{invalidos ? "Hay montos inválidos" : cambios.length ? `${cambios.length} cambio${cambios.length === 1 ? "" : "s"}` : "Sin cambios"}</span>
            <div style={{ display: "flex", gap: 10 }}>
              <button type="button" className="imd-btn" onClick={onClose}>Cancelar</button>
              <button type="button" className="imd-btn pri" disabled={ocupado || !!invalidos || !cambios.length} onClick={guardar}>Guardar</button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
