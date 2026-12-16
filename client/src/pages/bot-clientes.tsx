/**
 * "Bot por cliente" (16/12/2026: unificada con "Números por asignar" y simplificada a pedido de Joaquín).
 * Todos: clientes activos en orden alfabético · Sin teléfono: los que no tienen teléfono de pedido · Números por asignar:
 * teléfonos que mandaron un pedido y no son de ningún cliente. Cada cliente: interruptor del bot, teléfonos de pedido y
 * teléfono de administración. Nada más.
 */
import { useMemo, useRef, useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest, fetchJson } from "@/lib/queryClient";
import { Layout } from "@/components/layout";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { Search, Plus, X, Phone, ChevronDown, ChevronRight, Check } from "lucide-react";
import { formatArPhone, normalizeArPhone } from "@shared/phone";
import { fmtFechaHoraAR } from "@/lib/format";

type Contacto = { id: number; phone: string; name: string | null };
type Cliente = { customerId: number; cliente: string; botActivo: boolean; telefonoAdmin: string | null; contactos: Contacto[] };
type SinCargar = { id: number; phone: string; texto: string | null; fecha: string | null; motivo: string; clientes: string[] };
type Data = { clientes: Cliente[]; sinCargar: SinCargar[] };
type Mensaje = { id: number; texto: string | null; fecha: string | null };
type Numero = { phone: string; profileName: string | null; mensajes: Mensaje[] };
type Tab = "todos" | "sin_tel" | "numeros";

// ── CSS (mismo lenguaje visual que Pedidos: diseno-caja/pedidos-rediseno.html) ──
const BCX_CSS = `
.bot-rx{background:#f4f4f1;min-height:100%;padding:30px 24px 56px;font-family:'Inter',system-ui,sans-serif;color:#1e2420;}
.bot-rx *{box-sizing:border-box;}
.bcx-wrap{max-width:1180px;margin:0 auto;}
.bcx-mono{font-family:ui-monospace,Menlo,Consolas,monospace;}
.bcx-pagehead{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:24px;flex-wrap:wrap;}
.bcx-pagehead h1{font-family:'Bricolage Grotesque';font-size:27px;font-weight:700;margin:0;letter-spacing:-.02em;}
.bcx-input{width:100%;font-family:'Inter';font-size:14px;color:#1e2420;background:#fff;border:1px solid #ecece8;border-radius:11px;padding:10px 14px 10px 40px;}
.bcx-input:focus{outline:none;border-color:#6b8a2a;box-shadow:0 0 0 3px rgba(107,138,42,.14);}
.bcx-dropdown{position:absolute;left:0;right:0;top:calc(100% + 6px);background:#fff;border:1px solid #ecece8;border-radius:12px;box-shadow:0 12px 34px -12px rgba(0,0,0,.22);padding:6px;z-index:30;max-height:360px;overflow:auto;}
.bcx-opt{padding:10px 13px;border-radius:9px;font-size:14px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;}
.bcx-opt:hover{background:#eef3e3;color:#5f8020;}
.bcx-opt.empty{color:#8b8f88;cursor:default;}
.bcx-list{display:flex;flex-direction:column;gap:8px;}
.bcx-card{background:#fff;border:1px solid #ecece8;border-radius:15px;transition:border-color .15s,box-shadow .15s;}
.bcx-card:hover{border-color:#d9d9d3;box-shadow:0 4px 14px -10px rgba(0,0,0,.25);}
.bcx-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto 20px;align-items:center;gap:16px;padding:13px 20px;cursor:pointer;}
@media(max-width:640px){.bcx-row{gap:10px;padding:13px 14px;}.bcx-switch span{display:none;}}
.bcx-chip{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:600;padding:3px 10px;border-radius:20px;white-space:nowrap;}
.bcx-chip.on{background:#eef3e3;color:#5f8020;}
.bcx-chip.off{background:#f1f1ec;color:#8b8f88;}
.bcx-chip.tel{background:#e9eff7;color:#3a67a3;}
.bcx-name{font-family:'Bricolage Grotesque';font-size:16px;font-weight:700;letter-spacing:-.01em;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.bcx-switch{display:flex;align-items:center;gap:8px;font-size:12px;color:#8b8f88;white-space:nowrap;}
.bcx-chev{color:#c3c6be;display:flex;justify-content:flex-end;}
.bcx-detail{border-top:1px solid #ecece8;padding:16px 20px 4px;background:#fbfaf7;border-radius:0 0 15px 15px;}
.bcx-dtitle{font-size:12px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:#9a9e96;margin:0 0 10px;}
.bcx-tels{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:16px;}
.bcx-tel{display:inline-flex;align-items:center;gap:8px;background:#fff;border:1px solid #ecece8;border-radius:10px;padding:7px 11px;font-size:13px;}
.bcx-tel .n{color:#8b8f88;font-size:12px;}
.bcx-tel button{border:none;background:none;color:#b3b6ae;cursor:pointer;padding:0;display:flex;}
.bcx-tel button:hover{color:#c05e42;}
.bcx-addtel{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;}
.bcx-addtel input{font-family:'Inter';font-size:13px;padding:7px 11px;border:1px solid #ecece8;border-radius:10px;background:#fff;}
.bcx-addtel input:focus{outline:none;border-color:#6b8a2a;box-shadow:0 0 0 3px rgba(107,138,42,.14);}
.bcx-btn{border:1px solid #ecece8;background:#fff;color:#1e2420;font-family:'Inter';font-size:13px;font-weight:500;padding:7px 12px;border-radius:10px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;}
.bcx-btn:hover{border-color:#cfcfc9;background:#f6f6f2;}
.bcx-btn:disabled{opacity:.55;cursor:default;}
.bcx-btn.primary{background:#6b8a2a;color:#fff;border:none;font-weight:600;}
.bcx-btn.sel{background:#1e2420;color:#fff;border-color:#1e2420;}
.bcx-btn.sel:hover{background:#2c3430;}
.bcx-btn .n{font-size:11px;font-weight:600;padding:1px 7px;border-radius:10px;background:rgba(0,0,0,.08);}
.bcx-btn.sel .n{background:rgba(255,255,255,.2);}
.bcx-filtros{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 10px;}
.bcx-btn.primary:hover{background:#5f7d24;}
.bcx-empty{background:#fff;border:1px solid #ecece8;border-radius:16px;padding:48px 20px;text-align:center;color:#8b8f88;display:flex;flex-direction:column;align-items:center;gap:10px;}
.bcx-empty .big{font-size:15px;font-weight:600;color:#1e2420;}
.bcx-emptyic{width:48px;height:48px;border-radius:50%;background:#f1f1ec;display:flex;align-items:center;justify-content:center;color:#8b8f88;}
.bcx-chip.sin{background:#fff3cd;color:#8a6d0b;}
.bcx-buscar{position:relative;width:300px;max-width:100%;}
.bcx-buscar>svg{position:absolute;left:14px;top:50%;transform:translateY(-50%);color:#8b8f88;pointer-events:none;z-index:1;}
.bcx-check{display:inline-flex;align-items:center;gap:8px;font-size:13.5px;font-weight:500;cursor:pointer;margin-bottom:12px;}
.bcx-check input{width:16px;height:16px;accent-color:#6b8a2a;cursor:pointer;}
.bcx-check input:disabled{cursor:default;}
.bcx-num-card{padding:16px 20px;}
.bcx-num-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;}
.bcx-num-head .p{font-size:16px;font-weight:700;}
.bcx-num-head .w{font-size:13px;color:#8b8f88;}
.bcx-msg{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:flex-start;background:#fbfaf7;border:1px solid #ecece8;border-radius:10px;padding:10px 13px;font-size:13px;margin-top:8px;cursor:pointer;}
.bcx-msg input{width:16px;height:16px;margin-top:2px;accent-color:#6b8a2a;}
.bcx-msg .txt{white-space:pre-wrap;word-break:break-word;line-height:1.45;max-height:150px;overflow:auto;}
.bcx-msg .when{font-size:11.5px;color:#8b8f88;white-space:nowrap;}
.bcx-asignar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px;}
.bcx-asignar .bcx-input{padding:8px 12px 8px 38px;font-size:13.5px;}
.bcx-nombre{font-family:'Inter';font-size:13.5px;padding:8px 12px;border:1px solid #ecece8;border-radius:11px;background:#fff;width:210px;max-width:100%;}
.bcx-nombre:focus{outline:none;border-color:#6b8a2a;box-shadow:0 0 0 3px rgba(107,138,42,.14);}
`;

const diaAR = (d: string | Date) => new Date(d).toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
const sinAcentos = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
const verTel = (p: string) => formatArPhone(normalizeArPhone(p)) || p;

export default function BotClientesPage() {
  const { toast } = useToast();
  const [open, setOpen] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>(() => (new URLSearchParams(window.location.search).get("ver") === "numeros" ? "numeros" : "todos"));
  const [search, setSearch] = useState("");

  const { data, isLoading, error } = useQuery<Data>({ queryKey: ["/api/bot-clientes"], queryFn: () => fetchJson<Data>("/api/bot-clientes") });
  const { data: numeros = [] } = useQuery<Numero[]>({ queryKey: ["/api/wa-pending/numeros"], queryFn: () => fetchJson<Numero[]>("/api/wa-pending/numeros?status=pending"), refetchInterval: 60_000 });
  const invalidate = () => {
    for (const k of ["/api/bot-clientes", "/api/customers", "/api/wa-pending/numeros", "/api/wa-pending/count"]) queryClient.invalidateQueries({ queryKey: [k] });
  };

  const toggle = useMutation({
    mutationFn: ({ id, botActivo }: { id: number; botActivo: boolean }) => apiRequest("PATCH", `/api/customers/${id}`, { botActivo }),
    onSuccess: (_r, v) => { invalidate(); toast({ title: v.botActivo ? "Bot encendido" : "Bot apagado" }); },
    onError: (e: any) => toast({ title: "No se pudo cambiar", description: e.message, variant: "destructive" }),
  });

  const clientes = data?.clientes ?? [];
  const sinTel = useMemo(() => clientes.filter((c) => c.contactos.length === 0), [data]);
  const visibles = useMemo(() => {
    const q = sinAcentos(search.trim());
    return (tab === "sin_tel" ? sinTel : clientes).filter((c) => !q || sinAcentos(c.cliente).includes(q));
  }, [data, sinTel, tab, search]);
  // Un mismo número puede ser de varios clientes: se muestra en cuáles más está
  const clientesPorTel = useMemo(() => {
    const m = new Map<string, Cliente[]>();
    for (const c of clientes) for (const t of c.contactos) m.set(t.phone, [...(m.get(t.phone) ?? []), c]);
    return m;
  }, [data]);

  return (
    <Layout title="Bot por cliente">
      <div className="bot-rx">
        <style>{BCX_CSS}</style>
        <div className="bcx-wrap">
          <div className="bcx-pagehead">
            <div><h1>Bot de WhatsApp</h1></div>
            {tab !== "numeros" && (
              <div className="bcx-buscar">
                <Search className="h-4 w-4" />
                <input className="bcx-input" placeholder="Buscar cliente..." autoComplete="off" value={search} onChange={(e) => setSearch(e.target.value)} data-testid="input-bot-customer-search" />
              </div>
            )}
          </div>

          <EstadoEntregas />
          <InterruptoresGenerales />
          {data && data.sinCargar.length > 0 && <PedidosSinCargar rows={data.sinCargar} onChanged={invalidate} />}

          {isLoading && <p className="text-sm text-muted-foreground" style={{ marginTop: 14 }}>Cargando...</p>}
          {error && <p className="text-sm text-destructive" style={{ marginTop: 14 }}>{(error as Error).message}</p>}

          {data && (
            <>
              <div className="bcx-filtros">
                <button type="button" className={`bcx-btn ${tab === "todos" ? "sel" : ""}`} onClick={() => setTab("todos")} data-testid="filtro-todos">Todos <span className="n">{clientes.length}</span></button>
                <button type="button" className={`bcx-btn ${tab === "sin_tel" ? "sel" : ""}`} onClick={() => setTab("sin_tel")} data-testid="filtro-sin-telefono">Sin teléfono <span className="n">{sinTel.length}</span></button>
                <button type="button" className={`bcx-btn ${tab === "numeros" ? "sel" : ""}`} onClick={() => setTab("numeros")} data-testid="filtro-numeros">Números por asignar <span className="n">{numeros.length}</span></button>
              </div>

              {tab === "numeros" ? (
                numeros.length === 0 ? (
                  <Vacio titulo="No hay números por asignar" texto="Cuando un teléfono desconocido mande un pedido, aparece acá." />
                ) : (
                  <div className="bcx-list">
                    {numeros.map((n) => <NumeroCard key={n.phone} n={n} clientes={clientes} onChanged={invalidate} />)}
                  </div>
                )
              ) : visibles.length === 0 ? (
                <Vacio titulo={search.trim() ? "Sin resultados" : "Todos los clientes tienen teléfono"} texto="" />
              ) : (
                <div className="bcx-list">
                  {visibles.map((c) => (
                    <ClienteCard key={c.customerId} c={c} open={open === c.customerId} onOpen={() => setOpen(open === c.customerId ? null : c.customerId)}
                      onToggle={(v) => toggle.mutate({ id: c.customerId, botActivo: v })} busy={toggle.isPending} onChanged={invalidate} clientesPorTel={clientesPorTel} />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </Layout>
  );
}

function Vacio({ titulo, texto }: { titulo: string; texto: string }) {
  return (
    <div className="bcx-empty">
      <div className="bcx-emptyic"><Check className="h-5 w-5" /></div>
      <div className="big">{titulo}</div>
      {texto && <div>{texto}</div>}
    </div>
  );
}

// Pedidos de números ya asignados que el bot no pudo cargar (teléfono de varios clientes sin decir para cuál, o sin renglones).
// Solo aparece si hay alguno de los últimos 3 días.
function PedidosSinCargar({ rows, onChanged }: { rows: SinCargar[]; onChanged: () => void }) {
  const listo = useMutation({ mutationFn: (id: number) => apiRequest("POST", `/api/wa-pending/${id}/ignore`), onSuccess: onChanged });
  return (
    <div className="bcx-card" style={{ marginTop: 14, padding: "12px 20px", borderColor: "#e8d8a0", background: "#fffbe8" }} data-testid="pedidos-sin-cargar">
      <div style={{ fontSize: 13.5, fontWeight: 600, color: "#8a6d0b" }}>{rows.length === 1 ? "Un pedido no se cargó solo: cargalo a mano" : `${rows.length} pedidos no se cargaron solos: cargalos a mano`}</div>
      {rows.map((r) => (
        <div key={r.id} style={{ display: "flex", gap: 12, alignItems: "flex-start", justifyContent: "space-between", fontSize: 13, color: "#4a4f47", marginTop: 8 }}>
          <div style={{ minWidth: 0 }}>
            <b>{r.clientes.join(" / ") || verTel(r.phone)}</b> · {fmtFechaHoraAR(r.fecha)} · {r.motivo === "repetido" ? "no dice para qué local es" : "no se encontraron productos"}
            <div style={{ whiteSpace: "pre-wrap", maxHeight: 90, overflow: "auto", marginTop: 2 }}>{r.texto}</div>
          </div>
          <button type="button" className="bcx-btn" disabled={listo.isPending} onClick={() => listo.mutate(r.id)}><Check className="h-3.5 w-3.5" /> Listo</button>
        </div>
      ))}
    </div>
  );
}

// 26/10: si Meta rechaza los envíos (ej. cuenta bloqueada), que se vea acá y no haya que adivinar
function EstadoEntregas() {
  const { data } = useQuery<{ ultimoFallo: { at: string; phone: string; error: string | null } | null; fallos24h: number; entregados24h: number; enviados24h: number }>({ queryKey: ["/api/wa-estado"], refetchInterval: 60_000 });
  if (!data) return null;
  const grave = data.fallos24h > 0 && data.fallos24h >= data.entregados24h;
  if (!grave && !data.fallos24h) return null;
  const hora = data.ultimoFallo ? new Date(data.ultimoFallo.at).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
  return (
    <div className="bcx-card" style={{ marginTop: 14, padding: "12px 20px", borderColor: grave ? "#e0a0a0" : "#e8d8a0", background: grave ? "#fff5f5" : "#fffbe8" }}>
      <div style={{ fontSize: 13.5, fontWeight: 600, color: grave ? "#b42318" : "#8a6d0b" }}>
        {grave ? "Los mensajes de WhatsApp NO están llegando a los clientes" : "Algunos mensajes de WhatsApp no llegaron"}
      </div>
      <div style={{ fontSize: 12.5, color: "#4a4f47", marginTop: 4 }}>
        Últimas 24 h: {data.enviados24h} enviados, {data.entregados24h} entregados, {data.fallos24h} fallidos.
        {data.ultimoFallo && <> Último fallo {hora}: <b>{data.ultimoFallo.error ?? "sin detalle"}</b>.</>}
        {grave && <> Revisar la cuenta en Meta Business Manager (WhatsApp Manager → Calidad de la cuenta) o en YCloud. El bot sigue cargando los pedidos, pero no puede contestar.</>}
      </div>
    </div>
  );
}

type Settings = { remitos_automaticos: boolean; facturacion_automatica: boolean; envio_facturas: boolean };
function InterruptoresGenerales() {
  const { toast } = useToast();
  const { data } = useQuery<Settings>({ queryKey: ["/api/settings"] });
  const save = useMutation({
    mutationFn: (patch: Partial<Settings>) => apiRequest("PUT", "/api/settings", patch).then((r) => r.json()),
    onSuccess: (s: Settings) => { queryClient.setQueryData(["/api/settings"], s); },
    onError: (e: any) => { toast({ title: "No se pudo cambiar", description: e.message, variant: "destructive" }); queryClient.invalidateQueries({ queryKey: ["/api/settings"] }); },
  });
  const items: { key: keyof Settings; label: string; hint: string }[] = [
    { key: "remitos_automaticos", label: "Remitos automáticos", hint: "Al aprobar un pedido, el remito PDF se manda por WhatsApp a los teléfonos con check Remito." },
    { key: "facturacion_automatica", label: "Facturación automática", hint: "Corte 14:00 según el modo de cada cliente (diaria, semanal, mensual). La primera factura de cada cliente la aprobás vos en \"Facturas a emitir\"." },
    { key: "envio_facturas", label: "Envío de facturas", hint: "Las facturas emitidas se mandan por WhatsApp a los teléfonos con check Factura." },
  ];
  return (
    <div className="bcx-card" style={{ marginTop: 14, padding: "12px 20px" }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "10px 28px", alignItems: "center" }}>
        <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: ".05em", textTransform: "uppercase", color: "#9a9e96" }}>Automatizaciones</span>
        {items.map((it) => (
          <label key={it.key} title={it.hint} style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13.5, fontWeight: 500, cursor: "pointer" }}>
            <Switch checked={!!data?.[it.key]} disabled={!data || save.isPending} onCheckedChange={(v) => save.mutate({ [it.key]: v })} data-testid={`switch-${it.key}`} />
            <span>{it.label}</span>
            <span className={`bcx-chip ${data?.[it.key] ? "on" : "off"}`}>{data?.[it.key] ? "ON" : "OFF"}</span>
          </label>
        ))}
        <span style={{ fontSize: 12, color: "#8b8f88" }}>En OFF no se manda ni factura nada (salvo el cliente PRUEBA). Al prender, solo lo que se apruebe desde ese momento.</span>
      </div>
    </div>
  );
}

function ClienteCard({ c, open, onOpen, onToggle, busy, onChanged, clientesPorTel }: {
  c: Cliente; open: boolean; onOpen: () => void; onToggle: (v: boolean) => void; busy: boolean; onChanged: () => void; clientesPorTel: Map<string, Cliente[]>;
}) {
  const n = c.contactos.length;
  return (
    <div className="bcx-card">
      <div className="bcx-row" onClick={onOpen} data-testid={`bot-card-${c.customerId}`}>
        <div className="bcx-name">{c.cliente}</div>
        <span className={`bcx-chip ${n ? "tel" : "sin"}`}><Phone className="h-3 w-3" />{n === 0 ? "sin teléfono" : n === 1 ? "1 teléfono" : `${n} teléfonos`}</span>
        <div className="bcx-switch" onClick={(e) => e.stopPropagation()}>
          <span>Bot</span>
          <Switch checked={c.botActivo} disabled={busy} onCheckedChange={onToggle} data-testid={`switch-bot-${c.customerId}`} />
        </div>
        <span className="bcx-chev">{open ? <ChevronDown className="h-[18px] w-[18px]" /> : <ChevronRight className="h-[18px] w-[18px]" />}</span>
      </div>
      {open && <ClienteDetalle c={c} onChanged={onChanged} clientesPorTel={clientesPorTel} />}
    </div>
  );
}

function ClienteDetalle({ c, onChanged, clientesPorTel }: { c: Cliente; onChanged: () => void; clientesPorTel: Map<string, Cliente[]> }) {
  const { toast } = useToast();
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [admin, setAdmin] = useState("");
  const alError = (e: any) => toast({ title: "No se pudo guardar", description: e.message, variant: "destructive" });

  const add = useMutation({
    mutationFn: (d: { phone: string; name: string | null }) => apiRequest("POST", `/api/customers/${c.customerId}/contacts`, d),
    onSuccess: () => { onChanged(); setPhone(""); setName(""); toast({ title: "Teléfono agregado" }); },
    onError: alError,
  });
  const remove = useMutation({ mutationFn: (id: number) => apiRequest("DELETE", `/api/customer-contacts/${id}`), onSuccess: () => onChanged(), onError: alError });
  const guardarAdmin = useMutation({
    mutationFn: (tel: string | null) => apiRequest("PATCH", `/api/customers/${c.customerId}`, { phone: tel }),
    onSuccess: (_r, tel) => { onChanged(); setAdmin(""); toast({ title: tel ? "Teléfono de administración guardado" : "Teléfono de administración quitado" }); },
    onError: alError,
  });
  const ocupado = add.isPending || remove.isPending || guardarAdmin.isPending;

  const adminNorm = normalizeArPhone(c.telefonoAdmin);
  const mismo = !!adminNorm && c.contactos.some((t) => t.phone === adminNorm);
  const agregarAdmin = () => {
    const tel = normalizeArPhone(admin);
    if (!tel) { toast({ title: "Teléfono inválido", description: "Tiene que quedar con 10 dígitos (área + número).", variant: "destructive" }); return; }
    guardarAdmin.mutate(tel);
  };
  const cambiarMismo = (v: boolean) => {
    if (!v) { guardarAdmin.mutate(null); return; }
    if (c.contactos.length === 0) { if (c.telefonoAdmin) add.mutate({ phone: c.telefonoAdmin, name: null }); return; }
    const tel = c.contactos[0].phone;
    if (c.telefonoAdmin && !confirm(`El teléfono de administración pasa de ${verTel(c.telefonoAdmin)} a ${verTel(tel)}. ¿Seguimos?`)) return;
    guardarAdmin.mutate(tel);
  };

  return (
    <div className="bcx-detail">
      <p className="bcx-dtitle">Teléfonos de pedidos</p>
      <div className="bcx-tels">
        {c.contactos.map((t) => {
          const otros = (clientesPorTel.get(t.phone) ?? []).filter((x) => x.customerId !== c.customerId).map((x) => x.cliente);
          return (
            <span key={t.id} className="bcx-tel">
              <Phone className="h-3.5 w-3.5 text-[#3a67a3]" />
              <span className="bcx-mono">{verTel(t.phone)}</span>
              {t.name && <span className="n">{t.name}</span>}
              {otros.length > 0 && <span className="n">· también {otros.join(", ")}</span>}
              <button type="button" title="Quitar" disabled={ocupado} onClick={() => remove.mutate(t.id)} data-testid={`remove-contact-${t.id}`}><X className="h-3.5 w-3.5" /></button>
            </span>
          );
        })}
        <span className="bcx-addtel">
          <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={c.contactos.length ? "Otro teléfono" : "11 2345 6789"} style={{ width: 140 }} data-testid={`input-phone-${c.customerId}`} />
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nombre / rol (Juan - cocina)" style={{ width: 210 }} />
          <button type="button" className="bcx-btn primary" disabled={!phone.trim() || ocupado} onClick={() => add.mutate({ phone, name: name.trim() || null })} data-testid={`add-phone-${c.customerId}`}><Plus className="h-3.5 w-3.5" /> Agregar</button>
        </span>
      </div>

      <p className="bcx-dtitle">Teléfono de administración</p>
      <label className="bcx-check">
        <input type="checkbox" checked={mismo} disabled={ocupado || (c.contactos.length === 0 && !c.telefonoAdmin)} onChange={(e) => cambiarMismo(e.target.checked)} data-testid={`mismo-telefono-${c.customerId}`} />
        Mismo teléfono para ambas cosas
      </label>
      {/* Con un solo teléfono de pedido el tilde ya lo dice; con varios se muestra cuál es */}
      {(!mismo || c.contactos.length > 1) && (
        <div className="bcx-tels">
          {c.telefonoAdmin ? (
            <span className="bcx-tel">
              <Phone className="h-3.5 w-3.5 text-[#3a67a3]" />
              <span className="bcx-mono">{verTel(c.telefonoAdmin)}</span>
              <button type="button" title="Quitar" disabled={ocupado} onClick={() => guardarAdmin.mutate(null)} data-testid={`remove-admin-${c.customerId}`}><X className="h-3.5 w-3.5" /></button>
            </span>
          ) : (
            <span className="bcx-addtel">
              <input value={admin} onChange={(e) => setAdmin(e.target.value)} placeholder="11 2345 6789" style={{ width: 140 }} data-testid={`input-admin-${c.customerId}`} />
              <button type="button" className="bcx-btn primary" disabled={!admin.trim() || ocupado} onClick={agregarAdmin} data-testid={`add-admin-${c.customerId}`}><Plus className="h-3.5 w-3.5" /> Agregar</button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// Un teléfono que mandó un pedido y no es de ningún cliente: qué escribió y a quién se lo asignás.
function NumeroCard({ n, clientes, onChanged }: { n: Numero; clientes: Cliente[]; onChanged: () => void }) {
  const { toast } = useToast();
  const hoy = diaAR(new Date());
  const [elegidos, setElegidos] = useState<number[]>([]);
  const [nombre, setNombre] = useState(n.profileName ?? "");
  const [search, setSearch] = useState("");
  const [comboOpen, setComboOpen] = useState(false);
  // Se cargan los mensajes de HOY; los anteriores quedan sin tildar (ya se entregaron o se cargaron a mano).
  const [cambiados, setCambiados] = useState<Record<number, boolean>>({});
  const tildado = (m: Mensaje) => cambiados[m.id] ?? (!!m.fecha && diaAR(m.fecha) === hoy);
  const aCargar = n.mensajes.filter(tildado);
  const comboRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!comboOpen) return;
    const h = (e: MouseEvent) => { if (!comboRef.current?.contains(e.target as Node)) setComboOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [comboOpen]);

  const assign = useMutation({
    mutationFn: () => apiRequest("POST", "/api/wa-pending/numero/assign", { phone: n.phone, customerIds: elegidos, contactName: nombre.trim() || null, messageIds: aCargar.map((m) => m.id) }).then((r) => r.json()),
    onSuccess: (r: any) => { onChanged(); toast({ title: "Número asignado", description: r.asignados ? "El pedido se carga solo en unos minutos." : undefined }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const ignore = useMutation({
    mutationFn: () => apiRequest("POST", "/api/wa-pending/numero/ignore", { phone: n.phone }),
    onSuccess: () => { onChanged(); toast({ title: "Número ignorado", description: "Si vuelve a mandar un pedido, reaparece." }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const busy = assign.isPending || ignore.isPending;
  const q = sinAcentos(search.trim());
  const results = clientes.filter((c) => !elegidos.includes(c.customerId) && (!q || sinAcentos(c.cliente).includes(q)));

  return (
    <div className="bcx-card bcx-num-card" data-testid={`numero-${n.phone}`}>
      <div className="bcx-num-head"><span className="p bcx-mono">{verTel(n.phone)}</span>{n.profileName && <span className="w">{n.profileName}</span>}</div>
      {n.mensajes.map((m) => (
        <label key={m.id} className="bcx-msg">
          <input type="checkbox" checked={tildado(m)} onChange={(e) => setCambiados((s) => ({ ...s, [m.id]: e.target.checked }))} data-testid={`msg-${m.id}`} />
          <span className="txt">{m.texto}</span>
          <span className="when">{fmtFechaHoraAR(m.fecha)}</span>
        </label>
      ))}
      <div className="bcx-asignar">
        {elegidos.map((id) => (
          <span key={id} className="bcx-tel">{clientes.find((c) => c.customerId === id)?.cliente}<button type="button" title="Quitar" onClick={() => setElegidos((s) => s.filter((x) => x !== id))}><X className="h-3.5 w-3.5" /></button></span>
        ))}
        <div className="bcx-buscar" ref={comboRef} style={{ width: 260 }}>
          <Search className="h-4 w-4" />
          <input className="bcx-input" placeholder={elegidos.length ? "Sumar otro cliente..." : "¿De qué cliente es?"} autoComplete="off" value={search} onFocus={() => setComboOpen(true)} onChange={(e) => { setSearch(e.target.value); setComboOpen(true); }} data-testid={`search-${n.phone}`} />
          {comboOpen && (
            <div className="bcx-dropdown">
              {results.length === 0 ? <div className="bcx-opt empty">Sin resultados</div> : results.map((c) => (
                <div key={c.customerId} className="bcx-opt" onMouseDown={() => { setElegidos((s) => [...s, c.customerId]); setSearch(""); setComboOpen(false); }}>{c.cliente}</div>
              ))}
            </div>
          )}
        </div>
        <input className="bcx-nombre" value={nombre} onChange={(e) => setNombre(e.target.value)} placeholder="Nombre / rol (Juan - cocina)" data-testid={`contact-name-${n.phone}`} />
        <button type="button" className="bcx-btn primary" disabled={busy || elegidos.length === 0} onClick={() => assign.mutate()} data-testid={`assign-${n.phone}`}><Check className="h-3.5 w-3.5" /> {aCargar.length ? "Asignar y cargar el pedido" : "Asignar"}</button>
        <button type="button" className="bcx-btn" disabled={busy} onClick={() => { if (confirm(`¿Ignorar ${verTel(n.phone)}?`)) ignore.mutate(); }} data-testid={`ignore-${n.phone}`}>Ignorar</button>
      </div>
    </div>
  );
}
