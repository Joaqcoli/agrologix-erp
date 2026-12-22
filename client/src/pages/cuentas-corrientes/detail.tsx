import { useQuery, useMutation } from "@tanstack/react-query";
import { hasIvaOn } from "@shared/iva";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { fmtFecha } from "@/lib/format";
import { useLocation } from "wouter";
import { Layout } from "@/components/layout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter, DialogDescription } from "@/components/ui/dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { ScrollArea } from "@/components/ui/scroll-area";
import { useToast } from "@/hooks/use-toast";
import { ArrowLeft, Plus, Trash2, FileText, Download, CheckCircle2, Building2, Pencil, Clock, ChevronRight, ChevronDown, Receipt } from "lucide-react";
import { useState, useRef, useMemo, useEffect, Fragment } from "react";
import type { Payment, Withholding } from "@shared/schema";
import { PAYMENT_METHODS } from "@shared/schema";
import { jsPDF } from "jspdf";
import { generateInvoicePDF, generateRemitoPDF } from "@/lib/pdf";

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

const MONTHS = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
];

const fmtInt = (v: number) => Math.round(v).toLocaleString("es-AR");
/** Muestra solo el número secuencial de la factura: "B-0004-00000003" → "03" */
const fmtFacturaSeq = (n: string | null | undefined): string => {
  if (!n) return "—";
  const seq = n.split("-").at(-1);
  if (!seq) return n;
  const num = parseInt(seq, 10);
  return isNaN(num) ? n : String(num).padStart(2, "0");
};
const today = () => new Date().toISOString().split("T")[0];

type FilterType = "mes" | "semana" | "dia";

type OrderRow = {
  id: number;
  folio: string;
  remitoNum: number | null;
  orderDate: string;
  total: number;
  invoiceNumber?: string | null;
  isPaid: boolean;
  paidAmount: number;
  customerId?: number;
};
type PaymentRow = Payment & {
  orderFolio?: string | null;
  lines?: { method: string; amount: number }[];
  appliedOrders?: { folio: string | null; remitoNum: number | null; invoiceNumber: string | null; amountApplied: number | null }[];
  chequeDetails?: { numero: string | null; fechaCobro: string | null; monto: number | null }[];
};

// ── Date range helpers ──────────────────────────────────────────────────────────

function monthRange(month: number, year: number): [string, string] {
  const from = `${year}-${String(month).padStart(2, "0")}-01`;
  const em = month === 12 ? 1 : month + 1;
  const ey = month === 12 ? year + 1 : year;
  return [from, `${ey}-${String(em).padStart(2, "0")}-01`];
}

function dayRange(dateStr: string): [string, string] {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + 1);
  return [dateStr, d.toISOString().split("T")[0]];
}

function weekRange(weekStr: string): [string, string] {
  // weekStr = "2026-W12"
  const [ys, ws] = weekStr.split("-W");
  const year = parseInt(ys), week = parseInt(ws);
  const jan4 = new Date(year, 0, 4);
  const dayOfWeek = (jan4.getDay() + 6) % 7; // 0=Mon
  const monday = new Date(jan4);
  monday.setDate(jan4.getDate() - dayOfWeek + (week - 1) * 7);
  const nextMonday = new Date(monday);
  nextMonday.setDate(monday.getDate() + 7);
  const fmt = fmtFecha;
  return [fmt(monday), fmt(nextMonday)];
}

function toISOWeek(d: Date): string {
  const tmp = new Date(d.getTime());
  tmp.setHours(0, 0, 0, 0);
  tmp.setDate(tmp.getDate() + 3 - ((tmp.getDay() + 6) % 7));
  const week1 = new Date(tmp.getFullYear(), 0, 4);
  const weekNum = 1 + Math.round(((tmp.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
  return `${tmp.getFullYear()}-W${String(weekNum).padStart(2, "0")}`;
}

function detectFilterType(from: string, to: string): FilterType {
  const days = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 86400000);
  if (days === 1) return "dia";
  if (days === 7) return "semana";
  return "mes";
}

function formatPeriodLabel(filterType: FilterType, from: string, to: string, month: number, year: number): string {
  if (filterType === "mes") return `${MONTHS[month - 1]} ${year}`;
  if (filterType === "dia") {
    const d = new Date(from + "T00:00:00");
    return d.toLocaleDateString("es-AR", { day: "2-digit", month: "long", year: "numeric" });
  }
  const d1 = new Date(from + "T00:00:00");
  const d2 = new Date(new Date(to + "T00:00:00").getTime() - 86400000);
  return `${d1.toLocaleDateString("es-AR", { day: "2-digit", month: "short" })} – ${d2.toLocaleDateString("es-AR", { day: "2-digit", month: "short", year: "numeric" })}`;
}

// ── Subsidiary Detail Modal (MEJORA 2) ──────────────────────────────────────────

function SubsidiaryDetailModal({
  open,
  onClose,
  subsidiary,
  orders,
  periodLabel,
  parentName = "",
}: {
  open: boolean;
  onClose: () => void;
  subsidiary: { customerId: number; customerName: string; facturacion: number; cobranza: number; saldo: number } | null;
  orders: OrderRow[];
  periodLabel: string;
  parentName?: string;
}) {
  const fmtDate = (d: string) => {
    const dt = new Date(d.replace(/\s.+$/, "T00:00:00"));
    return dt.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit" });
  };

  const sedeDisplayName = (name: string) => {
    const prefix = parentName.replace(/^colegio\s+/i, "").trim();
    if (!prefix) return name;
    if (name.toUpperCase().startsWith(prefix.toUpperCase())) {
      const after = name.slice(prefix.length).trim();
      return after || name;
    }
    return name;
  };

  const subOrders = useMemo(
    () => (orders ?? []).filter((o) => o.customerId === subsidiary?.customerId),
    [orders, subsidiary?.customerId]
  );

  const handleDownloadPDF = async () => {
    if (!subsidiary) return;
    const fmtD = (d: string) =>
      new Date(d.replace(/\s.+$/, "T00:00:00")).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit" });
    const doc = await generateCCPDF({
      clientLabel: `Sede: ${sedeDisplayName(subsidiary.customerName)}`,
      saldoAnterior: 0,
      orderRows: subOrders.map((o) => ({
        fecha: fmtD(o.orderDate),
        remito: formatRemito(o),
        factura: fmtFacturaSeq(o.invoiceNumber),
        monto: o.total,
      })),
      total: subsidiary.facturacion,
      periodLabel,
    });
    doc.save(`CC-${subsidiary.customerName.replace(/\s+/g, "_")}-${periodLabel}.pdf`);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Building2 className="h-4 w-4" />
            {subsidiary ? sedeDisplayName(subsidiary.customerName) : ""} — {periodLabel}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {/* Summary row */}
          <div className="flex gap-4 text-sm">
            <div className="flex-1 rounded-md bg-muted/40 p-2.5 text-center">
              <p className="text-[10px] text-muted-foreground uppercase">Facturación</p>
              <p className="font-bold">${fmtInt(subsidiary?.facturacion ?? 0)}</p>
            </div>
            <div className="flex-1 rounded-md bg-muted/40 p-2.5 text-center">
              <p className="text-[10px] text-muted-foreground uppercase">Cobranza</p>
              <p className="font-bold text-green-600">${fmtInt(subsidiary?.cobranza ?? 0)}</p>
            </div>
            <div className="flex-1 rounded-md bg-muted/40 p-2.5 text-center">
              <p className="text-[10px] text-muted-foreground uppercase">Saldo</p>
              <p className={`font-bold ${(subsidiary?.saldo ?? 0) > 0 ? "text-destructive" : "text-green-600"}`}>
                ${fmtInt(Math.abs(subsidiary?.saldo ?? 0))} {(subsidiary?.saldo ?? 0) > 0 ? "a cobrar" : (subsidiary?.saldo ?? 0) < 0 ? "a favor" : ""}
              </p>
            </div>
          </div>
          {/* Orders table */}
          {subOrders.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-4">Sin pedidos en este período</p>
          ) : (
            <div className="overflow-x-auto"><table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/30">
                  <th className="text-left py-2 px-3">Folio</th>
                  <th className="text-left py-2 px-3">Fecha</th>
                  <th className="text-left py-2 px-3">Nro. Factura</th>
                  <th className="text-right py-2 px-3">Total</th>
                  <th className="text-left py-2 px-3">Estado</th>
                </tr>
              </thead>
              <tbody>
                {subOrders.map((o) => (
                  <tr key={o.id} className={`border-b border-border last:border-0 ${o.isPaid ? "bg-green-50/30" : ""}`}>
                    <td className="py-1.5 px-3 font-mono font-medium">{formatRemito(o)}</td>
                    <td className="py-1.5 px-3 text-muted-foreground">{fmtDate(o.orderDate)}</td>
                    <td className="py-1.5 px-3 text-muted-foreground">{fmtFacturaSeq(o.invoiceNumber)}</td>
                    <td className={`py-1.5 px-3 text-right font-semibold ${o.isPaid ? "line-through text-muted-foreground" : ""}`}>
                      ${fmtInt(o.total)}
                    </td>
                    <td className="py-1.5 px-3">
                      {o.isPaid
                        ? <span className="text-[10px] text-green-600 font-medium">Pagado</span>
                        : <span className="text-[10px] text-muted-foreground">Pendiente</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cerrar</Button>
          <Button variant="outline" onClick={handleDownloadPDF} disabled={subOrders.length === 0}>
            <Download className="mr-1 h-3.5 w-3.5" /> Descargar PDF
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type SubsidiaryRow = {
  customerId: number;
  customerName: string;
  facturacion: number;
  cobranza: number;
  saldo: number;
};

type CCDetail = {
  // Child redirect
  isChild?: boolean;
  parentId?: number;
  parentName?: string;
  // Normal detail
  customer: {
    id: number;
    name: string;
    hasIva: boolean;
    ccType?: string | null;
    phone?: string;
    email?: string;
    city?: string;
    blackPot?: boolean | null;
  };
  month: number;
  year: number;
  saldoMesAnterior: number;
  facturacion: number;
  cobranza: number;
  retenciones: number;
  saldo: number;
  orders: OrderRow[];
  payments: PaymentRow[];
  withholdings: Withholding[];
  isParent?: boolean;
  subsidiaries?: SubsidiaryRow[];
};

type PendingOrder = { id: number; folio: string; remitoNum: number | null; total: string; paidAmount: string; orderDate: string; invoiceNumber?: string | null; customerId?: number };
// 15/12/2026: nota de débito (suma en la CC) o de crédito (resta). pendiente: ND positivo, NC negativo (a favor).
type NotaCC = { id: number; customerId: number; customerName: string; tipo: "ND" | "NC"; fecha: string; fechaImputacion?: string | null; numero: string; concepto: string | null; total: number; aplicado: number; pendiente: number };
const MESES_NOTA = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
// 22/12: si la nota suma en otro mes que el de su fecha, se aclara ("suma en octubre")
const sumaEnMes = (n: NotaCC) => n.fechaImputacion && n.fechaImputacion.slice(0, 7) !== n.fecha.slice(0, 7) ? `suma en ${MESES_NOTA[Number(n.fechaImputacion.slice(5, 7)) - 1]}` : null;
const notaLabel = (n: NotaCC) => `${n.tipo} ${n.numero}`;
const fmtFechaCorta2 = (d: string) => new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit" });

function formatRemito(order: { remitoNum?: number | null; folio?: string | null }): string {
  if (order.remitoNum != null) return `VA-${String(order.remitoNum).padStart(6, "0")}`;
  const f = order.folio ?? "";
  const m = f.match(/^(?:VA|PV)-?(\d+)$/);
  return m ? `VA-${m[1].padStart(6, "0")}` : (f || "-");
}

// ── PDF generation ─────────────────────────────────────────────────────────────

async function loadLogoJpeg(): Promise<{ base64: string; aspect: number } | null> {
  try {
    const res = await fetch("/logo.png");
    if (!res.ok) return null;
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el); el.onerror = reject; el.src = objUrl;
    });
    URL.revokeObjectURL(objUrl);
    const cvs = document.createElement("canvas");
    cvs.width = img.naturalWidth; cvs.height = img.naturalHeight;
    const ctx = cvs.getContext("2d")!;
    ctx.fillStyle = "white"; ctx.fillRect(0, 0, cvs.width, cvs.height);
    ctx.drawImage(img, 0, 0);
    return { base64: cvs.toDataURL("image/jpeg", 0.92), aspect: img.naturalWidth / img.naturalHeight };
  } catch { return null; }
}

async function generateCCPDF(opts: {
  clientLabel: string;
  saldoAnterior: number;
  orderRows: { fecha: string; remito: string; factura: string; monto: number; sede?: string }[];
  total: number;
  periodLabel: string;
  hideFactura?: boolean;
  showSede?: boolean;
}): Promise<jsPDF> {
  const { clientLabel, saldoAnterior, orderRows, total, periodLabel, hideFactura = false, showSede = false } = opts;

  // ── Colors ─────────────────────────────────────────────────────────────────
  const OLIVE:     [number, number, number] = [61,  95,  47];   // table header + separator
  const FOOT_GRN:  [number, number, number] = [38,  68,  22];   // footer dark bar
  const WHITE:     [number, number, number] = [255, 255, 255];
  const GRAY_LITE: [number, number, number] = [245, 245, 245];  // alternate row bg
  const GRAY_LINE: [number, number, number] = [200, 200, 200];  // thin separators
  const GRAY_TEXT: [number, number, number] = [150, 150, 150];  // muted labels
  const BLACK:     [number, number, number] = [30,  30,  30];

  const pageW = 210;
  const pageH = 297;
  const mx    = 15;
  const tblW  = pageW - mx * 2;   // 180mm

  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const fmtM = (n: number) => `$${Math.round(n).toLocaleString("es-AR")}`;
  const todayFmt = new Date().toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });

  // ── Column positions ────────────────────────────────────────────────────────
  // Without sede + factura:  FECHA 20% | N° REMITO 27% | N° FACTURA 27% | MONTO 26%
  // Without sede, no fact:   FECHA 20% | N° REMITO 54%                  | MONTO 26%
  // With sede + factura:     FECHA 12% | SEDE 30% | N° REMITO 16% | N° FACTURA 19% | MONTO 23%
  // With sede, no factura:   FECHA 12% | SEDE 30% | N° REMITO 35%                  | MONTO 23%
  const fechaW   = tblW * (showSede ? 0.12 : 0.20);
  const sedeW    = tblW * (showSede ? 0.30 : 0);
  const remitoW  = showSede
    ? (hideFactura ? tblW * 0.35 : tblW * 0.16)
    : (hideFactura ? tblW * 0.54 : tblW * 0.27);
  const facturaW = showSede
    ? (hideFactura ? 0 : tblW * 0.19)
    : (hideFactura ? 0 : tblW * 0.27);
  const fechaX   = mx;
  const sedeX    = fechaX + fechaW;
  const remitoX  = sedeX  + sedeW;
  const facturaX = remitoX + remitoW;
  const montoX   = mx + tblW;     // 195mm — right-align anchor

  // ── Footer ──────────────────────────────────────────────────────────────────
  const footContactH = 20;
  const footBarH     = 12;
  const footH        = footContactH + footBarH;
  const footY        = pageH - footH;   // 265mm

  const drawFooter = () => {
    // Thin separator line above contact section
    doc.setDrawColor(...GRAY_LINE);
    doc.setLineWidth(0.4);
    doc.line(mx, footY, pageW - mx, footY);

    // Three contact columns (white bg, labels bold, values normal)
    const col3W = tblW / 3;
    const labels = ["WhatsApp", "Email", "Website"];
    const values = ["11-7123-2459", "vegetalesargentinos.srl@gmail.com", "www.vegetalesargentinos.com"];
    for (let i = 0; i < 3; i++) {
      const colX = mx + i * col3W;
      doc.setTextColor(...BLACK);
      doc.setFont("helvetica", "bold"); doc.setFontSize(8.5);
      doc.text(labels[i], colX, footY + 7);
      doc.setFont("helvetica", "normal"); doc.setFontSize(7.5);
      doc.text(values[i], colX, footY + 13.5);
    }

    // Dark green bar at very bottom
    const barY = footY + footContactH;
    doc.setFillColor(...FOOT_GRN);
    doc.rect(0, barY, pageW, footBarH, "F");
    doc.setTextColor(...WHITE);
    doc.setFont("helvetica", "normal"); doc.setFontSize(7);
    doc.text("CUIT : 30-71855184-2", pageW - mx, barY + 4.5, { align: "right" });
    doc.setFont("helvetica", "bold"); doc.setFontSize(9);
    doc.text("VEGETALES ARGENTINOS SRL", pageW - mx, barY + 9.5, { align: "right" });
  };

  // ── Header (white background) ───────────────────────────────────────────────
  const logoData = await loadLogoJpeg();
  let logoW = 0;
  const logoH = 26;
  if (logoData) {
    logoW = Math.min(logoH * logoData.aspect, 80);
    doc.addImage(logoData.base64, "JPEG", mx, 8, logoW, logoH);
  }

  // Right: FECHA (gray small) → CTA. CTE. (bold large) → period (gray small)
  doc.setTextColor(...GRAY_TEXT);
  doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
  doc.text(`FECHA :  ${todayFmt}`, pageW - mx, 13, { align: "right" });
  doc.setTextColor(...BLACK);
  doc.setFont("helvetica", "bold"); doc.setFontSize(18);
  doc.text("CTA. CTE.", pageW - mx, 26, { align: "right" });
  doc.setTextColor(...GRAY_TEXT);
  doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
  doc.text(periodLabel, pageW - mx, 34, { align: "right" });

  // ── Separator bar (dark olive) ───────────────────────────────────────────────
  const sepY = 41;
  doc.setFillColor(...OLIVE);
  doc.rect(0, sepY, pageW, 2.5, "F");

  // ── "Cliente: NAME" ─────────────────────────────────────────────────────────
  const clientY = sepY + 7;
  doc.setTextColor(...BLACK);
  doc.setFont("helvetica", "bold"); doc.setFontSize(13);
  doc.text(clientLabel, mx, clientY + 6);

  // Thin gray line below client label
  const clientLineY = clientY + 11;
  doc.setDrawColor(...GRAY_LINE);
  doc.setLineWidth(0.4);
  doc.line(mx, clientLineY, pageW - mx, clientLineY);

  // ── Table ───────────────────────────────────────────────────────────────────
  const TH = 13;   // table header height
  const RH = 14;   // data row height (tall rows as in template)
  // Reserve space for TOTAL (line + text ≈ 20mm) + 5mm gap above it
  const contentBottom = footY - 25;

  let y = clientLineY + 4;

  const drawTH = () => {
    doc.setFillColor(...OLIVE);
    doc.rect(mx, y, tblW, TH, "F");
    doc.setTextColor(...WHITE);
    doc.setFont("helvetica", "bold"); doc.setFontSize(9);
    doc.text("FECHA",      fechaX + fechaW / 2,     y + 9, { align: "center" });
    if (showSede) doc.text("SEDE",    sedeX + sedeW / 2,     y + 9, { align: "center" });
    doc.text("N° REMITO",  remitoX + remitoW / 2,   y + 9, { align: "center" });
    if (!hideFactura) doc.text("N° FACTURA", facturaX + facturaW / 2, y + 9, { align: "center" });
    doc.text("MONTO",      montoX - 5,              y + 9, { align: "right" });
    y += TH;
  };
  drawTH();

  // Build row list
  type FullRow = { fecha: string; remito: string; factura: string; monto: number; sede?: string; bold?: boolean };
  const allRows: FullRow[] = [];
  if (saldoAnterior > 0) {
    allRows.push({ fecha: "---", remito: "SALDO ANTERIOR", factura: "---", monto: saldoAnterior, bold: true });
  }
  for (const r of orderRows) {
    allRows.push({ ...r, factura: r.factura || "---" });
  }

  for (let i = 0; i < allRows.length; i++) {
    if (y + RH > contentBottom) {
      drawFooter();
      doc.addPage();
      y = 10;
      drawTH();
    }
    const row = allRows[i];
    doc.setFillColor(...(i % 2 === 0 ? WHITE : GRAY_LITE));
    doc.rect(mx, y, tblW, RH, "F");
    doc.setFontSize(9);
    doc.setTextColor(...BLACK);

    // FECHA — centered
    doc.setFont("helvetica", row.bold ? "bold" : "normal");
    doc.text(row.fecha, fechaX + fechaW / 2, y + 9, { align: "center" });

    // SEDE — left-aligned in column (only if showSede)
    if (showSede) {
      doc.setFont("helvetica", "normal");
      const sedeText = (row as any).sede ?? "";
      doc.text(doc.splitTextToSize(sedeText, sedeW - 4)[0], sedeX + 2, y + 9);
    }

    // N° REMITO — centrado en la columna
    doc.setFont("helvetica", row.bold ? "bold" : "normal");
    doc.text(row.remito, remitoX + remitoW / 2, y + 9, { align: "center" });

    // N° FACTURA — centrado en la columna (skip if hideFactura)
    if (!hideFactura) {
      doc.setFont("helvetica", "normal");
      doc.text(row.factura, facturaX + facturaW / 2, y + 9, { align: "center" });
    }

    // MONTO — right padded, bold
    doc.setFont("helvetica", "bold");
    doc.text(fmtM(row.monto), montoX - 5, y + 9, { align: "right" });

    y += RH;
  }

  // ── TOTAL — fixed near bottom (lots of white space above if few rows) ────────
  const totalLineY = footY - 22;
  doc.setDrawColor(...GRAY_LINE);
  doc.setLineWidth(0.4);
  doc.line(mx, totalLineY, pageW - mx, totalLineY);
  doc.setTextColor(...BLACK);
  doc.setFont("helvetica", "bold"); doc.setFontSize(11);
  const totalLabelX = hideFactura ? remitoX + remitoW - 2 : facturaX + facturaW - 2;
  doc.text("TOTAL:", totalLabelX, totalLineY + 11, { align: "right" });
  doc.text(fmtM(Math.max(0, total)), montoX - 5, totalLineY + 11, { align: "right" });

  // ── Footer on last page ─────────────────────────────────────────────────────
  drawFooter();

  doc.setTextColor(0, 0, 0);
  return doc;
}

// ── Resumen CC PDF ─────────────────────────────────────────────────────────────

async function generateResumenCCPDF(opts: {
  customerName: string;
  isParent?: boolean;
  orders: { orderDate: string; remitoNum: number | null; folio: string; invoiceNumber: string | null; total: number; schoolName: string }[];
}): Promise<void> {
  const { customerName, orders, isParent = false } = opts;

  const OLIVE:     [number, number, number] = [61,  95,  47];
  const FOOT_GRN:  [number, number, number] = [38,  68,  22];
  const WHITE:     [number, number, number] = [255, 255, 255];
  const GRAY_LITE: [number, number, number] = [245, 245, 245];
  const GRAY_LINE: [number, number, number] = [200, 200, 200];
  const GRAY_TEXT: [number, number, number] = [150, 150, 150];
  const BLACK:     [number, number, number] = [30,  30,  30];

  const pageW = 210, pageH = 297, mx = 15;
  const tblW = pageW - mx * 2;   // 180mm
  const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });
  const fmtM = (n: number) => `$${Math.round(n).toLocaleString("es-AR")}`;
  const todayFmt = new Date().toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });

  // Columns: FECHA | [SEDE — only when isParent] | REMITO | FACTURA | TOTAL
  const pct = (p: number) => tblW * p / 100;
  const fechaX   = mx;
  const fechaW   = pct(isParent ? 14 : 18);
  const sedeX    = fechaX  + fechaW;
  const sedeW    = pct(isParent ? 28 : 0);
  const remitoX  = sedeX   + sedeW;
  const remitoW  = pct(isParent ? 20 : 27);
  const factX    = remitoX + remitoW;
  const factW    = pct(isParent ? 20 : 27);
  const rightEdge = mx + tblW;   // total right-aligned here

  const footContactH = 20, footBarH = 12;
  const footY = pageH - footContactH - footBarH;

  const drawFooter = () => {
    doc.setDrawColor(...GRAY_LINE); doc.setLineWidth(0.4);
    doc.line(mx, footY, pageW - mx, footY);
    const col3W = tblW / 3;
    const labels = ["WhatsApp", "Email", "Website"];
    const values = ["11-7123-2459", "vegetalesargentinos.srl@gmail.com", "www.vegetalesargentinos.com"];
    for (let i = 0; i < 3; i++) {
      const cx = mx + i * col3W;
      doc.setTextColor(...BLACK); doc.setFont("helvetica", "bold"); doc.setFontSize(8.5);
      doc.text(labels[i], cx, footY + 7);
      doc.setFont("helvetica", "normal"); doc.setFontSize(7.5);
      doc.text(values[i], cx, footY + 13.5);
    }
    const barY = footY + footContactH;
    doc.setFillColor(...FOOT_GRN); doc.rect(0, barY, pageW, footBarH, "F");
    doc.setTextColor(...WHITE); doc.setFont("helvetica", "normal"); doc.setFontSize(7);
    doc.text("CUIT : 30-71855184-2", pageW - mx, barY + 4.5, { align: "right" });
    doc.setFont("helvetica", "bold"); doc.setFontSize(9);
    doc.text("VEGETALES ARGENTINOS SRL", pageW - mx, barY + 9.5, { align: "right" });
  };

  // Header
  const logoData = await loadLogoJpeg();
  if (logoData) {
    const logoH = 26, logoW = Math.min(logoH * logoData.aspect, 80);
    doc.addImage(logoData.base64, "JPEG", mx, 8, logoW, logoH);
  }
  doc.setTextColor(...GRAY_TEXT); doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
  doc.text(`FECHA :  ${todayFmt}`, pageW - mx, 13, { align: "right" });
  doc.setTextColor(...BLACK); doc.setFont("helvetica", "bold"); doc.setFontSize(15);
  doc.text("RESUMEN DE CUENTA", pageW - mx, 25, { align: "right" });
  doc.setTextColor(...GRAY_TEXT); doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
  doc.text(`${orders.length} pedido${orders.length !== 1 ? "s" : ""} seleccionado${orders.length !== 1 ? "s" : ""}`, pageW - mx, 33, { align: "right" });

  const sepY = 41;
  doc.setFillColor(...OLIVE); doc.rect(0, sepY, pageW, 2.5, "F");

  const clientY = sepY + 7;
  doc.setTextColor(...BLACK); doc.setFont("helvetica", "bold"); doc.setFontSize(13);
  doc.text(customerName, mx, clientY + 6);
  doc.setDrawColor(...GRAY_LINE); doc.setLineWidth(0.4);
  doc.line(mx, clientY + 11, pageW - mx, clientY + 11);

  const TH = 11, RH = 12;
  const contentBottom = footY - 24;
  let y = clientY + 15;

  const drawTH = () => {
    doc.setFillColor(...OLIVE); doc.rect(mx, y, tblW, TH, "F");
    doc.setTextColor(...WHITE); doc.setFont("helvetica", "bold"); doc.setFontSize(8.5);
    const cy = y + TH / 2 + 3;
    doc.text("FECHA",       fechaX  + fechaW  / 2, cy, { align: "center" });
    if (isParent) doc.text("SEDE",   sedeX   + sedeW   / 2, cy, { align: "center" });
    doc.text("NRO REMITO",  remitoX + remitoW / 2, cy, { align: "center" });
    doc.text("NRO FACTURA", factX   + factW   / 2, cy, { align: "center" });
    doc.text("TOTAL",       rightEdge          - 2, cy, { align: "right" });
    y += TH;
  };
  drawTH();

  const fmtD = (d: string) =>
    new Date(d.replace(/\s.+$/, "T00:00:00")).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit" });

  let sumTotal = 0;

  for (let i = 0; i < orders.length; i++) {
    if (y + RH > contentBottom) {
      drawFooter(); doc.addPage(); y = 10; drawTH();
    }
    const o = orders[i];
    sumTotal += o.total;

    doc.setFillColor(...(i % 2 === 0 ? WHITE : GRAY_LITE));
    doc.rect(mx, y, tblW, RH, "F");
    doc.setTextColor(...BLACK); doc.setFont("helvetica", "normal"); doc.setFontSize(8.5);
    const ry = y + RH / 2 + 3;
    doc.text(fmtD(o.orderDate), fechaX  + fechaW  / 2, ry, { align: "center" });
    if (isParent) {
      doc.text(doc.splitTextToSize(o.schoolName, sedeW - 4)[0], sedeX + 2, ry);
    }
    doc.text(formatRemito(o),              remitoX + remitoW / 2, ry, { align: "center" });
    doc.text(fmtFacturaSeq(o.invoiceNumber), factX + factW / 2,   ry, { align: "center" });
    doc.setFont("helvetica", "bold");
    doc.text(fmtM(o.total), rightEdge - 2, ry, { align: "right" });
    y += RH;
  }

  // Total bar
  const totalBarY = footY - 22;
  doc.setDrawColor(...GRAY_LINE); doc.setLineWidth(0.4);
  doc.line(mx, totalBarY, pageW - mx, totalBarY);
  doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.setTextColor(...BLACK);
  const ty = totalBarY + 9;
  doc.text("TOTAL:", factX + factW / 2, ty, { align: "center" });
  doc.text(fmtM(sumTotal), rightEdge - 2, ty, { align: "right" });

  drawFooter();
  const today2 = new Date().toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-");
  doc.save(`Resumen-CC-${customerName.replace(/\s+/g, "_")}-${today2}.pdf`);
}

// ── Payment modal ──────────────────────────────────────────────────────────────
function PaymentModal({
  customerId,
  open,
  onClose,
  pendingOrders,
  notas = [],
}: {
  customerId: number;
  open: boolean;
  onClose: () => void;
  pendingOrders: PendingOrder[];
  notas?: NotaCC[];
}) {
  const { toast } = useToast();
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  const [selectedOrderIds, setSelectedOrderIds] = useState<number[]>([]);
  // Notas de débito/crédito con saldo, elegibles como un remito más (NC resta: es crédito del cliente)
  const notasPendientes = notas.filter((n) => Math.abs(n.pendiente) >= 1);
  const [selectedNotaIds, setSelectedNotaIds] = useState<number[]>([]);
  const toggleNota = (id: number) => setSelectedNotaIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const [retentionAmount, setRetentionAmount] = useState("");
  const [retentionType, setRetentionType] = useState("IIBB");
  // Diferencia chica para que el pago cierre contra las facturas (no mueve caja):
  // positiva = faltó plata y se perdona; negativa = sobró. Se registra como pago DIFERENCIA.
  const [diffAmount, setDiffAmount] = useState("");
  // Líneas que componen el pago: cada una su método + monto (efectivo + transferencia + cheques).
  // Default: una línea EFECTIVO. Con una sola línea, su monto = el total (no se muestra el input).
  type PayLine = { method: string; monto: string; numero: string; fechaCobro: string; cuentaId: number | null };
  const [lines, setLines] = useState<PayLine[]>([{ method: "EFECTIVO", monto: "", numero: "", fechaCobro: "", cuentaId: null }]);
  // 10/11: con varios métodos, el Monto se calcula solo como la suma de las líneas (antes era un campo aparte que
  // podía quedar desfasado: Joaquín ponía el total de las facturas en Monto, los cheques sumaban menos y el botón
  // Guardar quedaba apagado aunque cargara la diferencia como retención). Con una sola línea sigue igual que antes.
  const sumLines = (ls: PayLine[]) => ls.reduce((s, l) => s + (parseFloat(l.monto) || 0), 0);
  const applyLines = (next: PayLine[]) => {
    setLines(next);
    if (next.length > 1) { const sum = Math.round(sumLines(next) * 100) / 100; setAmount(sum > 0 ? String(sum) : ""); }
  };
  const addLine = () => {
    // al pasar de 1 a varias, fijar el monto de la primera = total actual para que el usuario reparta
    const base = lines.length === 1 ? [{ ...lines[0], monto: lines[0].monto || amount }] : lines;
    applyLines([...base, { method: "TRANSFERENCIA", monto: "", numero: "", fechaCobro: "", cuentaId: null }]);
  };
  const removeLine = (i: number) => {
    if (lines.length <= 1) return;
    const next = lines.filter((_, j) => j !== i);
    applyLines(next.length === 1 ? [{ ...next[0], monto: amount }] : next); // al volver a 1, monto = total
  };
  const updateLine = (i: number, patch: Partial<PayLine>) => applyLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  // Setear el total y, si hay una sola línea, sincronizar su monto al total
  const setAmountSync = (v: string) => { setAmount(v); setLines(p => (p.length === 1 ? [{ ...p[0], monto: v }] : p)); };
  // Validación: Σ líneas = total; cada línea monto>0; cheques con fecha de cobro
  const linesSum = lines.reduce((s, l) => s + (parseFloat(l.monto) || 0), 0);
  const linesDiff = linesSum - (parseFloat(amount || "0") || 0);
  const linesValid =
    lines.length > 0 &&
    lines.every(l => (parseFloat(l.monto) || 0) > 0 && (l.method !== "CHEQUE" || !!l.fechaCobro)) &&
    Math.abs(linesDiff) < 0.01 &&
    (parseFloat(amount || "0") || 0) > 0;
  const { data: cuentas } = useQuery<any[]>({
    queryKey: ["/api/caja/cuentas"],
    queryFn: () => fetch("/api/caja/cuentas", { credentials: "include" }).then(r => r.json()),
  });

  const toggleOrder = (id: number) => {
    setSelectedOrderIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  // Saldo pendiente por pedido = total - ya pagado
  const orderRemaining = (o: PendingOrder) => parseFloat(o.total) - parseFloat(o.paidAmount ?? "0");

  // Sum of remaining balances for selected orders (for amount hint)
  const selectedTotal = pendingOrders
    .filter((o) => selectedOrderIds.includes(o.id))
    .reduce((s, o) => s + orderRemaining(o), 0)
    + notasPendientes.filter((n) => selectedNotaIds.includes(n.id)).reduce((s, n) => s + n.pendiente, 0);

  const retAmt = parseFloat(retentionAmount || "0");
  const diffAmt = parseFloat(diffAmount || "0"); // puede ser negativa (sobró plata)
  const combinedAmount = parseFloat(amount || "0") + (isNaN(retAmt) ? 0 : retAmt) + (isNaN(diffAmt) ? 0 : diffAmt);
  const coversSelected = selectedTotal > 0 && combinedAmount >= selectedTotal - 0.5;
  // Residuo contra lo seleccionado (sin contar la diferencia ya tipeada) — sugerencia de auto-completado
  const residuo = selectedTotal > 0
    ? Math.round((selectedTotal - (parseFloat(amount || "0") || 0) - (isNaN(retAmt) ? 0 : retAmt)) * 100) / 100
    : 0;

  // Anti-duplicado (09/12/2026): si el servidor contesta 409 (ya hay un pago igual en ±7 días), pedir confirmación
  const postPagoConfirmando = async (body: Record<string, unknown>) => {
    try {
      return await apiRequest("POST", "/api/payments", body);
    } catch (e: any) {
      const msg = String(e?.message ?? "");
      if (!msg.startsWith("409")) throw e;
      let lista = "";
      try {
        const j = JSON.parse(msg.slice(msg.indexOf("{")));
        lista = (j.coincidencias ?? []).map((c: any) => `• ${String(c.date).slice(0, 10).split("-").reverse().join("/")} $${Math.round(parseFloat(c.amount)).toLocaleString("es-AR")} ${c.method}${c.userName ? ` (por ${c.userName})` : ""}${c.detalle ? ` → ${c.detalle}` : ""}`).join("\n");
      } catch { /* sin detalle */ }
      if (!window.confirm(`Ya hay un pago de este cliente por el mismo importe:\n${lista}\n\n¿Es OTRO pago distinto y querés cargarlo igual?`)) throw new Error("Cancelado: no se cargó el pago.");
      return await apiRequest("POST", "/api/payments", { ...body, force: true });
    }
  };

  const mutation = useMutation({
    mutationFn: async () => {
      const efectivoCuenta = cuentas?.find((c: any) => c.tipo === "efectivo");
      const resolveCuenta = (l: PayLine) =>
        l.method === "EFECTIVO" ? (efectivoCuenta?.id ?? null)
        : l.method === "TRANSFERENCIA" ? l.cuentaId
        : null;
      if (lines.length === 1) {
        // Pago de un solo método → camino simple (legacy), idéntico a antes
        const l = lines[0];
        await postPagoConfirmando({
          customerId, date, amount, method: l.method, notes: notes || null, orderIds: selectedOrderIds, notaIds: selectedNotaIds,
          cuentaId: (l.method === "EFECTIVO" || l.method === "TRANSFERENCIA") ? resolveCuenta(l) : null,
          cheques: l.method === "CHEQUE" ? [{ monto: parseFloat(amount), fechaCobro: l.fechaCobro, numero: l.numero.trim() || undefined }] : undefined,
        });
      } else {
        // Pago compuesto → líneas mezcladas
        await postPagoConfirmando({
          customerId, date, amount, notes: notes || null, orderIds: selectedOrderIds, notaIds: selectedNotaIds,
          lines: lines.map(l => ({
            method: l.method,
            monto: parseFloat(l.monto),
            numero: l.method === "CHEQUE" ? (l.numero.trim() || undefined) : undefined,
            fechaCobro: l.method === "CHEQUE" ? l.fechaCobro : undefined,
            cuentaId: resolveCuenta(l),
          })),
        });
      }
      if (!isNaN(retAmt) && retAmt > 0) {
        await apiRequest("POST", "/api/payments", {
          customerId,
          date,
          amount: retentionAmount,
          method: "RETENCION",
          notes: retentionType,
          orderIds: selectedOrderIds,
        });
      }
      // Diferencia: mismo mecanismo que la retención (baja la CC sin mover caja).
      // Positiva = faltó y se perdona; negativa = sobró (cancela el crédito de centavos).
      if (!isNaN(diffAmt) && Math.abs(diffAmt) >= 0.01) {
        await apiRequest("POST", "/api/payments", {
          customerId,
          date,
          amount: diffAmount,
          method: "DIFERENCIA",
          notes: "Diferencia de cobro",
          orderIds: selectedOrderIds,
        });
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/pending-orders", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/notas", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/caja/cuentas"] });
      toast({ title: "Pago registrado" });
      setAmount(""); setNotes(""); setSelectedOrderIds([]); setSelectedNotaIds([]);
      setRetentionAmount(""); setRetentionType("IIBB"); setDiffAmount("");
      setLines([{ method: "EFECTIVO", monto: "", numero: "", fechaCobro: "", cuentaId: null }]);
      onClose();
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Registrar Pago</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label className="text-xs">Fecha</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="mt-1" data-testid="input-payment-date" />
          </div>
          <div>
            <Label className="text-xs">Monto</Label>
            <div className="flex items-center gap-1 mt-1">
              <span className="text-sm text-muted-foreground">$</span>
              <Input
                type="number"
                value={amount}
                onChange={(e) => setAmountSync(e.target.value)}
                placeholder="0"
                className="flex-1"
                readOnly={lines.length > 1}
                title={lines.length > 1 ? "Con varios métodos, el monto es la suma de los métodos" : undefined}
                data-testid="input-payment-amount"
              />
              {lines.length > 1 && <span className="text-[11px] text-muted-foreground whitespace-nowrap">= suma de métodos</span>}
              {selectedTotal > 0 && !amount && lines.length === 1 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-xs h-8 whitespace-nowrap"
                  onClick={() => setAmountSync(String(Math.round(selectedTotal)))}
                >
                  Usar ${fmtInt(selectedTotal)}
                </Button>
              )}
            </div>
          </div>
          {/* Métodos de pago: una o varias líneas (efectivo + transferencia + cheques mezclados) */}
          <div className="space-y-2 rounded-md border bg-muted/20 p-2.5">
            <div className="flex items-center justify-between">
              <Label className="text-xs">Método{lines.length > 1 ? `s (${lines.length})` : ""}</Label>
              <button type="button" onClick={addLine} className="text-[11px] font-medium text-blue-600 hover:text-blue-800">+ Agregar método</button>
            </div>
            {lines.map((l, i) => (
              <div key={i} className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Select value={l.method} onValueChange={v => updateLine(i, { method: v, cuentaId: null })}>
                    <SelectTrigger className="h-8 text-sm flex-1"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {PAYMENT_METHODS.filter((m) => m !== "RETENCION" && m !== "MIXTO" && m !== "DIFERENCIA").map((m) => (
                        <SelectItem key={m} value={m}>{m.replace(/_/g, " ")}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {lines.length > 1 && (
                    <Input type="number" min="0" step="0.01" placeholder="Monto" value={l.monto}
                      onChange={e => updateLine(i, { monto: e.target.value })} className="h-8 text-sm w-28" />
                  )}
                  {lines.length > 1 && (
                    <button type="button" onClick={() => removeLine(i)} className="text-muted-foreground/50 hover:text-destructive px-1" title="Quitar">✕</button>
                  )}
                </div>
                {l.method === "CHEQUE" && (
                  <div className="grid grid-cols-[1.1fr_0.8fr] gap-1.5 pl-1">
                    <Input type="date" value={l.fechaCobro} onChange={e => updateLine(i, { fechaCobro: e.target.value })} className="h-8 text-sm" title="Fecha de cobro" />
                    <Input placeholder="N.º cheque" value={l.numero} onChange={e => updateLine(i, { numero: e.target.value })} className="h-8 text-sm" />
                  </div>
                )}
                {l.method === "TRANSFERENCIA" && cuentas && (
                  <Select value={l.cuentaId != null ? String(l.cuentaId) : "none"} onValueChange={v => updateLine(i, { cuentaId: v === "none" ? null : Number(v) })}>
                    <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="Mercado Pago (no ajusta)" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="none">Mercado Pago (no ajusta)</SelectItem>
                      {cuentas.filter((c: any) => c.tipo === "banco").map((c: any) => (
                        <SelectItem key={c.id} value={String(c.id)}>{c.nombre}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {l.method === "EFECTIVO" && (
                  <p className="text-[11px] text-muted-foreground pl-1">→ {cuentas?.find((c: any) => c.tipo === "efectivo")?.nombre ?? "Efectivo"}</p>
                )}
              </div>
            ))}
            {lines.length > 1 && (
              <div className={`flex items-center justify-between text-xs ${Math.abs(linesDiff) < 0.01 ? "text-green-700" : "text-amber-700"}`}>
                <span>Suma de métodos: <b>${linesSum.toLocaleString("es-AR")}</b></span>
                {parseFloat(amount || "0") > 0 && (
                  Math.abs(linesDiff) < 0.01
                    ? <span>✓ coincide con el total</span>
                    : <span>{linesDiff > 0 ? "sobra" : "falta"} ${Math.abs(Math.round(linesDiff)).toLocaleString("es-AR")} (total ${Math.round(parseFloat(amount)).toLocaleString("es-AR")})</span>
                )}
              </div>
            )}
          </div>

          {/* Multi-select order checkboxes */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <Label className="text-xs">Asociar a pedidos</Label>
              {selectedOrderIds.length > 0 ? (
                <span className="text-[10px] text-muted-foreground">
                  {selectedOrderIds.length} seleccionado{selectedOrderIds.length > 1 ? "s" : ""}
                </span>
              ) : pendingOrders.length > 0 ? (
                <span className="text-[10px] text-muted-foreground italic">se aplica automático del más viejo</span>
              ) : null}
            </div>
            {pendingOrders.length === 0 && notasPendientes.length === 0 ? (
              <p className="text-xs text-muted-foreground py-2 text-center border rounded-md">
                Sin pedidos pendientes
              </p>
            ) : (
              <ScrollArea className="h-48 rounded-md border bg-muted/20 p-2">
                <div className="space-y-1">
                  {notasPendientes.map((n) => {
                    const checked = selectedNotaIds.includes(n.id);
                    const esNC = n.tipo === "NC";
                    return (
                      <label key={`nota-${n.id}`} className={`flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer transition-colors ${checked ? "bg-primary/10 text-primary" : "hover:bg-muted/50"}`} data-testid={`check-nota-${n.id}`}>
                        <Checkbox checked={checked} onCheckedChange={() => toggleNota(n.id)} className="shrink-0" />
                        <span className="text-[10px] text-muted-foreground shrink-0 w-10">{fmtFechaCorta2(n.fecha).slice(0, 5)}</span>
                        <span className={`text-xs font-mono font-medium shrink-0 ${esNC ? "text-green-700 dark:text-green-400" : "text-amber-700 dark:text-amber-400"}`}>{notaLabel(n)}</span>
                        {n.concepto && <span className="text-[10px] text-muted-foreground truncate">{n.concepto}</span>}
                        <span className={`text-xs ml-auto shrink-0 ${esNC ? "text-green-700 dark:text-green-400" : "text-muted-foreground"}`}>
                          {esNC ? "a favor −" : ""}${Math.round(Math.abs(n.pendiente)).toLocaleString("es-AR")}
                        </span>
                      </label>
                    );
                  })}
                  {[...pendingOrders]
                    .sort((a, b) => a.orderDate < b.orderDate ? -1 : a.orderDate > b.orderDate ? 1 : a.id - b.id)
                    .map((o) => {
                      const checked = selectedOrderIds.includes(o.id);
                      const remaining = orderRemaining(o);
                      const isPartial = parseFloat(o.paidAmount ?? "0") > 0;
                      const fmtD = (d: string) =>
                        new Date(d.slice(0, 10) + "T00:00:00").toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit" });
                      return (
                        <label
                          key={o.id}
                          className={`flex items-center gap-2 px-2 py-1.5 rounded cursor-pointer transition-colors ${
                            checked ? "bg-primary/10 text-primary" : "hover:bg-muted/50"
                          }`}
                          data-testid={`check-order-${o.id}`}
                        >
                          <Checkbox
                            checked={checked}
                            onCheckedChange={() => toggleOrder(o.id)}
                            className="shrink-0"
                          />
                          <span className="text-[10px] text-muted-foreground shrink-0 w-10">{fmtD(o.orderDate)}</span>
                          <span className="text-xs font-mono font-medium shrink-0">{formatRemito(o)}</span>
                          {o.invoiceNumber && (
                            <span className="text-[10px] text-muted-foreground shrink-0">FC {fmtFacturaSeq(o.invoiceNumber)}</span>
                          )}
                          {isPartial && (
                            <span className="text-[10px] text-amber-600 dark:text-amber-400 shrink-0">parcial</span>
                          )}
                          <span className="text-xs text-muted-foreground ml-auto shrink-0">
                            ${Math.round(remaining).toLocaleString("es-AR")}
                          </span>
                        </label>
                      );
                    })}
                </div>
              </ScrollArea>
            )}
          </div>

          <div>
            <Label className="text-xs">Notas (opcional)</Label>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Referencia, nro. cheque, etc."
              className="mt-1"
              data-testid="input-payment-notes"
            />
          </div>

          {/* ── Retención ── */}
          <div className="rounded-md border border-blue-200 bg-blue-50/40 dark:bg-blue-950/20 dark:border-blue-800 p-3 space-y-2">
            <p className="text-xs font-semibold text-blue-700 dark:text-blue-400">Retención (opcional)</p>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label className="text-xs">Monto retención</Label>
                <div className="flex items-center gap-1 mt-1">
                  <span className="text-sm text-muted-foreground">$</span>
                  <Input
                    type="number"
                    value={retentionAmount}
                    onChange={(e) => setRetentionAmount(e.target.value)}
                    placeholder="0"
                    className="flex-1"
                    data-testid="input-retention-amount"
                  />
                </div>
                {selectedTotal > 0 && residuo >= 1 && (
                  <button
                    type="button"
                    className="mt-1 text-[11px] font-medium text-blue-600 hover:text-blue-800 text-left"
                    onClick={() => setRetentionAmount(String(Math.round((isNaN(retAmt) ? 0 : retAmt) + residuo)))}
                    data-testid="button-retention-autofill"
                  >
                    Falta ${fmtInt(residuo)} para cubrir lo seleccionado · Cargar como retención
                  </button>
                )}
              </div>
              <div>
                <Label className="text-xs">Tipo</Label>
                <Select value={retentionType} onValueChange={setRetentionType}>
                  <SelectTrigger className="mt-1">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {["IIBB", "GANANCIAS", "IVA", "SIRTAC", "OTRO"].map((t) => (
                      <SelectItem key={t} value={t}>{t}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {!isNaN(retAmt) && retAmt > 0 && (
              <p className="text-[10px] text-muted-foreground">
                Pago <strong>${fmtInt(parseFloat(amount || "0"))}</strong> + Ret. <strong>${fmtInt(retAmt)}</strong> = <strong>${fmtInt(combinedAmount)}</strong>
                {coversSelected && selectedTotal > 0 && (
                  <span className="ml-1.5 text-green-600 font-medium">✓ Cubre el total seleccionado</span>
                )}
              </p>
            )}
          </div>

          {/* ── Diferencia ── */}
          <div className="rounded-md border border-amber-200 bg-amber-50/40 dark:bg-amber-950/20 dark:border-amber-800 p-3 space-y-2">
            <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">Diferencia (opcional)</p>
            <p className="text-[10px] text-muted-foreground">
              Ajuste chico para que el pago cierre contra las facturas sin dejar saldos de centavos.
              Positiva = faltó y no se reclama · negativa = sobró.
            </p>
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">$</span>
              <Input
                type="number"
                step="0.01"
                value={diffAmount}
                onChange={(e) => setDiffAmount(e.target.value)}
                placeholder="0.00"
                className="flex-1"
                data-testid="input-diff-amount"
              />
              {selectedTotal > 0 && Math.abs(residuo) >= 0.01 && Math.abs(residuo - diffAmt) >= 0.01 && (
                <Button
                  type="button" variant="outline" size="sm" className="shrink-0 text-xs"
                  onClick={() => setDiffAmount(residuo.toFixed(2))}
                  data-testid="button-diff-autofill"
                >
                  Completar {residuo > 0 ? "+" : ""}{residuo.toLocaleString("es-AR", { minimumFractionDigits: 2 })}
                </Button>
              )}
            </div>
            {!isNaN(diffAmt) && Math.abs(diffAmt) >= 0.01 && (
              <p className="text-[10px] text-muted-foreground">
                Pago <strong>${fmtInt(parseFloat(amount || "0"))}</strong>
                {retAmt > 0 && <> + Ret. <strong>${fmtInt(retAmt)}</strong></>}
                {" "}{diffAmt >= 0 ? "+" : "−"} Dif. <strong>${Math.abs(diffAmt).toLocaleString("es-AR", { minimumFractionDigits: 2 })}</strong> = <strong>${fmtInt(combinedAmount)}</strong>
                {coversSelected && selectedTotal > 0 && Math.abs(combinedAmount - selectedTotal) < 0.01 && (
                  <span className="ml-1.5 text-green-600 font-medium">✓ Cierra exacto</span>
                )}
              </p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button
            onClick={() => mutation.mutate()}
            disabled={mutation.isPending || !amount || parseFloat(amount) <= 0 || !linesValid}
            data-testid="button-confirm-payment"
          >
            {mutation.isPending ? "Guardando..." : "Guardar Pago"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Withholding modal ──────────────────────────────────────────────────────────
function WithholdingModal({
  customerId,
  open,
  onClose,
}: {
  customerId: number;
  open: boolean;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState("");
  const [type, setType] = useState("IIBB");
  const [notes, setNotes] = useState("");

  // 17/12/2026: antes grababa en la tabla `withholdings`, que no resta en el saldo (bug; ver docs/AUDITORIA-IMPUESTOS.md §11).
  // Ahora va por el mismo camino que la retención del modal de cobro: un pago method=RETENCION con el impuesto
  // primero en notes. Sin remitos elegidos → el servidor lo aplica a lo más viejo.
  const mutation = useMutation({
    mutationFn: () => {
      const obs = notes.trim();
      return apiRequest("POST", "/api/payments", {
        customerId, date, amount, method: "RETENCION", notes: obs ? `${type} — ${obs}` : type, orderIds: [],
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/pending-orders", customerId] });
      toast({ title: "Retención registrada" });
      setAmount(""); setNotes(""); setType("IIBB");
      onClose();
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Registrar Retención</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label className="text-xs">Fecha</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="mt-1" data-testid="input-withholding-date" />
          </div>
          <div>
            <Label className="text-xs">Monto</Label>
            <div className="flex items-center gap-1 mt-1">
              <span className="text-sm text-muted-foreground">$</span>
              <Input
                type="number"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0"
                className="flex-1"
                data-testid="input-withholding-amount"
              />
            </div>
          </div>
          <div>
            <Label className="text-xs">Tipo</Label>
            <Select value={type} onValueChange={setType}>
              <SelectTrigger className="mt-1" data-testid="select-withholding-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["IIBB", "GANANCIAS", "IVA", "SIRTAC", "OTRO"].map((t) => (
                  <SelectItem key={t} value={t}>{t}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs">Notas (opcional)</Label>
            <Input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Notas adicionales"
              className="mt-1"
              data-testid="input-withholding-notes"
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button
            onClick={() => mutation.mutate()}
            disabled={mutation.isPending || !amount || parseFloat(amount) <= 0}
            data-testid="button-confirm-withholding"
          >
            {mutation.isPending ? "Guardando..." : "Guardar Retención"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Edit Payment modal ─────────────────────────────────────────────────────────
function EditPaymentModal({
  payment,
  customerId,
  open,
  onClose,
}: {
  payment: PaymentRow | null;
  customerId: number;
  open: boolean;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [date, setDate] = useState(payment?.date ?? today());
  const [amount, setAmount] = useState(payment ? String(Math.round(parseFloat(payment.amount as string))) : "");
  const [method, setMethod] = useState(payment?.method ?? "EFECTIVO");
  const [notes, setNotes] = useState(payment?.notes ?? "");

  // Sync form when payment changes
  useEffect(() => {
    if (payment) {
      setDate(payment.date ?? today());
      setAmount(String(Math.round(parseFloat(payment.amount as string))));
      setMethod(payment.method ?? "EFECTIVO");
      setNotes(payment.notes ?? "");
    }
  }, [payment?.id]);

  const mutation = useMutation({
    mutationFn: () =>
      apiRequest("PATCH", `/api/payments/${payment!.id}`, { date, amount, method, notes: notes || null }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/pending-orders", customerId] });
      toast({ title: "Pago actualizado" });
      onClose();
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Editar Pago</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label className="text-xs">Fecha</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="mt-1" />
          </div>
          <div>
            <Label className="text-xs">Monto</Label>
            <div className="flex items-center gap-1 mt-1">
              <span className="text-sm text-muted-foreground">$</span>
              <Input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" className="flex-1" />
            </div>
          </div>
          <div>
            <Label className="text-xs">Método</Label>
            <Select value={method} onValueChange={setMethod}>
              <SelectTrigger className="mt-1">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAYMENT_METHODS.map((m) => (
                  <SelectItem key={m} value={m}>{m.replace(/_/g, " ")}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs">Notas (opcional)</Label>
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Referencia, nro. cheque, etc." className="mt-1" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={() => mutation.mutate()} disabled={mutation.isPending || !amount || parseFloat(amount) <= 0}>
            {mutation.isPending ? "Guardando..." : "Guardar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Inline invoice number cell ─────────────────────────────────────────────────
function InvoiceCell({ order, customerId }: { order: OrderRow; customerId: number }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(order.invoiceNumber ?? "");
  const inputRef = useRef<HTMLInputElement>(null);

  const mutation = useMutation({
    mutationFn: (invoiceNumber: string | null) =>
      apiRequest("PATCH", `/api/orders/${order.id}/invoice-number`, { invoiceNumber }),
    onSuccess: () => {
      queryClient.refetchQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const save = () => {
    setEditing(false);
    const trimmed = val.trim() || null;
    if (trimmed !== (order.invoiceNumber ?? null)) {
      mutation.mutate(trimmed);
    }
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        autoFocus
        className="w-full px-1 py-0.5 text-xs border border-primary rounded outline-none bg-background"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") { setVal(order.invoiceNumber ?? ""); setEditing(false); }
        }}
        data-testid={`invoice-input-${order.id}`}
      />
    );
  }

  return (
    <span
      className="cursor-pointer hover:text-primary hover:underline text-muted-foreground"
      onClick={() => { setEditing(true); setVal(order.invoiceNumber ?? ""); }}
      title="Click para editar"
      data-testid={`invoice-cell-${order.id}`}
    >
      {order.invoiceNumber || <span className="text-border italic text-[10px]">FC —</span>}
    </span>
  );
}

// ── Main Detail Page ───────────────────────────────────────────────────────────
export default function CCCustomerDetailPage({
  customerId,
  month: initMonth,
  year: initYear,
  dateFrom: initDateFrom,
  dateTo: initDateTo,
}: {
  customerId: number;
  month: number;
  year: number;
  dateFrom?: string;
  dateTo?: string;
}) {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const today2 = new Date();
  const years = Array.from({ length: 4 }, (_, i) => today2.getFullYear() - i);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showWithholdingModal, setShowWithholdingModal] = useState(false);
  const [editingPayment, setEditingPayment] = useState<PaymentRow | null>(null);
  const [expandedPaymentId, setExpandedPaymentId] = useState<number | null>(null);
  const [selectedSubsidiary, setSelectedSubsidiary] = useState<CCDetail["subsidiaries"] extends (infer T)[] ? T : never | null>(null);
  const [waDialog, setWaDialog] = useState(false);
  // 04/12/2026: emitir facturas desde la CC para los pedidos seleccionados sin factura
  const [facturarDialog, setFacturarDialog] = useState(false);
  const [facturarForm, setFacturarForm] = useState<{
    modo: "una_por_pedido" | "una_sola";
    detailMode: "completo" | "agrupado";
    type: "A" | "B" | "C";
    description: string;
    ivaIncluido: boolean;
  }>({ modo: "una_por_pedido", detailMode: "agrupado", type: "A", description: "FRUTAS Y VERDURAS", ivaIncluido: false });
  const [facturarProgreso, setFacturarProgreso] = useState<string | null>(null);
  const [waMessage, setWaMessage] = useState("");
  const [waSending, setWaSending] = useState(false);
  const [waOption, setWaOption] = useState<"cc" | "resumen">("cc");
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<number>>(new Set());

  // ── MEJORA 3: Date range filter state ─────────────────────────────────────────
  const initRange = useMemo<[string, string]>(() => {
    if (initDateFrom && initDateTo) return [initDateFrom, initDateTo];
    return monthRange(initMonth, initYear);
  }, []);

  const [filterType, setFilterType] = useState<FilterType>(() => detectFilterType(initRange[0], initRange[1]));
  const [month, setMonth] = useState(initMonth);
  const [year, setYear] = useState(initYear);
  const [selectedDate, setSelectedDate] = useState(initRange[0]);
  const [selectedWeek, setSelectedWeek] = useState(() => toISOWeek(new Date(initRange[0] + "T00:00:00")));

  const [queryDateFrom, queryDateTo] = useMemo<[string, string]>(() => {
    if (filterType === "mes") return monthRange(month, year);
    if (filterType === "dia") return dayRange(selectedDate);
    return weekRange(selectedWeek);
  }, [filterType, month, year, selectedDate, selectedWeek]);

  const periodLabel = formatPeriodLabel(filterType, queryDateFrom, queryDateTo, month, year);

  const { data, isLoading } = useQuery<CCDetail>({
    queryKey: ["/api/ar/cc/customer", customerId, queryDateFrom, queryDateTo],
    queryFn: async () => {
      const res = await fetch(`/api/ar/cc/customer/${customerId}?dateFrom=${queryDateFrom}&dateTo=${queryDateTo}`, { credentials: "include" });
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    },
  });

  // Fetch all invoices for this customer (needed for WA resumen flow)
  const { data: customerInvoices = [] } = useQuery<{ id: number; orderId: number; invoiceNumber: string; detailMode?: string | null }[]>({
    queryKey: ["/api/invoices", { customerId }],
    queryFn: async () => {
      const r = await fetch(`/api/invoices?customerId=${customerId}`, { credentials: "include" });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
  });

  // Fetch pending orders once (not gated on modal open, always available)
  const { data: pendingOrders = [] } = useQuery<PendingOrder[]>({
    queryKey: ["/api/ar/pending-orders", customerId],
    queryFn: async () => {
      const res = await fetch(`/api/ar/pending-orders/${customerId}`, { credentials: "include" });
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    },
    staleTime: 60_000,
  });
  // 15/12: notas de débito / crédito de la CC (suman / restan en el saldo; se cobran como un remito)
  const { data: notasCC = [] } = useQuery<NotaCC[]>({
    queryKey: ["/api/ar/notas", customerId],
    queryFn: async () => {
      const res = await fetch(`/api/ar/notas/${customerId}`, { credentials: "include" });
      if (!res.ok) throw new Error(await res.text());
      return res.json();
    },
    staleTime: 60_000,
  });
  const notasConSaldo = useMemo(() => notasCC.filter((n) => Math.abs(n.pendiente) >= 1), [notasCC]);
  const [notaDialog, setNotaDialog] = useState(false);
  const [notaForm, setNotaForm] = useState<{ tipo: "ND" | "NC"; fecha: string; numero: string; concepto: string; total: string }>({ tipo: "ND", fecha: today(), numero: "", concepto: "", total: "" });
  const invalidarNotas = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/ar/notas", customerId] });
    queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
    queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/summary"] });
  };
  const crearNotaMut = useMutation({
    mutationFn: () => apiRequest("POST", "/api/ar/notas", { customerId, ...notaForm, total: parseFloat(notaForm.total) }),
    onSuccess: () => { invalidarNotas(); toast({ title: "Nota cargada" }); setNotaDialog(false); setNotaForm({ tipo: "ND", fecha: today(), numero: "", concepto: "", total: "" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });
  const borrarNotaMut = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/ar/notas/${id}`),
    onSuccess: () => { invalidarNotas(); toast({ title: "Nota eliminada" }); },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const deletePaymentMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/payments/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/pending-orders", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/notas", customerId] });
      toast({ title: "Pago eliminado" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  // 17/12/2026: el cuadro Retenciones lista pagos method=RETENCION → se borra el pago por su id
  // (antes llamaba a /api/withholdings/:id con el id del pago y no borraba nada).
  const deleteWithholdingMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/payments/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/ar/pending-orders", customerId] });
      toast({ title: "Retención eliminada" });
    },
    onError: (e: any) => toast({ title: "Error", description: e.message, variant: "destructive" }),
  });

  const fmtDate = (d: string) => {
    const dt = new Date(d.slice(0, 10) + "T00:00:00");
    return dt.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });
  };

  const handleDownloadPDF = async () => {
    if (!data) return;
    const fmtD = (d: string) =>
      new Date(d.replace(/\s.+$/, "T00:00:00")).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit" });

    // Use string keys to avoid number/string type mismatch from raw SQL results
    const subMap = new Map((data?.subsidiaries ?? []).map((s) => [String(s.customerId), s.customerName]));
    const parentPrefix = (data.customer?.name ?? "").replace(/^colegio\s+/i, "").trim();
    const getSede = (custId: number | string | undefined | null) => {
      if (!data?.isParent || custId == null) return "";
      const cidStr = String(custId);
      if (Number(cidStr) === customerId) return ""; // 15/12: la casa central va sin etiqueta de sede
      const raw = subMap.get(cidStr) ?? "";
      if (parentPrefix && raw.toUpperCase().startsWith(parentPrefix.toUpperCase())) {
        return raw.slice(parentPrefix.length).trim() || raw;
      }
      return raw;
    };

    // Pedidos pendientes de períodos anteriores (de pendingOrders que no están en el período actual)
    const inPeriodIds = new Set((data.orders ?? []).map((o) => o.id));
    const prevPendingRows = pendingOrders
      .filter((o) => !inPeriodIds.has(o.id))
      .map((o) => ({
        fecha: fmtD(o.orderDate),
        remito: formatRemito(o),
        factura: fmtFacturaSeq(o.invoiceNumber),
        monto: Math.round(parseFloat(o.total) - parseFloat(o.paidAmount ?? "0")),
        orderDate: o.orderDate,
        sede: getSede(o.customerId),
      }));

    // Pedidos pendientes del período actual
    const currPendingRows = (data.orders ?? [])
      .filter((o) => !o.isPaid)
      .map((o) => ({
        fecha: fmtD(o.orderDate),
        remito: formatRemito(o),
        factura: fmtFacturaSeq(o.invoiceNumber),
        monto: Math.round(o.total - (o.paidAmount ?? 0)),
        orderDate: o.orderDate,
        sede: getSede(o.customerId),
      }));

    // Combinar y ordenar de más viejo a más nuevo
    // 15/12: notas de débito/crédito con saldo van arriba de todo (NC con monto negativo = a favor)
    const notaRows = notasConSaldo.map((n) => ({
      fecha: fmtFechaCorta2(n.fecha).slice(0, 5),
      remito: n.tipo === "NC" ? "Nota de crédito" : "Nota de débito",
      factura: n.numero,
      monto: Math.round(n.pendiente),
      sede: getSede(n.customerId),
    }));
    const allPendingRows = [
      ...notaRows,
      ...[...prevPendingRows, ...currPendingRows]
        .sort((a, b) => a.orderDate.localeCompare(b.orderDate))
        .map(({ orderDate: _d, ...rest }) => rest), // quitar campo auxiliar
    ];

    // cambio 3: ocultar columna N° FACTURA si ningún remito tiene factura asociada
    const hasInvoices = allPendingRows.some((r) => r.factura && r.factura !== "—");

    const todayLabel = new Date().toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });
    const doc = await generateCCPDF({
      clientLabel: `Cliente: ${data.customer.name}`,
      saldoAnterior: 0,
      orderRows: allPendingRows,
      total: Math.max(0, data.saldo),
      periodLabel: `Saldo al ${todayLabel}`,
      hideFactura: !hasInvoices,
      showSede: data.isParent ?? false,
    });
    doc.save(`CC-${data.customer.name.replace(/\s+/g, "_")}-${todayLabel.replace(/\//g, "-")}.pdf`);
  };

  const handleWaSend = async () => {
    const rawPhone = data?.customer?.phone ?? "";
    const waPhone = fmtWaPhone(rawPhone);
    if (!waPhone) { toast({ title: "Número de teléfono inválido", variant: "destructive" }); return; }
    setWaSending(true);
    try {
      await handleDownloadPDF();
      window.open(`https://wa.me/${waPhone}?text=${encodeURIComponent(waMessage)}`, "_blank");
      setWaDialog(false);
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setWaSending(false);
    }
  };

  // Extract prevPending at component level (needed for selection + checkboxes)
  const prevPendingOrders = useMemo(
    () => pendingOrders.filter((o) => o.orderDate.slice(0, 10) < queryDateFrom),
    [pendingOrders, queryDateFrom],
  );

  const allVisibleOrderIds = useMemo(
    () => [...(data?.orders ?? []).map((o) => o.id), ...prevPendingOrders.map((o) => o.id)],
    [data?.orders, prevPendingOrders],
  );

  const toggleOrder = (id: number) =>
    setSelectedOrderIds((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const selectAll = () => setSelectedOrderIds(new Set(allVisibleOrderIds));
  const deselectAll = () => setSelectedOrderIds(new Set());

  // Orders data for resumen PDF (both sections merged)
  const selectedOrdersData = useMemo(() => {
    const subMap = new Map((data?.subsidiaries ?? []).map((s) => [String(s.customerId), s.customerName]));
    const mainName = data?.customer?.name ?? "";
    // Prefix to strip: parent name without leading "COLEGIO " (e.g. "BARTOLOME MITRE")
    const parentPrefix = mainName.replace(/^colegio\s+/i, "").trim();
    const sedeDisplayName = (raw: string): string => {
      if (!parentPrefix) return raw;
      const prefix = parentPrefix.toUpperCase();
      if (raw.toUpperCase().startsWith(prefix)) {
        const after = raw.slice(parentPrefix.length).trim();
        return after || raw;
      }
      return raw;
    };
    const periodOrders = (data?.orders ?? []).map((o) => ({
      id: o.id, orderDate: o.orderDate, remitoNum: o.remitoNum ?? null,
      folio: o.folio, invoiceNumber: o.invoiceNumber ?? null, total: o.total,
      schoolName: data?.isParent && o.customerId && String(o.customerId) !== String(customerId)
        ? sedeDisplayName(subMap.get(String(o.customerId)) ?? mainName)
        : mainName,
    }));
    const prevOrders = prevPendingOrders.map((o) => ({
      id: o.id, orderDate: o.orderDate, remitoNum: o.remitoNum ?? null,
      folio: o.folio, invoiceNumber: o.invoiceNumber ?? null, total: parseFloat(o.total),
      schoolName: mainName,
    }));
    return [...periodOrders, ...prevOrders]
      .filter((o) => selectedOrderIds.has(o.id))
      .sort((a, b) => a.orderDate.localeCompare(b.orderDate));
  }, [data?.orders, data?.subsidiaries, data?.isParent, data?.customer, customerId, prevPendingOrders, selectedOrderIds]);

  const selectedInvoiceCount = useMemo(
    () => customerInvoices.filter((inv) => selectedOrderIds.has(inv.orderId)).length,
    [customerInvoices, selectedOrderIds],
  );

  // Pedidos seleccionados que todavía no tienen factura (ordenados por fecha, como selectedOrdersData)
  const selectedSinFactura = useMemo(() => selectedOrdersData.filter((o) => !o.invoiceNumber), [selectedOrdersData]);

  const abrirFacturar = () => {
    // Pre-seleccionar el modo con el que se facturó por última vez a este cliente (la lista viene
    // ordenada por fecha desc); si nunca se facturó → agrupado. Mismo criterio que el detalle del pedido.
    const lastMode: "completo" | "agrupado" = customerInvoices[0]?.detailMode === "completo" ? "completo" : "agrupado";
    setFacturarForm({ modo: selectedSinFactura.length > 1 ? "una_por_pedido" : "una_sola", detailMode: lastMode, type: "A", description: "FRUTAS Y VERDURAS", ivaIncluido: false });
    setFacturarProgreso(null);
    setFacturarDialog(true);
  };

  const errorTexto = (e: unknown): string => {
    const raw = e instanceof Error ? e.message : String(e);
    // apiRequest arma "400: {\"error\":\"...\"}" → mostrar solo el mensaje
    const m = raw.match(/^\d{3}:\s*([\s\S]*)$/);
    const body = m ? m[1] : raw;
    try { const j = JSON.parse(body); if (j?.error) return String(j.error); } catch { /* texto plano */ }
    return body;
  };

  const invalidarTrasFacturar = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/ar/cc/customer", customerId] });
    queryClient.invalidateQueries({ queryKey: ["/api/ar/pending-orders", customerId] });
    queryClient.invalidateQueries({ queryKey: ["/api/invoices"] });
    queryClient.invalidateQueries({ queryKey: ["/api/orders"] });
  };

  const handleFacturar = async () => {
    const pedidos = selectedSinFactura;
    if (pedidos.length === 0) return;
    const condicionIva = facturarForm.type === "A" ? 1 : facturarForm.type === "C" ? 6 : 5;
    // Si el cliente lleva IVA sumado, "ya incluye IVA" no aplica (el servidor también lo rechaza).
    const ivaIncluido = data?.customer?.hasIva ? false : facturarForm.ivaIncluido;
    const base = { invoiceType: facturarForm.type, condicionIva, ivaIncluido, detailMode: facturarForm.detailMode, description: facturarForm.description };
    let emitidas = 0;
    try {
      if (facturarForm.modo === "una_sola") {
        setFacturarProgreso(`Emitiendo 1 factura por ${pedidos.length} pedidos…`);
        const r = await apiRequest("POST", "/api/invoices/create", { ...base, orderIds: pedidos.map((o) => o.id) });
        const inv = await r.json();
        emitidas = 1;
        toast({ title: "Factura emitida", description: `${inv.invoiceNumber ?? ""} · ${pedidos.length} pedidos` });
      } else {
        // Secuencial a propósito: ARCA numera correlativo y una emisión a la vez evita colisiones.
        for (let i = 0; i < pedidos.length; i++) {
          setFacturarProgreso(`Emitiendo factura ${i + 1} de ${pedidos.length} (${formatRemito(pedidos[i])})…`);
          await apiRequest("POST", "/api/invoices/create", { ...base, orderId: pedidos[i].id });
          emitidas++;
        }
        toast({ title: `${emitidas} factura${emitidas !== 1 ? "s" : ""} emitida${emitidas !== 1 ? "s" : ""}` });
      }
      setFacturarDialog(false);
      deselectAll();
    } catch (e) {
      // Se corta en el primer error para que Joaquín vea qué pasó; lo ya emitido queda emitido.
      toast({
        title: emitidas > 0 ? `Se emitieron ${emitidas} y falló la siguiente` : "No se pudo emitir",
        description: errorTexto(e),
        variant: "destructive",
      });
    } finally {
      setFacturarProgreso(null);
      invalidarTrasFacturar();
    }
  };

  const handleDownloadResumen = async () => {
    if (!data || selectedOrdersData.length === 0) return;
    await generateResumenCCPDF({ customerName: data.customer.name, isParent: data.isParent ?? false, orders: selectedOrdersData });
  };

  const handleExportBlackPot = async () => {
    if (selectedOrderIds.size === 0) return;
    try {
      const res = await fetch("/api/orders/export-blackpot-excel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ orderIds: Array.from(selectedOrderIds) }),
      });
      if (!res.ok) throw new Error(await res.text());
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `BLACK_POT_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e: any) {
      toast({ title: "Error exportando Excel", description: e.message, variant: "destructive" });
    }
  };

  // Descargar las facturas (PDF) de los pedidos seleccionados que tengan factura emitida
  const handleDownloadFacturas = async () => {
    const invs = customerInvoices.filter((i) => selectedOrderIds.has(i.orderId));
    if (invs.length === 0) {
      toast({ title: "Sin facturas", description: "Los pedidos seleccionados no tienen factura emitida." });
      return;
    }
    let ok = 0;
    for (const inv of invs) {
      try {
        const res = await fetch(`/api/invoices/${inv.id}`, { credentials: "include" });
        if (res.ok) { const det = await res.json(); await generateInvoicePDF(det, det?.invoice?.detailMode === "completo" ? "completo" : "agrupado"); ok++; }
      } catch { /* sigue con las demás */ }
    }
    const sinFactura = selectedOrderIds.size - invs.length;
    toast({
      title: `${ok} factura${ok !== 1 ? "s" : ""} descargada${ok !== 1 ? "s" : ""}`,
      description: sinFactura > 0 ? `${sinFactura} pedido(s) seleccionado(s) sin factura.` : undefined,
    });
  };

  // Descargar los remitos (PDF) de los pedidos seleccionados
  const handleDownloadRemitos = async () => {
    const ids = Array.from(selectedOrderIds);
    if (ids.length === 0) return;
    type RemitoItem = { product: { name: string; sku: string } | null; productId?: number | null; quantity: string; unit: string; pricePerUnit: string; subtotal: string; bolsaType?: string | null; isBonification?: boolean | null; aliasNombre?: string | null };
    let ok = 0;
    for (const oid of ids) {
      try {
        const r = await fetch(`/api/orders/${oid}`, { credentials: "include" });
        if (!r.ok) continue;
        const order: any = await r.json();

        let remitoItems: RemitoItem[] | null = null;
        if (order.remitoId) {
          const rr = await fetch(`/api/remitos/${order.remitoId}`, { credentials: "include" });
          if (rr.ok) { const remito = await rr.json(); remitoItems = remito.order.items; }
        }
        if (!remitoItems) {
          remitoItems = (order.items ?? []).map((item: any) => ({
            product: item.product ? { name: item.product.name, sku: item.product.sku ?? "" } : null,
            productId: item.productId ?? null,
            quantity: String(item.quantity), unit: String(item.unit),
            pricePerUnit: String(item.pricePerUnit ?? "0"), subtotal: String(item.subtotal),
            bolsaType: item.bolsaType ?? null, isBonification: item.isBonification ?? false,
            aliasNombre: item.aliasNombre ?? null,
          }));
        }
        const remitoFolio = order.remitoNum != null
          ? String(order.remitoNum)
          : (order.notes?.match(/Remito\s+(\S+)/i)?.[1] ?? order.folio);

        const remito = {
          folio: remitoFolio,
          issuedAt: order.orderDate,
          order: {
            folio: order.folio, orderDate: order.orderDate, notes: order.notes, source: (order as any).source ?? null,
            customer: {
              name: order.customer.name, hasIva: hasIvaOn(order.customer, order.orderDate, (order as any).ivaOverride ?? null),
              rfc: order.customer.rfc ?? null, address: order.customer.address ?? null,
              city: order.customer.city ?? null, phone: order.customer.phone ?? null,
            },
            items: remitoItems as RemitoItem[],
            total: String(order.total),
          },
        };

        // Mismo merge que el remito individual para clientes con Bolsa FV
        if (order.customer.bolsaFv) {
          const merged = new Map<string, RemitoItem>();
          for (const item of remito.order.items) {
            // Clave alias-aware: alias distinto (o producto distinto) ⇒ no fusiona
            const dispName = ((item as any).aliasNombre ?? "").trim() || item.product?.name || "";
            const key = dispName ? `${dispName}||${(item as any).productId ?? item.product?.name ?? "x"}` : String(Math.random());
            if (merged.has(key)) {
              const ex = merged.get(key)!;
              merged.set(key, { ...ex, quantity: String(parseFloat(ex.quantity) + parseFloat(item.quantity)), subtotal: String(parseFloat(ex.subtotal) + parseFloat(item.subtotal)) });
            } else merged.set(key, { ...item });
          }
          remito.order.items = Array.from(merged.values());
          remito.order.total = String(remito.order.items.reduce((s, i) => s + parseFloat(i.subtotal), 0));
        }

        await generateRemitoPDF(remito, { hidePrecios: false });
        ok++;
      } catch { /* sigue con los demás */ }
    }
    toast({
      title: ok > 0 ? `${ok} remito${ok !== 1 ? "s" : ""} descargado${ok !== 1 ? "s" : ""}` : "No se pudieron generar remitos",
      ...(ok === 0 ? { variant: "destructive" as const } : {}),
    });
  };

  const handleWaSendResumen = async () => {
    const rawPhone = data?.customer?.phone ?? "";
    const waPhone = fmtWaPhone(rawPhone);
    if (!waPhone) { toast({ title: "Número de teléfono inválido", variant: "destructive" }); return; }
    setWaSending(true);
    try {
      await handleDownloadResumen();
      // Download each invoice PDF for selected orders that have an invoice
      for (const inv of customerInvoices.filter((i) => selectedOrderIds.has(i.orderId))) {
        try {
          const res = await fetch(`/api/invoices/${inv.id}`, { credentials: "include" });
          if (res.ok) { const det = await res.json(); await generateInvoicePDF(det, det?.invoice?.detailMode === "completo" ? "completo" : "agrupado"); }
        } catch { /* skip if invoice fetch fails */ }
      }
      const msg = `Hola ${data?.customer?.name ?? ""}, te adjunto el resumen de cuenta y las facturas correspondientes.`;
      window.open(`https://wa.me/${waPhone}?text=${encodeURIComponent(msg)}`, "_blank");
      setWaDialog(false);
    } catch (e: any) {
      toast({ title: "Error", description: e.message, variant: "destructive" });
    } finally {
      setWaSending(false);
    }
  };

  const backUrl = `/cuentas-corrientes?month=${month}&year=${year}`;
  const title = data?.customer?.name ? `CC — ${data.customer.name}` : "Cuenta Corriente";

  // ── Child redirect view ──────────────────────────────────────────────────────
  if (!isLoading && data?.isChild) {
    return (
      <Layout title="Cuenta Corriente — Sede">
        <div className="p-5 max-w-2xl mx-auto space-y-4">
          <div className="flex items-center gap-3">
            <Button variant="ghost" size="icon" onClick={() => setLocation(backUrl)}>
              <ArrowLeft className="h-4 w-4" />
            </Button>
          </div>
          <Card>
            <CardContent className="flex flex-col items-center gap-4 py-10">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted">
                <Building2 className="h-6 w-6 text-muted-foreground" />
              </div>
              <div className="text-center space-y-1">
                <p className="text-sm font-semibold text-foreground">Esta es una sede</p>
                <p className="text-sm text-muted-foreground">
                  Su cuenta corriente está unificada bajo <span className="font-medium text-foreground">{data.parentName}</span>
                </p>
              </div>
              <Button onClick={() => setLocation(`/cuentas-corrientes/${data.parentId}?dateFrom=${queryDateFrom}&dateTo=${queryDateTo}&month=${month}&year=${year}`)}>
                Ver CC del grupo — {data.parentName}
              </Button>
            </CardContent>
          </Card>
        </div>
      </Layout>
    );
  }

  // Pending (unpaid) orders sum — for footer
  const pendingOrdersTotal = (data?.orders ?? [])
    .filter((o) => !o.isPaid)
    .reduce((s, o) => s + o.total, 0);

  const SaldoVal = ({ v }: { v: number }) => {
    if (v > 0) return <span className="font-bold text-destructive">${fmtInt(v)}</span>;
    if (v < 0) return <span className="font-bold text-green-600">${fmtInt(v)}</span>;
    return <span className="text-muted-foreground">$0</span>;
  };

  return (
    <Layout title={title}>
      <div className="p-5 max-w-4xl mx-auto space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="ghost" size="icon" onClick={() => setLocation(backUrl)}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="flex-1">
            {isLoading ? (
              <Skeleton className="h-6 w-48" />
            ) : (
              <>
                <h2 className="text-xl font-bold text-foreground flex items-center gap-2">
                  {data?.customer.name}
                  {data?.customer.ccType === "por_remito" ? (
                    <Badge variant="outline" className="text-[10px] text-blue-600 border-blue-200">Por remito</Badge>
                  ) : (
                    <Badge variant="outline" className="text-[10px] text-muted-foreground">Por saldo</Badge>
                  )}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {periodLabel} {data?.customer.city ? `· ${data.customer.city}` : ""} {data?.customer.hasIva && "· Con IVA"}
                </p>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Filter type toggle */}
            <div className="flex rounded-md border border-border overflow-hidden text-xs">
              {(["mes", "semana", "dia"] as FilterType[]).map((t) => (
                <button
                  key={t}
                  onClick={() => setFilterType(t)}
                  className={`px-2.5 py-1.5 capitalize transition-colors ${filterType === t ? "bg-primary text-primary-foreground" : "hover:bg-muted/50 text-muted-foreground"}`}
                >
                  {t === "mes" ? "Mes" : t === "semana" ? "Semana" : "Día"}
                </button>
              ))}
            </div>
            {filterType === "mes" && (
              <>
                <Select value={String(month)} onValueChange={(v) => setMonth(Number(v))}>
                  <SelectTrigger className="h-8 w-32 text-sm" data-testid="select-detail-month">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MONTHS.map((m, i) => (
                      <SelectItem key={i + 1} value={String(i + 1)}>{m}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={String(year)} onValueChange={(v) => setYear(Number(v))}>
                  <SelectTrigger className="h-8 w-20 text-sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {years.map((y) => <SelectItem key={y} value={String(y)}>{y}</SelectItem>)}
                  </SelectContent>
                </Select>
              </>
            )}
            {filterType === "dia" && (
              <input
                type="date"
                value={selectedDate}
                onChange={(e) => setSelectedDate(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                data-testid="input-filter-date"
              />
            )}
            {filterType === "semana" && (
              <input
                type="week"
                value={selectedWeek}
                onChange={(e) => setSelectedWeek(e.target.value)}
                className="h-8 rounded-md border border-input bg-background px-2 text-sm"
                data-testid="input-filter-week"
              />
            )}
          </div>

          <Button size="sm" variant="outline" onClick={() => setShowPaymentModal(true)} data-testid="button-add-payment">
            <Plus className="mr-1 h-3.5 w-3.5" /> Pago
          </Button>
          <Button size="sm" variant="outline" onClick={() => setShowWithholdingModal(true)} data-testid="button-add-withholding">
            <Plus className="mr-1 h-3.5 w-3.5" /> Retención
          </Button>
          <Button size="sm" variant="outline" onClick={handleDownloadPDF} disabled={isLoading || !data} data-testid="button-download-pdf">
            <Download className="mr-1 h-3.5 w-3.5" /> Descargar CC
          </Button>
          {selectedOrderIds.size > 0 && (
            <Button size="sm" variant="outline" onClick={handleDownloadResumen} data-testid="button-download-resumen">
              <FileText className="mr-1 h-3.5 w-3.5" /> Bajar Resumen ({selectedOrderIds.size})
            </Button>
          )}
          {selectedOrderIds.size > 0 && (
            <Button size="sm" variant="outline" onClick={handleDownloadFacturas} data-testid="button-download-facturas">
              <FileText className="mr-1 h-3.5 w-3.5" /> Descargar Facturas ({selectedInvoiceCount})
            </Button>
          )}
          {selectedSinFactura.length > 0 && (
            <Button size="sm" variant="outline" className="border-blue-400 text-blue-700 hover:bg-blue-50 dark:hover:bg-blue-950" onClick={abrirFacturar} data-testid="button-facturar-seleccionados">
              <Receipt className="mr-1 h-3.5 w-3.5" /> Facturar ({selectedSinFactura.length})
            </Button>
          )}
          {selectedOrderIds.size > 0 && (
            <Button size="sm" variant="outline" onClick={handleDownloadRemitos} data-testid="button-download-remitos">
              <Download className="mr-1 h-3.5 w-3.5" /> Descargar Remitos ({selectedOrderIds.size})
            </Button>
          )}
          {selectedOrderIds.size > 0 && data?.customer?.blackPot && (
            <Button size="sm" variant="outline" className="border-orange-400 text-orange-600 hover:bg-orange-50" onClick={handleExportBlackPot}>
              <Download className="mr-1 h-3.5 w-3.5" /> Excel Black Pot ({selectedOrderIds.size})
            </Button>
          )}
          <Button
            size="sm" variant="outline"
            className="border-green-500 text-green-600 hover:bg-green-50 dark:hover:bg-green-950"
            disabled={isLoading || !data}
            onClick={() => {
              setWaOption("cc");
              setWaMessage(`Hola, te adjunto el estado de cuenta corriente. Gracias!`);
              setWaDialog(true);
            }}
          >
            <WhatsAppIcon className="mr-1 h-3.5 w-3.5" /> WhatsApp
          </Button>
        </div>

        {/* Balance summary cards */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          {[
            { label: "Saldo Anterior", value: data?.saldoMesAnterior ?? 0, key: "saldo-anterior" },
            { label: "Facturación", value: data?.facturacion ?? 0, key: "facturacion" },
            { label: "Cobranza", value: data?.cobranza ?? 0, key: "cobranza", green: true },
            { label: "Retenciones", value: data?.retenciones ?? 0, key: "retenciones", blue: true },
            { label: "Saldo Actual", value: data?.saldo ?? 0, key: "saldo", big: true },
          ].map((item) => (
            <Card key={item.key} className={item.big ? "sm:col-span-1 border-2 border-primary/30" : ""}>
              <CardContent className="p-3">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wide">{item.label}</p>
                {isLoading ? (
                  <Skeleton className="h-5 w-20 mt-1" />
                ) : (
                  <p
                    className={`text-base font-bold mt-0.5 ${
                      item.big
                        ? item.value > 0 ? "text-destructive" : item.value < 0 ? "text-green-600" : "text-foreground"
                        : item.green ? "text-green-600"
                        : item.blue ? "text-blue-600"
                        : "text-foreground"
                    }`}
                    data-testid={`value-${item.key}`}
                  >
                    ${fmtInt(item.value ?? 0)}
                  </p>
                )}
              </CardContent>
            </Card>
          ))}
        </div>

        {/* Orders in period */}
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2 flex-wrap">
              <FileText className="h-4 w-4" />
              Pedidos del Período ({data?.orders.length ?? 0})
              {!isLoading && (data?.orders ?? []).some((o) => o.isPaid) && (
                <Badge className="text-[9px] bg-green-100 text-green-700 border-green-200 ml-1">
                  {(data?.orders ?? []).filter((o) => o.isPaid).length} pagado{(data?.orders ?? []).filter((o) => o.isPaid).length > 1 ? "s" : ""}
                </Badge>
              )}
              {!isLoading && (data?.orders.length ?? 0) > 0 && (
                <div className="ml-auto flex items-center gap-1">
                  <button className="text-[10px] text-primary hover:underline" onClick={selectAll}>Sel. todos</button>
                  <span className="text-muted-foreground text-[10px]">·</span>
                  <button className="text-[10px] text-muted-foreground hover:underline" onClick={deselectAll}>Ninguno</button>
                </div>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {isLoading ? (
              <div className="p-4 space-y-2">
                {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-8 w-full" />)}
              </div>
            ) : (data?.orders.length ?? 0) === 0 ? (
              <p className="text-sm text-muted-foreground p-4 text-center">Sin pedidos en este período</p>
            ) : (
              <>
                <div className="overflow-x-auto"><table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/30">
                      <th className="w-8 py-2 px-2"></th>
                      <th className="text-left py-2 px-3 font-semibold text-muted-foreground">Folio</th>
                      <th className="text-left py-2 px-3 font-semibold text-muted-foreground">Fecha</th>
                      {data?.isParent && <th className="text-left py-2 px-3 font-semibold text-muted-foreground">Sede</th>}
                      <th className="text-left py-2 px-3 font-semibold text-muted-foreground">Nro. Factura</th>
                      <th className="text-right py-2 px-3 font-semibold text-muted-foreground">Total</th>
                      <th className="text-left py-2 px-3 font-semibold text-muted-foreground">Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data?.orders.map((o) => (
                      <tr
                        key={o.id}
                        className={`border-b border-border last:border-0 transition-colors ${
                          selectedOrderIds.has(o.id) ? "bg-primary/5" : o.isPaid ? "bg-green-50/50 dark:bg-green-950/20" : "hover:bg-muted/20"
                        }`}
                        data-testid={`row-order-${o.id}`}
                      >
                        <td className="py-2 px-2 text-center">
                          <Checkbox checked={selectedOrderIds.has(o.id)} onCheckedChange={() => toggleOrder(o.id)} onClick={(e) => e.stopPropagation()} className="h-3.5 w-3.5" />
                        </td>
                        <td
                          className="py-2 px-3 font-mono font-medium text-primary cursor-pointer hover:underline"
                          onClick={() => setLocation(`/orders/${o.id}`)}
                        >
                          {formatRemito(o)}
                        </td>
                        <td className="py-2 px-3 text-muted-foreground">{fmtDate(o.orderDate)}</td>
                        {data?.isParent && (
                          <td className="py-2 px-3">
                            {o.customerId !== customerId
                              ? <Badge variant="outline" className="text-[9px] py-0">{(data.subsidiaries ?? []).find((s) => s.customerId === o.customerId)?.customerName ?? "—"}</Badge>
                              : null
                            }
                          </td>
                        )}
                        <td className="py-2 px-3" onClick={(e) => e.stopPropagation()}>
                          <InvoiceCell order={o} customerId={customerId} />
                        </td>
                        <td className={`py-2 px-3 text-right font-semibold ${o.isPaid ? "text-muted-foreground line-through" : "text-foreground"}`}>
                          ${fmtInt(o.total)}
                        </td>
                        <td className="py-2 px-3">
                          {o.isPaid ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-medium text-green-700 bg-green-100 dark:bg-green-900/30 dark:text-green-400 px-1.5 py-0.5 rounded-full">
                              <CheckCircle2 className="h-2.5 w-2.5" />
                              Pagado
                            </span>
                          ) : (
                            <span className="text-[10px] text-muted-foreground">Pendiente</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
                {/* Footer: pending total */}
                {pendingOrdersTotal > 0 && (
                  <div className="flex items-center justify-between px-3 py-2 border-t border-border bg-muted/20 text-xs">
                    <span className="text-muted-foreground font-medium">
                      {(data?.orders ?? []).filter((o) => !o.isPaid).length} pendiente{(data?.orders ?? []).filter((o) => !o.isPaid).length > 1 ? "s" : ""}
                    </span>
                    <span className="font-bold text-destructive">${fmtInt(pendingOrdersTotal)}</span>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* 15/12: notas de débito / crédito con saldo (arriba de todo, como pidió Joaquín) */}
        <Card className="border-slate-300 dark:border-slate-700">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold flex items-center gap-2 flex-wrap">
              <Receipt className="h-4 w-4" />
              Notas de débito / crédito{notasConSaldo.length > 0 ? ` (${notasConSaldo.length})` : ""}
              <Button size="sm" variant="ghost" className="h-6 text-xs ml-auto" onClick={() => setNotaDialog(true)} data-testid="button-add-nota">
                <Plus className="h-3 w-3 mr-1" /> Nueva
              </Button>
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            {notasConSaldo.length === 0 ? (
              <p className="text-xs text-muted-foreground p-3 text-center">Sin notas con saldo</p>
            ) : (
              <div className="overflow-x-auto"><table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Comprobante</th>
                    <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Fecha</th>
                    <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Concepto</th>
                    <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Importe</th>
                    <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Cobrado</th>
                    <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Saldo</th>
                    <th className="w-8"></th>
                  </tr>
                </thead>
                <tbody>
                  {notasConSaldo.map((n) => {
                    const esNC = n.tipo === "NC";
                    return (
                      <tr key={n.id} className="border-b border-border/50">
                        <td className={`py-1.5 px-3 font-mono font-medium ${esNC ? "text-green-700 dark:text-green-400" : "text-amber-700 dark:text-amber-400"}`}>{esNC ? "NC" : "ND"} {n.numero}</td>
                        <td className="py-1.5 px-3">{fmtFechaCorta2(n.fecha)}{sumaEnMes(n) && <div className="text-[10px] text-muted-foreground">{sumaEnMes(n)}</div>}</td>
                        <td className="py-1.5 px-3 text-muted-foreground">{n.concepto ?? "—"}</td>
                        <td className="py-1.5 px-3 text-right">{esNC ? "−" : ""}${fmtInt(n.total)}</td>
                        <td className="py-1.5 px-3 text-right text-muted-foreground">{Math.abs(n.aplicado) >= 1 ? `$${fmtInt(Math.abs(n.aplicado))}` : "—"}</td>
                        <td className={`py-1.5 px-3 text-right font-semibold ${esNC ? "text-green-700 dark:text-green-400" : "text-destructive"}`}>{esNC ? "a favor −" : ""}${fmtInt(Math.abs(n.pendiente))}</td>
                        <td className="py-1.5 px-1">
                          {Math.abs(n.aplicado) < 1 && (
                            <Button size="icon" variant="ghost" className="h-6 w-6" title="Eliminar nota" onClick={() => { if (window.confirm(`¿Eliminar ${esNC ? "la nota de crédito" : "la nota de débito"} ${n.numero}?`)) borrarNotaMut.mutate(n.id); }}>
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
            )}
          </CardContent>
        </Card>

        {/* Pending orders from previous periods */}
        {prevPendingOrders.length > 0 && (() => {
          const prevTotal = prevPendingOrders.reduce((s, o) => s + parseFloat(o.total) - parseFloat(o.paidAmount ?? "0"), 0);
          const fmtD = (d: string) => new Date(d.replace(/\s.+$/, "T00:00:00")).toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "2-digit" });
          return (
            <Card className="border-amber-200 dark:border-amber-800">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold flex items-center gap-2 flex-wrap text-amber-700 dark:text-amber-400">
                  <Clock className="h-4 w-4" />
                  Pendientes de períodos anteriores ({prevPendingOrders.length})
                  <div className="ml-auto flex items-center gap-1">
                    <button className="text-[10px] text-primary hover:underline" onClick={selectAll}>Sel. todos</button>
                    <span className="text-muted-foreground text-[10px]">·</span>
                    <button className="text-[10px] text-muted-foreground hover:underline" onClick={deselectAll}>Ninguno</button>
                  </div>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0">
                <div className="overflow-x-auto"><table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/30">
                      <th className="w-8 py-1.5 px-2"></th>
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Folio</th>
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Fecha</th>
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Nro. Factura</th>
                      <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Total</th>
                      <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Pendiente</th>
                    </tr>
                  </thead>
                  <tbody>
                    {prevPendingOrders.map((o) => {
                      const remaining = parseFloat(o.total) - parseFloat(o.paidAmount ?? "0");
                      return (
                        <tr
                          key={o.id}
                          className={`border-b border-border last:border-0 cursor-pointer transition-colors ${selectedOrderIds.has(o.id) ? "bg-primary/5" : "hover:bg-muted/20"}`}
                        >
                          <td className="py-1.5 px-2 text-center">
                            <Checkbox checked={selectedOrderIds.has(o.id)} onCheckedChange={() => toggleOrder(o.id)} onClick={(e) => e.stopPropagation()} className="h-3.5 w-3.5" />
                          </td>
                          <td className="py-1.5 px-3 font-mono font-medium text-primary" onClick={() => setLocation(`/orders/${o.id}`)}>{formatRemito(o)}</td>
                          <td className="py-1.5 px-3 text-muted-foreground" onClick={() => setLocation(`/orders/${o.id}`)}>{fmtD(o.orderDate)}</td>
                          <td className="py-1.5 px-3 text-muted-foreground" onClick={() => setLocation(`/orders/${o.id}`)}>{fmtFacturaSeq(o.invoiceNumber)}</td>
                          <td className="py-1.5 px-3 text-right" onClick={() => setLocation(`/orders/${o.id}`)}>${fmtInt(parseFloat(o.total))}</td>
                          <td className="py-1.5 px-3 text-right font-semibold text-destructive" onClick={() => setLocation(`/orders/${o.id}`)}>${fmtInt(remaining)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table></div>
                <div className="flex items-center justify-between px-3 py-2 border-t border-border bg-amber-50/50 dark:bg-amber-950/20 text-xs">
                  <span className="text-muted-foreground font-medium">{prevPendingOrders.length} pedido{prevPendingOrders.length > 1 ? "s" : ""} de períodos anteriores</span>
                  <span className="font-bold text-destructive">${fmtInt(prevTotal)}</span>
                </div>
              </CardContent>
            </Card>
          );
        })()}

        <div className="flex flex-col gap-4">
          {/* Payments */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold flex items-center justify-between">
                <span>Cobros ({data?.payments.length ?? 0})</span>
                <Button size="sm" variant="ghost" className="h-6 text-xs" onClick={() => setShowPaymentModal(true)} data-testid="button-add-payment-2">
                  <Plus className="h-3 w-3 mr-1" /> Agregar
                </Button>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {(data?.payments.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground p-3 text-center">Sin cobros en el período</p>
              ) : (
                <div className="overflow-x-auto"><table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/20">
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Fecha</th>
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Método / Pedidos</th>
                      <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Monto</th>
                      <th className="w-7"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {data?.payments.map((p) => {
                      const pr = p as PaymentRow;
                      const expanded = expandedPaymentId === p.id;
                      const toggle = () => setExpandedPaymentId(expanded ? null : p.id);
                      return (
                      <Fragment key={p.id}>
                      <tr className="border-b border-border last:border-0 cursor-pointer hover:bg-muted/30" data-testid={`row-payment-${p.id}`} onClick={toggle}>
                        <td className="py-1.5 px-3 text-muted-foreground">
                          <div className="flex items-center gap-1">
                            {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                            {p.date}
                          </div>
                        </td>
                        <td className="py-1.5 px-3">
                          <div className="flex items-center gap-1 flex-wrap">
                            <Badge variant="outline" className="text-[9px] py-0">{p.method}</Badge>
                            {pr.orderFolio && (
                              <Badge className="text-[9px] py-0 bg-primary/10 text-primary border-primary/20 font-mono border">
                                {pr.orderFolio}
                              </Badge>
                            )}
                          </div>
                          {/* Desglose de líneas para pagos compuestos (MIXTO) */}
                          {(pr.lines?.length ?? 0) > 1 && (
                            <p className="text-[10px] text-muted-foreground mt-0.5">
                              {pr.lines!
                                .map((l) => `${l.method.charAt(0) + l.method.slice(1).toLowerCase().replace(/_/g, " ")} $${fmtInt(l.amount)}`)
                                .join(" · ")}
                            </p>
                          )}
                        </td>
                        <td className="py-1.5 px-3 text-right font-semibold text-green-600">${fmtInt(parseFloat(p.amount as string))}</td>
                        <td className="py-1.5 px-3">
                          <div className="flex items-center gap-0.5">
                            <button
                              onClick={(e) => { e.stopPropagation(); setEditingPayment(pr); }}
                              className="p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                              data-testid={`button-edit-payment-${p.id}`}
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            <button
                              onClick={(e) => { e.stopPropagation(); deletePaymentMutation.mutate(p.id); }}
                              disabled={deletePaymentMutation.isPending}
                              className="p-0.5 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                              data-testid={`button-delete-payment-${p.id}`}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </td>
                      </tr>
                      {expanded && (
                        <tr className="border-b border-border bg-muted/20" data-testid={`row-payment-detail-${p.id}`}>
                          <td colSpan={4} className="px-3 py-2.5">
                            <div className="flex flex-col gap-2 text-[11px]">
                              {/* Facturas / remitos pagados */}
                              <div>
                                <p className="font-semibold text-muted-foreground uppercase tracking-wide text-[9px] mb-1">Facturas pagadas</p>
                                {(pr.appliedOrders?.length ?? 0) === 0 ? (
                                  <p className="text-muted-foreground">Sin facturas vinculadas (pago no imputado a remitos).</p>
                                ) : (
                                  <div className="flex flex-col gap-0.5">
                                    {pr.appliedOrders!.map((o, i) => (
                                      <div key={i} className="flex items-center justify-between gap-2">
                                        <span className="font-mono">
                                          {o.remitoNum != null ? `Remito N° ${o.remitoNum}` : o.folio}
                                          {o.invoiceNumber ? <span className="text-muted-foreground"> · Fac. {o.invoiceNumber}</span> : null}
                                        </span>
                                        {o.amountApplied != null && <span className="font-semibold text-green-600">${fmtInt(o.amountApplied)}</span>}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                              {/* Cheques */}
                              {(pr.chequeDetails?.length ?? 0) > 0 && (
                                <div>
                                  <p className="font-semibold text-muted-foreground uppercase tracking-wide text-[9px] mb-1">Cheque{pr.chequeDetails!.length > 1 ? "s" : ""}</p>
                                  <div className="flex flex-col gap-0.5">
                                    {pr.chequeDetails!.map((ch, i) => (
                                      <div key={i} className="flex items-center gap-2">
                                        <span className="font-mono">N° {ch.numero ?? "—"}</span>
                                        {ch.monto != null && <span className="font-semibold text-green-600">${fmtInt(ch.monto)}</span>}
                                        {ch.fechaCobro && <span className="text-muted-foreground">· cobro {ch.fechaCobro}</span>}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}
                              {/* Datos del pago */}
                              <div className="flex flex-wrap gap-x-4 gap-y-0.5 text-muted-foreground pt-0.5 border-t border-border/60">
                                <span>Fecha: <b className="text-foreground">{p.date}</b></span>
                                <span>Método: <b className="text-foreground">{p.method}</b></span>
                                <span>Total: <b className="text-green-600">${fmtInt(parseFloat(p.amount as string))}</b></span>
                                {p.notes && <span>Nota: <b className="text-foreground">{p.notes}</b></span>}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                      );
                    })}
                  </tbody>
                </table></div>
              )}
            </CardContent>
          </Card>

          {/* Withholdings */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold flex items-center justify-between">
                <span>Retenciones ({data?.withholdings.length ?? 0})</span>
                <Button size="sm" variant="ghost" className="h-6 text-xs" onClick={() => setShowWithholdingModal(true)} data-testid="button-add-withholding-2">
                  <Plus className="h-3 w-3 mr-1" /> Agregar
                </Button>
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              {(data?.withholdings.length ?? 0) === 0 ? (
                <p className="text-xs text-muted-foreground p-3 text-center">Sin retenciones en el período</p>
              ) : (
                <div className="overflow-x-auto"><table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/20">
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Fecha</th>
                      <th className="text-left py-1.5 px-3 font-semibold text-muted-foreground">Tipo</th>
                      <th className="text-right py-1.5 px-3 font-semibold text-muted-foreground">Monto</th>
                      <th className="w-7"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {data?.withholdings.map((w) => (
                      <tr key={w.id} className="border-b border-border last:border-0" data-testid={`row-withholding-${w.id}`}>
                        <td className="py-1.5 px-3 text-muted-foreground">{w.date}</td>
                        <td className="py-1.5 px-3">
                          <Badge variant="outline" className="text-[9px] py-0 text-blue-600 border-blue-200">{(w as any).notes || (w as any).type || "RET."}</Badge>
                        </td>
                        <td className="py-1.5 px-3 text-right font-semibold text-blue-600">${fmtInt(parseFloat(w.amount as string))}</td>
                        <td className="py-1.5 px-3">
                          <button
                            onClick={() => { if (window.confirm(`¿Eliminar la retención ${(w as any).notes || (w as any).type || ""} de $${fmtInt(parseFloat(w.amount as string))} del ${w.date}? Vuelve a sumar en el saldo del cliente.`)) deleteWithholdingMutation.mutate(w.id); }}
                            disabled={deleteWithholdingMutation.isPending}
                            className="p-0.5 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                            data-testid={`button-delete-withholding-${w.id}`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table></div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Subsidiaries breakdown */}
        {data?.isParent && (data?.subsidiaries ?? []).length > 0 && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-semibold flex items-center gap-2">
                <Building2 className="h-4 w-4" />
                Desglose por Sede
              </CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <div className="overflow-x-auto"><table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/30">
                    <th className="text-left py-2 px-3 font-semibold text-muted-foreground">Sede</th>
                    <th className="text-right py-2 px-3 font-semibold text-muted-foreground">Facturación</th>
                    <th className="text-right py-2 px-3 font-semibold text-muted-foreground">Cobranza</th>
                    <th className="text-right py-2 px-3 font-semibold text-muted-foreground">Saldo</th>
                  </tr>
                </thead>
                <tbody>
                  {data.subsidiaries!.map((s) => (
                    <tr key={s.customerId} className="border-b border-border last:border-0 hover:bg-muted/20 cursor-pointer" onClick={() => setSelectedSubsidiary(s as any)}>
                      <td className="py-2 px-3 font-medium text-primary">
                        {s.customerName}
                      </td>
                      <td className="py-2 px-3 text-right">${fmtInt(s.facturacion)}</td>
                      <td className="py-2 px-3 text-right text-green-600">${fmtInt(s.cobranza)}</td>
                      <td className={`py-2 px-3 text-right font-semibold ${s.saldo > 0 ? "text-destructive" : s.saldo < 0 ? "text-green-600" : "text-muted-foreground"}`}>
                        ${fmtInt(Math.abs(s.saldo))} {s.saldo > 0 ? "a cobrar" : s.saldo < 0 ? "a favor" : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </CardContent>
          </Card>
        )}
      </div>

      <SubsidiaryDetailModal
        open={selectedSubsidiary !== null}
        onClose={() => setSelectedSubsidiary(null)}
        subsidiary={selectedSubsidiary as any}
        orders={data?.orders ?? []}
        periodLabel={periodLabel}
        parentName={data?.customer?.name ?? ""}
      />

      <PaymentModal
        customerId={customerId}
        open={showPaymentModal}
        onClose={() => setShowPaymentModal(false)}
        pendingOrders={pendingOrders}
        notas={notasCC}
      />
      <Dialog open={notaDialog} onOpenChange={(o) => !o && setNotaDialog(false)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Nueva nota de débito / crédito</DialogTitle>
            <DialogDescription>Comprobante emitido fuera del sistema. La nota de débito suma en la cuenta corriente; la de crédito queda a favor del cliente.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label className="text-xs">Tipo</Label>
                <Select value={notaForm.tipo} onValueChange={(v) => setNotaForm((f) => ({ ...f, tipo: v === "NC" ? "NC" : "ND" }))}>
                  <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ND">Nota de débito</SelectItem>
                    <SelectItem value="NC">Nota de crédito</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs">Fecha</Label>
                <Input type="date" className="h-8 text-xs" value={notaForm.fecha} onChange={(e) => setNotaForm((f) => ({ ...f, fecha: e.target.value }))} />
              </div>
            </div>
            <div>
              <Label className="text-xs">Número de comprobante</Label>
              <Input className="h-8 text-xs" placeholder="A-0001-00000001" value={notaForm.numero} onChange={(e) => setNotaForm((f) => ({ ...f, numero: e.target.value }))} />
            </div>
            <div>
              <Label className="text-xs">Concepto</Label>
              <Input className="h-8 text-xs" placeholder="Ej: IVA no facturado FC 941 a 985" value={notaForm.concepto} onChange={(e) => setNotaForm((f) => ({ ...f, concepto: e.target.value }))} />
            </div>
            <div>
              <Label className="text-xs">Importe total (con IVA)</Label>
              <Input type="number" step="0.01" className="h-8 text-xs" value={notaForm.total} onChange={(e) => setNotaForm((f) => ({ ...f, total: e.target.value }))} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setNotaDialog(false)}>Cancelar</Button>
            <Button size="sm" onClick={() => crearNotaMut.mutate()} disabled={crearNotaMut.isPending || !notaForm.numero.trim() || !(parseFloat(notaForm.total) > 0) || !notaForm.fecha}>Guardar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <WithholdingModal
        customerId={customerId}
        open={showWithholdingModal}
        onClose={() => setShowWithholdingModal(false)}
      />
      <EditPaymentModal
        payment={editingPayment}
        customerId={customerId}
        open={editingPayment !== null}
        onClose={() => setEditingPayment(null)}
      />

      {/* WhatsApp dialog */}
      {/* Emitir facturas de los pedidos seleccionados sin factura */}
      <Dialog open={facturarDialog} onOpenChange={(o) => { if (!facturarProgreso) setFacturarDialog(o); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Facturar pedidos seleccionados</DialogTitle>
            <DialogDescription>
              {selectedSinFactura.length} pedido{selectedSinFactura.length !== 1 ? "s" : ""} sin factura
              {" · "}${selectedSinFactura.reduce((a, o) => a + o.total, 0).toLocaleString("es-AR", { minimumFractionDigits: 2 })}
              {data?.customer?.hasIva ? " + IVA" : ""}. Se emiten por ARCA a nombre de {data?.customer?.name}.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 mt-2">
            <div className="space-y-1.5">
              <Label>¿Cómo facturar?</Label>
              <div className="flex flex-col gap-1.5">
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="radio" name="facturarModo" checked={facturarForm.modo === "una_por_pedido"}
                    disabled={selectedSinFactura.length < 2}
                    onChange={() => setFacturarForm({ ...facturarForm, modo: "una_por_pedido" })} />
                  Una factura por pedido{selectedSinFactura.length > 1 ? ` (${selectedSinFactura.length} facturas)` : ""}
                </label>
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <input type="radio" name="facturarModo" checked={facturarForm.modo === "una_sola"}
                    onChange={() => setFacturarForm({ ...facturarForm, modo: "una_sola" })} />
                  Una sola factura con todos los pedidos
                </label>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Detalle</Label>
              <div className="flex gap-4">
                <label className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input type="radio" name="facturarDetalle" checked={facturarForm.detailMode === "agrupado"}
                    onChange={() => setFacturarForm({ ...facturarForm, detailMode: "agrupado" })} />
                  Agrupado (Frutas / Huevos)
                </label>
                <label className="flex items-center gap-1.5 text-sm cursor-pointer">
                  <input type="radio" name="facturarDetalle" checked={facturarForm.detailMode === "completo"}
                    onChange={() => setFacturarForm({ ...facturarForm, detailMode: "completo" })} />
                  Detallado
                </label>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Tipo de factura</Label>
              <Select value={facturarForm.type} onValueChange={(v) => setFacturarForm({ ...facturarForm, type: v as "A" | "B" | "C" })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="A">Factura A — Responsable Inscripto</SelectItem>
                  <SelectItem value="B">Factura B — Consumidor Final</SelectItem>
                  <SelectItem value="C">Factura C — Monotributista</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Descripción</Label>
              <Textarea rows={2} value={facturarForm.description} onChange={(e) => setFacturarForm({ ...facturarForm, description: e.target.value })} />
              {facturarForm.modo === "una_sola" && selectedSinFactura.length > 1 && (
                <p className="text-xs text-muted-foreground">Se agrega automáticamente la lista de remitos incluidos.</p>
              )}
            </div>
            {!data?.customer?.hasIva && (
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="checkbox" checked={facturarForm.ivaIncluido} onChange={(e) => setFacturarForm({ ...facturarForm, ivaIncluido: e.target.checked })} />
                El total del remito ya incluye IVA
              </label>
            )}
            {facturarProgreso && <p className="text-sm text-blue-700 dark:text-blue-300">{facturarProgreso}</p>}
          </div>
          <DialogFooter className="mt-4">
            <Button variant="outline" onClick={() => setFacturarDialog(false)} disabled={!!facturarProgreso}>Cancelar</Button>
            <Button onClick={handleFacturar} disabled={!!facturarProgreso || selectedSinFactura.length === 0}>
              <Receipt className="mr-2 h-4 w-4" />
              {facturarProgreso ? "Emitiendo…" : facturarForm.modo === "una_sola" || selectedSinFactura.length === 1 ? "Emitir factura" : `Emitir ${selectedSinFactura.length} facturas`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={waDialog} onOpenChange={setWaDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <WhatsAppIcon className="h-5 w-5 text-green-500" /> Enviar por WhatsApp
            </DialogTitle>
            <DialogDescription>
              Los PDF se descargarán automáticamente. Adjuntalos en WhatsApp manualmente.
            </DialogDescription>
          </DialogHeader>
          {!data?.customer?.phone ? (
            <Alert>
              <AlertDescription>El cliente no tiene número de teléfono registrado. Editalo desde la sección Clientes.</AlertDescription>
            </Alert>
          ) : (
            <div className="space-y-4 py-1">
              {/* Opciones */}
              <div className="space-y-2">
                <label className={`flex items-start gap-2.5 cursor-pointer p-2.5 rounded-md border transition-colors ${waOption === "cc" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"}`}>
                  <input type="radio" name="waOpt" value="cc" checked={waOption === "cc"}
                    onChange={() => { setWaOption("cc"); setWaMessage(`Hola, te adjunto el estado de cuenta corriente. Gracias!`); }}
                    className="mt-0.5 shrink-0"
                  />
                  <div>
                    <p className="text-sm font-medium">Enviar cuenta corriente completa</p>
                    <p className="text-xs text-muted-foreground">Genera el PDF de estado de cuenta del período</p>
                  </div>
                </label>
                {selectedOrderIds.size > 0 && (
                  <label className={`flex items-start gap-2.5 cursor-pointer p-2.5 rounded-md border transition-colors ${waOption === "resumen" ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"}`}>
                    <input type="radio" name="waOpt" value="resumen" checked={waOption === "resumen"}
                      onChange={() => { setWaOption("resumen"); setWaMessage(`Hola ${data.customer.name}, te adjunto el resumen de cuenta y las facturas correspondientes.`); }}
                      className="mt-0.5 shrink-0"
                    />
                    <div>
                      <p className="text-sm font-medium">Enviar resumen de seleccionados + facturas</p>
                      <p className="text-xs text-muted-foreground">
                        {selectedOrderIds.size} pedido{selectedOrderIds.size !== 1 ? "s" : ""} seleccionado{selectedOrderIds.size !== 1 ? "s" : ""}
                        {selectedInvoiceCount > 0 ? ` · ${selectedInvoiceCount} factura${selectedInvoiceCount !== 1 ? "s" : ""}` : ""}
                      </p>
                    </div>
                  </label>
                )}
              </div>
              <div className="space-y-1.5">
                <p className="text-sm font-medium">Mensaje</p>
                <Textarea value={waMessage} onChange={(e) => setWaMessage(e.target.value)} rows={3} />
              </div>
              <p className="text-xs text-muted-foreground">Teléfono: {data.customer.phone}</p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setWaDialog(false)}>Cancelar</Button>
            {data?.customer?.phone && (
              <Button
                className="bg-green-600 hover:bg-green-700 text-white"
                disabled={waSending}
                onClick={waOption === "cc" ? handleWaSend : handleWaSendResumen}
              >
                <WhatsAppIcon className="mr-2 h-4 w-4" />
                {waSending ? "Generando..." : "Descargar y abrir WhatsApp"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Layout>
  );
}
