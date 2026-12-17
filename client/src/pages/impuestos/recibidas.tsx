// Pestaña "Facturas recibidas" (Bloque B): 4 tarjetas, zona para arrastrar PDFs o sacar foto,
// Proveedores de mercadería (lo que falta que te facturen), No hacen factura, Combustible y Otras.
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { fmtPesos } from "@/lib/format";
import { Camera, Download, FilePlus2, Upload } from "lucide-react";
import { ddmm, jfetch, listaY, MESES, tasaTitulo, type FilaProveedor, type ProveedoresMes } from "./comun";
import { AjustesDialog, FacturasProveedorDialog, SaldosInicialesDialog, invalidarImpuestos } from "./proveedor-dialogs";

type Comp = {
  id: number; fecha: string; tipo: number; puntoVenta: number; numero: number; comprobante: string; cuit: string; emisor: string; proveedor: string | null; concepto: string | null;
  neto: number; neto105: number; neto21: number; netoOtros: number; iva: number; total: number; origen: string; enArca: boolean; aviso: string | null; archivoId: number | null;
};
type Recibidos = { n: number; total: number; iva: number; iva105: number; iva21: number } | undefined;

const vacio = <span className="imx-dash">—</span>;

export function useProveedoresMes(anio: number, mes: number, enabled = true) {
  return useQuery<ProveedoresMes>({
    queryKey: ["/api/impuestos/proveedores", anio, mes],
    queryFn: () => jfetch(`/api/impuestos/proveedores?anio=${anio}&mes=${mes}`),
    enabled,
  });
}

export function RecibidasTab({ anio, mes, recibidos, onArchivos, onFoto }: {
  anio: number; mes: number; recibidos: Recibidos;
  onArchivos: (files: File[], presetSupplierId?: number | null) => void; onFoto: () => void;
}) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const prov = useProveedoresMes(anio, mes);
  const comb = useQuery<Comp[]>({ queryKey: ["/api/impuestos/comprobantes", anio, mes, "combustible"], queryFn: () => jfetch(`/api/impuestos/comprobantes?anio=${anio}&mes=${mes}&seccion=combustible`) });
  const otras = useQuery<Comp[]>({ queryKey: ["/api/impuestos/comprobantes", anio, mes, "otras"], queryFn: () => jfetch(`/api/impuestos/comprobantes?anio=${anio}&mes=${mes}&seccion=otras`) });
  const merc = useQuery<Comp[]>({ queryKey: ["/api/impuestos/comprobantes", anio, mes, "facturas"], queryFn: () => jfetch(`/api/impuestos/comprobantes?anio=${anio}&mes=${mes}&seccion=facturas`) });
  const sto = useQuery<{ ok: boolean; motivo: string }>({ queryKey: ["/api/impuestos/storage"], staleTime: 60_000 });
  const [over, setOver] = useState(false);
  const [verFacturas, setVerFacturas] = useState<FilaProveedor | null>(null);
  const [verAjustes, setVerAjustes] = useState<FilaProveedor | null>(null);
  const [saldos, setSaldos] = useState(false);
  const [cambiando, setCambiando] = useState<number | null>(null);
  const filePick = useRef<HTMLInputElement>(null);
  const preset = useRef<number | null>(null);
  const pdfPick = useRef<HTMLInputElement>(null);
  const pdfPara = useRef<number | null>(null);

  const p = prov.data, t = p?.totales;
  const sum = (xs?: Comp[]) => (xs ?? []).reduce((s, x) => s + x.total, 0);
  const elegir = (sid?: number | null) => { preset.current = sid ?? null; filePick.current?.click(); };
  const ir = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  const pdfMes = (seccion: string) => window.open(`/api/impuestos/pdf-mes?anio=${anio}&mes=${mes}&seccion=${seccion}`, "_blank");

  async function toggle(sid: number, valor: boolean) {
    setCambiando(sid);
    try { await jfetch(`/api/impuestos/proveedores/${sid}/hace-factura`, { method: "PATCH", json: { valor } }); invalidarImpuestos(qc); }
    catch (e: any) { toast({ title: "No se pudo cambiar", description: e.message, variant: "destructive" }); }
    finally { setCambiando(null); }
  }
  async function subirPdf(file?: File | null) {
    const id = pdfPara.current; if (!file || !id) return;
    try {
      const fd = new FormData(); fd.append("file", file);
      const r = await fetch(`/api/impuestos/comprobantes/${id}/archivo`, { method: "POST", body: fd, credentials: "include" });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(j?.error || "No se pudo subir");
      invalidarImpuestos(qc); toast({ title: "PDF agregado" });
    } catch (e: any) { toast({ title: "No se pudo subir el PDF", description: e.message, variant: "destructive" }); }
  }
  const celdaPdf = (c: Comp) => c.archivoId
    ? <a className="imx-pdfok" href={`/api/impuestos/archivos/${c.archivoId}`} target="_blank" rel="noreferrer">Ver PDF</a>
    : <button type="button" className="imx-pdfno" onClick={() => { pdfPara.current = c.id; pdfPick.current?.click(); }}>Subir PDF</button>;
  const alic = (c: Comp) => { const a = [c.neto105 ? "10,5%" : "", c.neto21 ? "21%" : "", c.netoOtros ? "otra" : ""].filter(Boolean); return a.length ? a.join(" y ") : vacio; };
  const sk = (h = 180) => <div className="imx-pad"><Skeleton className="w-full rounded-xl" style={{ height: h }} /></div>;

  return (
    <>
      {/* Tarjetas */}
      <div className="imx-kpis">
        <div className="imx-card imx-kpi">
          <div className="imx-lab">Facturas recibidas</div>
          {recibidos ? <><div className="imx-mid">{fmtPesos(recibidos.total)}</div><div className="imx-note">{recibidos.n} comprobante{recibidos.n === 1 ? "" : "s"}</div></> : <Skeleton className="h-[44px] mt-2" />}
        </div>
        <div className="imx-card imx-kpi">
          <div className="imx-lab">IVA que descontás</div>
          {recibidos ? <><div className="imx-mid imx-green">{fmtPesos(recibidos.iva)}</div><div className="imx-note">10,5% {fmtPesos(recibidos.iva105)} · 21% {fmtPesos(recibidos.iva21)}</div></> : <Skeleton className="h-[44px] mt-2" />}
        </div>
        <div className="imx-card imx-kpi">
          <div className="imx-lab">Falta que te facturen</div>
          {t ? <><div className="imx-mid" style={{ color: "#b0553f" }}>{fmtPesos(t.totalReclamar)}</div><div className="imx-note">{fmtPesos(t.anteriores)} de meses anteriores · suma {fmtPesos(t.ivaSuma)} de IVA</div></>
            : p?.antesDelCorte ? <div className="imx-note" style={{ marginTop: 10 }}>Se sigue desde el 01/12/2026</div> : <Skeleton className="h-[44px] mt-2" />}
        </div>
        <div className="imx-card imx-kpi">
          <div className="imx-lab">Comprado sin factura</div>
          {t ? <><div className="imx-mid" style={{ color: "#565b51" }}>{fmtPesos(t.sinFactura)}</div><div className="imx-note">{t.proveedoresSinFactura} proveedor{t.proveedoresSinFactura === 1 ? "" : "es"} que no factura{t.proveedoresSinFactura === 1 ? "" : "n"}</div></>
            : p?.antesDelCorte ? <div className="imx-note" style={{ marginTop: 10 }}>Se sigue desde el 01/12/2026</div> : <Skeleton className="h-[44px] mt-2" />}
        </div>
      </div>
      <div className="imx-chips">
        <button type="button" className="imx-chipa" onClick={() => ir("imx-proveedores")}>Proveedores · {fmtPesos(sum(merc.data))}</button>
        <button type="button" className="imx-chipa" onClick={() => ir("imx-combustible")}>Combustible · {fmtPesos(sum(comb.data))}</button>
        <button type="button" className="imx-chipa" onClick={() => ir("imx-otras")}>Otras · {fmtPesos(sum(otras.data))}</button>
      </div>

      {/* Zona para arrastrar */}
      <section className="imx-card imx-dropwrap">
        <div className={`imx-drop${over ? " over" : ""}`}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); const fs = Array.from(e.dataTransfer.files ?? []); if (fs.length) onArchivos(fs); }}>
          <span className="imx-dropic" aria-hidden="true"><Upload className="h-5 w-5" /></span>
          <div className="imx-droptx">
            <div className="t">Arrastrá facturas en PDF o sacales una foto</div>
            <div className="s">Reconocemos el proveedor, el número y los importes, y te las mostramos para confirmar. Las fotos se guardan como escaneo, en PDF.</div>
          </div>
          <div className="imx-btns">
            <button type="button" className="imx-btn" onClick={() => elegir(null)}><FilePlus2 className="h-4 w-4" /><span>Elegir archivos</span></button>
            <button type="button" className="imx-btn" onClick={onFoto}><Camera className="h-4 w-4" /><span>Sacar foto</span></button>
          </div>
        </div>
        {sto.data && !sto.data.ok && <div className="imx-info" style={{ margin: "12px 0 0" }}>Los archivos no están disponibles todavía: {sto.data.motivo}.</div>}
      </section>
      <input ref={filePick} type="file" multiple accept="application/pdf,image/jpeg,image/png" hidden
        onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ""; if (fs.length) onArchivos(fs, preset.current); }} />
      <input ref={pdfPick} type="file" accept="application/pdf,image/jpeg,image/png" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; subirPdf(f); }} />

      {/* Proveedores de mercadería */}
      <section id="imx-proveedores" className="imx-card imx-sec">
        <div className="imx-cardhead imx-pad">
          <div>
            <h2 className="imx-h2">Proveedores de mercadería</h2>
            <p className="imx-p">Lo comprado sale de Compras; lo facturado, de ARCA y de las facturas que cargás. Meses anteriores es lo que quedó sin facturar al cerrar cada mes.</p>
          </div>
          <div className="imx-btns">
            <button type="button" className="imx-btn" onClick={() => setSaldos(true)} disabled={!p || p.antesDelCorte}><span>Cargar saldos iniciales</span></button>
            <button type="button" className="imx-btn" onClick={() => pdfMes("facturas")}><Download className="h-4 w-4" /><span>Descargar facturas del mes</span></button>
          </div>
        </div>
        {prov.isError && <div className="imx-empty imx-neg">No se pudo cargar: {(prov.error as Error).message}</div>}
        {!p ? sk(240) : p.antesDelCorte ? <div className="imx-empty">El seguimiento de facturas por proveedor arranca el 01/12/2026. Lo de antes entra como saldo inicial al 30/11.</div> : (
          <>
            {p.facturan.every((f) => !f.saldoInicial) && p.facturan.some((f) => f.facturadoDeMas > 0.5) && (
              <div className="imx-info">
                Faltan los saldos al 30/11. Mientras no estén, lo que te facturan en diciembre por compras de noviembre aparece como facturado "de más" y no como saldo cubierto.
                {" "}<button type="button" className="imx-mini" style={{ marginTop: 0 }} onClick={() => setSaldos(true)}>Cargar saldos iniciales</button>
              </div>
            )}
            <div className="imx-scroll">
              <table className="imx-t auto" style={{ minWidth: 980 }}>
                <thead><tr>
                  <th>Proveedor</th><th className="c">Hace factura</th><th className="r">Comprado en el mes</th><th className="r">Facturado</th>
                  <th className="r">Falta este mes</th><th className="r">Meses anteriores</th><th className="r">IVA que suma</th><th className="r"><span className="sr-only">Acción</span></th>
                </tr></thead>
                <tbody>
                  {p.facturan.length === 0 && <tr><td className="l" colSpan={8} style={{ color: "#666b60" }}>Ningún proveedor marcado como "Hace factura" todavía.</td></tr>}
                  {p.facturan.map((f) => {
                    const pct = f.compradoMes > 0 ? Math.min(100, Math.round((f.facturadoMes / f.compradoMes) * 100)) : f.facturadoMes > 0 ? 100 : 0;
                    return (
                      <tr key={f.supplierId}>
                        <th scope="row">
                          <button type="button" className="imx-namebtn" onClick={() => setVerFacturas(f)} title="Ver facturas e imputación">
                            <div className="imx-tname">{f.nombre}</div>
                            <div className="imx-tsub">{f.facturasMes ? `${f.facturasMes} factura${f.facturasMes === 1 ? "" : "s"} · ${f.facturasMes === 1 ? "" : "última "}${ddmm(f.ultimaFactura)}` : `Sin facturas en ${MESES[mes - 1].toLowerCase()}`}</div>
                          </button>
                        </th>
                        <td className="c"><button type="button" role="switch" aria-checked="true" aria-label={`${f.nombre}: hace factura`} className="imx-switch" disabled={cambiando === f.supplierId} onClick={() => toggle(f.supplierId, false)}><span /></button></td>
                        <td>{f.compradoMes ? fmtPesos(f.compradoMes) : vacio}</td>
                        <td>
                          <div>{f.facturadoMes ? fmtPesos(f.facturadoMes) : vacio}</div>
                          {f.compradoMes > 0 && <div className="imx-minibar" aria-hidden="true"><div style={{ width: `${pct}%` }} /></div>}
                          {f.facturadoDeMas > 0.5 && <div className="imx-tsub" title="Facturado por encima de lo comprado desde el corte">{fmtPesos(f.facturadoDeMas)} de más</div>}
                        </td>
                        <td className={f.faltaMes > 0.5 ? "imx-neg" : ""}>{f.faltaMes > 0.5 ? fmtPesos(f.faltaMes) : vacio}</td>
                        <td>
                          {f.anteriores > 0.5 ? <><div className="imx-neg">{fmtPesos(f.anteriores)}</div><div className="imx-tsub">{listaY(f.anterioresDetalle.map((x) => x.nombre))}</div></> : <div>{vacio}</div>}
                          <button type="button" className="imx-mini" onClick={() => setVerAjustes(f)}>{f.ajustes ? "Saldo y ajustes" : "+ Saldo o ajuste"}</button>
                        </td>
                        <td title={tasaTitulo(f)} style={{ color: "#5f8020", fontWeight: 600, cursor: "help" }}>{f.ivaSuma > 0.5 ? fmtPesos(f.ivaSuma) : vacio}</td>
                        <td><button type="button" className="imx-cargar" onClick={() => elegir(f.supplierId)}>+ Cargar</button></td>
                      </tr>
                    );
                  })}
                </tbody>
                {t && p.facturan.length > 0 && (
                  <tfoot><tr>
                    <th scope="row">Facturan</th><td />
                    <td>{fmtPesos(t.compradoMes)}</td><td>{fmtPesos(t.facturadoMes)}</td>
                    <td style={{ color: "#b0553f" }}>{fmtPesos(t.faltaMes)}</td><td style={{ color: "#b0553f" }}>{fmtPesos(t.anteriores)}</td>
                    <td style={{ color: "#5f8020" }}>{fmtPesos(t.ivaSuma)}</td><td />
                  </tr></tfoot>
                )}
              </table>
            </div>
            <div className="imx-subhead">No hacen factura · {fmtPesos(t?.sinFactura ?? 0)} comprados sin crédito de IVA</div>
            <div className="imx-scroll">
              <table className="imx-t auto" style={{ minWidth: 980 }}>
                <thead><tr>
                  <th>Proveedor</th><th className="c">Hace factura</th><th className="r">Comprado en el mes</th><th className="r">Facturado</th>
                  <th className="r">Falta este mes</th><th className="r">Meses anteriores</th><th className="r">IVA que suma</th><th className="r"><span className="sr-only">Acción</span></th>
                </tr></thead>
                <tbody>
                  {p.noFacturan.length === 0 && <tr><td className="l" colSpan={8} style={{ color: "#666b60" }}>No hay compras este mes a proveedores que no facturan.</td></tr>}
                  {p.noFacturan.map((f) => (
                    <tr key={f.supplierId}>
                      <th scope="row"><div className="imx-tname">{f.nombre}</div><div className="imx-tsub">{f.comprasMes} compra{f.comprasMes === 1 ? "" : "s"} en el mes{f.haceFactura === null ? " · sin definir" : ""}</div></th>
                      <td className="c"><button type="button" role="switch" aria-checked="false" aria-label={`${f.nombre}: hace factura`} className="imx-switch" disabled={cambiando === f.supplierId} onClick={() => toggle(f.supplierId, true)}><span /></button></td>
                      <td>{fmtPesos(f.compradoMes)}</td><td>{vacio}</td><td>{vacio}</td><td>{vacio}</td><td>{vacio}</td><td />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* Combustible */}
      <section id="imx-combustible" className="imx-card imx-sec">
        <div className="imx-cardhead imx-pad">
          <div><h2 className="imx-h2">Combustible</h2><p className="imx-p">Cargalas con foto del ticket o en PDF.</p></div>
          <div className="imx-btns">
            <button type="button" className="imx-btn" onClick={onFoto}><Camera className="h-4 w-4" /><span>Sacar foto</span></button>
            <button type="button" className="imx-btn" onClick={() => pdfMes("combustible")}><Download className="h-4 w-4" /><span>Descargar PDF del mes</span></button>
          </div>
        </div>
        {!comb.data ? sk(120) : (
          <div className="imx-scroll">
            <table className="imx-t auto" style={{ minWidth: 760 }}>
              <thead><tr><th>Fecha</th><th>Estación</th><th>Comprobante</th><th className="r">Neto gravado</th><th className="r">IVA 21%</th><th className="r">Total</th><th className="r">PDF</th></tr></thead>
              <tbody>
                {comb.data.length === 0 && <tr><td className="l" colSpan={7} style={{ color: "#666b60" }}>No hay facturas de combustible en {MESES[mes - 1].toLowerCase()}.</td></tr>}
                {comb.data.map((c) => (
                  <tr key={c.id}>
                    <td className="l">{ddmm(c.fecha)}</td><td className="l" style={{ whiteSpace: "normal" }}>{c.emisor}</td><td className="l">{c.comprobante}</td>
                    <td>{fmtPesos(c.neto)}</td><td>{fmtPesos(c.iva)}</td><td className="b">{fmtPesos(c.total)}</td><td>{celdaPdf(c)}</td>
                  </tr>
                ))}
              </tbody>
              {comb.data.length > 0 && <tfoot><tr><td className="l" /><td className="l">{comb.data.length} factura{comb.data.length === 1 ? "" : "s"}</td><td />
                <td>{fmtPesos(comb.data.reduce((s, c) => s + c.neto, 0))}</td><td>{fmtPesos(comb.data.reduce((s, c) => s + c.iva, 0))}</td><td>{fmtPesos(sum(comb.data))}</td><td /></tr></tfoot>}
            </table>
          </div>
        )}
      </section>

      {/* Otras */}
      <section id="imx-otras" className="imx-card imx-sec">
        <div className="imx-cardhead imx-pad">
          <div><h2 className="imx-h2">Otras facturas</h2><p className="imx-p">Servicios, peajes, alquiler, mantenimiento, honorarios y todo lo que no es mercadería ni combustible.</p></div>
          <div className="imx-btns">
            <button type="button" className="imx-btn" onClick={() => elegir(null)}><FilePlus2 className="h-4 w-4" /><span>Cargar otra</span></button>
            <button type="button" className="imx-btn" onClick={() => pdfMes("otras")}><Download className="h-4 w-4" /><span>Descargar PDF del mes</span></button>
          </div>
        </div>
        {!otras.data ? sk(160) : (
          <div className="imx-scroll">
            <table className="imx-t auto" style={{ minWidth: 860 }}>
              <thead><tr><th>Fecha</th><th>Concepto</th><th>Comprobante</th><th className="r">Neto gravado</th><th className="r">Alícuota</th><th className="r">IVA</th><th className="r">Total</th><th className="r">PDF</th></tr></thead>
              <tbody>
                {otras.data.length === 0 && <tr><td className="l" colSpan={8} style={{ color: "#666b60" }}>No hay otras facturas en {MESES[mes - 1].toLowerCase()}.</td></tr>}
                {otras.data.map((c) => (
                  <tr key={c.id}>
                    <td className="l">{ddmm(c.fecha)}</td><td className="l" style={{ whiteSpace: "normal" }}>{[c.concepto, c.emisor].filter(Boolean).join(" · ")}</td>
                    <td className="l">{c.comprobante.replace(/^(Factura|Tique factura|Nota de crédito|Nota de débito) /, (m) => (m.startsWith("Factura") ? "" : m))}</td>
                    <td>{fmtPesos(c.neto)}</td><td>{alic(c)}</td><td>{fmtPesos(c.iva)}</td><td className="b">{fmtPesos(c.total)}</td><td>{celdaPdf(c)}</td>
                  </tr>
                ))}
              </tbody>
              {otras.data.length > 0 && <tfoot><tr><td className="l" /><td className="l">{otras.data.length} factura{otras.data.length === 1 ? "" : "s"}</td><td />
                <td>{fmtPesos(otras.data.reduce((s, c) => s + c.neto, 0))}</td><td /><td>{fmtPesos(otras.data.reduce((s, c) => s + c.iva, 0))}</td><td>{fmtPesos(sum(otras.data))}</td><td /></tr></tfoot>}
            </table>
          </div>
        )}
      </section>

      <FacturasProveedorDialog fila={verFacturas} onClose={() => setVerFacturas(null)} />
      <AjustesDialog fila={verAjustes} onClose={() => setVerAjustes(null)} />
      <SaldosInicialesDialog open={saldos} filas={p?.facturan ?? []} onClose={() => setSaldos(false)} />
    </>
  );
}
