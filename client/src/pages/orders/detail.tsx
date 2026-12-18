import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Layout } from "@/components/layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Checkbox } from "@/components/ui/checkbox";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToast } from "@/hooks/use-toast";
import { useLocation } from "wouter";
import { ArrowLeft, Calendar, CheckCircle2, Download, AlertTriangle, Check, X, Lock, ChevronsUpDown, Trash2, Plus, Edit, Receipt, Wand2 } from "lucide-react";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel,
  AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { generateRemitoPDF, generateInvoicePDF } from "@/lib/pdf";
import { useState, useEffect } from "react";
import type { Customer, Product } from "@shared/schema";
import type { Order, OrderItem } from "@shared/schema";
import { ivaRateOf, hasIvaOn } from "@shared/iva";
import { dbEnumToCanonical, ALL_CANONICAL_UNITS } from "@shared/units";

const WhatsAppIcon = ({ className }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="currentColor">
    <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
  </svg>
);

const fmtWaPhone = (phone: string): string | null => {
  const d = phone.replace(/\D/g, "");
  if (!d) return null;
  if (d.startsWith("54")) return d;
  if (d.startsWith("0")) return "54" + d.slice(1);
  if (d.startsWith("15")) return "549" + d.slice(2);
  return "54" + d;
};

const LOW_MARGIN = 0.30;
// La tasa de IVA sale de product.iva_rate (helper compartido ivaRateOf). Ver M6.

import { fmtDecimal, fmtCantidad } from "@/lib/format";
// Montos con decimales en es-AR. Las CANTIDADES editables usan fmtCantidad (no localizado).
const fmt = (v: number, dec = 2) => fmtDecimal(v, dec);
const fmtPct = (v: number) => (v * 100).toFixed(1) + "%";
const fmtInt = (v: number) => Math.round(v).toLocaleString("es-MX");

type FullOrderItem = OrderItem & {
  overrideCostPerUnit?: string | null;
  bolsaType?: string | null;
  isBonification?: boolean | null;
  product?: (Product & { [key: string]: any }) | null;
};

type FullOrder = Order & {
  customer: Customer;
  items: FullOrderItem[];
};

type ItemDraftFields = {
  qty: string;
  unit: string;
  price: string;
  cost: string;
  productId: number | null;
};

// `orig` = valores que tenía la línea cuando el usuario empezó a editarla. Los cambios
// se detectan contra ese snapshot (no contra el pedido cacheado) y al guardar se manda
// SOLO lo que el usuario cambió: si tocó la cantidad no viaja el precio, así un precio
// propagado desde otro pedido del grupo no se pisa con el que la pantalla tenía en memoria.
type ItemDraft = ItemDraftFields & { orig: ItemDraftFields };

type CalcItem = {
  id: number;
  item: FullOrderItem;
  name: string;
  qty: number;
  unit: string;
  pricePerUnit: number | null;
  hasPrice: boolean;
  subtotal: number;
  totalConIva: number;
  ivaRate: number;
  costPerUnit: number;
  effectiveCostPerUnit: number;
  hasOverride: boolean;
  totalCompra: number;
  base: number;
  diferencia: number;
  pct: number;
  isLowMargin: boolean;
  bolsaType: string | null;
  isBonification: boolean;
};

type StockIssue = {
  itemId: number;
  productId: number;
  productName: string;
  orderedQty: number;
  orderedUnit: string;
  orderedQtyBase: number;
  availableQtyBase: number;
  availableQtyDisplay: number;
  wpu: number;
  status: "zero" | "insufficient";
  knownCostBase: number;
};

type ApprovalDecision = "zero" | "rinde" | "prorate";

type StockIssueState = {
  queue: StockIssue[];
  decisions: Record<number, ApprovalDecision>;
} | null;

function draftFieldsFromCalc(calc: CalcItem): ItemDraftFields {
  return {
    qty: fmtCantidad(calc.qty),
    unit: dbEnumToCanonical(calc.unit),
    price: calc.hasPrice ? String(Math.round(calc.pricePerUnit!)) : "",
    cost: String(Math.round(calc.effectiveCostPerUnit)),
    productId: calc.item.productId ?? null,
  };
}

// Campos que el usuario cambió respecto al snapshot de inicio de edición.
function changedDraftFields(draft: ItemDraft): (keyof ItemDraftFields)[] {
  const keys: (keyof ItemDraftFields)[] = ["qty", "unit", "price", "cost", "productId"];
  return keys.filter((k) => draft[k] !== draft.orig[k]);
}

function hasDraftChanges(draft: ItemDraft, _calc: CalcItem): boolean {
  return changedDraftFields(draft).length > 0;
}

// ─── ProductCombobox ───────────────────────────────────────────────────────────
function ProductCombobox({
  value,
  onSelect,
  allProducts,
  currentName,
}: {
  value: number | null;
  onSelect: (id: number | null, name: string) => void;
  allProducts: Product[];
  currentName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const selected = allProducts.find((p) => p.id === value);
  const filtered = allProducts
    .filter((p) => p.active && p.name.toLowerCase().includes(search.toLowerCase()))
    .slice(0, 30);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="h-7 text-xs justify-between px-2 min-w-[140px] max-w-[200px]"
        >
          <span className="truncate">{selected?.name ?? currentName ?? "Sin producto"}</span>
          <ChevronsUpDown className="ml-1 h-3 w-3 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[240px] p-0" align="start">
        <Command shouldFilter={false}>
          <CommandInput
            placeholder="Buscar producto..."
            value={search}
            onValueChange={setSearch}
            className="h-8 text-xs"
          />
          <CommandList className="max-h-48">
            <CommandEmpty className="py-2 text-xs text-center text-muted-foreground">Sin resultados</CommandEmpty>
            {filtered.map((p) => (
              <CommandItem
                key={p.id}
                value={p.name}
                onSelect={() => {
                  onSelect(p.id, p.name);
                  setOpen(false);
                  setSearch("");
                }}
                className="text-xs"
              >
                {p.name}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

// ─── ItemRow ───────────────────────────────────────────────────────────────────
// ─── "Pasar pedido": elegir otra fecha de entrega y confirmar ───
function PasarPedidoBlock({ orderId, fechaActual }: { orderId: number; fechaActual: string }) {
  const { toast } = useToast();
  const [abierto, setAbierto] = useState(false);
  const [fecha, setFecha] = useState(fechaActual);
  useEffect(() => setFecha(fechaActual), [fechaActual]);
  const mover = useMutation({
    mutationFn: () => apiRequest("PATCH", `/api/orders/${orderId}/order-date`, { date: fecha }).then((r) => r.json()),
    onSuccess: (r: { note: string }) => { setAbierto(false); queryClient.invalidateQueries({ queryKey: ["/api/orders", orderId] }); queryClient.invalidateQueries({ queryKey: ["/api/orders"] }); queryClient.invalidateQueries({ queryKey: ["/api/load-list"] }); toast({ title: r.note }); },
    onError: (e: any) => toast({ title: "No se pudo pasar el pedido", description: e.message, variant: "destructive" }),
  });
  const lindo = (iso: string) => iso.split("-").reverse().join("/");
  return (
    <div className="col-span-2 sm:col-span-4 flex flex-wrap items-center gap-3 rounded-md border border-border px-3 py-2">
      <p className="text-xs text-muted-foreground uppercase tracking-wide">Fecha de entrega</p>
      <span className="text-sm font-medium">{lindo(fechaActual)}</span>
      {!abierto ? (
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAbierto(true)} data-testid="button-pasar-pedido"><Calendar className="h-3.5 w-3.5 mr-1" /> Pasar pedido</Button>
      ) : (
        <>
          <input type="date" className="h-7 rounded-md border border-input bg-background px-2 text-xs" value={fecha} onChange={(e) => setFecha(e.target.value)} data-testid="input-pasar-fecha" />
          <Button size="sm" className="h-7 text-xs" disabled={!fecha || fecha === fechaActual || mover.isPending} onClick={() => mover.mutate()} data-testid="button-confirmar-pasar">{mover.isPending ? "Pasando…" : `Confirmar: pasar al ${fecha ? lindo(fecha) : "…"}`}</Button>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => { setAbierto(false); setFecha(fechaActual); }}>Cancelar</Button>
        </>
      )}
    </div>
  );
}

// ─── A-13: estado del envío del remito por WhatsApp + reenvío ───
type Outbound = { id: number; phone: string; status: string; error: string | null; sentAt: string | null; createdAt: string; fileName: string | null };
function RemitoEnvioBlock({ orderId }: { orderId: number }) {
  const { toast } = useToast();
  const { data: envios = [] } = useQuery<Outbound[]>({ queryKey: ["/api/wa-outbound", "remito", orderId], queryFn: () => fetch(`/api/wa-outbound?kind=remito&refId=${orderId}`, { credentials: "include" }).then((r) => r.json()), refetchInterval: 15000 });
  const reenviar = useMutation({
    mutationFn: () => apiRequest("POST", `/api/orders/${orderId}/send-remito`, {}).then((r) => r.json()),
    onSuccess: (r: { enviados: number; errores: string[] }) => { queryClient.invalidateQueries({ queryKey: ["/api/wa-outbound", "remito", orderId] }); toast(r.enviados ? { title: `Remito enviado a ${r.enviados} número(s)` } : { title: "No se pudo enviar", description: r.errores.join(" · ") || "sin teléfonos con check Remito", variant: "destructive" }); },
    onError: (e: any) => toast({ title: "No se pudo enviar", description: e.message, variant: "destructive" }),
  });
  const fmtHora = (iso: string | null) => iso ? new Date(iso).toLocaleTimeString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", minute: "2-digit" }) : "";
  const ultimos = new Map<string, Outbound>();
  for (const e of [...envios].reverse()) ultimos.set(e.phone, e); // último estado por teléfono
  const lista = Array.from(ultimos.values());
  return (
    <div className="col-span-2 sm:col-span-4 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-border px-3 py-2">
      <p className="text-xs text-muted-foreground uppercase tracking-wide">Remito por WhatsApp</p>
      {lista.length === 0 && <span className="text-xs text-muted-foreground">Sin envíos todavía.</span>}
      {lista.map((e) => (
        <span key={e.id} className={`text-xs ${e.status === "sent" ? "text-green-700 dark:text-green-400" : e.status === "error" ? "text-destructive" : "text-muted-foreground"}`} title={e.error ?? undefined}>
          {e.status === "sent" ? `Remito enviado ✓ ${fmtHora(e.sentAt)}` : e.status === "error" ? `Error: ${e.error ?? "no se pudo enviar"}` : "Enviando…"}
          <span className="text-muted-foreground"> · {e.phone === "-" ? "" : e.phone}</span>
        </span>
      ))}
      <Button size="sm" variant="outline" className="h-7 text-xs" disabled={reenviar.isPending} onClick={() => reenviar.mutate()} data-testid="button-resend-remito">
        {reenviar.isPending ? "Enviando…" : lista.some((e) => e.status === "sent") ? "Reenviar remito corregido" : "Enviar remito por WhatsApp"}
      </Button>
    </div>
  );
}

// ─── A-13: nota de crédito por diferencia (el pedido facturado se modificó y vale menos) ───
function NcDiferenciaBlock({ orderId }: { orderId: number }) {
  const { toast } = useToast();
  const { data: invs = [] } = useQuery<{ id: number; invoiceNumber: string }[]>({ queryKey: ["/api/invoices", "order", orderId], queryFn: () => fetch(`/api/invoices?orderId=${orderId}`, { credentials: "include" }).then((r) => r.json()) });
  const inv = invs[0];
  const { data: diff } = useQuery<{ total: number; iva: number; acreditado: number } | null>({ queryKey: ["/api/invoices", inv?.id, "diferencia"], enabled: !!inv, queryFn: () => fetch(`/api/invoices/${inv!.id}/diferencia`, { credentials: "include" }).then((r) => r.json()) });
  const emitir = useMutation({
    mutationFn: () => apiRequest("POST", `/api/invoices/${inv!.id}/credit-note-diff`, {}).then((r) => r.json()),
    onSuccess: (nc: any) => { queryClient.invalidateQueries({ queryKey: ["/api/invoices"] }); toast({ title: `Nota de crédito ${nc.creditNoteNumber} emitida`, description: "Se envía sola a los teléfonos con check Factura." }); },
    onError: (e: any) => toast({ title: "No se pudo emitir la nota de crédito", description: e.message, variant: "destructive" }),
  });
  if (!inv || !diff || !(diff.total > 0)) return null;
  return (
    <div className="col-span-2 sm:col-span-4 flex flex-wrap items-center gap-3 rounded-md border border-orange-300 bg-orange-50 dark:bg-orange-900/20 px-3 py-2">
      <p className="text-sm text-foreground">El pedido se modificó después de facturar ({inv.invoiceNumber}): hoy vale <b>${fmtInt(diff.total)}</b> menos de lo facturado{diff.acreditado > 0 ? ` (ya acreditado $${fmtInt(diff.acreditado)})` : ""}.</p>
      <Button size="sm" variant="outline" className="h-7 text-xs border-orange-400" disabled={emitir.isPending} onClick={() => emitir.mutate()} data-testid="button-nc-diferencia">
        {emitir.isPending ? "Emitiendo…" : `Emitir nota de crédito por $${fmtInt(diff.total)}`}
      </Button>
    </div>
  );
}

function ItemRow({
  calc,
  allProducts,
  hasIva,
  isDraft,
  isApproved,
  hasBolsaFv,
  isEditing,
  draft,
  isSaving,
  onStartEdit,
  onFieldChange,
  onSave,
  onCancel,
  onDelete,
  onProductSelect,
  onBolsaToggle,
  onAliasSave,
  onConfirmDuda,
  dudaN,
}: {
  calc: CalcItem;
  allProducts: Product[];
  hasIva: boolean;
  isDraft: boolean;
  isApproved: boolean;
  hasBolsaFv: boolean;
  isEditing: boolean;
  draft: ItemDraft | undefined;
  isSaving: boolean;
  onStartEdit: () => void;
  onFieldChange: (field: keyof ItemDraftFields, value: string | number | null) => void;
  onSave: () => void;
  onCancel: () => void;
  onDelete: (itemId: number) => void;
  onProductSelect: (productId: number | null) => void;
  onBolsaToggle: (type: "bolsa" | "bolsa_propia") => void;
  onAliasSave: (alias: string | null) => void;
  onConfirmDuda: () => void;
  dudaN: number | null;
}) {
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  // A-01: línea cargada por el bot con duda (parse_status = 'duda'); se limpia al confirmarla o al editarla.
  // El detalle ("qué escribió el cliente") va en la lista "Dudas del bot" arriba de la tabla; acá solo el número.
  const esDuda = dudaN != null;
  const textoCliente = ((calc.item as any).rawProductName ?? "").trim() || null;
  const [aliasOpen, setAliasOpen] = useState(false);
  const alias = (calc.item.aliasNombre ?? "").trim() || null;
  const [aliasInput, setAliasInput] = useState(alias ?? "");
  useEffect(() => { setAliasInput(alias ?? ""); }, [alias, aliasOpen]);
  const canEdit = isDraft || isApproved;
  const isDirty = !!draft && hasDraftChanges(draft, calc);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); onSave(); }
    if (e.key === "Escape") { onCancel(); }
  };

  // Live-compute subtotal/iva from draft for display while editing
  const liveQty = isEditing && draft ? parseFloat(draft.qty) || 0 : calc.qty;
  const livePrice = isEditing && draft ? parseFloat(draft.price) || 0 : calc.pricePerUnit ?? 0;
  const liveSubtotal = liveQty * livePrice;
  const liveTotalConIva = liveSubtotal * (1 + calc.ivaRate);

  const rowBg = isEditing
    ? "bg-blue-50/30 dark:bg-blue-900/10 ring-1 ring-inset ring-blue-200/60 dark:ring-blue-800/50"
    : isDirty
    ? "bg-amber-50/60 dark:bg-amber-900/15"
    : esDuda
    ? "bg-yellow-100/70 dark:bg-yellow-900/25"
    : !calc.hasPrice
    ? "bg-yellow-50/30 dark:bg-yellow-900/10"
    : calc.isLowMargin
    ? "bg-destructive/5"
    : "";

  return (
    <tr
      className={`border-b border-border last:border-0 group ${rowBg} hover:bg-muted/20 transition-colors`}
      data-testid={`row-item-${calc.id}`}
    >
      {/* Qty */}
      <td className="py-2 px-2 font-medium text-foreground whitespace-nowrap text-xs">
        {isEditing && draft ? (
          <Input
            type="number"
            value={draft.qty}
            onChange={(e) => onFieldChange("qty", e.target.value)}
            onKeyDown={onKeyDown}
            step="0.01" min="0"
            className="h-7 w-16 text-xs px-1.5 py-0"
            autoFocus
          />
        ) : (
          <span
            className={canEdit ? "cursor-pointer hover:underline" : ""}
            onClick={canEdit ? onStartEdit : undefined}
          >
            {fmtCantidad(calc.qty)}
          </span>
        )}
      </td>

      {/* Unit */}
      <td className="py-2 px-2 text-muted-foreground whitespace-nowrap text-xs">
        {isEditing && draft ? (
          <Select value={draft.unit} onValueChange={(v) => onFieldChange("unit", v)}>
            <SelectTrigger className="h-7 w-24 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              {ALL_CANONICAL_UNITS.map((u) => (
                <SelectItem key={u} value={u}>{u}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <span
            className={canEdit ? "cursor-pointer hover:underline" : ""}
            onClick={canEdit ? onStartEdit : undefined}
          >
            {calc.unit}
          </span>
        )}
      </td>

      {/* Product */}
      <td className="py-2 px-2 text-xs">
        <div className="flex items-center gap-1.5 flex-wrap">
          {isEditing && draft ? (
            <ProductCombobox
              value={draft.productId}
              onSelect={(id, name) => onProductSelect(id)}
              allProducts={allProducts}
              currentName={calc.item.product?.name}
            />
          ) : (
            <span
              className={`font-medium ${alias ? "text-violet-700 dark:text-violet-300" : calc.item.product ? "text-foreground" : "text-muted-foreground italic"} ${canEdit ? "cursor-pointer hover:underline" : ""}`}
              onClick={canEdit ? onStartEdit : undefined}
              title={alias ? `Nombre real: ${calc.name}` : undefined}
            >
              {alias ?? calc.name}
            </span>
          )}
          {alias && !isEditing && (
            <span className="inline-flex items-center gap-0.5 text-[9px] py-0 px-1 rounded bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300 border border-violet-200 dark:border-violet-800">
              <Wand2 className="h-2.5 w-2.5" /> alias
            </span>
          )}
          {esDuda && !isEditing && (
            <span
              className="inline-flex items-center gap-0.5 text-[9px] font-semibold py-0 px-1 rounded bg-yellow-200 text-yellow-900 dark:bg-yellow-900/50 dark:text-yellow-200 border border-yellow-300 dark:border-yellow-700"
              title={textoCliente ? `El cliente escribió: "${textoCliente}"` : "El bot no estuvo seguro de esta línea"}
            >
              <AlertTriangle className="h-2.5 w-2.5" /> duda {dudaN}
            </span>
          )}
          {/* Varita: alias de nombre para remito/factura (NO cambia producto/stock/costo) */}
          {canEdit && (
            <Popover open={aliasOpen} onOpenChange={setAliasOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title={alias ? `Sale como "${alias}" en remito y factura` : "Poner nombre alias para remito y factura"}
                  className={`inline-flex items-center justify-center h-5 w-5 rounded shrink-0 transition-colors ${alias ? "text-violet-600 bg-violet-100 dark:text-violet-300 dark:bg-violet-900/40" : "text-muted-foreground hover:text-violet-600 hover:bg-violet-50 dark:hover:bg-violet-900/20"}`}
                >
                  <Wand2 className="h-3 w-3" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-72 p-3" align="start">
                <div className="flex items-start justify-between gap-2 mb-1">
                  <p className="text-xs font-semibold">Alias de nombre</p>
                  <button type="button" onClick={() => setAliasOpen(false)}
                    title="Cerrar sin guardar"
                    className="text-muted-foreground hover:text-foreground -mt-0.5">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <p className="text-[10px] text-muted-foreground mb-2 leading-snug">
                  Solo cambia cómo figura en el <b>remito</b> y la <b>factura</b>. El producto real, el stock y el costo no se tocan.
                </p>
                <p className="text-[10px] text-muted-foreground mb-2">Producto real: <span className="font-medium text-foreground">{calc.name}</span></p>
                <Input
                  autoFocus
                  value={aliasInput}
                  onChange={(e) => setAliasInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); onAliasSave(aliasInput.trim() || null); setAliasOpen(false); }
                    if (e.key === "Escape") { e.preventDefault(); setAliasOpen(false); }
                  }}
                  placeholder={calc.name}
                  className="h-8 text-xs mb-2"
                />
                <div className="flex items-center justify-between gap-2">
                  {alias ? (
                    <Button type="button" variant="ghost" size="sm" className="h-7 text-xs text-destructive hover:text-destructive"
                      onClick={() => { onAliasSave(null); setAliasOpen(false); }}>
                      Quitar alias
                    </Button>
                  ) : <span />}
                  <Button type="button" size="sm" className="h-7 text-xs"
                    onClick={() => { onAliasSave(aliasInput.trim() || null); setAliasOpen(false); }}>
                    Guardar
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          )}
          {alias && !isEditing && (
            <span className="text-[10px] text-muted-foreground italic whitespace-nowrap">real: {calc.name}</span>
          )}
          {!calc.item.product && !isEditing && <Badge variant="outline" className="text-[9px] py-0">Sin producto</Badge>}
          {calc.isLowMargin && <Badge variant="destructive" className="text-[9px] py-0 px-1">Margen bajo</Badge>}
          {(calc.bolsaType === "bolsa" || calc.bolsaType === "bolsa_propia") && (
            <Badge variant="outline" className="text-[9px] py-0 px-1 text-green-600 border-green-300">
              {calc.bolsaType === "bolsa_propia" ? "Bolsa propia" : "Bolsa"}
            </Badge>
          )}
          {calc.isBonification && (
            <Badge variant="outline" className="text-[9px] py-0 px-1 text-purple-600 border-purple-300">
              Bonificación
            </Badge>
          )}
          {hasIva && calc.hasPrice && (
            <span className="text-[10px] text-muted-foreground">IVA {(calc.ivaRate * 100).toFixed(1)}%</span>
          )}
          {hasBolsaFv && (
            <div className="flex items-center gap-1 ml-1">
              <button
                onClick={() => onBolsaToggle("bolsa")}
                disabled={isSaving}
                className={`flex items-center gap-0.5 text-[10px] rounded px-1 py-0.5 border transition-colors ${calc.bolsaType === "bolsa" ? "bg-green-100 border-green-400 text-green-700 dark:bg-green-900/30 dark:text-green-400" : "border-border text-muted-foreground hover:border-green-400"}`}
              >
                <span>Bolsa</span>
              </button>
              <button
                onClick={() => onBolsaToggle("bolsa_propia")}
                disabled={isSaving}
                className={`flex items-center gap-0.5 text-[10px] rounded px-1 py-0.5 border transition-colors ${calc.bolsaType === "bolsa_propia" ? "bg-blue-100 border-blue-400 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400" : "border-border text-muted-foreground hover:border-blue-400"}`}
              >
                <span>Bolsa propia</span>
              </button>
            </div>
          )}
          {isDirty && !isEditing && (
            <span className="text-[9px] text-amber-600 dark:text-amber-400 font-medium">● sin guardar</span>
          )}
        </div>
      </td>

      {/* Price */}
      <td className="py-2 px-2 text-right whitespace-nowrap text-xs">
        {isEditing && draft ? (
          <Input
            type="number"
            value={draft.price}
            onChange={(e) => onFieldChange("price", e.target.value)}
            onKeyDown={onKeyDown}
            step="1" min="0"
            className="h-7 w-24 text-xs px-1.5 py-0 text-right"
            placeholder="Precio"
          />
        ) : calc.isBonification ? (
          <span
            className={`text-purple-600 dark:text-purple-400 ${canEdit ? "cursor-pointer hover:underline" : ""}`}
            onClick={canEdit ? onStartEdit : undefined}
          >$0</span>
        ) : !calc.hasPrice ? (
          <Badge
            variant="destructive"
            className={`text-[9px] ${canEdit ? "cursor-pointer" : ""}`}
            onClick={canEdit ? onStartEdit : undefined}
          >Sin precio</Badge>
        ) : (
          <span
            className={`text-foreground ${canEdit ? "cursor-pointer hover:underline" : ""}`}
            onClick={canEdit ? onStartEdit : undefined}
          >
            ${fmtInt(calc.pricePerUnit!)}
          </span>
        )}
      </td>

      {/* Subtotal */}
      <td className="py-2 px-2 text-right text-foreground whitespace-nowrap text-xs">
        {liveSubtotal > 0 ? `$${fmtInt(liveSubtotal)}` : <span className="text-muted-foreground">—</span>}
      </td>

      {hasIva && (
        <td className="py-2 px-2 text-right font-semibold text-primary whitespace-nowrap text-xs">
          {liveTotalConIva > 0 ? `$${fmtInt(liveTotalConIva)}` : <span className="text-muted-foreground">—</span>}
        </td>
      )}

      {/* Cost */}
      <td className="py-2 px-2 text-right text-muted-foreground whitespace-nowrap border-l border-border text-xs">
        {isEditing && draft ? (
          <Input
            type="number"
            value={draft.cost}
            onChange={(e) => onFieldChange("cost", e.target.value)}
            onKeyDown={onKeyDown}
            step="1" min="0"
            className="h-7 w-24 text-xs px-1.5 py-0 text-right"
            placeholder="Costo"
          />
        ) : (
          <>
            <span
              className={canEdit ? "cursor-pointer hover:underline" : ""}
              onClick={canEdit ? onStartEdit : undefined}
            >
              ${fmtInt(calc.effectiveCostPerUnit)}
            </span>
            {calc.hasOverride && (
              <Badge variant="outline" className="text-[8px] py-0 px-1 ml-1 text-orange-600 border-orange-300">{calc.item.costoSinStock ? "Manual · sin stock" : "Manual"}</Badge>
            )}
          </>
        )}
      </td>

      <td className="py-2 px-2 text-right text-muted-foreground whitespace-nowrap text-xs">${fmtInt(calc.totalCompra)}</td>
      <td className={`py-2 px-2 text-right font-semibold whitespace-nowrap text-xs ${!calc.hasPrice ? "text-muted-foreground" : calc.diferencia >= 0 ? "text-green-600 dark:text-green-400" : "text-destructive"}`}>
        {calc.hasPrice ? `$${fmtInt(calc.diferencia)}` : "—"}
      </td>
      <td className={`py-2 px-2 text-right font-bold whitespace-nowrap text-xs ${!calc.hasPrice ? "text-muted-foreground" : calc.isLowMargin ? "text-destructive" : "text-green-600 dark:text-green-400"}`}>
        {calc.hasPrice ? fmtPct(calc.pct) : "—"}
      </td>

      {/* Actions */}
      <td className="py-2 px-2 text-center w-14">
        {isEditing ? (
          <div className="flex items-center gap-0.5 justify-center">
            <button
              onClick={onSave}
              disabled={isSaving}
              className="p-0.5 rounded hover:bg-green-100 dark:hover:bg-green-900/30 text-green-600 disabled:opacity-50"
              title="Guardar (Enter)"
            >
              <Check className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={onCancel}
              className="p-0.5 rounded hover:bg-muted text-muted-foreground"
              title="Cancelar (Esc)"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        ) : (
          <div className={`flex items-center gap-0.5 justify-center transition-opacity ${esDuda ? "" : "opacity-0 group-hover:opacity-100"}`}>
            {esDuda && canEdit && (
              <button
                onClick={onConfirmDuda}
                disabled={isSaving}
                className="p-0.5 rounded bg-green-100 hover:bg-green-200 dark:bg-green-900/30 dark:hover:bg-green-900/50 text-green-700 dark:text-green-400 disabled:opacity-50"
                title="Está bien así: marcar la duda como revisada"
                data-testid={`button-confirm-duda-${calc.id}`}
              >
                <Check className="h-3.5 w-3.5" />
              </button>
            )}
            {canEdit && (
              <button
                onClick={onStartEdit}
                className="p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground"
                title="Editar"
                data-testid={`button-edit-row-${calc.id}`}
              >
                <Edit className="h-3 w-3" />
              </button>
            )}
            <Popover open={showDeleteConfirm} onOpenChange={setShowDeleteConfirm}>
              <PopoverTrigger asChild>
                <button
                  className="p-0.5 rounded hover:bg-destructive/10 text-destructive"
                  title="Eliminar"
                  data-testid={`button-delete-row-${calc.id}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-auto p-3" align="end" side="left">
                <p className="text-xs font-medium mb-1">¿Eliminar esta línea?</p>
                {isApproved && (
                  <p className="text-[10px] text-muted-foreground mb-2">Se restituirá el stock.</p>
                )}
                <div className="flex gap-1.5">
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-6 text-xs px-2"
                    onClick={() => { setShowDeleteConfirm(false); onDelete(calc.id); }}
                  >
                    Sí
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-6 text-xs px-2"
                    onClick={() => setShowDeleteConfirm(false)}
                  >
                    No
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        )}
      </td>
    </tr>
  );
}

// ─── AddItemRow ─────────────────────────────────────────────────────────────────
function AddItemRow({
  orderId,
  customerId,
  allProducts,
  hasIva,
  hasBolsaFv,
  onDone,
}: {
  orderId: number;
  customerId: number;
  allProducts: Product[];
  hasIva: boolean;
  hasBolsaFv: boolean;
  onDone: () => void;
}) {
  const { toast } = useToast();
  const [qty, setQty] = useState("");
  const [unit, setUnit] = useState("KG");
  const [productId, setProductId] = useState<number | null>(null);
  const [price, setPrice] = useState("");
  const [bolsaType, setBolsaType] = useState<string | null>(null);

  const addMutation = useMutation({
    mutationFn: (data: any) => apiRequest("POST", `/api/orders/${orderId}/items`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", orderId] });
      toast({ title: "Línea agregada" });
      onDone();
    },
    onError: (e: any) => toast({ title: "Error al agregar", description: e.message, variant: "destructive" }),
  });

  const fetchLastPrice = async (id: number, currentUnit: string) => {
    try {
      const res = await fetch(`/api/products/${id}/last-price?customerId=${customerId}&unit=${encodeURIComponent(currentUnit)}`, { credentials: "include" });
      if (res.ok) {
        const data = await res.json();
        if (data?.price != null) setPrice(String(Math.round(parseFloat(data.price))));
      }
    } catch { /* noop */ }
  };

  const handleProductSelect = async (id: number | null, _name: string) => {
    setProductId(id);
    if (id) await fetchLastPrice(id, unit);
  };

  const handleSave = async () => {
    const q = parseFloat(qty);
    if (isNaN(q) || q <= 0) { toast({ title: "Cantidad inválida", variant: "destructive" }); return; }
    if (productId) {
      try { await apiRequest("POST", `/api/products/${productId}/units`, { unit }); } catch { /* ya existe */ }
    }
    addMutation.mutate({
      productId: productId ?? null,
      quantity: String(q),
      unit,
      pricePerUnit: price || null,
      bolsaType: bolsaType || null,
    });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") { e.preventDefault(); handleSave(); }
    if (e.key === "Escape") onDone();
  };

  return (
    <tr className="border-b border-border bg-green-50/20 dark:bg-green-900/10">
      <td className="py-1.5 px-2">
        <Input type="number" value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={onKeyDown} step="1" min="0" className="h-7 w-16 text-xs px-1.5 py-0" placeholder="Cant." autoFocus />
      </td>
      <td className="py-1.5 px-2">
        <Select value={unit} onValueChange={(u) => { setUnit(u); if (productId) fetchLastPrice(productId, u); }}>
          <SelectTrigger className="h-7 w-24 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            {ALL_CANONICAL_UNITS.map((u) => (
              <SelectItem key={u} value={u}>{u}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </td>
      <td className="py-1.5 px-2">
        <div className="flex items-center gap-2 flex-wrap">
          <ProductCombobox value={productId} onSelect={handleProductSelect} allProducts={allProducts} />
          {hasBolsaFv && (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setBolsaType(bolsaType === "bolsa" ? null : "bolsa")}
                className={`text-[10px] rounded px-1 py-0.5 border transition-colors ${bolsaType === "bolsa" ? "bg-green-100 border-green-400 text-green-700" : "border-border text-muted-foreground"}`}
              >Bolsa</button>
              <button
                type="button"
                onClick={() => setBolsaType(bolsaType === "bolsa_propia" ? null : "bolsa_propia")}
                className={`text-[10px] rounded px-1 py-0.5 border transition-colors ${bolsaType === "bolsa_propia" ? "bg-blue-100 border-blue-400 text-blue-700" : "border-border text-muted-foreground"}`}
              >Bolsa propia</button>
            </div>
          )}
        </div>
      </td>
      <td className="py-1.5 px-2">
        <div className="flex items-center gap-0.5">
          <span className="text-xs text-muted-foreground">$</span>
          <Input type="number" value={price} onChange={(e) => setPrice(e.target.value)} onKeyDown={onKeyDown} step="1" min="0" className="h-7 w-24 text-xs px-1.5 py-0" placeholder="Precio" />
        </div>
      </td>
      <td className="py-1.5 px-2 text-right text-xs text-muted-foreground">
        {price && qty ? `$${fmtInt(parseFloat(qty) * parseFloat(price))}` : "—"}
      </td>
      {hasIva && <td />}
      <td className="border-l border-border" />
      <td /><td /><td />
      <td className="py-1.5 px-2">
        <div className="flex items-center gap-1">
          <button onClick={handleSave} disabled={addMutation.isPending} className="p-1 rounded hover:bg-green-100 dark:hover:bg-green-900 text-green-600">
            <Check className="h-3.5 w-3.5" />
          </button>
          <button onClick={onDone} className="p-1 rounded hover:bg-muted text-muted-foreground">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </td>
    </tr>
  );
}

// ─── Main Page ─────────────────────────────────────────────────────────────────
export default function OrderDetailPage({ id }: { id: number }) {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [lowMarginOk, setLowMarginOk] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [addingItem, setAddingItem] = useState(false);
  const [hidePrecios, setHidePrecios] = useState(false);

  // ── Edit state ────────────────────────────────────────────────────────────
  const [drafts, setDrafts] = useState<Record<number, ItemDraft>>({});
  const [editingId, setEditingId] = useState<number | null>(null);
  // Bonification (price=0) dialog queue
  type BonifItem = { itemId: number; productName: string; patch: { itemId: number; data: Record<string, any> } };
  type BonifState = { queue: BonifItem[]; resolved: { itemId: number; data: Record<string, any> }[]; others: { itemId: number; data: Record<string, any> }[] } | null;
  const [bonifState, setBonifState] = useState<BonifState>(null);
  // Costo manual (18/12): por cada línea con costo tipeado se pregunta si se deja sin modificar stock
  type ItemPatch = { itemId: number; data: Record<string, any> };
  const [costoManual, setCostoManual] = useState<{ queue: { itemId: number; name: string; cost: string; unit: string }[]; patches: ItemPatch[]; calcs: CalcItem[] } | null>(null);
  const [stockIssueState, setStockIssueState] = useState<StockIssueState>(null);
  const [isApproving, setIsApproving] = useState(false);
  // Remito num inline edit
  const [editingRemitoNum, setEditingRemitoNum] = useState(false);
  const [remitoNumInput, setRemitoNumInput] = useState("");
  // Invoice dialog
  const [invoiceDialog, setInvoiceDialog] = useState(false);
  const [invoiceForm, setInvoiceForm] = useState<{ type: "A" | "B" | "C"; description: string; condicionIva: number; detailMode: "completo" | "agrupado"; ivaIncluido: boolean }>({ type: "A", description: "", condicionIva: 1, detailMode: "agrupado", ivaIncluido: false });
  const [emittedInvoice, setEmittedInvoice] = useState<{ id: number; number: string } | null>(null);
  // WhatsApp dialog
  const [waDialog, setWaDialog] = useState(false);
  const [waOption, setWaOption] = useState<"remito" | "factura" | "ambos">("remito");
  const [waMessage, setWaMessage] = useState("");
  const [waSending, setWaSending] = useState(false);

  // ── Mutations ─────────────────────────────────────────────────────────────
  const deleteMutation = useMutation({
    mutationFn: () => apiRequest("DELETE", `/api/orders/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/load-list"] });
      toast({ title: "Pedido eliminado" });
      setLocation("/orders");
    },
    onError: (e: any) => {
      toast({ title: "Error al eliminar", description: e.message, variant: "destructive" });
    },
  });

  // A-01: confirmar una línea en duda del bot ("está bien así")
  const confirmDudaMutation = useMutation({
    mutationFn: (itemId: number) => apiRequest("PATCH", `/api/orders/${id}/items/${itemId}`, { parseStatus: "ok" }),
    onMutate: async (itemId) => {
      // Optimista: la fila deja de estar en amarillo al instante
      await queryClient.cancelQueries({ queryKey: ["/api/orders", id] });
      const prev = queryClient.getQueryData<FullOrder>(["/api/orders", id]);
      if (prev) queryClient.setQueryData<FullOrder>(["/api/orders", id], { ...prev, items: prev.items.map((it) => it.id === itemId ? { ...it, parseStatus: "ok" } as any : it) });
      return { prev };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
      toast({ title: "Duda revisada y guardada" });
    },
    onError: (e: any, _itemId, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["/api/orders", id], ctx.prev);
      toast({ title: "No se pudo confirmar la línea", description: e.message, variant: "destructive" });
    },
  });

  const deleteItemMutation = useMutation({
    mutationFn: (itemId: number) => apiRequest("DELETE", `/api/orders/${id}/items/${itemId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
      toast({ title: "Línea eliminada" });
    },
    onError: (e: any) => toast({ title: "Error al eliminar línea", description: e.message, variant: "destructive" }),
  });

  const invoiceMutation = useMutation({
    mutationFn: (body: { orderId: number; invoiceType: string; description: string; condicionIva: number; ivaIncluido: boolean; detailMode: string }) =>
      apiRequest("POST", "/api/invoices/create", body).then((r) => r.json()),
    onSuccess: (inv) => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
      setEmittedInvoice({ id: inv.id, number: inv.invoiceNumber });
      setInvoiceDialog(false);
      toast({ title: `Factura ${inv.invoiceNumber} emitida` });
    },
    onError: (e: any) => toast({ title: "Error al emitir factura", description: e.message, variant: "destructive" }),
  });

  const saveAllMutation = useMutation({
    mutationFn: async (patches: { itemId: number; data: Record<string, any> }[]) => {
      // Sequential (not parallel) to avoid race condition on orders.total recalculation
      for (const { itemId, data } of patches) {
        await apiRequest("PATCH", `/api/orders/${id}/items/${itemId}`, data);
      }
    },
    onMutate: async (patches) => {
      await queryClient.cancelQueries({ queryKey: ["/api/orders", id] });
      const snapshot = queryClient.getQueryData(["/api/orders", id]);
      queryClient.setQueryData(["/api/orders", id], (old: FullOrder | undefined) => {
        if (!old) return old;
        const patchMap = new Map(patches.map((p) => [p.itemId, p.data]));
        return {
          ...old,
          items: old.items.map((item) => {
            const patch = patchMap.get(item.id);
            if (!patch) return item;
            return {
              ...item,
              quantity: patch.quantity ?? item.quantity,
              unit: patch.unit ?? item.unit,
              pricePerUnit: patch.pricePerUnit !== undefined ? patch.pricePerUnit : item.pricePerUnit,
              overrideCostPerUnit: patch.overrideCostPerUnit !== undefined ? patch.overrideCostPerUnit : item.overrideCostPerUnit,
              costoSinStock: patch.costoSinStock !== undefined ? patch.costoSinStock : item.costoSinStock,
              productId: patch.productId !== undefined ? patch.productId : item.productId,
            };
          }),
        };
      });
      return { snapshot };
    },
    onError: (e: any, _patches, ctx: any) => {
      if (ctx?.snapshot) queryClient.setQueryData(["/api/orders", id], ctx.snapshot);
      toast({ title: "Error al guardar", description: e.message, variant: "destructive" });
    },
    onSuccess: () => {
      setDrafts({});
      setEditingId(null);
      toast({ title: "Cambios guardados" });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
    },
  });

  const bolsaMutation = useMutation({
    mutationFn: ({ itemId, data }: { itemId: number; data: Record<string, any> }) =>
      apiRequest("PATCH", `/api/orders/${id}/items/${itemId}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const aliasMutation = useMutation({
    mutationFn: ({ itemId, aliasNombre }: { itemId: number; aliasNombre: string | null }) =>
      apiRequest("PATCH", `/api/orders/${id}/items/${itemId}`, { aliasNombre }),
    // Update optimista: el alias se refleja al instante (la base está lejos, el refetch tarda unos segundos)
    onMutate: async ({ itemId, aliasNombre }) => {
      await queryClient.cancelQueries({ queryKey: ["/api/orders", id] });
      const snapshot = queryClient.getQueryData(["/api/orders", id]);
      queryClient.setQueryData(["/api/orders", id], (old: FullOrder | undefined) => {
        if (!old) return old;
        return { ...old, items: old.items.map((it) => it.id === itemId ? { ...it, aliasNombre } : it) };
      });
      return { snapshot };
    },
    onError: (e: any, _vars, ctx: any) => {
      if (ctx?.snapshot) queryClient.setQueryData(["/api/orders", id], ctx.snapshot);
      toast({ title: "Error al guardar alias", description: e.message, variant: "destructive" });
    },
    onSuccess: () => { toast({ title: "Alias guardado" }); },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
    },
  });

  const remitoNumMutation = useMutation({
    mutationFn: (remitoNum: number | null) =>
      apiRequest("PATCH", `/api/orders/${id}/remito-num`, { remitoNum }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
      setEditingRemitoNum(false);
      toast({ title: "Remito actualizado" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // IVA por pedido (26/11/2026): PATCH /api/orders/:id/iva { ivaOverride: true | false | null }
  const ivaMutation = useMutation({
    mutationFn: (ivaOverride: boolean | null) =>
      apiRequest("PATCH", `/api/orders/${id}/iva`, { ivaOverride }),
    onSuccess: (_r, v) => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      toast({ title: v === null ? "IVA según el cliente" : v ? "Este pedido va con IVA" : "Este pedido va sin IVA" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const approveMutation = useMutation({
    mutationFn: (body: { decisions?: Record<number, ApprovalDecision> }) =>
      apiRequest("POST", `/api/orders/${id}/approve`, body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
      queryClient.invalidateQueries({ queryKey: ["/api/orders", id] });
      toast({ title: "Pedido aprobado", description: "Se generó el remito y se descontó el stock." });
    },
    onError: (e: any) => toast({ title: "Error al aprobar", description: e.message, variant: "destructive" }),
  });

  const doApproveWithStockCheck = async (initialDecisions: Record<number, ApprovalDecision> = {}) => {
    if (isApproving || approveMutation.isPending) return; // prevenir doble-click
    setIsApproving(true);
    try {
      const res = await fetch(`/api/orders/${id}/stock-check`, { credentials: "include" });
      if (!res.ok) throw new Error();
      const issues: StockIssue[] = await res.json();
      // Filtrar ítems que ya tienen decisión (ej. vinieron del zero-cost dialog)
      const remaining = issues.filter((issue) => !initialDecisions[issue.itemId]);
      if (remaining.length === 0) {
        approveMutation.mutate({ decisions: Object.keys(initialDecisions).length ? initialDecisions : undefined });
        return;
      }
      setStockIssueState({ queue: remaining, decisions: initialDecisions });
    } catch {
      approveMutation.mutate({ decisions: Object.keys(initialDecisions).length ? initialDecisions : undefined });
    } finally {
      setIsApproving(false);
    }
  };

  // ── Queries ───────────────────────────────────────────────────────────────
  const { data: order, isLoading } = useQuery<FullOrder>({
    queryKey: ["/api/orders", id],
    // El precio de una línea puede cambiar desde OTRO pedido del grupo (propagación) o
    // desde otra pestaña/dispositivo. Mostrar lo cacheado al instante pero pedirlo
    // siempre al servidor al abrir y al volver a la pestaña.
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });

  // Si el pedido se refresca (precio propagado desde OTRO pedido del grupo, u otra
  // pestaña/dispositivo) mientras una línea está en edición y el usuario NO tocó su
  // precio, el borrador sigue al servidor: el input muestra el precio nuevo y el
  // snapshot `orig` se mueve con él, así ese precio nunca vuelve a viajar como "viejo".
  useEffect(() => {
    if (!order) return;
    setDrafts((prev) => {
      let changed = false;
      const next: typeof prev = { ...prev };
      for (const item of order.items) {
        const d = next[item.id];
        if (!d) continue;
        const isBonif = !!(item as any).isBonification;
        const hasPrice = isBonif || (item.pricePerUnit != null && parseFloat(item.pricePerUnit as string) > 0);
        const serverPrice = hasPrice ? String(Math.round(parseFloat((item.pricePerUnit as string) ?? "0"))) : "";
        if (d.price === d.orig.price && d.price !== serverPrice) {
          next[item.id] = { ...d, price: serverPrice, orig: { ...d.orig, price: serverPrice } };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [order]);

  const { data: allProducts = [] } = useQuery<Product[]>({
    queryKey: ["/api/products"],
  });

  const parentCustomerIdForQuery = (order?.customer as any)?.parentCustomerId ?? null;
  // Al salir del detalle (botón volver o atrás del navegador) se deja una marca para que la lista vuelva al mismo día
  useEffect(() => () => { try { sessionStorage.setItem("pedidos.volverDeDetalle", String(Date.now())); } catch {} }, []);

  // A-13: aviso de faltantes editable
  const [avisoFaltantes, setAvisoFaltantes] = useState("");
  useEffect(() => { setAvisoFaltantes(((order as any)?.avisoFaltantes ?? "") as string); }, [(order as any)?.avisoFaltantes]);
  const avisoMutation = useMutation({
    mutationFn: (texto: string) => apiRequest("PATCH", `/api/orders/${id}/aviso-faltantes`, { avisoFaltantes: texto }),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ["/api/orders", id] }); toast({ title: "Aviso guardado" }); },
    onError: (e: any) => toast({ title: "No se pudo guardar el aviso", description: e.message, variant: "destructive" }),
  });

  const { data: parentCustomer } = useQuery<{ id: number; name: string; cuit?: string | null }>({
    queryKey: ["/api/customers", parentCustomerIdForQuery],
    queryFn: () => fetch(`/api/customers/${parentCustomerIdForQuery}`, { credentials: "include" }).then((r) => r.json()),
    enabled: !!parentCustomerIdForQuery,
  });

  // ── Edit handlers ─────────────────────────────────────────────────────────
  const handleStartEdit = (calc: CalcItem) => {
    setEditingId(calc.id);
    if (!drafts[calc.id]) {
      const fields = draftFieldsFromCalc(calc);
      setDrafts((prev) => ({
        ...prev,
        [calc.id]: { ...fields, orig: fields },
      }));
    }
  };

  const handleFieldChange = (itemId: number, field: keyof ItemDraftFields, value: string | number | null) => {
    setDrafts((prev) => ({
      ...prev,
      [itemId]: { ...prev[itemId]!, [field]: value as string },
    }));

    // MEJORA 2: auto-fetch cost+price when unit changes
    if (field === "unit" && value && typeof value === "string") {
      const productId = drafts[itemId]?.productId ?? order?.items.find((i) => i.id === itemId)?.productId ?? null;
      if (productId) {
        // 06/11: el costo que se rellena solo NO es un cambio del usuario: se actualiza también `orig.cost`, así al
        // guardar no viaja como `overrideCostPerUnit` (costo "Manual" congelado: espinaca a $8.000 el atado = costo del
        // cajón). Solo cuenta como manual lo que alguien tipea. Y si la unidad volvió a cambiar antes de que llegue la
        // respuesta, se ignora (las respuestas no llegan en orden: ganaba la del cajón aunque quedara atado).
        fetch(`/api/products/${productId}/cost-for-unit?unit=${encodeURIComponent(value)}`, { credentials: "include" })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data?.cost !== undefined) {
              const costoAuto = String(Math.round(parseFloat(data.cost)));
              setDrafts((prev) => {
                const d = prev[itemId];
                if (!d || d.unit !== value) return prev;
                return { ...prev, [itemId]: { ...d, cost: costoAuto, orig: { ...d.orig, cost: costoAuto } } };
              });
            }
          })
          .catch(() => {});
        if (order) {
          fetch(`/api/products/${productId}/last-price?customerId=${order.customerId}&unit=${encodeURIComponent(value)}`, { credentials: "include" })
            .then((r) => (r.ok ? r.json() : null))
            .then((data) => {
              // Always update price on unit change: set to last price for new unit, or clear if none found
              setDrafts((prev) =>
                prev[itemId]
                  ? { ...prev, [itemId]: { ...prev[itemId]!, price: data?.price != null ? String(Math.round(parseFloat(data.price))) : "" } }
                  : prev
              );
            })
            .catch(() => {});
        }
      }
    }
  };

  const handleSaveAll = (calcs: CalcItem[]) => {
    const patches = calcs
      .filter((c) => {
        const d = drafts[c.id];
        return d && hasDraftChanges(d, c);
      })
      .map((c) => {
        const d = drafts[c.id]!;
        // Mandar SOLO lo que el usuario cambió (contra el snapshot de inicio de edición).
        // Lo que no viaja, el backend lo preserva: no se pisa un precio propagado desde
        // otro pedido del grupo, y el costo no se marca "Manual" si no se tocó.
        const changed = new Set(changedDraftFields(d));
        const data: Record<string, any> = {};
        if (changed.has("qty")) data.quantity = d.qty;
        if (changed.has("unit")) data.unit = d.unit;
        if (changed.has("price")) data.pricePerUnit = d.price !== "" ? d.price : null;
        if (changed.has("cost")) data.overrideCostPerUnit = d.cost !== "" ? d.cost : null;
        if (changed.has("productId")) data.productId = d.productId;
        return { itemId: c.id, data };
      });

    if (patches.length === 0) {
      setDrafts({});
      setEditingId(null);
      return;
    }

    // Costo tipeado a mano en un borrador: ¿dejarlo sin modificar stock? (en aprobados el stock ya se descontó)
    const manuales = order?.status !== "draft" ? [] : patches.flatMap((p) => {
      const c = calcs.find((x) => x.id === p.itemId);
      const d = drafts[p.itemId];
      if (p.data.overrideCostPerUnit == null || !c || !d?.productId || c.bolsaType) return [];
      const nombre = d.productId === c.item.productId ? c.name : (allProducts.find((x) => x.id === d.productId)?.name ?? c.name);
      return [{ itemId: p.itemId, name: nombre, cost: p.data.overrideCostPerUnit as string, unit: d.unit }];
    });
    if (manuales.length > 0) {
      setCostoManual({ queue: manuales, patches, calcs });
      return;
    }
    guardarPatches(patches, calcs);
  };

  const handleCostoManualAnswer = (sinStock: boolean) => {
    if (!costoManual) return;
    const [actual, ...resto] = costoManual.queue;
    const patches = costoManual.patches.map((p) => p.itemId === actual.itemId ? { ...p, data: { ...p.data, costoSinStock: sinStock } } : p);
    if (resto.length > 0) {
      setCostoManual({ ...costoManual, queue: resto, patches });
      return;
    }
    setCostoManual(null);
    guardarPatches(patches, costoManual.calcs);
  };

  const guardarPatches = (patches: ItemPatch[], calcs: CalcItem[]) => {
    // If any patch sets price to $0, ask per-line: bonification?
    const zeroPriceItems = patches.filter((p) => {
      const price = p.data.pricePerUnit;
      const calc = calcs.find((c) => c.id === p.itemId);
      return (price === "0" || price === 0) && !(calc?.item as any)?.isBonification;
    });
    const nonZeroPricePatches = patches.filter((p) => {
      const price = p.data.pricePerUnit;
      const calc = calcs.find((c) => c.id === p.itemId);
      return !((price === "0" || price === 0) && !(calc?.item as any)?.isBonification);
    });
    if (zeroPriceItems.length > 0) {
      const queue = zeroPriceItems.map((patch) => {
        const calc = calcs.find((c) => c.id === patch.itemId);
        return { itemId: patch.itemId, productName: calc?.name ?? "Producto", patch };
      });
      setBonifState({ queue, resolved: [], others: nonZeroPricePatches });
      return;
    }

    saveAllMutation.mutate(patches);
  };

  const handleApprove = () => {
    if (!order) return;
    // Los ítems sin stock (costo $0) los detecta el stock-check y muestra el diálogo con las dos
    // opciones económicas: "Costo $0" (margen 100%) o "Sumar al Rinde" (último costo → rinde).
    void doApproveWithStockCheck();
  };

  const handleStockIssueAnswer = (decision: ApprovalDecision) => {
    if (!stockIssueState || stockIssueState.queue.length === 0) return;
    const [current, ...remaining] = stockIssueState.queue;
    const newDecisions = { ...stockIssueState.decisions, [current.itemId]: decision };
    if (remaining.length === 0) {
      setStockIssueState(null);
      approveMutation.mutate({ decisions: newDecisions });
    } else {
      setStockIssueState({ queue: remaining, decisions: newDecisions });
    }
  };

  const handleBonifAnswer = (isBonification: boolean) => {
    if (!bonifState || bonifState.queue.length === 0) return;
    const [current, ...remaining] = bonifState.queue;
    const resolvedPatch = { ...current.patch, data: { ...current.patch.data, isBonification } };
    const newResolved = [...bonifState.resolved, resolvedPatch];
    if (remaining.length === 0) {
      setBonifState(null);
      const allPatches = [...newResolved, ...bonifState.others];
      saveAllMutation.mutate(allPatches);
    } else {
      setBonifState({ ...bonifState, queue: remaining, resolved: newResolved });
    }
  };

  const handleCancelEdit = (itemId: number) => {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    setEditingId(null);
  };

  const handleProductSelect = async (itemId: number, productId: number | null) => {
    handleFieldChange(itemId, "productId", productId);
    if (productId && order) {
      const currentUnit = drafts[itemId]?.unit ?? order.items.find((i) => i.id === itemId)?.unit ?? "KG";
      try {
        const [priceRes, costRes] = await Promise.all([
          fetch(`/api/products/${productId}/last-price?customerId=${order.customerId}&unit=${encodeURIComponent(currentUnit)}`, { credentials: "include" }),
          fetch(`/api/products/${productId}/cost-for-unit?unit=${encodeURIComponent(currentUnit)}`, { credentials: "include" }),
        ]);
        if (priceRes.ok) {
          const data = await priceRes.json();
          if (data?.price != null) handleFieldChange(itemId, "price", String(Math.round(parseFloat(data.price))));
        }
        if (costRes.ok) {
          const data = await costRes.json();
          // 16/11: el costo del producto nuevo actualiza también la referencia (orig): NO es un cambio del usuario y
          // no viaja como costo manual. Antes quedaba congelado como "Manual" (cebollón a $0 porque en ese momento
          // no había stock; papa a $17.000 redondeado). Misma regla que el cambio de unidad (06/11).
          if (data?.cost !== undefined) {
            const costoAuto = String(Math.round(parseFloat(data.cost)));
            setDrafts((prev) => {
              const d = prev[itemId];
              if (!d || d.productId !== productId) return prev; // respuesta vieja: el producto volvió a cambiar
              return { ...prev, [itemId]: { ...d, cost: costoAuto, orig: { ...d.orig, cost: costoAuto } } };
            });
          }
        }
      } catch { /* noop */ }
    }
  };

  const handleBolsaToggle = (itemId: number, currentBolsaType: string | null, type: "bolsa" | "bolsa_propia") => {
    const newType = currentBolsaType === type ? null : type;
    bolsaMutation.mutate({ itemId, data: { bolsaType: newType, overrideCostPerUnit: newType ? "0" : null } });
  };

  // ── Misc ──────────────────────────────────────────────────────────────────
  const formatDate = (d: string | Date) => {
    const s = typeof d === "string" ? d.slice(0, 10) : d.toISOString().slice(0, 10);
    return new Date(s + "T12:00:00").toLocaleDateString("es-MX", { day: "2-digit", month: "long", year: "numeric" });
  };

  const handleDownloadRemito = async () => {
    try {
      if (!order) return;
      type RemitoItem = { product: { name: string; sku: string } | null; productId?: number | null; quantity: string; unit: string; pricePerUnit: string; subtotal: string; bolsaType?: string | null; isBonification?: boolean | null; aliasNombre?: string | null };

      let remitoItems: RemitoItem[];
      let remitoFolio: string;
      let remitoDate: string | Date;

      if (order.remitoId) {
        const res = await fetch(`/api/remitos/${order.remitoId}`, { credentials: "include" });
        if (!res.ok) throw new Error("No se pudo obtener el remito");
        const remito = await res.json();
        remitoItems = remito.order.items;
        remitoFolio = (order as any).remitoNum != null ? String((order as any).remitoNum) : remito.folio;
        remitoDate = remito.issuedAt;
      } else {
        remitoItems = order.items.map((item) => ({
          product: item.product ? { name: item.product.name, sku: (item.product as any).sku ?? "" } : null,
          productId: item.productId ?? null,
          quantity: String(item.quantity),
          unit: String(item.unit),
          pricePerUnit: String(item.pricePerUnit ?? "0"),
          subtotal: String(item.subtotal),
          bolsaType: (item as any).bolsaType ?? null,
          isBonification: (item as any).isBonification ?? false,
          aliasNombre: (item as any).aliasNombre ?? null,
        }));
        remitoFolio = order.remitoNum != null
          ? String(order.remitoNum)
          : (order.notes?.match(/Remito\s+(\S+)/i)?.[1] ?? order.folio);
        remitoDate = order.orderDate;
      }

      const remito = {
        folio: remitoFolio,
        issuedAt: remitoDate,
        order: {
          folio: order.folio,
          orderDate: order.orderDate,
          notes: order.notes,
          source: (order as any).source ?? null,
          customer: {
            name: order.customer.name,
            hasIva: hasIvaOn(order.customer, order.orderDate, (order as any).ivaOverride ?? null),
            rfc: (order.customer as any).rfc ?? null,
            address: (order.customer as any).address ?? null,
            city: (order.customer as any).city ?? null,
            phone: (order.customer as any).phone ?? null,
          },
          items: remitoItems,
          total: String(order.total),
        },
      };

      if (order.customer.bolsaFv) {
        const merged = new Map<string, RemitoItem>();
        for (const item of remito.order.items) {
          // Clave alias-aware: alias distinto (o producto distinto) ⇒ no fusiona
          const dispName = ((item as any).aliasNombre ?? "").trim() || item.product?.name || "";
          const key = dispName ? `${dispName}||${(item as any).productId ?? item.product?.name ?? "x"}` : String(Math.random());
          if (merged.has(key)) {
            const existing = merged.get(key)!;
            merged.set(key, {
              ...existing,
              quantity: String(parseFloat(existing.quantity) + parseFloat(item.quantity)),
              subtotal: String(parseFloat(existing.subtotal) + parseFloat(item.subtotal)),
            });
          } else {
            merged.set(key, { ...item });
          }
        }
        remito.order.items = Array.from(merged.values());
        remito.order.total = String(remito.order.items.reduce((s, i) => s + parseFloat(i.subtotal), 0));
      }

      // A-13: mismo nombre que el remito automático: "Remito {Cliente} {dd.mm}"
      const dOrd = String(order.orderDate).slice(0, 10).split("-");
      const nombreArchivo = `Remito ${order.customer.name} ${dOrd[2]}.${dOrd[1]}`.replace(/[\\/:*?"<>|]/g, "") + ".pdf";
      await generateRemitoPDF(remito, { hidePrecios, fileName: nombreArchivo });
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    }
  };

  const handleExportXlsx = async () => {
    setExporting(true);
    try {
      const res = await fetch(`/api/orders/${id}/export`, { credentials: "include" });
      if (!res.ok) throw new Error("Error al exportar");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `Pedido-${order?.folio ?? id}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setExporting(false);
    }
  };

  const handleWaSend = async () => {
    if (!order) return;
    const rawPhone = (order.customer as any).phone ?? "";
    const waPhone = fmtWaPhone(rawPhone);
    if (!waPhone) { toast({ title: "Número de teléfono inválido", variant: "destructive" }); return; }
    setWaSending(true);
    try {
      if (waOption === "remito" || waOption === "ambos") {
        await handleDownloadRemito();
      }
      if (waOption === "factura" || waOption === "ambos") {
        let iid = emittedInvoice?.id ?? null;
        if (!iid) {
          const lst = await fetch(`/api/invoices?orderId=${id}`, { credentials: "include" }).then((r) => r.json());
          iid = lst?.[0]?.id ?? null;
        }
        if (iid) {
          const det = await fetch(`/api/invoices/${iid}`, { credentials: "include" }).then((r) => r.json());
          // Siempre el modo persistido al emitir (no el estado local del formulario)
          await generateInvoicePDF(det, det?.invoice?.detailMode ?? "agrupado");
        }
      }
      window.open(`https://wa.me/${waPhone}?text=${encodeURIComponent(waMessage)}`, "_blank");
      setWaDialog(false);
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setWaSending(false);
    }
  };

  // ── Render ────────────────────────────────────────────────────────────────
  if (isLoading) {
    return (
      <Layout title="Detalle de Pedido">
        <div className="p-6 max-w-5xl mx-auto space-y-4">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      </Layout>
    );
  }

  if (!order) {
    return (
      <Layout title="Pedido no encontrado">
        <div className="p-6 text-center text-muted-foreground">
          <p>El pedido no existe.</p>
          <Button variant="outline" className="mt-4" onClick={() => { try { sessionStorage.setItem("pedidos.volverDeDetalle", String(Date.now())); } catch {} setLocation("/orders"); }}>
            <ArrowLeft className="mr-2 h-4 w-4" /> Volver
          </Button>
        </div>
      </Layout>
    );
  }

  const isDraft = order.status === "draft";
  const isApproved = order.status === "approved";
  const hasIva = hasIvaOn(order.customer, order.orderDate, (order as any).ivaOverride ?? null);
  // IVA por pedido: null = según el cliente. Si el valor elegido coincide con el del cliente se guarda null.
  const ivaOverride: boolean | null = (order as any).ivaOverride ?? null;
  const ivaSegunCliente = hasIvaOn(order.customer, order.orderDate);
  const hasBolsaFv = !!(order.customer as any).bolsaFv;
  const parentCustomerId: number | null = (order.customer as any).parentCustomerId ?? null;
  // Tocar el nombre del cliente abre su cuenta corriente (mes actual). Las sedes van directo a la CC unificada del padre.
  const irACuentaCorriente = () => setLocation(`/cuentas-corrientes/${parentCustomerId ?? order.customerId}`);

  const statusConfig: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
    draft:     { label: "Borrador", variant: "secondary" },
    approved:  { label: "Aprobado", variant: "default" },
    cancelled: { label: "Cancelado", variant: "destructive" },
  };
  const sc = statusConfig[order.status] ?? { label: order.status, variant: "secondary" as const };

  const getItemName = (item: FullOrderItem) =>
    item.product?.name ?? (item as any).rawProductName ?? "Producto sin nombre";

  const calcs: CalcItem[] = [...order.items].sort((a, b) =>
    getItemName(a).localeCompare(getItemName(b), "es", { sensitivity: "base" })
  ).map((item) => {
    const qty = parseFloat(item.quantity as string);
    const isBonif = !!(item as any).isBonification;
    // Bonification items have price $0 intentionally — treated as "has price" for approval purposes
    const hasPrice = isBonif || (item.pricePerUnit != null && parseFloat(item.pricePerUnit as string) > 0);
    const price = (isBonif || (item.pricePerUnit != null && parseFloat(item.pricePerUnit as string) >= 0 && item.pricePerUnit !== null))
      ? parseFloat(item.pricePerUnit as string ?? "0")
      : 0;
    const storedCost = parseFloat((item.costPerUnit as string) ?? "0");
    const override = item.overrideCostPerUnit;
    const hasOverride = override != null && override !== "";
    const effectiveCostPerUnit = hasOverride ? parseFloat(override as string) : storedCost;
    const name = getItemName(item);
    const subtotal = qty * price;
    const ivaRate = ivaRateOf(item.product);
    const totalConIva = subtotal * (1 + ivaRate);
    const totalCompra = qty * effectiveCostPerUnit;
    const base = hasIva ? totalConIva : subtotal;
    const diferencia = base - totalCompra;
    const pct = base > 0 ? diferencia / base : 0;
    return {
      id: item.id,
      item,
      name,
      qty,
      unit: item.unit as string,
      pricePerUnit: hasPrice ? price : null,
      hasPrice,
      subtotal,
      totalConIva,
      ivaRate,
      costPerUnit: storedCost,
      effectiveCostPerUnit,
      hasOverride,
      totalCompra,
      base,
      diferencia,
      pct,
      isLowMargin: hasPrice && !isBonif && pct < LOW_MARGIN,
      bolsaType: (item as any).bolsaType ?? null,
      isBonification: isBonif,
    };
  });

  const unpricedCount = calcs.filter((c) => !c.hasPrice && !c.isBonification).length;
  const zeroCostItems = calcs.filter((c) => !c.isBonification && !c.bolsaType && c.item.productId != null && c.costPerUnit === 0);
  const hasAnyLowMargin = Array.isArray(calcs) && calcs.some((c) => c.isLowMargin);
  // A-01: líneas que el bot dejó en duda, numeradas (la lista arriba y el "duda N" de cada fila usan el mismo orden)
  const dudas = calcs.filter((c) => (c.item as any).parseStatus === "duda");
  const grandTotal = calcs.reduce((s, c) => s + c.subtotal, 0);
  const grandTotalConIva = calcs.reduce((s, c) => s + c.totalConIva, 0);
  const grandTotalCompra = calcs.reduce((s, c) => s + c.totalCompra, 0);
  const grandBase = hasIva ? grandTotalConIva : grandTotal;
  const grandDiff = grandBase - grandTotalCompra;
  const grandPct = grandBase > 0 ? grandDiff / grandBase : 0;
  const canApprove = isDraft && unpricedCount === 0 && (!hasAnyLowMargin || lowMarginOk);
  const isSaving = saveAllMutation.isPending || bolsaMutation.isPending;
  const hasPendingDrafts = Array.isArray(calcs) && calcs.some((c) => {
    const d = drafts[c.id];
    return d && hasDraftChanges(d, c);
  });

  return (
    <Layout title={`Pedido ${order.folio}`}>
      <div className="p-6 max-w-5xl mx-auto space-y-5">
        {/* Header */}
        <div className="flex items-start gap-3">
          <Button variant="ghost" size="icon" onClick={() => { try { sessionStorage.setItem("pedidos.volverDeDetalle", String(Date.now())); } catch {} setLocation("/orders"); }}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-xl font-bold text-foreground">
                {order.remitoNum != null
                  ? `VA-${String(order.remitoNum).padStart(6, "0")}`
                  : order.folio}
              </h2>
              {order.remitoNum != null && (
                editingRemitoNum ? (
                  <div className="flex items-center gap-1">
                    <span className="text-xs text-muted-foreground">VA-</span>
                    <Input
                      type="number"
                      min="1"
                      value={remitoNumInput}
                      onChange={(e) => setRemitoNumInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") { const n = parseInt(remitoNumInput); if (!isNaN(n) && n > 0) remitoNumMutation.mutate(n); }
                        if (e.key === "Escape") setEditingRemitoNum(false);
                      }}
                      className="h-6 w-20 text-xs px-1.5"
                      autoFocus
                    />
                    <button
                      onClick={() => { const n = parseInt(remitoNumInput); if (!isNaN(n) && n > 0) remitoNumMutation.mutate(n); }}
                      className="p-0.5 rounded hover:bg-green-100 text-green-600"
                    ><Check className="h-3 w-3" /></button>
                    <button
                      onClick={() => setEditingRemitoNum(false)}
                      className="p-0.5 rounded hover:bg-muted text-muted-foreground"
                    ><X className="h-3 w-3" /></button>
                  </div>
                ) : (
                  <button
                    onClick={() => { setRemitoNumInput(String(order.remitoNum)); setEditingRemitoNum(true); }}
                    className="text-[10px] text-muted-foreground hover:text-foreground underline"
                    title="Editar número de remito"
                  >editar</button>
                )
              )}
              <Badge variant={sc.variant}>{sc.label}</Badge>
              {(order as any).galponConfirmed && <Badge variant="outline" className="text-[10px] text-blue-700 border-blue-400/50">Confirmado galpón</Badge>}
              {order.status !== "cancelled" ? (
                <label
                  className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-medium select-none cursor-pointer transition-colors ${hasIva ? "border-primary/40 bg-primary/10 text-primary" : "border-border bg-muted/40 text-muted-foreground"} ${ivaMutation.isPending ? "opacity-60" : ""}`}
                  title={hasIva ? "Este pedido se factura con IVA. Tocá para pasarlo a sin IVA." : "Este pedido se factura sin IVA. Tocá para pasarlo a + IVA (factura A; el cobro coincide con el total con IVA)."}
                >
                  <span>{hasIva ? "Con IVA" : "Sin IVA"}{ivaOverride != null && <span className="font-normal opacity-70"> · solo este pedido</span>}</span>
                  <Switch
                    className="h-4 w-7 [&>span]:h-3 [&>span]:w-3 [&>span]:data-[state=checked]:translate-x-3"
                    checked={hasIva}
                    disabled={ivaMutation.isPending}
                    onCheckedChange={(next) => {
                      const msg = `Este remito ya está aprobado. Pasarlo a ${next ? "+ IVA" : "sin IVA"} cambia su total en la cuenta corriente${next ? " (el cobro tiene que coincidir con el total con IVA)" : ""}. ¿Seguir?`;
                      if (!isApproved || window.confirm(msg)) ivaMutation.mutate(next === ivaSegunCliente ? null : next);
                    }}
                    data-testid="switch-order-iva"
                  />
                </label>
              ) : (
                hasIva && <Badge variant="outline" className="text-[10px] text-primary border-primary/40">Con IVA</Badge>
              )}
              {hasBolsaFv && <Badge variant="outline" className="text-[10px] text-green-600 border-green-300">Bolsa FV</Badge>}
              {order.lowMarginConfirmed && (
                <Badge variant="outline" className="text-[10px] text-destructive border-destructive/50">
                  <AlertTriangle className="h-2.5 w-2.5 mr-1" /> Margen bajo confirmado
                </Badge>
              )}
              {hasPendingDrafts && (
                <Badge variant="outline" className="text-[10px] text-amber-600 border-amber-400/60 animate-pulse">
                  Cambios sin guardar
                </Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground mt-0.5">
              <button type="button" onClick={irACuentaCorriente} className="hover:text-foreground hover:underline underline-offset-2 text-left" title="Ver cuenta corriente" data-testid="link-customer-cc-header">
                {order.customer?.name}
              </button>
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowDeleteDialog(true)}
              className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30"
              data-testid="button-delete-order"
            >
              <Trash2 className="mr-2 h-4 w-4" /> Eliminar
            </Button>
            <Button variant="outline" size="sm" onClick={handleExportXlsx} disabled={exporting} data-testid="button-export-order">
              <Download className="mr-2 h-4 w-4" /> {exporting ? "..." : "Exportar"}
            </Button>
            {isApproved && (
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                  <Checkbox
                    checked={hidePrecios}
                    onCheckedChange={(v) => setHidePrecios(!!v)}
                    className="h-3.5 w-3.5"
                  />
                  Ocultar precios
                </label>
                <Button variant="outline" size="sm" onClick={handleDownloadRemito} data-testid="button-download-remito">
                  <Download className="mr-2 h-4 w-4" /> Remito PDF
                </Button>
                {!order.invoiceNumber && !emittedInvoice ? (
                  <Button size="sm" variant="outline" onClick={async () => {
                    // Pre-seleccionar el modo con el que se facturó por última vez a este
                    // cliente (cada cliente tiene su forma); si nunca se facturó → agrupado.
                    let lastMode: "completo" | "agrupado" = "agrupado";
                    try {
                      const billingId = parentCustomerId ?? order.customerId;
                      const prev = await fetch(`/api/invoices?customerId=${billingId}`, { credentials: "include" }).then((r) => r.json());
                      if (prev?.[0]?.detailMode === "completo") lastMode = "completo";
                    } catch { /* sin historial → default agrupado */ }
                    setInvoiceForm({ type: "A", description: "FRUTAS Y VERDURAS", condicionIva: 1, detailMode: lastMode, ivaIncluido: false });
                    setInvoiceDialog(true);
                  }}>
                    <Receipt className="mr-2 h-4 w-4" /> Emitir Factura
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" onClick={async () => {
                    try {
                      let invoiceId = emittedInvoice?.id ?? null;
                      if (!invoiceId) {
                        // Factura emitida en sesión anterior — buscar por orderId
                        const list = await fetch(`/api/invoices?orderId=${id}`, { credentials: "include" }).then((r) => r.json());
                        invoiceId = list?.[0]?.id ?? null;
                      }
                      if (!invoiceId) { toast({ title: "No se encontró la factura", variant: "destructive" }); return; }
                      const detail = await fetch(`/api/invoices/${invoiceId}`, { credentials: "include" }).then((r) => r.json());
                      // Siempre el modo persistido al emitir (no el estado local del formulario)
                      await generateInvoicePDF(detail, detail?.invoice?.detailMode ?? "agrupado");
                    } catch (e: any) {
                      toast({ title: "Error", description: e.message, variant: "destructive" });
                    }
                  }}>
                    <Download className="mr-2 h-4 w-4" /> Factura {emittedInvoice?.number ?? order.invoiceNumber}
                  </Button>
                )}
                <Button
                  variant="outline" size="sm"
                  className="border-green-500 text-green-600 hover:bg-green-50 dark:hover:bg-green-950"
                  onClick={() => {
                    const hasInvoice = !!(order.invoiceNumber || emittedInvoice);
                    const def = hasInvoice ? "ambos" : "remito";
                    setWaOption(def);
                    setWaMessage(`Hola, te adjunto el ${def === "remito" ? "remito" : def === "factura" ? "la factura" : "el remito y la factura"} correspondiente al pedido del ${formatDate(order.orderDate)}. Gracias!`);
                    setWaDialog(true);
                  }}
                >
                  <WhatsAppIcon className="mr-2 h-4 w-4" /> WhatsApp
                </Button>
              </div>
            )}
            {isDraft && (
              <Button
                size="sm"
                onClick={handleApprove}
                disabled={approveMutation.isPending || isApproving || !canApprove}
                data-testid="button-approve-order"
              >
                <CheckCircle2 className="mr-2 h-4 w-4" />
                {approveMutation.isPending ? "Aprobando..." : "Generar Remito"}
              </Button>
            )}
          </div>
        </div>

        {/* Alerts */}
        {isDraft && zeroCostItems.length > 0 && (
          <Alert className="border-amber-400/60 bg-amber-50 dark:bg-amber-950/20">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            <AlertDescription className="text-sm text-amber-800 dark:text-amber-300">
              <strong>{zeroCostItems.map((c) => c.name).join(", ")}</strong>
              {" "}no tiene{zeroCostItems.length > 1 ? "n" : ""} stock — costo $0.{" "}
              El costo se actualizará automáticamente al cargar la compra.
            </AlertDescription>
          </Alert>
        )}
        {isDraft && unpricedCount > 0 && (
          <Alert>
            <AlertTriangle className="h-4 w-4 text-yellow-600" />
            <AlertDescription className="text-sm">
              <strong>{unpricedCount} producto(s) sin precio.</strong> Hacé clic en la celda de precio para editar.
            </AlertDescription>
          </Alert>
        )}
        {isDraft && hasAnyLowMargin && (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertDescription className="flex flex-col gap-3">
              <span>Una o más líneas tienen margen inferior al 30%. Confirma para aprobar.</span>
              <div className="flex items-center gap-2">
                <Checkbox
                  id="low-margin-ok"
                  checked={lowMarginOk}
                  onCheckedChange={(v) => setLowMarginOk(!!v)}
                  data-testid="checkbox-low-margin-detail"
                />
                <label htmlFor="low-margin-ok" className="text-sm cursor-pointer font-medium">
                  Confirmo el margen bajo y autorizo la aprobación
                </label>
              </div>
            </AlertDescription>
          </Alert>
        )}
        {isApproved && (
          <Alert>
            <Lock className="h-4 w-4" />
            <AlertDescription className="text-sm">
              Pedido aprobado. Hacé clic en el lápiz o en cualquier celda para editar una línea. El stock se ajusta automáticamente.
            </AlertDescription>
          </Alert>
        )}

        {/* General info */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm font-semibold">Información General</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <div>
              <p className="text-xs text-muted-foreground uppercase tracking-wide">Cliente</p>
              <p className="text-sm font-medium text-foreground mt-1">
                <button type="button" onClick={irACuentaCorriente} className="hover:underline underline-offset-2 text-left" title="Ver cuenta corriente" data-testid="link-customer-cc">
                  {order.customer?.name}
                </button>
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground uppercase tracking-wide">Fecha</p>
              <div className="flex items-center gap-1.5 mt-1">
                <Calendar className="h-3.5 w-3.5 text-muted-foreground" />
                <p className="text-sm font-medium text-foreground">{formatDate(order.orderDate)}</p>
              </div>
            </div>
            <div>
              <p className="text-xs text-muted-foreground uppercase tracking-wide">Total Neto</p>
              <p className="text-lg font-bold text-foreground mt-0.5">${fmtInt(grandTotal)}</p>
            </div>
            {hasIva && (
              <div>
                <p className="text-xs text-muted-foreground uppercase tracking-wide">Total + IVA</p>
                <p className="text-lg font-bold text-primary mt-0.5">${fmtInt(grandTotalConIva)}</p>
                <p className="text-[10px] text-muted-foreground">IVA: ${fmtInt(grandTotalConIva - grandTotal)}</p>
              </div>
            )}
            {order.notes && (
              <div className="col-span-2 sm:col-span-4">
                <p className="text-xs text-muted-foreground uppercase tracking-wide">{order.source === "whatsapp" ? "Notas · Bot" : "Notas"}</p>
                <p className="text-sm text-foreground mt-1 whitespace-pre-line">{order.source === "whatsapp" ? `Bot: ${order.notes}` : order.notes}</p>
              </div>
            )}
            {(order as any).galponNotes && (
              <div className="col-span-2 sm:col-span-4">
                <p className="text-xs text-muted-foreground uppercase tracking-wide">Notas · Galpón</p>
                <p className="text-sm text-foreground mt-1 whitespace-pre-line">Encargado galpón: {(order as any).galponNotes}</p>
              </div>
            )}
            {/* A-13: aviso de faltantes que va en el WhatsApp del remito. Editable hasta aprobar; vacío = sin aviso. */}
            {(order as any).avisoFaltantes != null && (isDraft || (order as any).avisoFaltantes) && (
              <div className="col-span-2 sm:col-span-4">
                <p className="text-xs text-muted-foreground uppercase tracking-wide">Aviso al cliente (va con el remito)</p>
                {isDraft ? (
                  <textarea
                    className="mt-1 w-full min-h-[44px] rounded-md border border-input bg-background px-3 py-1.5 text-sm"
                    value={avisoFaltantes}
                    onChange={(e) => setAvisoFaltantes(e.target.value)}
                    onBlur={() => { if (avisoFaltantes.trim() !== ((order as any).avisoFaltantes ?? "").trim()) avisoMutation.mutate(avisoFaltantes.trim()); }}
                    placeholder="Sin aviso de faltantes"
                    data-testid="textarea-aviso-faltantes"
                  />
                ) : (
                  <p className="text-sm text-foreground mt-1">{(order as any).avisoFaltantes}</p>
                )}
                {isDraft && <p className="text-[10px] text-muted-foreground mt-0.5">Lo calculó el galpón al confirmar (productos del pedido original que quedaron sin cargar). Se manda tal cual quede escrito; si lo borrás, el remito va sin aviso.</p>}
              </div>
            )}
            {/* Pasar pedido a otra fecha (Joaquín, 19/10) */}
            {!order.invoiceNumber && <PasarPedidoBlock orderId={id} fechaActual={String(order.orderDate).slice(0, 10)} />}
            {/* A-13: envío del remito por WhatsApp y nota de crédito por diferencia */}
            {isApproved && <RemitoEnvioBlock orderId={id} />}
            {isApproved && order.invoiceNumber && <NcDiferenciaBlock orderId={id} />}
            {/* A-01: dudas del bot (líneas en amarillo en la tabla). Se van al confirmar con el check o al editar la línea. */}
            {dudas.length > 0 && (
              <div className="col-span-2 sm:col-span-4 rounded-md border border-yellow-300 dark:border-yellow-700 bg-yellow-50 dark:bg-yellow-900/20 px-3 py-2">
                <p className="text-xs font-semibold text-yellow-900 dark:text-yellow-200 uppercase tracking-wide flex items-center gap-1">
                  <AlertTriangle className="h-3.5 w-3.5" /> {dudas.length === 1 ? "1 duda del bot" : `${dudas.length} dudas del bot`}
                </p>
                <ol className="mt-1 space-y-0.5 text-sm text-foreground">
                  {dudas.map((c, i) => {
                    const raw = ((c.item as any).rawProductName ?? "").trim();
                    return (
                      <li key={c.id} className="flex flex-wrap gap-x-2">
                        <span className="font-semibold text-yellow-900 dark:text-yellow-200">{i + 1})</span>
                        <span>{raw ? `"${raw}"` : "(sin texto del cliente)"}</span>
                        <span className="text-muted-foreground">→ cargado como {fmtCantidad(c.qty)} {c.unit} {c.name}</span>
                      </li>
                    );
                  })}
                </ol>
                <p className="text-[11px] text-muted-foreground mt-1">Si está bien, tocá el check verde de la línea. Si la corregís (cantidad, unidad o producto), queda revisada sola.</p>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Products table */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">
              Detalle de Productos ({order.items?.length ?? 0})
              {(isDraft || isApproved) && <span className="text-xs text-muted-foreground font-normal ml-2">· Hover sobre fila para editar o eliminar</span>}
              {hasIva && <span className="text-xs text-muted-foreground font-normal ml-2">· IVA 10.5% / 21% huevo</span>}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b-2 border-border bg-muted/40">
                    <th className="text-left py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">Cant.</th>
                    <th className="text-left py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">U.</th>
                    <th className="text-left py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide">Producto</th>
                    <th className="text-right py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">P. Venta</th>
                    <th className="text-right py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">Total</th>
                    {hasIva && (
                      <th className="text-right py-2 px-2 font-semibold text-primary uppercase tracking-wide whitespace-nowrap">+ IVA</th>
                    )}
                    <th className="text-right py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap border-l border-border">P. Compra</th>
                    <th className="text-right py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">T. Compra</th>
                    <th className="text-right py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">Dif.</th>
                    <th className="text-right py-2 px-2 font-semibold text-muted-foreground uppercase tracking-wide whitespace-nowrap">%</th>
                    <th className="w-14"></th>
                  </tr>
                </thead>
                <tbody>
                  {calcs.map((c) => (
                    <ItemRow
                      key={c.id}
                      calc={c}
                      allProducts={allProducts}
                      hasIva={hasIva}
                      isDraft={isDraft}
                      isApproved={isApproved}
                      hasBolsaFv={hasBolsaFv}
                      isEditing={editingId === c.id}
                      draft={drafts[c.id]}
                      isSaving={isSaving}
                      onStartEdit={() => handleStartEdit(c)}
                      onFieldChange={(field, value) => handleFieldChange(c.id, field, value)}
                      onSave={() => handleSaveAll(calcs)}
                      onCancel={() => handleCancelEdit(c.id)}
                      onDelete={(itemId) => deleteItemMutation.mutate(itemId)}
                      onProductSelect={(productId) => handleProductSelect(c.id, productId)}
                      onBolsaToggle={(type) => handleBolsaToggle(c.id, c.bolsaType, type)}
                      onAliasSave={(aliasNombre) => aliasMutation.mutate({ itemId: c.id, aliasNombre })}
                      onConfirmDuda={() => confirmDudaMutation.mutate(c.id)}
                      dudaN={(() => { const i = dudas.findIndex((d) => d.id === c.id); return i >= 0 ? i + 1 : null; })()}
                    />
                  ))}
                  {addingItem && (
                    <AddItemRow
                      orderId={id}
                      customerId={order.customerId}
                      allProducts={allProducts}
                      hasIva={hasIva}
                      hasBolsaFv={hasBolsaFv}
                      onDone={() => setAddingItem(false)}
                    />
                  )}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-border bg-muted/20">
                    <td colSpan={4} className="py-3 px-2 font-bold text-foreground uppercase tracking-wide text-xs">Total</td>
                    <td className="py-3 px-2 text-right font-bold text-foreground whitespace-nowrap">${fmtInt(grandTotal)}</td>
                    {hasIva && (
                      <td className="py-3 px-2 text-right font-bold text-primary whitespace-nowrap">${fmtInt(grandTotalConIva)}</td>
                    )}
                    <td className="py-3 px-2 border-l border-border"></td>
                    <td className="py-3 px-2 text-right font-bold text-muted-foreground whitespace-nowrap">${fmtInt(grandTotalCompra)}</td>
                    <td className={`py-3 px-2 text-right font-bold whitespace-nowrap ${grandDiff >= 0 ? "text-green-600 dark:text-green-400" : "text-destructive"}`}>
                      ${fmtInt(grandDiff)}
                    </td>
                    <td className={`py-3 px-2 text-right font-bold whitespace-nowrap ${grandPct < LOW_MARGIN ? "text-destructive" : "text-green-600 dark:text-green-400"}`}>
                      {fmtPct(grandPct)}
                    </td>
                    <td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
            {!addingItem && (isDraft || isApproved) && (
              <div className="p-3 border-t border-border flex items-center justify-between">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-xs text-muted-foreground hover:text-foreground"
                  onClick={() => setAddingItem(true)}
                  data-testid="button-add-item"
                >
                  <Plus className="mr-1.5 h-3.5 w-3.5" /> Agregar producto
                </Button>
                {hasPendingDrafts && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="text-xs text-amber-700 border-amber-400/60 hover:bg-amber-50"
                    onClick={() => handleSaveAll(calcs)}
                    disabled={isSaving}
                  >
                    <Check className="mr-1.5 h-3.5 w-3.5" />
                    {isSaving ? "Guardando..." : "Guardar todos los cambios"}
                  </Button>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Stock issue dialog — insufficient stock, per item, sequential */}
      {(() => {
        const si = stockIssueState?.queue?.[0] ?? null;
        return (
          <AlertDialog open={!!(si && stockIssueState!.queue.length > 0)}>
            <AlertDialogContent>
              {si && (
                <>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {si.status === "zero"
                        ? `Sin stock — ${si.productName}`
                        : `Stock insuficiente — ${si.productName}`}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {si.status === "zero"
                        ? `No hay stock disponible de ${si.productName}.`
                        : `Hay ${si.availableQtyDisplay.toFixed(2)} ${si.orderedUnit} disponibles, se piden ${si.orderedQty} ${si.orderedUnit}.`}
                      {stockIssueState && stockIssueState.queue.length > 1 && (
                        <span className="block mt-1 text-xs text-muted-foreground">
                          ({stockIssueState.queue.length} líneas por revisar)
                        </span>
                      )}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter className="flex-col gap-2 sm:flex-col sm:space-x-0">
                    {si.status === "zero" ? (
                      <>
                        <AlertDialogAction
                          className="w-full bg-secondary text-secondary-foreground hover:bg-secondary/80"
                          onClick={() => handleStockIssueAnswer("zero")}
                        >
                          Costo $0 — Sin descontar stock
                        </AlertDialogAction>
                        <AlertDialogAction
                          className="w-full bg-amber-600 hover:bg-amber-700 text-white"
                          onClick={() => handleStockIssueAnswer("rinde")}
                        >
                          Sumar al Rinde (${si.knownCostBase > 0 ? fmt(si.knownCostBase) : "?"}/u)
                        </AlertDialogAction>
                      </>
                    ) : (
                      <>
                        <AlertDialogAction
                          className="w-full bg-blue-600 hover:bg-blue-700 text-white"
                          onClick={() => handleStockIssueAnswer("prorate")}
                        >
                          Prorratear costo
                        </AlertDialogAction>
                        <AlertDialogAction
                          className="w-full bg-amber-600 hover:bg-amber-700 text-white"
                          onClick={() => handleStockIssueAnswer("rinde")}
                        >
                          Sumar al Rinde (costo real)
                        </AlertDialogAction>
                      </>
                    )}
                    <AlertDialogCancel className="w-full mt-0" onClick={() => setStockIssueState(null)}>Cancelar</AlertDialogCancel>
                  </AlertDialogFooter>
                </>
              )}
            </AlertDialogContent>
          </AlertDialog>
        );
      })()}

      {/* Costo manual: ¿sin modificar stock? — por línea */}
      <AlertDialog open={!!costoManual} onOpenChange={(o) => !o && setCostoManual(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Costo manual — {costoManual?.queue[0]?.name}</AlertDialogTitle>
            <AlertDialogDescription>
              ¿Dejar el costo manual de ${fmt(parseFloat(costoManual?.queue[0]?.cost ?? "0"), 0)} por {costoManual?.queue[0]?.unit} sin modificar stock?
              {costoManual && costoManual.queue.length > 1 && (
                <span className="block mt-1 text-xs text-muted-foreground">
                  ({costoManual.queue.length} líneas por revisar)
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-costo-manual-cancelar">Cancelar</AlertDialogCancel>
            <AlertDialogAction data-testid="button-costo-manual-no" className="bg-secondary text-secondary-foreground hover:bg-secondary/80" onClick={(e) => { e.preventDefault(); handleCostoManualAnswer(false); }}>
              No, descontar stock
            </AlertDialogAction>
            <AlertDialogAction data-testid="button-costo-manual-si" onClick={(e) => { e.preventDefault(); handleCostoManualAnswer(true); }}>
              Sí, sin modificar stock
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bonification dialog — price $0, per item, sequential */}
      <AlertDialog open={!!(bonifState && bonifState.queue.length > 0)} onOpenChange={(o) => !o && setBonifState(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Precio $0 — {bonifState?.queue[0]?.productName}</AlertDialogTitle>
            <AlertDialogDescription>
              El precio es $0. ¿Es una bonificación?
              {bonifState && bonifState.queue.length > 1 && (
                <span className="block mt-1 text-xs text-muted-foreground">
                  ({bonifState.queue.length} líneas por revisar)
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setBonifState(null)}>Cancelar</AlertDialogCancel>
            <AlertDialogAction className="bg-secondary text-secondary-foreground hover:bg-secondary/80" onClick={() => handleBonifAnswer(false)}>
              No, precio normal $0
            </AlertDialogAction>
            <AlertDialogAction className="bg-purple-600 hover:bg-purple-700 text-white" onClick={() => handleBonifAnswer(true)}>
              Sí, es bonificación
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>


      {/* Delete order dialog */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Eliminar pedido?</AlertDialogTitle>
            <AlertDialogDescription>
              Estás por eliminar el pedido <strong>{order.folio}</strong> ({order.customer?.name}). Esta acción no se puede deshacer.
              {isApproved && " El stock descargado será restituido automáticamente."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => deleteMutation.mutate()}
              data-testid="button-confirm-delete-detail"
            >
              {deleteMutation.isPending ? "Eliminando..." : "Eliminar"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* WhatsApp dialog */}
      <Dialog open={waDialog} onOpenChange={setWaDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <WhatsAppIcon className="h-5 w-5 text-green-500" /> Enviar por WhatsApp
            </DialogTitle>
            <DialogDescription>
              Los PDFs se descargarán automáticamente. Adjuntalos en WhatsApp manualmente.
            </DialogDescription>
          </DialogHeader>
          {!(order?.customer as any)?.phone ? (
            <Alert>
              <AlertDescription>El cliente no tiene número de teléfono registrado.</AlertDescription>
            </Alert>
          ) : (
            <div className="space-y-4 py-1">
              <div className="space-y-2">
                <p className="text-sm font-medium">¿Qué enviar?</p>
                <div className="flex flex-col gap-2">
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" name="waOpt" value="remito" checked={waOption === "remito"} onChange={() => setWaOption("remito")} />
                    Solo Remito
                  </label>
                  {(order?.invoiceNumber || emittedInvoice) && (
                    <>
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="radio" name="waOpt" value="factura" checked={waOption === "factura"} onChange={() => setWaOption("factura")} />
                        Solo Factura
                      </label>
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="radio" name="waOpt" value="ambos" checked={waOption === "ambos"} onChange={() => setWaOption("ambos")} />
                        Remito y Factura
                      </label>
                    </>
                  )}
                </div>
              </div>
              <div className="space-y-1.5">
                <p className="text-sm font-medium">Mensaje</p>
                <Textarea value={waMessage} onChange={(e) => setWaMessage(e.target.value)} rows={3} />
              </div>
              <p className="text-xs text-muted-foreground">Teléfono: {(order?.customer as any)?.phone}</p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setWaDialog(false)}>Cancelar</Button>
            {(order?.customer as any)?.phone && (
              <Button
                className="bg-green-600 hover:bg-green-700 text-white"
                disabled={waSending}
                onClick={handleWaSend}
              >
                <WhatsAppIcon className="mr-2 h-4 w-4" />
                {waSending ? "Generando PDFs..." : "Descargar y abrir WhatsApp"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Invoice dialog */}
      <Dialog open={invoiceDialog} onOpenChange={setInvoiceDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Emitir Factura Electrónica</DialogTitle>
            <DialogDescription>
              Se emitirá una factura electrónica a través de ARCA (AFIP) por este pedido aprobado.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            {parentCustomer ? (
              <div className="rounded-md bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 px-3 py-2 text-sm">
                <p className="font-medium text-blue-800 dark:text-blue-300">Se facturará a: {parentCustomer.name}</p>
                {parentCustomer.cuit && <p className="text-blue-600 dark:text-blue-400 text-xs mt-0.5">CUIT: {parentCustomer.cuit}</p>}
                <p className="text-blue-500 dark:text-blue-500 text-xs mt-0.5">La descripción incluirá "{order?.customer.name}" automáticamente.</p>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Tipo de Factura</label>
              <Select value={invoiceForm.type} onValueChange={(v) => {
                const tipo = v as "A" | "B" | "C";
                const defaultCond = tipo === "A" ? 1 : tipo === "C" ? 6 : 5;
                setInvoiceForm({ ...invoiceForm, type: tipo, condicionIva: defaultCond });
              }}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="A">Factura A — Responsable Inscripto (requiere CUIT del cliente)</SelectItem>
                  <SelectItem value="B">Factura B — Consumidor Final o Monotributista</SelectItem>
                  <SelectItem value="C">Factura C — Exento / Monotributista</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Condición IVA del receptor</label>
              <Select value={String(invoiceForm.condicionIva)} onValueChange={(v) => setInvoiceForm({ ...invoiceForm, condicionIva: Number(v) })}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">Responsable Inscripto</SelectItem>
                  <SelectItem value="4">IVA Sujeto Exento</SelectItem>
                  <SelectItem value="5">Consumidor Final</SelectItem>
                  <SelectItem value="6">Responsable Monotributo</SelectItem>
                  <SelectItem value="13">Monotributista Social</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Modo detalle</label>
              <div className="flex gap-4">
                <label className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input type="radio" name="detailMode" value="completo"
                    checked={invoiceForm.detailMode === "completo"}
                    onChange={() => setInvoiceForm({ ...invoiceForm, detailMode: "completo" })} />
                  Detalle completo
                </label>
                <label className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input type="radio" name="detailMode" value="agrupado"
                    checked={invoiceForm.detailMode === "agrupado"}
                    onChange={() => setInvoiceForm({ ...invoiceForm, detailMode: "agrupado" })} />
                  Agrupado (Frutas / Huevos)
                </label>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Descripción</label>
              <Textarea
                value={invoiceForm.description}
                onChange={(e) => setInvoiceForm({ ...invoiceForm, description: e.target.value })}
                rows={2}
                placeholder="Descripción del servicio o productos"
              />
            </div>
            {/* 26/11/2026: si el pedido lleva IVA sumado (cliente con IVA o pedido "+ IVA"), "ya incluye IVA" es una
                contradicción y dejaba la factura sin el IVA (caso Black Pot): la casilla queda bloqueada y desmarcada. */}
            <label className={`flex items-center gap-2 text-sm ${hasIva ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}>
              <input type="checkbox"
                checked={hasIva ? false : invoiceForm.ivaIncluido}
                disabled={hasIva}
                onChange={(e) => setInvoiceForm({ ...invoiceForm, ivaIncluido: e.target.checked })} />
              El total del remito ya incluye IVA{hasIva && <span className="text-xs text-muted-foreground">(no aplica: este pedido lleva IVA sumado)</span>}
            </label>
            <div className="rounded-md bg-muted px-4 py-3 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">{hasIva ? "Neto del pedido" : "Total del pedido"}</span>
                <span className={hasIva ? "text-sm" : "font-semibold"}>${grandTotal.toLocaleString("es-MX", { minimumFractionDigits: 2 })}</span>
              </div>
              {hasIva && (
                <>
                  <div className="flex items-center justify-between">
                    <span className="text-sm text-muted-foreground">IVA</span>
                    <span className="text-sm">${(grandTotalConIva - grandTotal).toLocaleString("es-MX", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex items-center justify-between border-t border-border pt-1">
                    <span className="text-sm font-medium">Total a facturar</span>
                    <span className="font-semibold">${grandTotalConIva.toLocaleString("es-MX", { minimumFractionDigits: 2 })}</span>
                  </div>
                </>
              )}
            </div>
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setInvoiceDialog(false)}>Cancelar</Button>
            <Button
              onClick={() => invoiceMutation.mutate({ orderId: id, invoiceType: invoiceForm.type, description: invoiceForm.description, condicionIva: invoiceForm.condicionIva, ivaIncluido: hasIva ? false : invoiceForm.ivaIncluido, detailMode: invoiceForm.detailMode })}
              disabled={invoiceMutation.isPending}
            >
              <Receipt className="mr-2 h-4 w-4" />
              {invoiceMutation.isPending ? "Emitiendo..." : "Emitir Factura"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Layout>
  );
}
