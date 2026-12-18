// Impuestos (17/12/2026) — Bloque A: Resumen del mes + "Subir archivos de ARCA".
// Bloque B: pestaña "Facturas recibidas" (lo que falta que te facturen, carga de facturas, PDF del mes),
// "Facturas que te deben" y la línea de reclamo en la Posición de IVA.
// Bloque C: pestaña "Retenciones" (certificados del mes, carga por PDF, PDF del mes).
// Diseño: diseno-caja/impuestos-maqueta-v4.html. Solo admin y administrativo (el resto va a /orders).
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Redirect, Link } from "wouter";
import { Layout } from "@/components/layout";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/lib/auth";
import { fmtPesos } from "@/lib/format";
import { FilePlus2, UploadCloud } from "lucide-react";
import { ArcaDialog } from "./arca-dialog";
import { IMX_CSS } from "./estilos";
import { RecibidasTab, useProveedoresMes } from "./recibidas";
import { ConfirmarDialog } from "./confirmar-dialog";
import { RetencionesTab } from "./retenciones";
import { EscanerDialog } from "./escaner";
import { mesesCortos } from "./comun";

const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

/** Hoy en Argentina, como números (sin pasar por toISOString). */
function hoyAR(): { anio: number; mes: number } {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  return { anio: Number(p.find((x) => x.type === "year")!.value), mes: Number(p.find((x) => x.type === "month")!.value) };
}
/** "2026-12-16" → "16/12" */
const ddmm = (s?: string | null) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}` : "");

type Sumas = { n: number; total: number; iva: number; neto105: number; iva105: number; neto21: number; iva21: number; sin_iva: number; sin_categoria: number; ultima: string | null; arcaAl: string | null };
type Resumen = {
  anio: number; mes: number;
  emitidos: Sumas & { fuente: "ARCA" | "SISTEMA" }; recibidos: Sumas;
  retenciones: { total: number; certificados: number; porImpuesto: { impuesto: string; n: number; monto: number }[] };
  posicion: { ivaVentas: number; ivaCompras: number; retencionesIva: number; certificadosIva: number; aPagar: number };
  pendientes: number;
};

const RET_INFO: Record<string, { nombre: string; nota: string }> = {
  IVA: { nombre: "IVA", nota: "Baja el IVA del mes" },
  GANANCIAS: { nombre: "Ganancias", nota: "A cuenta de Ganancias" },
  IIBB: { nombre: "IIBB", nota: "A cuenta de Ingresos Brutos" },
  SIRTAC: { nombre: "SIRTAC", nota: "A cuenta de Ingresos Brutos" },
  OTRO: { nombre: "Otro", nota: "Otras retenciones" },
  SIN_ESPECIFICAR: { nombre: "Sin especificar", nota: "No dice de qué impuesto es" },
};
const ORDEN_RET = ["IVA", "GANANCIAS", "IIBB", "SIRTAC", "OTRO", "SIN_ESPECIFICAR"];

export default function ImpuestosPage() {
  const { user } = useAuth();
  const hoy = hoyAR();
  const [anio, setAnio] = useState(hoy.anio);
  const [mes, setMes] = useState(hoy.mes);
  const [arcaOpen, setArcaOpen] = useState(false);
  const [tab, setTab] = useState<"resumen" | "recibidas" | "retenciones">("resumen");
  const [cargar, setCargar] = useState<{ files: File[]; preset?: number | null } | null>(null);
  const [foto, setFoto] = useState<File | null>(null);
  const camara = useRef<HTMLInputElement>(null);
  const filePick = useRef<HTMLInputElement>(null);
  const permitido = user?.role === "admin" || user?.role === "administrativo";

  const { data, isLoading, isError, error } = useQuery<Resumen>({
    queryKey: ["/api/impuestos/resumen", anio, mes],
    queryFn: async () => {
      const r = await fetch(`/api/impuestos/resumen?anio=${anio}&mes=${mes}`, { credentials: "include" });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || "No se pudo cargar el resumen");
      return j;
    },
    enabled: permitido,
  });
  const prov = useProveedoresMes(anio, mes, permitido);

  if (user && !permitido) return <Redirect to="/orders" />;

  const anios = Array.from({ length: hoy.anio - 2025 + 1 }, (_, i) => 2025 + i).reverse();
  const em = data?.emitidos, re = data?.recibidos, pos = data?.posicion;
  const arcaAl = [em?.fuente === "ARCA" ? em?.arcaAl ?? em?.ultima : null, re?.arcaAl ?? re?.ultima].filter(Boolean).sort().pop() as string | undefined;
  const subtitulo = `${MESES[mes - 1]} ${anio}` + (data ? (em?.fuente === "SISTEMA" ? " · facturado según el sistema, falta subir ARCA" : arcaAl ? ` · datos de ARCA al ${ddmm(arcaAl)}` : "") : "");

  // Barra: cuánto del IVA de tus ventas cubren las compras y las retenciones
  const base = pos?.ivaVentas ?? 0;
  const pctCompras = base > 0 ? Math.min(100, Math.round(((pos!.ivaCompras) / base) * 100)) : 0;
  const pctRet = base > 0 ? Math.min(100 - pctCompras, Math.round((pos!.retencionesIva / base) * 100)) : 0;
  const pctPagar = base > 0 ? Math.max(0, 100 - pctCompras - pctRet) : 0;
  const aFavor = (pos?.aPagar ?? 0) < 0;

  const dif = (a: number, b: number) => {
    const d = a - b;
    return <span className={d > 0 ? "imx-neg" : d < 0 ? "imx-pos" : ""}>{fmtPesos(Math.abs(d))}</span>;
  };
  const vacio = <span className="imx-dash">—</span>;
  const desdeHasta = em?.fuente === "ARCA"
    ? `Datos de ARCA del 1 al ${ddmm(arcaAl)}, con las notas de crédito ya restadas.`
    : `Lo facturado sale del sistema (facturas menos notas de crédito) hasta que subas el archivo de emitidos de ARCA. Lo recibido es de ARCA${re?.arcaAl ? ` al ${ddmm(re.arcaAl)}` : ""}.`;
  const ret = data?.retenciones;
  const reclamo = prov.data?.totales ?? null;
  const deben = (prov.data?.facturan ?? []).filter((f) => f.totalReclamar > 0.5).sort((a, b) => b.totalReclamar - a.totalReclamar);
  const retFilas = (ret?.porImpuesto ?? []).slice().sort((a, b) => ORDEN_RET.indexOf(a.impuesto) - ORDEN_RET.indexOf(b.impuesto));

  return (
    <Layout title="Impuestos">
      <div className="imx">
        <style>{IMX_CSS}</style>
        <div className="imx-wrap">
          {/* Encabezado */}
          <div className="imx-top">
            <div>
              <h1 className="imx-title">Impuestos</h1>
              <div className="imx-sub">{subtitulo}</div>
            </div>
            <div className="imx-topright">
              <select aria-label="Mes" className="imx-select" value={mes} onChange={(e) => setMes(Number(e.target.value))} data-testid="select-mes">
                {MESES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
              </select>
              <select aria-label="Año" className="imx-select imx-select-sm" value={anio} onChange={(e) => setAnio(Number(e.target.value))} data-testid="select-anio">
                {anios.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
              <button type="button" className="imx-arcabtn" onClick={() => filePick.current?.click()} data-testid="button-cargar-factura">
                <FilePlus2 className="h-[17px] w-[17px] imx-green" /><span>Cargar factura</span>
              </button>
              <button type="button" className={`imx-arcabtn${(data?.pendientes ?? 0) > 0 ? " warn" : ""}`} onClick={() => setArcaOpen(true)} data-testid="button-subir-arca"
                aria-label={(data?.pendientes ?? 0) > 0 ? "Subir archivos de ARCA, faltan categorizar comprobantes" : "Subir archivos de ARCA"}>
                <UploadCloud className="h-[17px] w-[17px] imx-green" />
                <span>Subir archivos de ARCA</span>
                {(data?.pendientes ?? 0) > 0 && <span className="imx-bang" title={`Faltan categorizar ${data!.pendientes} comprobante${data!.pendientes === 1 ? "" : "s"}`}>!</span>}
              </button>
            </div>
          </div>

          {/* Secciones */}
          <nav aria-label="Secciones de Impuestos" className="imx-nav">
            <div className="imx-seg">
              <button type="button" className={`imx-segbtn${tab === "resumen" ? " on" : ""}`} aria-current={tab === "resumen" ? "page" : undefined} onClick={() => setTab("resumen")}>Resumen</button>
              <button type="button" className={`imx-segbtn${tab === "recibidas" ? " on" : ""}`} aria-current={tab === "recibidas" ? "page" : undefined} onClick={() => setTab("recibidas")} data-testid="tab-recibidas">Facturas recibidas</button>
              <button type="button" className={`imx-segbtn${tab === "retenciones" ? " on" : ""}`} aria-current={tab === "retenciones" ? "page" : undefined} onClick={() => setTab("retenciones")} data-testid="tab-retenciones">Retenciones</button>
            </div>
            <Link href="/invoices" className="imx-link imx-navlink">Facturas emitidas (módulo Facturas) →</Link>
          </nav>

          {isError && <div className="imx-card imx-error">No se pudo cargar el resumen: {(error as Error)?.message}</div>}

          {tab === "recibidas" && (
            <RecibidasTab anio={anio} mes={mes} recibidos={re ? { n: re.n, total: re.total, iva: re.iva, iva105: re.iva105, iva21: re.iva21 } : undefined}
              onArchivos={(files, preset) => setCargar({ files, preset })} onFoto={() => camara.current?.click()} />
          )}
          {tab === "retenciones" && <RetencionesTab anio={anio} mes={mes} />}
          {tab === "resumen" && (<>

          {/* Posición de IVA */}
          <section className="imx-card imx-posiva">
            <div className="imx-cardhead">
              <div>
                <h2 className="imx-h2">Posición de IVA del mes</h2>
                <p className="imx-p">Lo que facturaste, menos lo que te facturaron y lo que ya te retuvieron.</p>
              </div>
              <span className="imx-chip">Estimado · no reemplaza la declaración jurada</span>
            </div>
            {isLoading || !data ? (
              <div className="imx-tiles">{[1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-[112px] flex-[1_1_210px] rounded-[14px]" />)}</div>
            ) : (
              <>
                <div className="imx-tiles">
                  <div className="imx-tile">
                    <div className="imx-lab">IVA de tus ventas</div>
                    <div className="imx-big">{fmtPesos(pos!.ivaVentas)}</div>
                    <div className="imx-note">10,5% {fmtPesos(em!.iva105)} · 21% {fmtPesos(em!.iva21)}</div>
                  </div>
                  <div className="imx-tile">
                    <div className="imx-lab">− IVA de tus compras</div>
                    <div className="imx-big imx-green">{fmtPesos(pos!.ivaCompras)}</div>
                    <div className="imx-note">10,5% {fmtPesos(re!.iva105)} · 21% {fmtPesos(re!.iva21)}</div>
                  </div>
                  <div className="imx-tile">
                    <div className="imx-lab">− Retenciones de IVA</div>
                    <div className="imx-big imx-green">{fmtPesos(pos!.retencionesIva)}</div>
                    <div className="imx-note">{pos!.certificadosIva} certificado{pos!.certificadosIva === 1 ? "" : "s"} de clientes</div>
                  </div>
                  <div className={`imx-tile ${aFavor ? "fav" : "pay"}`}>
                    <div className="imx-lab">{aFavor ? "Saldo a favor" : "IVA a pagar"}</div>
                    <div className="imx-big imx-bigger">{fmtPesos(Math.abs(pos!.aPagar))}</div>
                    <div className="imx-note">si el mes cerrara hoy</div>
                  </div>
                </div>
                {base > 0 && (
                  <div>
                    <div className="imx-bar" role="img" aria-label={`Del IVA de tus ventas, ${pctCompras}% lo cubren tus compras, ${pctRet}% las retenciones y ${pctPagar}% queda a pagar`}>
                      {pctCompras > 0 && <div style={{ flex: `0 0 ${pctCompras}%`, background: "#4f6d1f" }} />}
                      {pctRet > 0 && <div style={{ flex: `0 0 ${pctRet}%`, background: "#a9c46a" }} />}
                      {pctPagar > 0 && <div style={{ flex: "1 1 0", background: "#c05e42" }} />}
                    </div>
                    <div className="imx-legend">
                      <span><i style={{ background: "#4f6d1f" }} />Cubierto por compras · {pctCompras}%</span>
                      <span><i style={{ background: "#a9c46a" }} />Cubierto por retenciones · {pctRet}%</span>
                      <span><i style={{ background: "#c05e42" }} />A pagar · {pctPagar}%</span>
                    </div>
                  </div>
                )}
                {reclamo && reclamo.totalReclamar > 0.5 && (
                  <div className="imx-reclamar">
                    <div className="tx">
                      Te deben facturas por <strong>{fmtPesos(reclamo.totalReclamar)}</strong>: {fmtPesos(reclamo.faltaMes)} de este mes y {fmtPesos(reclamo.anteriores)} de meses anteriores.
                      {" "}Si las conseguís, {pos!.aPagar - reclamo.ivaSuma >= 0
                        ? <>el IVA a pagar baja a <strong>{fmtPesos(pos!.aPagar - reclamo.ivaSuma)}</strong>.</>
                        : <>te queda un saldo a favor de <strong>{fmtPesos(reclamo.ivaSuma - pos!.aPagar)}</strong>.</>}
                    </div>
                    <button type="button" onClick={() => document.getElementById("imx-deben")?.scrollIntoView({ behavior: "smooth", block: "start" })}>Ver a quién reclamar →</button>
                  </div>
                )}
              </>
            )}
          </section>

          <div className="imx-row">
            {/* Facturaste y te facturaron */}
            <section className="imx-card imx-fyt">
              <div className="imx-cardhead imx-pad">
                <div>
                  <h2 className="imx-h2">Facturaste y te facturaron</h2>
                  <p className="imx-p">{data ? desdeHasta : " "}</p>
                </div>
              </div>
              {isLoading || !data ? (
                <div className="imx-pad"><Skeleton className="h-[260px] w-full rounded-xl" /></div>
              ) : (
                <>
                  <div className="imx-tiles imx-pad">
                    <div className="imx-tile sm">
                      <div className="imx-lab">Facturaste</div>
                      <div className="imx-mid">{fmtPesos(em!.total)}</div>
                      <div className="imx-note">{em!.n} comprobante{em!.n === 1 ? "" : "s"}{em!.fuente === "SISTEMA" ? " · según el sistema" : ""}</div>
                    </div>
                    <div className="imx-tile sm">
                      <div className="imx-lab">Te facturaron</div>
                      <div className="imx-mid">{fmtPesos(re!.total)}</div>
                      <div className="imx-note">{re!.n} comprobante{re!.n === 1 ? "" : "s"}</div>
                    </div>
                    <div className="imx-tile sm">
                      <div className="imx-lab">Diferencia</div>
                      <div className={`imx-mid ${em!.total - re!.total > 0 ? "imx-neg" : "imx-green"}`}>{fmtPesos(Math.abs(em!.total - re!.total))}</div>
                      <div className="imx-note">{em!.total >= re!.total ? "facturaste más de lo que te facturaron" : "te facturaron más de lo que facturaste"}</div>
                    </div>
                  </div>
                  <div className="imx-scroll">
                    <table className="imx-t">
                      <thead><tr><th style={{ width: "31%" }}>Concepto</th><th className="r">Facturaste</th><th className="r">Te facturaron</th><th className="r">Diferencia</th></tr></thead>
                      <tbody>
                        <tr><th scope="row">Facturado 10,5%</th><td>{fmtPesos(em!.neto105)}</td><td>{fmtPesos(re!.neto105)}</td><td>{dif(em!.neto105, re!.neto105)}</td></tr>
                        <tr className="b"><th scope="row">IVA 10,5%</th><td>{fmtPesos(em!.iva105)}</td><td>{fmtPesos(re!.iva105)}</td><td>{dif(em!.iva105, re!.iva105)}</td></tr>
                        <tr><th scope="row">Facturado 21%</th><td>{fmtPesos(em!.neto21)}</td><td>{fmtPesos(re!.neto21)}</td><td>{dif(em!.neto21, re!.neto21)}</td></tr>
                        <tr className="b"><th scope="row">IVA 21%</th><td>{fmtPesos(em!.iva21)}</td><td>{fmtPesos(re!.iva21)}</td><td>{dif(em!.iva21, re!.iva21)}</td></tr>
                        <tr><th scope="row">Sin IVA (facturas C)</th><td>{em!.sin_iva ? fmtPesos(em!.sin_iva) : vacio}</td><td>{re!.sin_iva ? fmtPesos(re!.sin_iva) : vacio}</td><td>{vacio}</td></tr>
                      </tbody>
                      <tfoot><tr><th scope="row">IVA total</th><td>{fmtPesos(em!.iva)}</td><td>{fmtPesos(re!.iva)}</td><td>{dif(em!.iva, re!.iva)}</td></tr></tfoot>
                    </table>
                  </div>
                </>
              )}
            </section>

            {/* Te retuvieron */}
            <section className="imx-card imx-ret">
              <div className="imx-lab">Te retuvieron</div>
              {isLoading || !data ? <Skeleton className="h-[200px] w-full rounded-xl mt-3" /> : (
                <>
                  <div className="imx-big" style={{ marginTop: 8 }}>{fmtPesos(ret!.total)}</div>
                  <div className="imx-note" style={{ margin: "4px 0 12px" }}>{ret!.certificados} certificado{ret!.certificados === 1 ? "" : "s"} de clientes</div>
                  {retFilas.length === 0 && <div className="imx-retrow"><div className="imx-note">No hay retenciones cargadas este mes.</div></div>}
                  {retFilas.map((r) => (
                    <div key={r.impuesto} className="imx-retrow">
                      <div><div className="n">{RET_INFO[r.impuesto]?.nombre ?? r.impuesto}</div><div className="imx-note" style={{ marginTop: 1 }}>{RET_INFO[r.impuesto]?.nota}</div></div>
                      <div className="v">{fmtPesos(r.monto)}</div>
                    </div>
                  ))}
                </>
              )}
            </section>
          </div>

          {/* Facturas que te deben */}
          <section id="imx-deben" className="imx-card imx-sec">
            <div className="imx-cardhead imx-pad">
              <div>
                <h2 className="imx-h2">Facturas que te deben</h2>
                <p className="imx-p">Lo que les compraste y todavía no te facturaron, de este mes y de meses anteriores.</p>
              </div>
              <button type="button" className="imx-link" style={{ background: "none", border: 0, cursor: "pointer", fontFamily: "inherit" }} onClick={() => { setTab("recibidas"); window.scrollTo(0, 0); }}>Ver todos los proveedores →</button>
            </div>
            {!prov.data ? <div className="imx-pad"><Skeleton className="h-[160px] w-full rounded-xl" /></div>
              : prov.data.antesDelCorte ? <div className="imx-empty">El seguimiento de facturas por proveedor arranca el {ddmm(prov.data.corte)}/{prov.data.corte.slice(0, 4)}.</div>
              : deben.length === 0 ? <div className="imx-empty">Nadie te debe facturas este mes.</div> : (
              <div className="imx-scroll">
                <table className="imx-t auto" style={{ minWidth: 820 }}>
                  <thead><tr><th>Proveedor</th><th className="r">Comprado en el mes</th><th className="r">Facturado</th><th className="r">Falta este mes</th><th className="r">Meses anteriores</th><th className="r">Total a reclamar</th><th className="r">IVA que suma</th></tr></thead>
                  <tbody>
                    {deben.map((f) => (
                      <tr key={f.supplierId}>
                        <th scope="row" style={{ fontWeight: 600 }}>{f.nombre}</th>
                        <td>{f.compradoMes ? fmtPesos(f.compradoMes) : vacio}</td>
                        <td>{f.facturadoMes ? fmtPesos(f.facturadoMes) : vacio}</td>
                        <td style={{ color: f.faltaMes > 0.5 ? "#b0553f" : undefined }}>{f.faltaMes > 0.5 ? fmtPesos(f.faltaMes) : vacio}</td>
                        <td>{f.anteriores > 0.5 ? <><div className="imx-neg">{fmtPesos(f.anteriores)}</div><div className="imx-tsub" style={{ whiteSpace: "nowrap" }}>{mesesCortos(f.anterioresDetalle)}</div></> : vacio}</td>
                        <td className="b" style={{ color: "#b0553f" }}>{fmtPesos(f.totalReclamar)}</td>
                        <td style={{ color: "#5f8020", fontWeight: 600 }}>{fmtPesos(f.ivaSuma)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot><tr><th scope="row">Total</th>
                    <td>{fmtPesos(deben.reduce((s, f) => s + f.compradoMes, 0))}</td><td>{fmtPesos(deben.reduce((s, f) => s + f.facturadoMes, 0))}</td>
                    <td style={{ color: "#b0553f" }}>{fmtPesos(deben.reduce((s, f) => s + f.faltaMes, 0))}</td><td style={{ color: "#b0553f" }}>{fmtPesos(deben.reduce((s, f) => s + f.anteriores, 0))}</td>
                    <td style={{ color: "#b0553f" }}>{fmtPesos(deben.reduce((s, f) => s + f.totalReclamar, 0))}</td><td style={{ color: "#5f8020" }}>{fmtPesos(deben.reduce((s, f) => s + f.ivaSuma, 0))}</td>
                  </tr></tfoot>
                </table>
              </div>
            )}
          </section>
          </>)}
        </div>
      </div>
      <input ref={filePick} type="file" multiple accept="application/pdf,image/jpeg,image/png" hidden
        onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ""; if (fs.length) setCargar({ files: fs }); }} />
      <input ref={camara} type="file" accept="image/*" capture="environment" hidden
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setFoto(f); }} />
      <ArcaDialog open={arcaOpen} onOpenChange={setArcaOpen} />
      <ConfirmarDialog files={cargar?.files ?? null} presetSupplierId={cargar?.preset ?? null} onClose={() => setCargar(null)} />
      <EscanerDialog foto={foto} onClose={() => setFoto(null)} onListo={(pdf) => { setFoto(null); setCargar({ files: [pdf] }); }} />
    </Layout>
  );
}
