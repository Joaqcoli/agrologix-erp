// Helpers y tipos compartidos del módulo Impuestos (Bloque B).
export const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];

/** "2026-12-16" → "16/12" */
export const ddmm = (s?: string | null) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}` : "");
/** "2026-12-16" → "16/12/2026" */
export const ddmmaaaa = (s?: string | null) => (s ? `${ddmm(s)}/${s.slice(0, 4)}` : "");
export const fmtCuit = (c?: string | null) => { const d = String(c ?? "").replace(/\D/g, ""); return d.length === 11 ? `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}` : d; };
export const fmtPct = (n: number) => (n * 100).toLocaleString("es-AR", { maximumFractionDigits: 1 }) + "%";

/** Hoy en Argentina, YYYY-MM-DD (sin toISOString). */
export function hoyISO(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

export async function jfetch<T = any>(url: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const r = await fetch(url, {
    credentials: "include", ...rest,
    ...(json !== undefined ? { body: JSON.stringify(json), headers: { "Content-Type": "application/json", ...(rest.headers ?? {}) } } : {}),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(j?.error || `Error ${r.status}`);
  return j as T;
}

export const NOMBRE_TIPO: Record<number, string> = {
  1: "Factura A", 2: "Nota de débito A", 3: "Nota de crédito A", 6: "Factura B", 7: "Nota de débito B", 8: "Nota de crédito B",
  11: "Factura C", 12: "Nota de débito C", 13: "Nota de crédito C", 51: "Factura M", 53: "Nota de crédito M", 63: "Liquidación A",
  81: "Tique factura A", 82: "Tique factura B", 111: "Tique factura C",
};
export const TIPOS_NC = new Set([3, 8, 13, 53, 110, 112, 113, 114, 203, 208, 213]);
export const nroComp = (pv: number, nro: number) => `${String(pv).padStart(4, "0")}-${String(nro).padStart(8, "0")}`;
export const nombreComp = (tipo: number, pv: number, nro: number) => `${NOMBRE_TIPO[tipo] ?? `Tipo ${tipo}`} ${nroComp(pv, nro)}`;

export type FilaProveedor = {
  supplierId: number; nombre: string; haceFactura: boolean;
  facturarDesde: string; antesDeInicio: boolean; // fecha de inicio del proveedor (YYYY-MM-DD) y si el mes elegido es anterior
  compradoMes: number; comprasMes: number; facturadoMes: number; facturasMes: number; ultimaFactura: string | null;
  faltaMes: number; anteriores: number; anterioresDetalle: { mes: string; nombre: string; monto: number }[];
  totalReclamar: number; facturadoDeMas: number; tasa: number; tasaFuente: "mix" | "default"; tasaComprobantes: number; ivaSuma: number;
  ajustes: number;
};
export type FilaNoFactura = { supplierId: number; nombre: string; haceFactura: boolean | null; compradoMes: number; comprasMes: number };
export type ProveedoresMes = {
  anio: number; mes: number; antesDelCorte: boolean; corte: string;
  facturan: FilaProveedor[]; noFacturan: FilaNoFactura[];
  totales: null | { compradoMes: number; facturadoMes: number; faltaMes: number; anteriores: number; totalReclamar: number; ivaSuma: number; sinFactura: number; proveedoresSinFactura: number };
};
export type CompraEstado = { id: number; folio: string; fecha: string; total: number; facturado: number; sinFacturar: number };

export const tasaTitulo = (f: Pick<FilaProveedor, "tasa" | "tasaFuente" | "tasaComprobantes">) =>
  f.tasaFuente === "mix"
    ? `Estimado con ${fmtPct(f.tasa)} del total: el IVA de sus ${f.tasaComprobantes} comprobante${f.tasaComprobantes === 1 ? "" : "s"} A de los últimos 6 meses`
    : `Estimado con ${fmtPct(f.tasa)} del total (10,5% incluido): no hay facturas A suyas en los últimos 6 meses`;

/** Meses adeudados en un renglón: "Ago, Sep, Oct" (los ajustes a mano van como "Ajustes") */
export const mesesCortos = (xs: { mes: string }[]) => xs.map((x) => (/^\d{4}-\d{2}$/.test(x.mes) ? MESES[Number(x.mes.slice(5)) - 1].slice(0, 3) : "Ajustes")).join(", ");

/** "1.210,50", "1210,5" o "1210.50" → 1210.5 */
export const montoNum = (s: string) => Number(String(s).replace(/\s/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
