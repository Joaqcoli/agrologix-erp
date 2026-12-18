import express, { type Express, type Request, type Response, type NextFunction } from "express";
import { createServer, type Server } from "http";
import * as XLSX from "xlsx";
import * as impuestos from "./impuestos";
import * as facturar from "./impuestos-facturar";
import * as facturasImp from "./impuestos-facturas";
import * as retencionesImp from "./impuestos-retenciones";
import { estadoStorage } from "./impuestos-storage";
import { generarPdf } from "./pdf-server";
import ExcelJS from "exceljs";
import * as comisionesMod from "./comisiones";
import { storage } from "./storage";
import { db } from "./db";
import { sql as drizzleSql } from "drizzle-orm";
import { insertCustomerSchema, insertProductSchema, insertPurchaseSchema, insertOrderSchema, insertPaymentSchema, insertWithholdingSchema, insertSupplierSchema, insertSupplierPaymentSchema, insertPriceListItemSchema, insertCajaMovementSchema } from "@shared/schema";
import { z } from "zod";
import { canonicalizeUnit } from "@shared/units";
import { ivaRateOf, hasIvaOn } from "@shared/iva";
import { getHistoricalMonthStats } from "./historical-stats";
import { getLastVoucher, createVoucher } from "./arca";
import { emitirFactura, diferenciaFacturada, emitirNotaCreditoDiferencia } from "./invoicing";
import { enviarNotaCreditoAuto, enviarRemitoAuto, enviarFacturaAuto, facturarTrasAprobar, aprobarEnCola, ensureMessageTemplates, DEFAULT_TEMPLATES, textoMeta, publicarPlantilla, revisarPlantillas } from "./automation";
import { ycloudConfigured } from "./ycloud";
import { buildBlackPotWorkbook } from "./blackpot-excel";
import { syncMpReport } from "./mp-report-sync";
import { interpretOrder, aiEnabled } from "./interpret-order";
import { interpretPurchaseReceipt } from "./interpret-purchase";
import { claveRenglon } from "./interpret-order";
import { timingSafeEqual } from "crypto";
import { normalizeArPhone } from "@shared/phone";
import multer from "multer";

const galiciaUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// IVA: la tasa sale de products.iva_rate (única fuente: helper ivaRateOf). Ver M6.
function calcTotalConIva(items: { ivaRate?: string | number | null; pricePerUnit: string; quantity: string }[]): number {
  return items.reduce((sum, item) => {
    const subtotal = parseFloat(item.quantity) * parseFloat(item.pricePerUnit);
    return sum + subtotal * (1 + ivaRateOf(item));
  }, 0);
}

declare module "express-session" {
  interface SessionData {
    userId?: number;
    userRole?: string;
  }
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) {
    return res.status(401).json({ error: "Not authenticated" });
  }
  next();
}


function requireVendedor(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) return res.status(401).json({ error: "Not authenticated" });
  if (req.session.userRole !== "vendedor" && !esAdmin(req.session.userRole)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

// Encargado de galpón: solo galpon + admin. Los endpoints /api/galpon/* (próximos bloques)
// NUNCA deben devolver precios de venta, costos de venta ni márgenes.
function requireGalpon(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) return res.status(401).json({ error: "Not authenticated" });
  if (req.session.userRole !== "galpon" && !esAdmin(req.session.userRole)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

// ─── Seguridad por rol: LISTA BLANCA CENTRAL (un solo lugar) ──────────────────
// Define, por ROL, qué prefijos de /api/* puede llamar. Si un rol aparece acá es
// DEFAULT-DENY: todo lo que NO matchee su lista responde 403 (aunque el endpoint
// use solo requireAuth → caja/costos/proveedores/bancos nunca salen para ese rol).
// Roles SIN entrada (admin) = acceso total. Para sumar un rol o cambiar permisos,
// editar SOLO este mapa.
// 17/12/2026: fecha de cobros y pagos a proveedores. Había pagos guardados con años imposibles (0172, 2028) que la CC
// mensual no contaba pero los pendientes sí. Exige AAAA-MM-DD, día que exista y año entre 2020 y el año siguiente.
export function errorFechaPago(fecha: unknown): string | null {
  const s = String(fecha ?? "");
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return `Fecha inválida ("${s}"): tiene que ser AAAA-MM-DD`;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return `Fecha inválida (${s}): ese día no existe`;
  const anioAR = Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires", year: "numeric" }).format(new Date()));
  if (y < 2020 || y > anioAR + 1) return `Fecha fuera de rango (${s}): el año tiene que estar entre 2020 y ${anioAR + 1}`;
  return null;
}

export const ROLE_API_WHITELIST: Record<string, string[]> = {
  galpon:   ["/api/galpon/", "/api/auth/"],
  vendedor: ["/api/vendedor/", "/api/auth/"],
  // operator: lo usa SOLO el usuario "Bot pedidos" (A-01, entra por BOT_API_TOKEN). Carlos (operator)
  // sigue inactivo a nivel login. Lista mínima: identificar cliente, interpretar, crear borrador, dudas.
  operator: [
    "/api/auth/",
    "/api/customers/by-phone",
    "/api/customers/names",
    "/api/wa-pending",
    "/api/wa-questions",
    "/api/customer-aliases",
    "/api/bot-rules",
    "/api/orders/interpret",
    "/api/orders/intake",
    "/api/orders/draft",
    "/api/orders/open-drafts",
    "/api/bot/",
    "/api/diag/",
    "/api/orders/dudas",
    "/api/orders/last-line",
    "/api/orders/draft-items",
    "/api/orders/bot-item",
    "/api/orders/bot-date",
    "/api/orders/bot-cancel",
    "/api/wa-inbox",
    "/api/wa-sent",
    "/api/settings",
    "/api/message-templates",
    "/api/ai-usage",
    "/api/wa-outbound",
  ],
  // admin y administrativo: sin entrada → acceso total (administrativo con las exclusiones de ROLE_API_DENY).
};

// 01/11/2026: rol "administrativo" (empleado administrativo) = admin sin Dashboard. Se le niegan los datos que
// SOLO usa el Dashboard. /api/dashboard/stats NO va acá: Caja lo usa para el mes.
export const ROLE_API_DENY: Record<string, string[]> = {
  administrativo: [
    "/api/dashboard/monthly-trend",
    "/api/dashboard/historical",
    "/api/dashboard/rinde-detail",
    "/api/dashboard/merma-detail",
    "/api/dashboard/bolsa-fv",
    "/api/commissions/",
    "/api/caja/retiros", // 02/11/2026: tampoco ve los retiros de socios en Caja
  ],
};

/** Admin o administrativo: mismos permisos (el administrativo no ve Dashboard; ver ROLE_API_DENY). */
export function esAdmin(role: string | undefined): boolean {
  return role === "admin" || role === "administrativo";
}

// ─── A-01: auth por token de servicio para el bot (sin cookie) ─────────────────
// Corre ANTES de express-session (server/index.ts). Si el header Authorization trae el BOT_API_TOKEN,
// se arma un req.session en memoria con el usuario "Bot pedidos" y express-session no toca la base
// (su middleware hace `if (req.session) return next()`). Sin token válido no hace nada.
const BOT_EMAIL = "bot@vegetalesargentinos.com";
let botUserCache: { id: number; role: string; active: boolean; at: number } | null = null;
export async function botBearerAuth(req: Request, _res: Response, next: NextFunction) {
  const token = process.env.BOT_API_TOKEN;
  const header = req.headers.authorization;
  if (!token || !header || !header.startsWith("Bearer ")) return next();
  const given = header.slice(7).trim();
  if (given.length !== token.length || !timingSafeEqual(Buffer.from(given), Buffer.from(token))) return next();
  try {
    if (!botUserCache || Date.now() - botUserCache.at > 60_000) {
      const u = await storage.getUserByEmail(BOT_EMAIL);
      botUserCache = u ? { id: u.id, role: u.role, active: !!u.active, at: Date.now() } : null;
    }
    if (!botUserCache || !botUserCache.active) return next();
    (req as any).session = {
      userId: botUserCache.id, userRole: botUserCache.role, cookie: {},
      destroy: (cb?: (err?: any) => void) => cb && cb(), save: (cb?: (err?: any) => void) => cb && cb(),
      regenerate: (cb?: (err?: any) => void) => cb && cb(), touch: () => {}, reload: (cb?: (err?: any) => void) => cb && cb(),
    };
  } catch (e) { console.error("botBearerAuth:", e); }
  next();
}

// Cache en memoria de la revalidación de cuenta activa (M1). Saca 1 round-trip a la
// base de cada request. TTL corto = ventana máxima del corte al desactivar una cuenta.
const ACTIVE_TTL_MS = 8000; // 8s: cubre el burst de llamadas de una pantalla; corte ≤8s
const activeCache = new Map<number, { active: boolean; at: number }>();

// Pura y testeable: decide si un rol puede llamar a un path de /api/*.
export function isApiAllowedForRole(role: string | undefined, path: string): boolean {
  if (!role || !path.startsWith("/api/")) return true;
  if (ROLE_API_DENY[role]?.some((prefix) => path.startsWith(prefix))) return false;
  const allowed = ROLE_API_WHITELIST[role];
  if (!allowed) return true; // rol sin lista blanca (admin) → acceso total
  return allowed.some((prefix) => path.startsWith(prefix));
}

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {

  // ─── Seguridad central: revalidar cuenta ACTIVA + default-deny por rol ────────
  // Corre en TODO /api/* → cubre admin, vendedor, galpón y los requireAuth en un solo
  // lugar (a diferencia de requireAuth, que no protege /api/vendedor|galpon/*).
  // 1) Si hay sesión, revalida que la cuenta siga `active=true`. Originalmente leía la
  //    DB en CADA request (corte AL INSTANTE al desactivar). Con la base lejana eso
  //    sumaba ~1 round-trip (~150ms) a cada acción. Ahora se CACHEA el flag `active`
  //    por usuario unos segundos: requests seguidos del mismo usuario no repiten la
  //    lectura. Trade-off de seguridad M1: desactivar una cuenta la corta a más tardar
  //    en ACTIVE_TTL_MS (en vez de instantáneo) — aceptado. Login/logout no dependen de
  //    este cache (manipulan la sesión directo) → siguen inmediatos.
  // 2) Default-deny por rol (ROLE_API_WHITELIST): lo que no matchea su lista → 403.
  app.use(async (req, res, next) => {
    if (req.session?.userId && req.path.startsWith("/api/")) {
      const uid = req.session.userId;
      const now = Date.now();
      const cached = activeCache.get(uid);
      let active: boolean;
      if (cached && now - cached.at < ACTIVE_TTL_MS) {
        active = cached.active;
      } else {
        const user = await storage.getUserById(uid);
        active = !!(user && user.active); // usuario inexistente o inactivo → false
        activeCache.set(uid, { active, at: now });
      }
      if (!active) {
        activeCache.delete(uid); // no cachear el "inactivo" para no retrasar un re-alta
        return req.session.destroy(() => res.status(401).json({ error: "Not authenticated" }));
      }
      if (!isApiAllowedForRole(req.session.userRole, req.path)) {
        return res.status(403).json({ error: "Forbidden" });
      }
    }
    next();
  });

  // ─── Auth ──────────────────────────────────────────────────────────────────
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password } = z.object({ email: z.string().email(), password: z.string().min(1) }).parse(req.body);
      const user = await storage.getUserByEmail(email);
      if (!user || !user.active) return res.status(401).json({ error: "Invalid credentials" });
      const valid = await storage.verifyPassword(password, user.passwordHash);
      if (!valid) return res.status(401).json({ error: "Invalid credentials" });
      req.session.userId = user.id;
      req.session.userRole = user.role;
      const { passwordHash, ...safeUser } = user;
      return res.json({ user: safeUser });
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    req.session.destroy(() => res.json({ ok: true }));
  });

  app.get("/api/auth/me", async (req, res) => {
    if (!req.session.userId) return res.status(401).json({ error: "Not authenticated" });
    const user = await storage.getUserById(req.session.userId);
    if (!user) return res.status(401).json({ error: "User not found" });
    const { passwordHash, ...safeUser } = user;
    return res.json({ user: safeUser });
  });

  // ─── Dashboard ─────────────────────────────────────────────────────────────
  app.get("/api/dashboard/stats", requireAuth, async (req, res) => {
    try {
      const { from, to } = req.query as { from?: string; to?: string };
      if (!from || !to) return res.status(400).json({ error: "from and to are required" });
      const stats = await storage.getDashboardStats(from, to);
      return res.json(stats);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Serie de evolución mensual (ventas + margen % por mes, últimos 12). Fija: no
  // depende del selector de período de las cards → se llama una vez.
  app.get("/api/dashboard/monthly-trend", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getMonthlyTrend());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/dashboard/historical", requireAuth, (req, res) => {
    const month = parseInt(req.query.month as string);
    const year  = parseInt(req.query.year  as string);
    if (isNaN(month) || isNaN(year)) return res.status(400).json({ error: "month and year are required" });
    const stats = getHistoricalMonthStats(month, year);
    if (!stats) return res.status(404).json({ error: "No historical data for this period" });
    return res.json(stats);
  });

  app.get("/api/dashboard/rinde-detail", requireAuth, async (req, res) => {
    try {
      const { from, to } = req.query as { from?: string; to?: string };
      if (!from || !to) return res.status(400).json({ error: "from and to are required" });
      // Unidad base del movimiento vía subconsulta LATERAL (una sola fila): la quantity del rinde
      // está en unidad base. Un producto puede tener varias filas base (ej. KG y UNIDAD); un JOIN
      // directo a product_units multiplicaría el movimiento. Elegimos la fila base no-envase real:
      // preferir la que tiene costo > 0, luego mayor stock. Garantiza UNA fila por movimiento.
      const rows = await db.execute(drizzleSql`
        SELECT
          sm.id,
          sm.created_at,
          p.name AS product_name,
          sm.quantity::float AS quantity,
          base_pu.unit,
          sm.unit_cost::float AS unit_cost,
          (sm.quantity::numeric * COALESCE(sm.unit_cost::numeric, 0))::float AS total,
          sm.notes
        FROM stock_movements sm
        JOIN products p ON p.id = sm.product_id
        LEFT JOIN LATERAL (
          SELECT pu.unit
          FROM product_units pu
          WHERE pu.product_id = sm.product_id
            AND pu.base_unit IS NOT NULL
            AND pu.unit NOT IN ('CAJON','BOLSA','BANDEJA')
          ORDER BY (pu.avg_cost::numeric > 0) DESC, pu.stock_qty::numeric DESC
          LIMIT 1
        ) base_pu ON true
        WHERE sm.created_at >= ${from}::timestamp
          AND sm.created_at < ${to}::timestamp
          AND sm.notes ILIKE '%Rinde%'
        ORDER BY sm.created_at DESC
      `);
      return res.json(rows.rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Detalle de Merma — mismo patrón que rinde-detail, filtrando movimientos de merma
  app.get("/api/dashboard/merma-detail", requireAuth, async (req, res) => {
    try {
      const { from, to } = req.query as { from?: string; to?: string };
      if (!from || !to) return res.status(400).json({ error: "from and to are required" });
      const rows = await db.execute(drizzleSql`
        SELECT
          sm.id,
          sm.created_at,
          p.name AS product_name,
          sm.quantity::float AS quantity,
          base_pu.unit,
          sm.unit_cost::float AS unit_cost,
          (sm.quantity::numeric * COALESCE(sm.unit_cost::numeric, 0))::float AS total,
          sm.notes
        FROM stock_movements sm
        JOIN products p ON p.id = sm.product_id
        LEFT JOIN LATERAL (
          SELECT pu.unit
          FROM product_units pu
          WHERE pu.product_id = sm.product_id
            AND pu.base_unit IS NOT NULL
            AND pu.unit NOT IN ('CAJON','BOLSA','BANDEJA')
          ORDER BY (pu.avg_cost::numeric > 0) DESC, pu.stock_qty::numeric DESC
          LIMIT 1
        ) base_pu ON true
        WHERE sm.created_at >= ${from}::timestamp
          AND sm.created_at < ${to}::timestamp
          AND sm.notes ILIKE '%Merma%'
        ORDER BY sm.created_at DESC
      `);
      return res.json(rows.rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/dashboard/bolsa-fv", requireAuth, async (req, res) => {
    try {
      const { from, to, type } = req.query as { from?: string; to?: string; type?: string };
      if (!from || !to) return res.status(400).json({ error: "from and to are required" });
      const data = await storage.getBolsaFvStats(from, to, type);
      return res.json(data);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Commissions ───────────────────────────────────────────────────────────
  app.get("/api/commissions/salespersons", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getSalespersons());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // 16/11/2026 comisiones por cobranza: vista completa de un vendedor (admin), cierres y cierre de mes
  app.get("/api/commissions/vendedor", requireAuth, async (req, res) => {
    try {
      const { salesperson } = req.query as { salesperson?: string };
      if (!salesperson) return res.status(400).json({ error: "salesperson is required" });
      return res.json(await comisionesMod.getComisionesVendedor(salesperson));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.get("/api/commissions/liquidaciones", requireAuth, async (req, res) => {
    try {
      const { salesperson } = req.query as { salesperson?: string };
      if (!salesperson) return res.status(400).json({ error: "salesperson is required" });
      return res.json(await comisionesMod.getLiquidaciones(salesperson));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.post("/api/commissions/cerrar", requireAuth, async (req, res) => {
    try {
      if (req.session.userRole !== "admin") return res.status(403).json({ error: "Solo admin puede cerrar un mes" });
      const { salesperson, periodo } = req.body as { salesperson?: string; periodo?: string };
      if (!salesperson || !periodo) return res.status(400).json({ error: "salesperson y periodo son obligatorios" });
      return res.json(await comisionesMod.cerrarLiquidacion(salesperson, periodo, req.session.userId!));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/commissions/detail", requireAuth, async (req, res) => {
    try {
      const { salesperson, month, year } = req.query as { salesperson?: string; month?: string; year?: string };
      if (!salesperson || !month || !year) return res.status(400).json({ error: "salesperson, month and year are required" });
      const data = await storage.getCommissionDetail(salesperson, parseInt(month), parseInt(year));
      return res.json(data);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Customers ─────────────────────────────────────────────────────────────
  app.get("/api/customers", requireAuth, async (req, res) => {
    try {
      return res.json(await storage.getCustomers());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── A-01: identificación por teléfono de pedido + contactos ───────────────
  // Solo id/nombre/padre de los clientes activos (lo que el bot necesita para sugerir un cliente)
  app.get("/api/customers/names", requireAuth, async (_req, res) => {
    const all = await storage.getCustomers();
    return res.json(all.filter((c: any) => c.active).map((c: any) => ({ id: c.id, name: c.name, parentCustomerId: c.parentCustomerId ?? null })));
  });

  app.get("/api/customers/by-phone", requireAuth, async (req, res) => {
    const phone = normalizeArPhone(String(req.query.phone ?? ""));
    if (!phone) return res.status(400).json({ error: "Teléfono inválido" });
    const r = await storage.findCustomersByPhone(phone);
    return res.json({ phone, ...r });
  });

  app.get("/api/customers/:id/contacts", requireAuth, async (req, res) => {
    return res.json(await storage.getCustomerContacts(Number(req.params.id)));
  });

  app.post("/api/customers/:id/contacts", requireAuth, async (req, res) => {
    try {
      const body = z.object({ phone: z.string(), name: z.string().nullable().optional() }).parse(req.body);
      const phone = normalizeArPhone(body.phone);
      if (!phone) return res.status(400).json({ error: "Teléfono inválido: tiene que quedar con 10 dígitos (área + número)" });
      const row = await storage.createCustomerContact({ customerId: Number(req.params.id), phone, name: body.name ?? null, origin: "manual" });
      return res.status(201).json(row);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.patch("/api/customer-contacts/:id", requireAuth, async (req, res) => {
    try {
      const body = z.object({ phone: z.string().optional(), name: z.string().nullable().optional(), sendRemito: z.boolean().optional(), sendFactura: z.boolean().optional() }).parse(req.body);
      const data: { phone?: string; name?: string | null; sendRemito?: boolean; sendFactura?: boolean } = {};
      if (body.sendRemito !== undefined) data.sendRemito = body.sendRemito;
      if (body.sendFactura !== undefined) data.sendFactura = body.sendFactura;
      if (body.phone !== undefined) {
        const phone = normalizeArPhone(body.phone);
        if (!phone) return res.status(400).json({ error: "Teléfono inválido" });
        data.phone = phone;
      }
      if (body.name !== undefined) data.name = body.name;
      const row = await storage.updateCustomerContact(Number(req.params.id), data);
      if (!row) return res.status(404).json({ error: "No existe" });
      return res.json(row);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/customer-contacts/:id", requireAuth, async (req, res) => {
    await storage.deleteCustomerContact(Number(req.params.id));
    return res.json({ ok: true });
  });

  // ─── A-12: reglas del equipo para el bot ─────────────────────────────────────
  app.get("/api/bot-rules", requireAuth, async (req, res) => {
    const customerId = req.query.customerId ? Number(req.query.customerId) : null;
    const all = await storage.getBotRules(customerId);
    return res.json(customerId ? all : all.filter((r) => r.scope === "general"));
  });
  app.get("/api/bot-rules/all", requireAuth, async (_req, res) => {
    const rows = await db.select().from((await import("@shared/schema")).botRules).orderBy(drizzleSql`id`);
    return res.json(rows.filter((r: any) => r.active));
  });
  app.post("/api/bot-rules", requireAuth, async (req, res) => {
    try {
      const body = z.object({ scope: z.enum(["general", "cliente"]), customerId: z.number().nullable().optional(), rule: z.string().min(3).max(500), source: z.string().optional() }).parse(req.body);
      return res.status(201).json(await storage.addBotRule(body));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/bot-rules/:id", requireAuth, async (req, res) => {
    await storage.deleteBotRule(Number(req.params.id));
    return res.json({ ok: true });
  });

  // ─── A-12: alias por cliente ("Álvarez" = BONAFIDE (GORRITI)) ───────────────
  app.post("/api/customer-aliases", requireAuth, async (req, res) => {
    try {
      const body = z.object({ customerId: z.number(), alias: z.string().min(1).max(80), source: z.enum(["manual", "asignacion"]).optional() }).parse(req.body);
      const row = await storage.addCustomerAlias(body.customerId, body.alias, body.source ?? "manual");
      return res.status(201).json(row ?? { ok: true, existed: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/customer-aliases/:id", requireAuth, async (req, res) => {
    await storage.deleteCustomerAlias(Number(req.params.id));
    return res.json({ ok: true });
  });

  // Diagnóstico (26/10, migración de base): latencia desde Render a la base actual y, si está definida, a DATABASE_URL_PRUEBA
  app.get("/api/diag/latencia", requireAuth, async (req, res) => {
    if (!esAdmin(req.session.userRole) && req.session.userRole !== "operator") return res.status(403).json({ error: "Solo administrador" });
    const { Client } = await import("pg");
    const medir = async (url: string) => {
      const c = new Client({ connectionString: url, ssl: /supabase|neon/.test(url) ? { rejectUnauthorized: false } : undefined });
      const t0 = Date.now(); await c.connect(); const conexion = Date.now() - t0;
      const tiempos: number[] = [];
      for (let i = 0; i < 5; i++) { const t = Date.now(); await c.query("select 1"); tiempos.push(Date.now() - t); }
      await c.end();
      return { conexionMs: conexion, consultaMs: tiempos, promedioMs: Math.round(tiempos.reduce((a, b) => a + b, 0) / tiempos.length), host: new URL(url).hostname };
    };
    try {
      const actual = await medir(process.env.SUPABASE_URL || process.env.DATABASE_URL || "");
      const prueba = process.env.DATABASE_URL_PRUEBA ? await medir(process.env.DATABASE_URL_PRUEBA).catch((e: any) => ({ error: e.message })) : null;
      return res.json({ region: process.env.RENDER_REGION ?? null, actual, prueba });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Diagnóstico: nombres (nunca valores) de las variables de entorno presentes, para saber qué vive en el Secret File
  app.get("/api/diag/env", requireAuth, async (req, res) => {
    if (!esAdmin(req.session.userRole) && req.session.userRole !== "operator") return res.status(403).json({ error: "Solo administrador" });
    const keys = Object.keys(process.env).filter((k) => !/^(PATH|HOME|PWD|SHLVL|_|npm_.*|NODE_.*|RENDER.*|HOSTNAME|LANG|TERM|OLDPWD|PORT|IS_PULL_REQUEST)$/.test(k)).sort();
    return res.json({ keys, supabaseUrlHost: process.env.SUPABASE_URL ? new URL(process.env.SUPABASE_URL).hostname : null, databaseUrlHost: process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL).hostname : null });
  });

  // ─── A-15: consumo de IA y mensajes enviados (los informa el bot) ───
  app.post("/api/ai-usage", requireAuth, async (req, res) => {
    try {
      const b = z.object({ source: z.string(), model: z.string().nullable().optional(), inputTokens: z.number().int(), outputTokens: z.number().int(), cacheReadTokens: z.number().int().optional(), cacheWriteTokens: z.number().int().optional(), customerId: z.number().nullable().optional(), phone: z.string().nullable().optional() }).parse(req.body);
      await storage.addAiUsage(b);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // El bot informa cada mensaje que manda (con lo que cobró YCloud): registro de envíos
  app.post("/api/wa-outbound", requireAuth, async (req, res) => {
    try {
      const b = z.object({ kind: z.string(), phone: z.string(), customerId: z.number().nullable().optional(), ycloudId: z.string().nullable().optional(), priceUsd: z.number().nullable().optional(), pricingCategory: z.string().nullable().optional(), templateName: z.string().nullable().optional(), text: z.string().nullable().optional() }).parse(req.body);
      let customerId = b.customerId ?? null;
      if (customerId == null) { const r = await storage.findCustomersByPhone(normalizeArPhone(b.phone) ?? b.phone); customerId = r.contacts[0]?.customerId ?? null; }
      await storage.createWaOutbound({ kind: b.kind, refId: 0, customerId, phone: b.phone, status: "sent", ycloudId: b.ycloudId ?? null, priceUsd: b.priceUsd == null ? null : String(b.priceUsd), pricingCategory: b.pricingCategory ?? null, templateName: b.templateName ?? null, sentAt: new Date(), text: b.text ?? null });
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // El bot informa el estado de entrega que manda Meta (delivered / read / failed + motivo)
  app.post("/api/wa-outbound/estado", requireAuth, async (req, res) => {
    try {
      const b = z.object({ ycloudId: z.string(), status: z.string(), errorCode: z.union([z.string(), z.number()]).nullable().optional(), errorMessage: z.string().nullable().optional() }).parse(req.body);
      const error = b.status === "failed" ? `${b.errorCode ?? ""} ${b.errorMessage ?? ""}`.trim() || "falló" : null;
      const n = await storage.setWaOutboundDelivery(b.ycloudId, b.status, error);
      return res.json({ ok: true, actualizados: n });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.get("/api/wa-estado", requireAuth, async (_req, res) => res.json(await storage.waEstadoEntregas()));

  // ─── A-13: interruptores generales (remitos automáticos, facturación automática, envío de facturas) ───
  const SETTING_KEYS = ["remitos_automaticos", "facturacion_automatica", "envio_facturas"] as const;
  app.get("/api/settings", requireAuth, async (_req, res) => {
    const all = await storage.getSettings();
    return res.json(Object.fromEntries(SETTING_KEYS.map((k) => [k, all[k] === true])));
  });
  app.put("/api/settings", requireAuth, async (req, res) => {
    if (!esAdmin(req.session.userRole)) return res.status(403).json({ error: "Solo administrador" });
    try {
      const body = z.object({ remitos_automaticos: z.boolean().optional(), facturacion_automatica: z.boolean().optional(), envio_facturas: z.boolean().optional() }).parse(req.body);
      for (const k of SETTING_KEYS) if (body[k] !== undefined) await storage.setSetting(k, body[k]);
      const all = await storage.getSettings();
      return res.json(Object.fromEntries(SETTING_KEYS.map((k) => [k, all[k] === true])));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── A-01: Números por asignar ───────────────────────────────────────────────
  app.get("/api/wa-pending", requireAuth, async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    // Antes de listar, los pendientes cuyo teléfono ya se cargó en un cliente pasan solos a "assigned" (el bot los reprocesa)
    try { await storage.autoAssignWaPending(); } catch (e: any) { console.error("[wa-pending] auto-asignar:", e.message); }
    return res.json(await storage.listWaPending(status));
  });

  app.post("/api/wa-pending", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        phone: z.string(), profileName: z.string().nullable().optional(), messageText: z.string().nullable().optional(),
        wamid: z.string().nullable().optional(), receivedAt: z.string().nullable().optional(),
        suggestions: z.array(z.object({ customerId: z.number(), name: z.string(), reason: z.string().optional() })).max(3).optional(),
        reason: z.string().nullable().optional(),
      }).parse(req.body);
      const phone = normalizeArPhone(body.phone) ?? body.phone;
      const row = await storage.createWaPending({
        phone, profileName: body.profileName, messageText: body.messageText, wamid: body.wamid,
        receivedAt: body.receivedAt ? new Date(body.receivedAt) : null, suggestions: body.suggestions ?? null, reason: body.reason ?? null,
      });
      return res.status(201).json(row);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // 23/11: pantalla agrupada por teléfono (van ANTES de las rutas con :id para que "numeros" no matchee como id)
  app.get("/api/wa-pending/numeros", requireAuth, async (req, res) => {
    try {
      const tab = String(req.query.status ?? "pending") as "pending" | "assigned" | "ignored";
      if (!["pending", "assigned", "ignored"].includes(tab)) return res.status(400).json({ error: "status inválido" });
      try { await storage.autoAssignWaPending(); } catch (e: any) { console.error("[wa-pending] auto-asignar:", e.message); }
      return res.json(await storage.listWaPendingNumeros(tab));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.get("/api/wa-pending/count", requireAuth, async (_req, res) => {
    try { return res.json({ pendientes: await storage.countWaPendingNumeros() }); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.post("/api/wa-pending/numero/assign", requireAuth, async (req, res) => {
    try {
      const b = z.object({ phone: z.string().min(5), customerIds: z.array(z.number()).min(1), contactName: z.string().nullable().optional(), messageIds: z.array(z.number()) }).parse(req.body);
      return res.json(await storage.assignWaPendingNumero(b.phone, b.customerIds, b.contactName ?? null, b.messageIds));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/wa-pending/numero/ignore", requireAuth, async (req, res) => {
    try {
      const b = z.object({ phone: z.string().min(5) }).parse(req.body);
      return res.json({ ok: true, ignorados: await storage.ignoreWaPendingNumero(b.phone) });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/wa-pending/:id/assign", requireAuth, async (req, res) => {
    try {
      const body = z.object({ customerIds: z.array(z.number()).min(1), contactName: z.string().nullable().optional() }).parse(req.body);
      const row = await storage.assignWaPending(Number(req.params.id), body.customerIds, body.contactName ?? null);
      if (!row) return res.status(404).json({ error: "No existe" });
      return res.json(row);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/wa-pending/:id/ignore", requireAuth, async (req, res) => {
    await storage.setWaPendingStatus(Number(req.params.id), "ignored");
    return res.json({ ok: true });
  });

  // El agente marca "processed" después de reprocesar el mensaje asignado
  app.post("/api/wa-pending/:id/processed", requireAuth, async (req, res) => {
    await storage.setWaPendingStatus(Number(req.params.id), "processed");
    return res.json({ ok: true });
  });

  // ─── A-12: preguntas abiertas del bot ────────────────────────────────────────
  app.post("/api/wa-questions", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        orderId: z.number(), customerId: z.number(), kind: z.enum(["cliente", "equipo"]),
        toPhones: z.array(z.string()).min(1), questionText: z.string(), items: z.array(z.any()), expiresAt: z.string(), sentId: z.string().nullable().optional(),
      }).parse(req.body);
      const row = await storage.createWaQuestion({ ...body, expiresAt: new Date(body.expiresAt) });
      return res.status(201).json(row);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/wa-questions/open", requireAuth, async (req, res) => {
    const phone = normalizeArPhone(String(req.query.phone ?? ""));
    if (!phone) return res.status(400).json({ error: "phone requerido" });
    if (req.query.all === "1") return res.json(await storage.getOpenWaQuestionsByPhone(phone));
    return res.json((await storage.getOpenWaQuestionByPhone(phone)) ?? null);
  });

  app.post("/api/wa-questions/expire-due", requireAuth, async (_req, res) => {
    return res.json({ expired: await storage.expireDueWaQuestions() });
  });

  app.post("/api/wa-questions/:id/answer", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        answerText: z.string(), answeredBy: z.string(),
        changes: z.array(z.object({ itemId: z.number(), productId: z.number().nullable().optional(), unit: z.string().optional(), quantity: z.number().optional(), remove: z.boolean().optional() })).default([]),
        adds: z.array(z.object({ productId: z.number(), unit: z.string(), quantity: z.number(), rawProductName: z.string().optional() })).default([]),
        note: z.string().max(1000).nullable().optional(),
        memorize: z.array(z.object({ productId: z.number(), hint: z.string(), quantity: z.number(), unit: z.string(), source: z.string().optional() })).default([]),
        rules: z.array(z.object({ scope: z.enum(["general", "cliente"]), rule: z.string().min(3).max(500) })).default([]),
      }).parse(req.body);
      return res.json(await storage.answerWaQuestion(Number(req.params.id), body));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/wa-questions/:id/status", requireAuth, async (req, res) => {
    try {
      const body = z.object({ status: z.enum(["unclear", "cancelled", "expired"]), answerText: z.string().nullable().optional(), answeredBy: z.string().nullable().optional() }).parse(req.body);
      await storage.setWaQuestionStatus(Number(req.params.id), body.status, body.answerText, body.answeredBy);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/customers/:id", requireAuth, async (req, res) => {
    const c = await storage.getCustomer(Number(req.params.id));
    if (!c) return res.status(404).json({ error: "Not found" });
    return res.json(c);
  });

  app.post("/api/customers", requireAuth, async (req, res) => {
    try {
      const data = insertCustomerSchema.parse(req.body);
      return res.status(201).json(await storage.createCustomer(data));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.patch("/api/customers/:id", requireAuth, async (req, res) => {
    try {
      const data = insertCustomerSchema.partial().parse(req.body);
      // 26/11/2026: prender "Factura con IVA" sin "IVA desde" recalculaba con IVA TODOS los pedidos viejos y
      // rompía la cuenta corriente (cobros ya imputados en neto → remitos pagos volvían a pendientes; caso Laguna).
      // Si el cliente no tenía IVA y no mandan fecha, arranca hoy. Vaciar la fecha a propósito sigue siendo posible
      // en una segunda edición (el cliente ya tiene has_iva = true y no entra acá).
      const d = data as Record<string, unknown>;
      if (d.hasIva === true && !d.ivaSince) {
        const actual = await storage.getCustomer(Number(req.params.id));
        if (actual && !actual.hasIva) d.ivaSince = new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
      }
      return res.json(await storage.updateCustomer(Number(req.params.id), data));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/customers/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteCustomer(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Products ──────────────────────────────────────────────────────────────
  app.get("/api/products", requireAuth, async (req, res) => {
    try {
      const { category, search } = req.query as { category?: string; search?: string };
      return res.json(await storage.getProducts({
        category: category || undefined,
        search: search || undefined,
      }));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Specific sub-routes MUST come before /api/products/:id to avoid capture
  app.get("/api/products/unit-history", requireAuth, async (req, res) => {
    try {
      return res.json(await storage.getProductUnitHistory());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/products/stock", requireAuth, async (req, res) => {
    try {
      const { category, search, onlyInStock } = req.query as { category?: string; search?: string; onlyInStock?: string };
      return res.json(await storage.getAllProductUnitsStock({
        category: category || undefined,
        search: search || undefined,
        onlyInStock: onlyInStock !== "false",
      }));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/products/import", requireAuth, async (req, res) => {
    try {
      const { lines } = z.object({
        lines: z.array(z.object({ name: z.string(), unit: z.string() })).min(1),
      }).parse(req.body);
      const result = await storage.bulkImportProducts(lines);
      return res.status(201).json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/products/:id", requireAuth, async (req, res) => {
    try {
      const p = await storage.getProduct(Number(req.params.id));
      if (!p) return res.status(404).json({ error: "Not found" });
      return res.json(p);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/products", requireAuth, async (req, res) => {
    try {
      const body = insertProductSchema.parse(req.body);
      const { units, ...data } = body as any;
      const product = await storage.createProduct(data);
      // Create initial units: from units array if provided, or from product.unit
      const initialUnits: string[] = Array.isArray(units) && units.length > 0
        ? units.map((u: string) => canonicalizeUnit(u))
        : [canonicalizeUnit(data.unit ?? "KG")];
      await storage.setProductUnits(product.id, initialUnits);
      return res.status(201).json(product);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.patch("/api/products/:id", requireAuth, async (req, res) => {
    try {
      const { units, ...rest } = req.body as any;
      const data = insertProductSchema.partial().parse(rest);
      const product = await storage.updateProduct(Number(req.params.id), data, units);
      return res.json(product);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/products/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteProduct(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Product Units ─────────────────────────────────────────────────────────

  app.get("/api/products/:id/units", requireAuth, async (req, res) => {
    try {
      return res.json(await storage.getProductUnits(Number(req.params.id)));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // GET /api/products/:id/cost-for-unit?unit=CAJON — cost lookup for any unit
  app.get("/api/products/:id/cost-for-unit", requireAuth, async (req, res) => {
    try {
      const unit = String(req.query.unit ?? "KG");
      const cost = await storage._getCostForUnit(Number(req.params.id), unit);
      return res.json({ cost });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // GET /api/products/:id/purchase-history — last purchases for cost breakdown
  app.get("/api/products/:id/purchase-history", requireAuth, async (req, res) => {
    try {
      const rows = await storage.getProductPurchaseHistory(Number(req.params.id));
      return res.json(rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // GET /api/products/:id/last-price?customerId=X&unit=Y — last approved sale price for this product+customer+unit
  app.get("/api/products/:id/last-price", requireAuth, async (req, res) => {
    try {
      const customerId = Number(req.query.customerId);
      const unit = String(req.query.unit ?? "KG");
      if (!customerId) return res.status(400).json({ error: "customerId required" });
      const price = await storage.getLastPriceByUnit(Number(req.params.id), customerId, unit);
      return res.json({ price });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // PUT /api/products/:id/units — replace unit set (idempotent diff)
  app.put("/api/products/:id/units", requireAuth, async (req, res) => {
    try {
      const { units } = z.object({ units: z.array(z.string()).min(0) }).parse(req.body);
      const canonical = units.map((u) => canonicalizeUnit(u));
      const updated = await storage.setProductUnits(Number(req.params.id), canonical);
      return res.json(updated);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/products/:id/units", requireAuth, async (req, res) => {
    try {
      const { unit } = z.object({ unit: z.string().min(1) }).parse(req.body);
      const canonical = canonicalizeUnit(unit);
      const pu = await storage.upsertProductUnit(Number(req.params.id), canonical);
      return res.status(201).json(pu);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/product-units/:id", requireAuth, async (req, res) => {
    try {
      await storage.deactivateProductUnit(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/product-units/:id/adjust", requireAuth, async (req, res) => {
    try {
      const { adjustment, notes, avgCost, weightPerUnit } = z.object({
        adjustment: z.number().default(0),
        notes: z.string().optional(),
        avgCost: z.number().nonnegative().optional(),
        weightPerUnit: z.number().nonnegative().optional(),
      }).parse(req.body);
      const pu = await storage.adjustProductUnitStock(Number(req.params.id), adjustment, notes, avgCost, weightPerUnit);
      return res.json(pu);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Stock Movements (adjustment history) ──────────────────────────────────
  app.get("/api/stock-movements", requireAuth, async (req, res) => {
    try {
      return res.json(await storage.getAdjustmentMovements());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Revertir (total o parcial) un ajuste de merma/rinde — limitado a hoy/ayer
  app.post("/api/stock-movements/:id/revert", requireAuth, async (req, res) => {
    try {
      const { qty } = z.object({ qty: z.number().positive() }).parse(req.body);
      const result = await storage.revertStockAdjustment(Number(req.params.id), qty, req.session.userId);
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // Vista unificada de ajustes de stock (admin, con plata)
  app.get("/api/stock-adjustments", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getStockAdjustments(true));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Deshacer un ajuste de peso del galpón (vuelve al peso anterior; límite hoy/ayer)
  app.post("/api/stock-adjustments/:id/revert-weight", requireAuth, async (req, res) => {
    try {
      const result = await storage.revertGalponWeightAdjustment(Number(req.params.id), req.session.userId);
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Stock Adjustments ─────────────────────────────────────────────────────
  app.post("/api/stock/adjust", requireAuth, async (req, res) => {
    try {
      const { items } = z.object({
        items: z.array(z.object({
          productId: z.number().int().positive(),
          unit: z.string().min(1),
          qty: z.number().positive(),
        })).min(1),
      }).parse(req.body);
      await storage.addStockAdjustments(items);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/stock/set", requireAuth, async (req, res) => {
    try {
      const { items, mode } = z.object({
        items: z.array(z.object({
          productId: z.number().int().positive(),
          unit: z.string().min(1),
          qty: z.number().min(0),
        })).min(1),
        mode: z.enum(["merma_rinde", "correction"]),
      }).parse(req.body);
      await storage.setStockAdjustments(items, mode, req.session.userId);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/stock/reset", requireAuth, async (req, res) => {
    try {
      const { asMerma } = z.object({ asMerma: z.boolean() }).parse(req.body);
      const result = await storage.resetAllStock(asMerma);
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Price History ─────────────────────────────────────────────────────────
  app.get("/api/price-history/:customerId/:productId", requireAuth, async (req, res) => {
    const record = await storage.getLastPrice(Number(req.params.customerId), Number(req.params.productId));
    return res.json(record ?? null);
  });

  // ─── Purchases ─────────────────────────────────────────────────────────────
  app.get("/api/purchases", requireAuth, async (req, res) => {
    const { date } = req.query as { date?: string };
    return res.json(await storage.getPurchases(date || undefined));
  });

  app.get("/api/purchases/next-folio", requireAuth, async (req, res) => {
    return res.json({ folio: await storage.generatePurchaseFolio() });
  });

  // Sugerencia de peso por envase: último weight_per_package usado para ese producto+proveedor.
  // Solo sugerencia para la pantalla de compra; null si no hay compras previas de esa combinación.
  app.get("/api/purchases/last-weight", requireAuth, async (req, res) => {
    try {
      const productId = Number(req.query.productId);
      const supplierId = Number(req.query.supplierId);
      if (!productId || !supplierId) return res.json({ weightPerPackage: null });
      const w = await storage.getLastWeightForProductSupplier(productId, supplierId);
      return res.json({ weightPerPackage: w });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/purchases/:id", requireAuth, async (req, res) => {
    const p = await storage.getPurchase(Number(req.params.id));
    if (!p) return res.status(404).json({ error: "Not found" });
    return res.json(p);
  });

  app.patch("/api/purchases/:id", requireAuth, async (req, res) => {
    try {
      const schema = z.object({
        supplierName: z.string().min(1),
        supplierId: z.number().int().positive().nullable().optional(),
        affectsStock: z.boolean().optional(),
        confirm: z.boolean().optional(),
        purchaseDate: z.string(),
        notes: z.string().optional(),
        totalEmptyCost: z.string().optional(),
        items: z.array(z.object({
          productId: z.number().int().positive(),
          quantity: z.string(),
          unit: z.enum(["KG", "UNIDAD", "CAJON", "BOLSA", "ATADO", "MAPLE", "BANDEJA"]),
          costPerUnit: z.string(),
          costPerPurchaseUnit: z.string().optional(),
          purchaseQty: z.string().optional(),
          purchaseUnit: z.enum(["KG", "UNIDAD", "CAJON", "BOLSA", "ATADO", "MAPLE", "BANDEJA"]).optional(),
          weightPerPackage: z.string().optional(),
          affectsStock: z.boolean().optional(),
        })).min(1),
      });
      const data = schema.parse(req.body);
      const purchase = await storage.updatePurchase(Number(req.params.id), {
        ...data,
        purchaseDate: new Date(data.purchaseDate),
        totalEmptyCost: data.totalEmptyCost,
      });
      return res.json(purchase);
    } catch (e: any) {
      if (e?.code === "CONFIRM_REQUIRED") return res.status(409).json({ code: e.code, warnings: e.warnings, error: e.message });
      return res.status(400).json({ error: e.message });
    }
  });

  app.delete("/api/purchases/:id", requireAuth, async (req, res) => {
    try {
      await storage.deletePurchase(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // 25/11: compras desde la foto de la boleta (Claude). Devuelve la propuesta para precargar "Nueva compra"; no guarda nada.
  app.post("/api/purchases/interpret", express.json({ limit: "12mb" }), requireAuth, async (req, res) => {
    try {
      if (!aiEnabled()) return res.status(503).json({ error: "IA no configurada (ANTHROPIC_API_KEY)" });
      const body = z.object({ imageBase64: z.string().min(100), supplierId: z.number().int().nullable().optional() }).parse(req.body);
      const result = await interpretPurchaseReceipt({ imageBase64: body.imageBase64, supplierId: body.supplierId ?? null, userId: req.session.userId ?? null });
      let logId: number | null = null;
      try {
        const { usage, model, ...proposal } = result;
        logId = await storage.createReceiptLog({ userId: req.session.userId ?? null, supplierId: result.supplier.id, model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, proposal });
        await storage.addAiUsage({ source: "boleta_compra", model, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens });
      } catch (e: any) { console.error("[boleta] no se pudo guardar el log:", e.message); }
      return res.json({ ...result, logId });
    } catch (e: any) {
      console.error("[boleta] error:", e.message);
      return res.status(400).json({ error: e.message });
    }
  });

  app.post("/api/purchases", requireAuth, async (req, res) => {
    try {
      const data = insertPurchaseSchema.parse(req.body);
      const purchase = await storage.createPurchase({
        folio: data.folio,
        supplierName: data.supplierName,
        supplierId: (data as any).supplierId ?? null,
        paymentMethod: (data as any).paymentMethod ?? "cuenta_corriente",
        purchaseDate: new Date(data.purchaseDate as unknown as string),
        notes: data.notes ?? undefined,
        createdBy: req.session.userId!,
        totalEmptyCostExtra: (data as any).totalEmptyCostExtra ?? undefined,
        items: data.items as any,
        confirm: req.body?.confirm === true,
      });
      // 25/11 boleta: cerrar el log y aprender por proveedor (renglón de la boleta → producto/envase; pistas del membrete)
      if (data.receiptLogId) {
        try {
          const log = await storage.getReceiptLog(data.receiptLogId);
          const sid = (data as any).supplierId ?? null;
          await storage.finishReceiptLog(data.receiptLogId, { purchaseId: purchase.id, supplierId: sid, final: data.items });
          if (log && sid) {
            for (const it of data.items as any[]) {
              if (it.rawLine && it.productId) await storage.upsertSupplierMemory({ supplierId: sid, hint: claveRenglon(it.rawLine), productId: it.productId, unit: it.purchaseUnit ?? it.unit, weightPerPackage: it.weightPerPackage ? Number(it.weightPerPackage) : null, source: "compra" });
            }
            const prop: any = log.proposal ?? {};
            if (prop.supplier && (prop.supplier.id !== sid || prop.supplier.confidence !== "alta") && prop.supplier.headerText) await storage.addSupplierReceiptHint(sid, prop.supplier.headerText);
          }
        } catch (e: any) { console.error("[boleta] no se pudo cerrar el log:", e.message); }
      }
      return res.status(201).json(purchase);
    } catch (e: any) {
      // Advertencias (unidad de compra inusual / costo muy distinto): el front las muestra y reenvía con confirm=true
      if (e?.code === "CONFIRM_REQUIRED") return res.status(409).json({ code: e.code, warnings: e.warnings, error: e.message });
      return res.status(400).json({ error: e.message });
    }
  });

  // ─── Orders ────────────────────────────────────────────────────────────────
  app.get("/api/orders", requireAuth, async (req, res) => {
    const date = req.query.date as string | undefined;
    return res.json(await storage.getOrders(date));
  });

  app.get("/api/orders/next-folio", requireAuth, async (req, res) => {
    return res.json({ folio: await storage.generateOrderFolio() });
  });

  // 16/12: "Bot por cliente": todos los clientes activos con sus teléfonos + pedidos que no se pudieron cargar solos
  app.get("/api/bot-clientes", requireAuth, async (_req, res) => {
    try { return res.json(await storage.getBotClientes()); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // A-01: bandeja de entrada del agente (auditoría de cada mensaje)
  // Candado de envíos al cliente: el bot reserva la clave antes de mandar; si no está ok, no manda.
  app.post("/api/wa-sent", requireAuth, async (req, res) => {
    try {
      const body = z.object({ clave: z.string().min(1), phone: z.string().min(1), orderId: z.number().nullable().optional(), kind: z.string().nullable().optional() }).parse(req.body);
      const phone = normalizeArPhone(body.phone) ?? body.phone;
      return res.json(await storage.reserveClientSend({ clave: body.clave, phone, orderId: body.orderId ?? null, kind: body.kind ?? null }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/wa-inbox/confirmada", requireAuth, async (req, res) => {
    const phone = normalizeArPhone(String(req.query.phone ?? "")) ?? String(req.query.phone ?? "");
    const orderId = Number(req.query.orderId);
    if (!phone || !Number.isFinite(orderId)) return res.status(400).json({ error: "phone y orderId" });
    return res.json(await storage.getLastClientConfirmation(phone, orderId));
  });

  app.post("/api/wa-inbox", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        wamid: z.string().nullable(), phone: z.string(), profileName: z.string().nullable().optional(), type: z.string().nullable().optional(),
        text: z.string().nullable().optional(), receivedAt: z.string().nullable().optional(), kind: z.string().nullable().optional(),
        customerId: z.number().nullable().optional(), orderId: z.number().nullable().optional(), acciones: z.array(z.string()).optional(),
      }).parse(req.body);
      await storage.upsertWaInbox({ ...body, receivedAt: body.receivedAt ? new Date(body.receivedAt) : null });
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // A-01: renglones del borrador (para quitar/cambiar por mensaje) y edición por el bot
  app.get("/api/orders/draft-items", requireAuth, async (req, res) => {
    const orderId = Number(req.query.orderId);
    if (!orderId) return res.status(400).json({ error: "orderId requerido" });
    return res.json(await storage.getDraftItemsForBot(orderId));
  });
  app.post("/api/orders/bot-date", requireAuth, async (req, res) => {
    try {
      const body = z.object({ orderId: z.number(), date: z.string() }).parse(req.body);
      return res.json(await storage.botSetOrderDate(body.orderId, body.date));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/orders/bot-cancel", requireAuth, async (req, res) => {
    try {
      const body = z.object({ orderId: z.number(), motivo: z.string().max(300).optional() }).parse(req.body);
      return res.json(await storage.botCancelOrder(body.orderId, body.motivo ?? "el equipo respondió que hoy no se puede"));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/orders/bot-item", requireAuth, async (req, res) => {
    try {
      const body = z.object({ orderId: z.number(), itemId: z.number(), action: z.enum(["remove", "set"]), quantity: z.number().optional(), unit: z.string().optional() }).parse(req.body);
      return res.json(await storage.botEditItem(body.orderId, body.itemId, body.action, { quantity: body.quantity, unit: body.unit }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // A-12: última cantidad/unidad que el cliente pidió de un producto ("como siempre")
  app.get("/api/orders/last-line", requireAuth, async (req, res) => {
    const customerId = Number(req.query.customerId), productId = Number(req.query.productId);
    if (!customerId || !productId) return res.status(400).json({ error: "customerId y productId requeridos" });
    return res.json(await storage.getLastLineForCustomer(customerId, productId));
  });

  // A-01: pedidos de una fecha con líneas en duda (aviso y recordatorio del bot; también lo ve admin)
  app.get("/api/orders/dudas", requireAuth, async (req, res) => {
    const date = String(req.query.date ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date (YYYY-MM-DD) requerida" });
    return res.json(await storage.getOrdersWithDudas(date));
  });

  // Check if a draft order exists for customer+date (for intake merge flow)
  // Contexto para el bot (21/10): borradores abiertos del cliente y últimos mensajes del teléfono
  app.get("/api/orders/open-drafts", requireAuth, async (req, res) => {
    const customerId = Number(req.query.customerId); const hoy = String(req.query.hoy ?? "");
    if (!Number.isFinite(customerId) || !/^\d{4}-\d{2}-\d{2}$/.test(hoy)) return res.status(400).json({ error: "customerId y hoy (YYYY-MM-DD)" });
    return res.json(await storage.getOpenDraftsForBot(customerId, hoy));
  });
  app.get("/api/bot/precios", requireAuth, async (req, res) => {
    const customerId = Number(req.query.customerId);
    if (!Number.isFinite(customerId)) return res.status(400).json({ error: "customerId" });
    return res.json(await storage.getPricesForBot(customerId));
  });
  app.get("/api/wa-inbox/recientes", requireAuth, async (req, res) => {
    const phone = normalizeArPhone(String(req.query.phone ?? "")) ?? String(req.query.phone ?? "");
    if (!phone) return res.status(400).json({ error: "phone" });
    return res.json(await storage.getRecentInboxForPhone(phone, Number(req.query.horas ?? 6)));
  });

  app.get("/api/orders/draft", requireAuth, async (req, res) => {
    const { customerId, date } = req.query;
    if (!customerId || !date) return res.status(400).json({ error: "customerId and date required" });
    const draft = await storage.getDraftOrderByCustomerAndDate(Number(customerId), date as string);
    return res.json(draft ?? null);
  });

  // A-04 — IA en Carga Pedido: interpreta texto/foto y devuelve una PROPUESTA de líneas.
  // No crea nada: el pedido se crea después con /api/orders/intake (que no cambia).
  // Deja una fila en order_intake_logs (texto crudo, propuesta, tokens) y devuelve su id
  // para que "Crear Pedido" lo complete con order_id y las líneas finales.
  app.post("/api/orders/interpret", express.json({ limit: "12mb" }), requireAuth, async (req, res) => {
    try {
      if (!aiEnabled()) return res.status(503).json({ error: "IA no configurada (ANTHROPIC_API_KEY)" });
      const body = z.object({
        customerId: z.number(),
        text: z.string().max(20_000).optional(),
        imageBase64: z.string().optional(),
        source: z.enum(["intake", "whatsapp", "simulacion", "respuesta"]).default("intake"), // A-01: el bot manda 'whatsapp'; la prueba offline, 'simulacion'
        externalId: z.string().max(200).optional(),               // A-01: wamid → idempotente
        meta: z.record(z.any()).optional(),                        // A-01: fecha/clasificación decididas por el agente (vista Sombra)
      }).parse(req.body);
      if (!body.text?.trim() && !body.imageBase64) return res.status(400).json({ error: "Falta el texto o la imagen" });

      // Reintento del webhook de YCloud con el mismo mensaje → devolver la propuesta ya guardada
      if (body.externalId) {
        const prev = await storage.getIntakeLogByExternalId(body.externalId);
        if (prev && prev.customerId === body.customerId && prev.proposal) {
          return res.json({ ...(prev.proposal as object), model: prev.model, intakeLogId: prev.id, cached: true });
        }
      }

      const result = await interpretOrder({ customerId: body.customerId, text: body.text, imageBase64: body.imageBase64 });

      let intakeLogId: number | null = null;
      try {
        intakeLogId = await storage.createIntakeLog({
          userId: req.session.userId ?? null,
          customerId: body.customerId,
          source: body.source,
          rawText: body.text?.trim() || null,
          hadImage: !!body.imageBase64,
          model: result.model,
          inputTokens: result.usage.inputTokens, // A-15: la caché va por separado (antes iba sumada acá)
          cacheReadTokens: result.usage.cacheReadTokens, cacheWriteTokens: result.usage.cacheWriteTokens,
          outputTokens: result.usage.outputTokens,
          proposal: { lines: result.lines, ignoredLines: result.ignoredLines, notes: result.notes, multiLocalWarning: result.multiLocalWarning, usage: result.usage, meta: body.meta ?? undefined },
          externalId: body.externalId ?? null,
        });
      } catch (e) { console.error("order_intake_logs insert failed:", e); }

      return res.json({ ...result, intakeLogId });
    } catch (e: any) {
      const msg = e?.name === "APIConnectionTimeoutError" ? "La IA tardó demasiado (20 s)" : (e?.message ?? "Error");
      const status = e?.status && e.status >= 400 && e.status < 600 ? 502 : 500;
      return res.status(e instanceof z.ZodError ? 400 : status).json({ error: msg });
    }
  });

  // Create order from intake (no prices required)
  app.post("/api/orders/intake", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        customerId: z.number(),
        orderDate: z.string(),
        notes: z.string().optional(),
        mode: z.enum(["new", "merge", "replace"]).default("new"),
        existingOrderId: z.number().optional(),
        intakeLogId: z.number().optional(), // A-04: log de la interpretación IA a completar
        source: z.enum(["intake", "whatsapp"]).optional(), // A-01: origen del pedido
        items: z.array(z.object({
          productId: z.number().nullable(),
          quantity: z.string(),
          unit: z.string(),
          pricePerUnit: z.string().nullable().optional(),
          rawProductName: z.string().optional(),
          parseStatus: z.string().optional(),
        })).min(1),
      }).parse(req.body);

      // El precio de venta lo decide SIEMPRE el servidor (último precio del grupo para
      // producto + unidad + cliente, getLastPriceByUnit). El precio que manda la pantalla
      // del intake es solo una vista previa y puede quedar desactualizado: si el usuario
      // corregía el producto que el parser eligió mal, la vista previa conservaba el precio
      // del producto anterior (2026-10-07: "cebolla morada maquinada" con el precio de
      // "cebolla morada", "manzana roja elegida" con el de "manzana roja").
      const items = body.items.map(({ pricePerUnit: _ignored, ...it }) => it);
      // Idempotencia por log de interpretación: si ese log ya se volcó a un pedido, no se cargan las líneas otra vez.
      // (14/10: el bot procesó dos veces el mismo mensaje de Brick Towers y el borrador quedó con cada renglón duplicado.)
      if (body.intakeLogId) {
        const log = await storage.getIntakeLog(body.intakeLogId);
        if (log?.orderId) {
          console.warn(`[intake] log ${body.intakeLogId} ya volcado al pedido ${log.orderId}: no se cargan líneas de nuevo`);
          return res.status(200).json({ orderId: log.orderId, itemIds: [], yaCargado: true });
        }
      }
      let order;
      let itemIds: number[] = [];
      if (body.mode === "merge" && body.existingOrderId) {
        itemIds = await storage.addItemsToOrderWithIds(body.existingOrderId, items);
        order = { id: body.existingOrderId };
        if (body.source) await storage.setOrderSourceIfNull(body.existingOrderId, body.source);
      } else if (body.mode === "replace" && body.existingOrderId) {
        await storage.replaceOrderItems(body.existingOrderId, items);
        order = { id: body.existingOrderId };
        if (body.source) await storage.setOrderSourceIfNull(body.existingOrderId, body.source);
      } else {
        const folio = await storage.generateOrderFolio();
        order = await storage.createOrderFromIntake({
          folio,
          customerId: body.customerId,
          orderDate: new Date(body.orderDate),
          notes: body.notes,
          createdBy: req.session.userId!,
          source: body.source ?? null,
          items,
        });
        itemIds = (order as any).itemIds ?? [];
      }

      // A-04: cerrar el log de la IA con el pedido creado y las líneas finales (nunca rompe la creación)
      if (body.intakeLogId) {
        try { await storage.finalizeIntakeLog(body.intakeLogId, body.customerId, order.id, { mode: body.mode, items }); }
        catch (e) { console.error("order_intake_logs finalize failed:", e); }
      }

      return res.status(201).json({ orderId: order.id, itemIds });
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }
  });

  // Update a single order item (price, cost override, and structural fields in draft)
  app.patch("/api/orders/:id/items/:itemId", requireAuth, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const itemId = Number(req.params.itemId);
      const order = await storage.getOrder(orderId, { sinCostos: true }); // acá solo se usan cliente y customerId
      if (!order) return res.status(404).json({ error: "Order not found" });

      const schema = z.object({
        quantity: z.string().optional(),
        unit: z.string().optional(),
        productId: z.number().nullable().optional(),
        pricePerUnit: z.string().nullable().optional(),
        overrideCostPerUnit: z.string().nullable().optional(),
        bolsaType: z.string().nullable().optional(),
        isBonification: z.boolean().optional(),
        aliasNombre: z.string().nullable().optional(),
        parseStatus: z.enum(["ok"]).optional(), // A-01: "confirmar" una línea que el bot dejó en duda
      });
      const patch = schema.parse(req.body);

      // Bolsa FV solo permitida para clientes con bolsa_fv = true
      if (patch.bolsaType && ['bolsa', 'bolsa_propia'].includes(patch.bolsaType)) {
        if (!(order.customer as any).bolsaFv) {
          return res.status(403).json({ error: "Este cliente no tiene habilitada la opción Bolsa FV" });
        }
      }

      const tEdit = Date.now();
      const result = await storage.updateOrderItem(orderId, itemId, patch, order.customerId);
      console.log(`[tiempos] editar línea ${itemId} del pedido ${orderId}: ${Date.now() - tEdit} ms`);
      return res.json(result);
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }
  });

  // Add item to order
  app.post("/api/orders/:id/items", requireAuth, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const schema = z.object({
        quantity: z.string(),
        unit: z.string(),
        productId: z.number().nullable().optional(),
        pricePerUnit: z.string().nullable().optional(),
        bolsaType: z.string().nullable().optional(),
      });
      const data = schema.parse(req.body);
      const result = await storage.addOrderItem(orderId, { ...data, productId: data.productId ?? null });
      return res.status(201).json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // Delete item from order (restores stock if approved)
  app.delete("/api/orders/:id/items/:itemId", requireAuth, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const itemId = Number(req.params.itemId);
      const result = await storage.deleteOrderItem(orderId, itemId);
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/orders/:id", requireAuth, async (req, res) => {
    const o = await storage.getOrder(Number(req.params.id));
    if (!o) return res.status(404).json({ error: "Not found" });
    return res.json(o);
  });

  app.post("/api/orders", requireAuth, async (req, res) => {
    try {
      const data = insertOrderSchema.parse(req.body);
      const order = await storage.createOrder({
        folio: await storage.generateOrderFolio(),
        customerId: data.customerId,
        orderDate: new Date(data.orderDate as unknown as string),
        notes: data.notes,
        lowMarginConfirmed: data.lowMarginConfirmed,
        createdBy: req.session.userId!,
        items: data.items as any,
      });
      return res.status(201).json(order);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/orders/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteOrder(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }
  });

  // GET /api/orders/:id/stock-check — pre-flight: qué ítems tienen stock insuficiente
  app.get("/api/orders/:id/stock-check", requireAuth, async (req, res) => {
    try {
      const issues = await storage.checkOrderStock(Number(req.params.id));
      return res.json(issues);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/orders/:id/approve", requireAuth, async (req, res) => {
    try {
      const decisions = req.body?.decisions as Record<number, "zero" | "rinde" | "prorate"> | undefined;
      const orderId = Number(req.params.id);
      // A-13: si el galpón nunca confirmó, el aviso de faltantes se calcula acá (con el original guardado, si lo hay)
      try {
        const cur = await storage.getOrder(orderId);
        if (cur && (cur as any).avisoFaltantes == null && (await storage.getOrderSnapshot(orderId))) {
          await storage.setAvisoFaltantes(orderId, storage.textoAvisoFaltantes(await storage.computeFaltantes(orderId)));
        }
      } catch (e: any) { console.error("[A-13] aviso faltantes al aprobar:", e.message); }
      const tApprove = Date.now();
      const order = await storage.approveOrder(orderId, req.session.userId!, decisions);
      console.log(`[tiempos] aprobar pedido ${orderId}: ${Date.now() - tApprove} ms`);
      // A-13: remito por WhatsApp + facturación. Fuera del camino crítico (29/10): arranca 2 s después de responder, así la
      // recarga de la pantalla no compite con el PDF ni con la subida a YCloud. Nunca rompe la aprobación.
      setTimeout(() => {
        enviarRemitoAuto(orderId).then((r) => { if (r.errores.length) console.error("[A-13] remito", orderId, r.errores.join(" | ")); }).catch((e) => console.error("[A-13] remito:", e.message));
        facturarTrasAprobar(orderId).catch((e) => console.error("[A-13] facturar tras aprobar:", e.message));
      }, 2000);
      return res.json(order);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // PATCH /api/orders/:id/invoice-number — update invoice number inline
  app.patch("/api/orders/:id/invoice-number", requireAuth, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { invoiceNumber } = req.body as { invoiceNumber?: string | null };
      await storage.updateOrderInvoiceNumber(id, invoiceNumber ?? null);
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // PATCH /api/orders/:id/remito-num — update remito number inline
  // A-13: envíos por WhatsApp desde el ERP — estado y reenvío
  app.get("/api/wa-outbound", requireAuth, async (req, res) => {
    const kind = String(req.query.kind ?? ""); const refId = Number(req.query.refId);
    if (!kind || !Number.isFinite(refId)) return res.status(400).json({ error: "kind y refId" });
    return res.json(await storage.listWaOutbound(kind, refId));
  });
  app.post("/api/orders/:id/send-remito", requireAuth, async (req, res) => {
    try { return res.json(await enviarRemitoAuto(Number(req.params.id), { force: true, manual: true })); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/invoices/:id/send", requireAuth, async (req, res) => {
    try { return res.json(await enviarFacturaAuto(Number(req.params.id), undefined, { force: true, manual: true })); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/credit-notes/:id/send", requireAuth, async (req, res) => {
    try { return res.json(await enviarNotaCreditoAuto(Number(req.params.id), { force: true })); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // Cola "Facturas a emitir"
  app.get("/api/invoice-queue", requireAuth, async (_req, res) => res.json(await storage.listInvoiceQueue()));
  app.post("/api/invoice-queue/:id/aprobar", requireAuth, async (req, res) => {
    try { return res.json(await aprobarEnCola(Number(req.params.id))); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/invoice-queue/:id/descartar", requireAuth, async (req, res) => {
    await storage.resolveInvoiceQueue(Number(req.params.id), "dismissed");
    return res.json({ ok: true });
  });
  // Mensajes automáticos (textos + plantillas de Meta)
  app.get("/api/message-templates", requireAuth, async (_req, res) => {
    await ensureMessageTemplates();
    const list = await storage.listMessageTemplates();
    const order = DEFAULT_TEMPLATES.map((d) => d.key);
    list.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    return res.json({ ycloud: ycloudConfigured(), templates: list.map((t) => ({ ...t, metaPreview: textoMeta(t.key, t.text).body })) });
  });
  app.put("/api/message-templates/:key", requireAuth, async (req, res) => {
    if (!esAdmin(req.session.userRole)) return res.status(403).json({ error: "Solo administrador" });
    try {
      const { text } = z.object({ text: z.string().min(5).max(1024) }).parse(req.body);
      const t = await storage.getMessageTemplate(req.params.key);
      if (!t) return res.status(404).json({ error: "Plantilla no encontrada" });
      await storage.updateMessageTemplate(req.params.key, { text });
      let publicado: { name: string; status: string } | null = null; let aviso: string | null = null;
      if (ycloudConfigured()) {
        try { publicado = await publicarPlantilla(req.params.key, `${req.protocol}://${req.get("host")}`); }
        catch (e: any) { aviso = `Texto guardado, pero no se pudo mandar a aprobar a Meta: ${e.message}`; }
      } else aviso = "Texto guardado. YCloud no está configurado en el ERP: no se mandó a aprobar a Meta.";
      return res.json({ ok: true, publicado, aviso });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/message-templates/:key/publicar", requireAuth, async (req, res) => {
    try { return res.json(await publicarPlantilla(req.params.key, `${req.protocol}://${req.get("host")}`)); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/message-templates/revisar", requireAuth, async (_req, res) => {
    try { await revisarPlantillas(); return res.json(await storage.listMessageTemplates()); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // A-13: aviso de faltantes que va en el mensaje del remito (editable antes de aprobar; vacío = sin aviso)
  app.patch("/api/orders/:id/aviso-faltantes", requireAuth, async (req, res) => {
    try {
      const body = z.object({ avisoFaltantes: z.string().max(1000).nullable() }).parse(req.body);
      await storage.setAvisoFaltantes(Number(req.params.id), body.avisoFaltantes ?? "");
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // "Pasar pedido": cambiar la fecha de entrega desde el detalle del pedido
  app.patch("/api/orders/:id/order-date", requireAuth, async (req, res) => {
    try {
      const { date } = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
      const r = await storage.updateOrderDate(Number(req.params.id), date);
      if (!r.ok) return res.status(400).json({ error: r.note });
      return res.json(r);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // IVA por pedido (26/11/2026): { ivaOverride: true | false | null }. null = vuelve a "según el cliente".
  app.patch("/api/orders/:id/iva", requireAuth, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const v = (req.body as { ivaOverride?: boolean | null }).ivaOverride;
      if (v !== null && typeof v !== "boolean") return res.status(400).json({ error: "ivaOverride debe ser true, false o null" });
      await storage.updateOrderIvaOverride(id, v);
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  app.patch("/api/orders/:id/remito-num", requireAuth, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { remitoNum } = req.body as { remitoNum?: number | null };
      await storage.updateOrderRemitoNum(id, remitoNum ?? null);
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // ─── Export ────────────────────────────────────────────────────────────────
  // Export all orders for a date as XLSX
  app.get("/api/orders/export", requireAuth, async (req, res) => {
    const date = req.query.date as string;
    if (!date) return res.status(400).json({ error: "date required" });

    const dayOrders = await storage.getOrders(date);
    const wb = XLSX.utils.book_new();
    const rows: any[][] = [];

    const headerBase = ["Cantidad", "Unidad", "Producto", "Precio Venta", "Total"];
    const headerIva = [...headerBase, "Total + IVA"];
    const headerPurchase = ["Precio Compra", "Total Compra", "Diferencia", "%"];

    for (const order of dayOrders) {
      const fullOrder = await storage.getOrder(order.id);
      if (!fullOrder) continue;
      const hasIva = hasIvaOn(fullOrder.customer, fullOrder.orderDate, fullOrder.ivaOverride);

      rows.push([`Cliente: ${fullOrder.customer.name}`, hasIva ? "Con IVA" : "Sin IVA", `Pedido: ${order.folio}`, `Fecha: ${new Date(fullOrder.orderDate).toLocaleDateString("es-MX")}`]);
      rows.push(hasIva ? [...headerIva, ...headerPurchase] : [...headerBase, ...headerPurchase]);

      for (const item of fullOrder.items) {
        const qty = parseFloat(item.quantity as string);
        const price = parseFloat(item.pricePerUnit as string);
        const cost = parseFloat(item.costPerUnit as string);
        const subtotal = qty * price;
        const ivaRate = ivaRateOf(item.product);
        const totalConIva = subtotal * (1 + ivaRate);
        const totalCompra = qty * cost;
        const base = hasIva ? subtotal * (1 + ivaRate) : subtotal;
        const diff = base - totalCompra;
        const pct = base > 0 ? ((diff / base) * 100).toFixed(1) + "%" : "0%";

        if (hasIva) {
          rows.push([qty, item.unit, item.product.name, price, subtotal, totalConIva, cost, totalCompra, diff, pct]);
        } else {
          rows.push([qty, item.unit, item.product.name, price, subtotal, cost, totalCompra, diff, pct]);
        }
      }

      const total = parseFloat(fullOrder.total);
      if (hasIva) {
        const totalIva = calcTotalConIva(fullOrder.items.map(i => ({ ivaRate: (i.product as any)?.ivaRate, pricePerUnit: i.pricePerUnit as string, quantity: i.quantity as string })));
        const totalCosto = fullOrder.items.reduce((s, i) => s + parseFloat(i.quantity as string) * parseFloat(i.costPerUnit as string), 0);
        const diff = totalIva - totalCosto;
        rows.push(["TOTAL", "", "", "", total, totalIva, "", totalCosto, diff, totalIva > 0 ? ((diff / totalIva) * 100).toFixed(1) + "%" : "0%"]);
      } else {
        const totalCosto = fullOrder.items.reduce((s, i) => s + parseFloat(i.quantity as string) * parseFloat(i.costPerUnit as string), 0);
        const diff = total - totalCosto;
        rows.push(["TOTAL", "", "", "", total, "", totalCosto, diff, total > 0 ? ((diff / total) * 100).toFixed(1) + "%" : "0%"]);
      }
      rows.push([]); // blank separator
    }

    const ws = XLSX.utils.aoa_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, `Pedidos ${date}`);
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Disposition", `attachment; filename="Pedidos-${date}.xlsx"`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    return res.send(buf);
  });

  // Export single order
  app.get("/api/orders/:id/export", requireAuth, async (req, res) => {
    const fullOrder = await storage.getOrder(Number(req.params.id));
    if (!fullOrder) return res.status(404).json({ error: "Not found" });

    const hasIva = hasIvaOn(fullOrder.customer, fullOrder.orderDate, fullOrder.ivaOverride);
    const wb = XLSX.utils.book_new();
    const rows: any[][] = [];

    rows.push([`Cliente: ${fullOrder.customer.name}`, hasIva ? "Con IVA" : "Sin IVA"]);
    rows.push([`Pedido: ${fullOrder.folio}`, `Fecha: ${new Date(fullOrder.orderDate).toLocaleDateString("es-MX")}`]);
    rows.push([]);

    const headerBase = ["Cantidad", "Unidad", "Producto", "Precio Venta", "Total"];
    const headerIva = [...headerBase, "Total + IVA"];
    const headerPurchase = ["Precio Compra", "Total Compra", "Diferencia", "%"];
    rows.push(hasIva ? [...headerIva, ...headerPurchase] : [...headerBase, ...headerPurchase]);

    for (const item of fullOrder.items) {
      const qty = parseFloat(item.quantity as string);
      const price = parseFloat(item.pricePerUnit as string);
      const cost = parseFloat(item.costPerUnit as string);
      const subtotal = qty * price;
      const ivaRate = ivaRateOf(item.product);
      const totalConIva = subtotal * (1 + ivaRate);
      const totalCompra = qty * cost;
      const base = hasIva ? totalConIva : subtotal;
      const diff = base - totalCompra;
      const pct = base > 0 ? ((diff / base) * 100).toFixed(1) + "%" : "0%";

      if (hasIva) {
        rows.push([qty, item.unit, item.product.name, price, subtotal, totalConIva, cost, totalCompra, diff, pct]);
      } else {
        rows.push([qty, item.unit, item.product.name, price, subtotal, cost, totalCompra, diff, pct]);
      }
    }

    const total = parseFloat(fullOrder.total);
    if (hasIva) {
      const totalIva = calcTotalConIva(fullOrder.items.map(i => ({ productName: i.product.name, pricePerUnit: i.pricePerUnit as string, quantity: i.quantity as string })));
      const totalCosto = fullOrder.items.reduce((s, i) => s + parseFloat(i.quantity as string) * parseFloat(i.costPerUnit as string), 0);
      const diff = totalIva - totalCosto;
      rows.push(["TOTAL", "", "", "", total, totalIva, "", totalCosto, diff, totalIva > 0 ? ((diff / totalIva) * 100).toFixed(1) + "%" : "0%"]);
    } else {
      const totalCosto = fullOrder.items.reduce((s, i) => s + parseFloat(i.quantity as string) * parseFloat(i.costPerUnit as string), 0);
      const diff = total - totalCosto;
      rows.push(["TOTAL", "", "", "", total, "", totalCosto, diff, total > 0 ? ((diff / total) * 100).toFixed(1) + "%" : "0%"]);
    }

    const ws = XLSX.utils.aoa_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, fullOrder.customer.name.slice(0, 31));
    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Disposition", `attachment; filename="Pedido-${fullOrder.folio}.xlsx"`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    return res.send(buf);
  });

  // ─── Black Pot Excel Export ────────────────────────────────────────────────
  app.post("/api/orders/export-blackpot-excel", requireAuth, async (req, res) => {
    try {
      const { orderIds } = z.object({ orderIds: z.array(z.number()).min(1) }).parse(req.body);
      const buf = await buildBlackPotWorkbook(orderIds);
      const today = new Date().toISOString().slice(0, 10);
      res.setHeader("Content-Disposition", `attachment; filename="BLACK_POT_${today}.xlsx"`);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      return res.send(buf);
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // ─── Remitos ───────────────────────────────────────────────────────────────
  app.get("/api/remitos/:id", requireAuth, async (req, res) => {
    const r = await storage.getRemito(Number(req.params.id));
    if (!r) return res.status(404).json({ error: "Not found" });
    return res.json(r);
  });

  // ─── Load List ─────────────────────────────────────────────────────────────
  app.get("/api/load-list/export", requireAuth, async (req, res) => {
    try {
      const date = req.query.date as string;
      if (!date) return res.status(400).json({ error: "date query param required" });
      const includeDrafts = req.query.includeDrafts !== "0";
      const data = await storage.getLoadListByDate(date, includeDrafts);
      const XLSX = await import("xlsx");
      const wb = XLSX.utils.book_new();

      // Sheet 1: Carga
      const cargaData = [
        ["Producto", "Unidad", "Total Pedido", "Stock Disponible", "Diferencia", "Clientes"],
        ...data.rows.map((r) => [r.productName, r.unit, r.totalQty, r.stockQty, r.diffQty, r.customersCount]),
      ];
      const ws1 = XLSX.utils.aoa_to_sheet(cargaData);
      XLSX.utils.book_append_sheet(wb, ws1, "Carga");

      // Sheet 2: Detalle por cliente
      const detailRows: (string | number)[][] = [["Cliente", "Pedido", "Producto", "Unidad", "Cantidad"]];
      for (const p of data.pending) {
        detailRows.push([p.customerName, p.orderFolio, p.rawText, p.unit ?? "", p.qty ?? ""]);
      }
      const ws2 = XLSX.utils.aoa_to_sheet(detailRows);
      XLSX.utils.book_append_sheet(wb, ws2, "Detalle por Cliente");

      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Disposition", `attachment; filename="lista-carga-${date}.xlsx"`);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      return res.send(buf);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Export "lista de compra" — solo faltantes, agrupados por categoría, listo para imprimir
  app.get("/api/load-list/export-compra", requireAuth, async (req, res) => {
    try {
      const date = req.query.date as string;
      if (!date) return res.status(400).json({ error: "date query param required" });
      const data = await storage.getLoadListByDate(date, true);

      // Filas "duda" que el usuario confirmó como ya cubiertas por stock (key = productId-unit) → excluir
      const excludeSet = new Set(((req.query.exclude as string) || "").split(",").filter(Boolean));

      // Solo filas con faltante real (diffQty < 0), salvo las confirmadas como cubiertas
      const shortages = data.rows.filter((r) => r.diffQty < 0 && !excludeSet.has(`${r.productId}-${r.unit}`));

      const CATEGORY_ORDER = [
        "Fruta", "Verdura", "Hortaliza Liviana", "Hortaliza Pesada", "Hongos/Hierbas", "Huevos",
      ];
      // Agrupar por categoría
      const byCategory = new Map<string, typeof shortages>();
      for (const cat of CATEGORY_ORDER) byCategory.set(cat, []);
      for (const row of shortages) {
        const cat = CATEGORY_ORDER.includes(row.category) ? row.category : "Verdura";
        byCategory.get(cat)!.push(row);
      }

      const [d, m, y] = date.split("-").reverse();
      const dateLabel = `${d}/${m}/${y}`;

      const wb = new ExcelJS.Workbook();
      wb.creator = "AgroLogix ERP";
      const ws = wb.addWorksheet("Lista de Compra");

      ws.columns = [
        { width: 30 },  // PRODUCTO
        { width: 10 },  // UNIDAD
        { width: 12 },  // CANTIDAD (a comprar, consolidado)
        { width: 26 },  // PEDIDO (desglose por unidad, informativo)
      ];

      // Fila título
      const titleRow = ws.addRow([`LISTA DE COMPRA — ${dateLabel}`, "", "", ""]);
      ws.mergeCells(`A${titleRow.number}:D${titleRow.number}`);
      titleRow.getCell(1).font = { name: "Arial", bold: true, size: 13 };
      titleRow.getCell(1).alignment = { horizontal: "center" };
      titleRow.height = 22;
      titleRow.commit();

      // Fila vacía
      ws.addRow([]).commit();

      // Colores por categoría
      const CAT_COLORS: Record<string, string> = {
        "Fruta":              "FFFCE4EC",
        "Verdura":            "FFE8F5E9",
        "Hortaliza Liviana":  "FFE3F2FD",
        "Hortaliza Pesada":   "FFEDE7F6",
        "Hongos/Hierbas":     "FFFFF8E1",
        "Huevos":             "FFFFF3E0",
      };
      const CAT_TEXT: Record<string, string> = {
        "Fruta":              "FF880E4F",
        "Verdura":            "FF1B5E20",
        "Hortaliza Liviana":  "FF0D47A1",
        "Hortaliza Pesada":   "FF4A148C",
        "Hongos/Hierbas":     "FFF57F17",
        "Huevos":             "FFE65100",
      };

      for (const cat of CATEGORY_ORDER) {
        const rows = byCategory.get(cat) ?? [];
        if (rows.length === 0) continue;

        // Encabezado de categoría
        const catRow = ws.addRow([cat.toUpperCase(), "", "", ""]);
        ws.mergeCells(`A${catRow.number}:D${catRow.number}`);
        catRow.getCell(1).font = { name: "Arial", bold: true, size: 10, color: { argb: CAT_TEXT[cat] ?? "FF000000" } };
        catRow.getCell(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: CAT_COLORS[cat] ?? "FFF5F5F5" } };
        catRow.getCell(1).alignment = { horizontal: "left", indent: 1 };
        catRow.height = 16;
        catRow.commit();

        // Encabezados de columna
        const hRow = ws.addRow(["PRODUCTO", "UNIDAD", "CANTIDAD", "PEDIDO"]);
        hRow.eachCell((cell) => {
          cell.font = { name: "Arial", bold: true, size: 9 };
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE0E0E0" } };
          cell.alignment = { horizontal: "center" };
          cell.border = { bottom: { style: "thin", color: { argb: "FFBDBDBD" } } };
        });
        hRow.height = 14;
        hRow.commit();

        // Items
        for (const row of rows.sort((a, b) => a.productName.localeCompare(b.productName))) {
          // Valor exacto con 2 decimales para TODAS las unidades (incl. envases).
          // Sin Math.ceil: un faltante de 0.5 cajón debe mostrarse 0.5, no redondear a 1.
          const toBuy = Math.abs(row.diffQty);
          const qtyValue = parseFloat(toBuy.toFixed(2));

          // Desglose informativo del pedido por unidad (solo si se pidió en >1 unidad)
          const dbu = (row as any).demandByUnit as Array<{ unit: string; qty: number }> | undefined;
          const pedidoStr = dbu && dbu.length > 1
            ? dbu.map((d) => `${Number(d.qty.toFixed(2))} ${d.unit.toLowerCase()}`).join(" + ")
            : "";

          const itemRow = ws.addRow([row.productName, row.unit, qtyValue, pedidoStr]);
          itemRow.getCell(1).font = { name: "Arial", size: 10 };
          itemRow.getCell(2).font = { name: "Arial", size: 10 };
          itemRow.getCell(2).alignment = { horizontal: "center" };
          itemRow.getCell(3).font = { name: "Arial", bold: true, size: 10 };
          itemRow.getCell(3).alignment = { horizontal: "right" };
          if (row.unit.toUpperCase() === "KG") {
            itemRow.getCell(3).numFmt = '#,##0.00" KG"';
          } else {
            // 0.## → muestra decimales exactos sin redondear (0.5 → "0.5", 2 → "2")
            itemRow.getCell(3).numFmt = `#,##0.##" ${row.unit}"`;
          }
          itemRow.getCell(4).font = { name: "Arial", size: 9, color: { argb: "FF757575" } };
          itemRow.getCell(4).alignment = { horizontal: "left" };
          itemRow.height = 15;
          itemRow.commit();
        }

        // Separador
        ws.addRow([]).commit();
      }

      const buf = Buffer.from(await wb.xlsx.writeBuffer());
      res.setHeader("Content-Disposition", `attachment; filename="lista-compra-${date}.xlsx"`);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      return res.send(buf);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/load-list", requireAuth, async (req, res) => {
    try {
      const date = req.query.date as string;
      if (!date) return res.status(400).json({ error: "date query param required" });
      const includeDrafts = req.query.includeDrafts !== "0";
      return res.json(await storage.getLoadListByDate(date, includeDrafts));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Cuentas Corrientes ─────────────────────────────────────────────────────

  // GET /api/ar/pending-orders/:customerId — orders available to link to a payment
  app.get("/api/ar/pending-orders/:customerId", requireAuth, async (req, res) => {
    try {
      const customerId = Number(req.params.customerId);
      const result = await storage.getPendingOrdersForCustomer(customerId);
      return res.json(result);
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // Helper: parse dateFrom/dateTo OR month/year from query
  function parseCCDateRange(query: Record<string, any>): { startDate: string; endDate: string } | null {
    if (query.dateFrom && query.dateTo) {
      return { startDate: query.dateFrom as string, endDate: query.dateTo as string };
    }
    const month = parseInt(query.month as string);
    const year = parseInt(query.year as string);
    if (!month || !year || month < 1 || month > 12) return null;
    const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
    const endMonth = month === 12 ? 1 : month + 1;
    const endYear = month === 12 ? year + 1 : year;
    const endDate = `${endYear}-${String(endMonth).padStart(2, "0")}-01`;
    return { startDate, endDate };
  }

  // GET /api/ar/cc/summary?month=2&year=2026  OR  ?dateFrom=2026-03-01&dateTo=2026-03-08
  app.get("/api/ar/cc/summary", requireAuth, async (req, res) => {
    try {
      const range = parseCCDateRange(req.query as Record<string, any>);
      if (!range) return res.status(400).json({ error: "Invalid date params" });
      const data = await storage.getCCSummary(range.startDate, range.endDate);
      return res.json(data);
    } catch (e: any) {
      console.error("CC summary error:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  // GET /api/ar/cc/customer/:id?month=2&year=2026  OR  ?dateFrom=...&dateTo=...
  app.get("/api/ar/cc/customer/:id", requireAuth, async (req, res) => {
    try {
      const customerId = Number(req.params.id);
      const range = parseCCDateRange(req.query as Record<string, any>);
      if (!range) return res.status(400).json({ error: "Invalid date params" });
      const data = await storage.getCCCustomerDetail(customerId, range.startDate, range.endDate);
      if (!data) return res.status(404).json({ error: "Customer not found" });
      return res.json(data);
    } catch (e: any) {
      console.error("CC customer detail error:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  // 15/12/2026: notas de débito / crédito en la CC (comprobantes emitidos fuera del sistema). Ver storage.getNotasCC.
  app.get("/api/ar/notas/:customerId", requireAuth, async (req, res) => {
    try { return res.json(await storage.getNotasCC(Number(req.params.customerId))); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.post("/api/ar/notas", requireAuth, async (req, res) => {
    try {
      const b = req.body as { customerId?: number; tipo?: string; fecha?: string; numero?: string; concepto?: string; total?: number | string };
      const customerId = Number(b.customerId), total = parseFloat(String(b.total));
      const tipo = b.tipo === "NC" ? "NC" : b.tipo === "ND" ? "ND" : null;
      if (!customerId || !tipo) return res.status(400).json({ error: "customerId y tipo (ND o NC) son obligatorios" });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha ?? ""))) return res.status(400).json({ error: "Fecha inválida (YYYY-MM-DD)" });
      if (!String(b.numero ?? "").trim()) return res.status(400).json({ error: "Falta el número de comprobante" });
      if (!(total > 0)) return res.status(400).json({ error: "El importe tiene que ser mayor a 0" });
      const id = await storage.createNotaCC({ customerId, tipo, fecha: String(b.fecha), numero: String(b.numero).trim(), concepto: String(b.concepto ?? "").trim() || null, total }, req.session.userId ?? null);
      return res.json({ id });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/ar/notas/:id", requireAuth, async (req, res) => {
    try { await storage.deleteNotaCC(Number(req.params.id)); return res.json({ ok: true }); }
    catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // POST /api/payments
  app.post("/api/payments", requireAuth, async (req, res) => {
    try {
      const data = insertPaymentSchema.parse(req.body);
      const errFecha = errorFechaPago(data.date);
      if (errFecha) return res.status(400).json({ error: errFecha });
      const orderIds: number[] = Array.isArray(req.body.orderIds)
        ? (req.body.orderIds as unknown[]).map(Number).filter((n) => !isNaN(n))
        : [];
      // 15/12: notas de débito/crédito elegidas en el cobro. NC = crédito a favor (agranda lo que se puede
      // imputar a remitos); ND = se cobra primero, como un remito más. Lo vinculado a notas se descuenta del
      // pago antes de repartir entre remitos.
      const notaIds: number[] = Array.isArray(req.body.notaIds)
        ? (req.body.notaIds as unknown[]).map(Number).filter((n) => !isNaN(n) && n > 0)
        : [];

      // Pago con cheque(s): nuevo formato = array `cheques` [{monto, fechaCobro, numero}].
      // Validar ANTES de crear el pago que la suma de los cheques = monto total (no dejar pago huérfano).
      const chequesList: { monto: number; fechaCobro: string; numero?: string }[] =
        Array.isArray(req.body.cheques)
          ? (req.body.cheques as any[]).map(c => ({ monto: parseFloat(String(c.monto)), fechaCobro: String(c.fechaCobro ?? ""), numero: c.numero }))
          : [];
      if (data.method === "CHEQUE" && chequesList.length > 0) {
        if (chequesList.some(c => !c.fechaCobro)) return res.status(400).json({ error: "Cada cheque necesita su fecha de cobro" });
        if (chequesList.some(c => !(c.monto > 0))) return res.status(400).json({ error: "Cada cheque necesita un monto válido" });
        const suma = chequesList.reduce((s, c) => s + c.monto, 0);
        const total = parseFloat(String(data.amount));
        if (Math.abs(suma - total) > 0.01) {
          return res.status(400).json({ error: `La suma de los cheques ($${Math.round(suma).toLocaleString("es-AR")}) no coincide con el total del pago ($${Math.round(total).toLocaleString("es-AR")}). Diferencia: $${Math.round(Math.abs(suma - total)).toLocaleString("es-AR")}.` });
        }
      }

      // Pago compuesto: array `lines` [{method, monto, numero?, fechaCobro?, cuentaId?}] — generaliza el
      // multi-cheque a métodos mezclados (efectivo + transferencia + cheques). Σ líneas debe = total.
      const linesList: { method: string; monto: number; numero?: string; fechaCobro?: string; cuentaId: number | null }[] =
        Array.isArray(req.body.lines)
          ? (req.body.lines as any[]).map(l => ({
              method: String(l.method ?? "EFECTIVO"),
              monto: parseFloat(String(l.monto)),
              numero: l.numero,
              fechaCobro: l.fechaCobro ? String(l.fechaCobro) : undefined,
              cuentaId: l.cuentaId != null ? Number(l.cuentaId) : null,
            }))
          : [];
      if (linesList.length > 0) {
        if (linesList.some(l => !(l.monto > 0))) return res.status(400).json({ error: "Cada línea de pago necesita un monto válido" });
        if (linesList.some(l => l.method === "CHEQUE" && !l.fechaCobro)) return res.status(400).json({ error: "Cada cheque necesita su fecha de cobro" });
        const suma = linesList.reduce((s, l) => s + l.monto, 0);
        const total = parseFloat(String(data.amount));
        if (Math.abs(suma - total) > 0.01) {
          return res.status(400).json({ error: `La suma de las líneas ($${Math.round(suma).toLocaleString("es-AR")}) no coincide con el total del pago ($${Math.round(total).toLocaleString("es-AR")}). Diferencia: $${Math.round(Math.abs(suma - total)).toLocaleString("es-AR")}.` });
        }
        // Método del pago: único si todas las líneas comparten método; MIXTO si hay varios
        const distinct = Array.from(new Set(linesList.map(l => l.method)));
        (data as any).method = distinct.length === 1 ? distinct[0] : "MIXTO";
      }

      // Tomar snapshot del estado pendiente ANTES de crear el pago para calcular
      // montos exactos por remito sin interferencia del nuevo pago en el pool FIFO.
      // Anti-duplicado (09/12/2026): si ya hay un pago a mano del mismo cliente por el mismo importe en ±7 días,
      // avisar (409 + coincidencias) salvo que el usuario confirme con force=true. Retención/diferencia no se controlan.
      if (req.body.force !== true && !["RETENCION", "DIFERENCIA"].includes(String(data.method))) {
        const coincidencias = await storage.getCoincidenciasPago({ tipo: "cliente", entityId: data.customerId, amount: parseFloat(String(data.amount)), date: String(data.date).slice(0, 10) });
        if (coincidencias.length > 0) return res.status(409).json({ error: "Ya existe un pago igual", coincidencias });
      }

      const pendingSnapshot = await storage.getPendingOrdersForCustomer(data.customerId);

      const payment = await storage.createPayment(data, req.session.userId!);

      let remaining = parseFloat(String(data.amount));
      if (notaIds.length > 0) {
        const notas = await storage.getNotasCC(data.customerId);
        const sel = notaIds.flatMap((id) => { const n = notas.find((x: { id: number }) => x.id === id); return n ? [n] : []; });
        const links: { notaId: number; amount: number }[] = [];
        for (const n of sel.filter((n) => n.tipo === "NC")) {
          if (n.pendiente < 0) { links.push({ notaId: n.id, amount: n.pendiente }); remaining -= n.pendiente; }
        }
        for (const n of sel.filter((n) => n.tipo === "ND")) {
          const x = Math.min(remaining, Math.max(0, n.pendiente));
          if (x > 0) { links.push({ notaId: n.id, amount: x }); remaining -= x; }
        }
        await storage.linkPaymentToNotas(payment.id, links);
        remaining = Math.round(remaining * 100) / 100;
      }

      if (orderIds.length > 0) {
        // Calcular cuánto de este pago se aplica a cada remito seleccionado
        const pendingMap = new Map(
          pendingSnapshot.map((o) => [o.id, Math.max(0, parseFloat(o.total) - parseFloat(o.paidAmount))]),
        );
        const pendingOrderMap = new Map(pendingSnapshot.map((o) => [o.id, o]));

        // Ordenar seleccionados por fecha (más viejo primero)
        const sortedIds = [...orderIds].sort((a, b) => {
          const pA = pendingOrderMap.get(a);
          const pB = pendingOrderMap.get(b);
          if (!pA && !pB) return a - b;
          if (!pA) return 1;
          if (!pB) return -1;
          if (pA.orderDate < pB.orderDate) return -1;
          if (pA.orderDate > pB.orderDate) return 1;
          return a - b;
        });

        const amounts = new Map<number, number>();
        for (const orderId of sortedIds) {
          if (remaining <= 0) break;
          const orderRem = pendingMap.get(orderId) ?? 0;
          const toApply = Math.min(remaining, orderRem);
          if (toApply > 0) {
            amounts.set(orderId, toApply);
            remaining -= toApply;
          }
        }

        await storage.linkPaymentToOrders(payment.id, orderIds, amounts);
      } else if (remaining > 0) {
        // Auto-aplicar: vincular al pedido más viejo primero hasta cubrir el monto
        await storage.autoApplyPaymentToOrders(payment.id, data.customerId, remaining, pendingSnapshot);
      }
      if (linesList.length > 0) {
        // ── Pago compuesto: una fila payment_lines por línea. Cheques → cartera; efectivo/transf →
        //    movimiento de cuenta propio (origenTipo "cobro_linea" para poder revertir al borrar). ──
        const customer = await storage.getCustomer(data.customerId);
        const contraparte = customer?.name ?? "Cliente";
        const allCuentas = await storage.getCuentasFinancieras();
        const chequeCuenta = (allCuentas as any[]).find((c: any) => c.tipo === "cheque");
        for (const l of linesList) {
          if (l.method === "CHEQUE") {
            const cheque = await storage.createCheque({
              tipo: "recibido", monto: l.monto, fechaCobro: l.fechaCobro!,
              numero: (l.numero ?? "").toString().trim() || null, estado: "en_cartera",
              contraparte, notas: data.notes ?? null, paymentId: payment.id,
            });
            await storage.createPaymentLine({ paymentId: payment.id, method: "CHEQUE", amount: l.monto, chequeId: cheque.id });
            if (chequeCuenta) {
              await storage.createMovimientoCuenta({
                cuentaId: chequeCuenta.id, signo: "ingreso", monto: l.monto,
                concepto: `Cheque de ${contraparte}`, origenTipo: "cheque_recibido", origenId: String(cheque.id),
              });
            }
          } else {
            const linea = await storage.createPaymentLine({ paymentId: payment.id, method: l.method, amount: l.monto, cuentaId: l.cuentaId });
            if (l.cuentaId) {
              await storage.createMovimientoCuenta({
                cuentaId: l.cuentaId, signo: "ingreso", monto: l.monto,
                concepto: `Cobro cliente (${l.method.toLowerCase()})`, origenTipo: "cobro_linea", origenId: String(linea.id),
              });
            }
          }
        }
      } else {
        // ── Pago simple (un método): camino legacy intacto ──
        // Ajustar saldo de cuenta si cuentaId fue indicado (solo banco/efectivo, nunca MP)
        const cuentaId = req.body.cuentaId ? Number(req.body.cuentaId) : null;
        if (cuentaId) {
          await storage.createMovimientoCuenta({
            cuentaId, signo: "ingreso", monto: parseFloat(String(data.amount)),
            concepto: `Cobro cliente`, origenTipo: "cobro", origenId: String(payment.id),
          });
        }
        // Si pago con cheque(s): crear N cheques recibidos (cada uno su monto/fecha/número),
        // vinculados al pago (payment_id) y en cartera. Acepta el array `cheques` (nuevo) o el
        // legacy `chequeInfo` (un cheque por el total). El payment sigue siendo UNO (total).
        if (data.method === "CHEQUE") {
          const lista = chequesList.length > 0
            ? chequesList
            : (req.body.chequeInfo?.fechaCobro
                ? [{ monto: parseFloat(String(data.amount)), fechaCobro: req.body.chequeInfo.fechaCobro, numero: req.body.chequeInfo.numero }]
                : []);
          if (lista.length > 0) {
            const customer = await storage.getCustomer(data.customerId);
            const contraparte = customer?.name ?? "Cliente";
            const allCuentas = await storage.getCuentasFinancieras();
            const chequeCuenta = (allCuentas as any[]).find((c: any) => c.tipo === "cheque");
            for (const c of lista) {
              const cheque = await storage.createCheque({
                tipo: "recibido",
                monto: c.monto,
                fechaCobro: c.fechaCobro,
                numero: (c.numero ?? "").toString().trim() || null,
                estado: "en_cartera",
                contraparte,
                notas: data.notes ?? null,
                paymentId: payment.id,
              });
              if (chequeCuenta) {
                await storage.createMovimientoCuenta({
                  cuentaId: chequeCuenta.id, signo: "ingreso", monto: c.monto,
                  concepto: `Cheque de ${contraparte}`,
                  origenTipo: "cheque_recibido", origenId: String(cheque.id),
                });
              }
            }
          }
        }
      }
      return res.json(payment);
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }
  });

  // PATCH /api/payments/:id
  app.patch("/api/payments/:id", requireAuth, async (req, res) => {
    try {
      const { date, amount, method, notes } = req.body;
      if (!date || !amount || !method) return res.status(400).json({ error: "date, amount and method required" });
      const errFecha = errorFechaPago(date);
      if (errFecha) return res.status(400).json({ error: errFecha });
      const updated = await storage.updatePayment(Number(req.params.id), { date, amount: String(amount), method, notes: notes ?? null });
      return res.json(updated);
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // DELETE /api/payments/:id
  app.delete("/api/payments/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteMovimientoCuentaByOrigen("cobro", req.params.id);
      await storage.deletePayment(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // POST /api/withholdings
  app.post("/api/withholdings", requireAuth, async (req, res) => {
    try {
      const data = insertWithholdingSchema.parse(req.body);
      const w = await storage.createWithholding(data, req.session.userId!);
      return res.json(w);
    } catch (e: any) {
      return res.status(400).json({ error: e.message });
    }
  });

  // DELETE /api/withholdings/:id
  app.delete("/api/withholdings/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteWithholding(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

  // GET /api/ar/cc/export?month=2&year=2026
  app.get("/api/ar/cc/export", requireAuth, async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);
      if (!month || !year) return res.status(400).json({ error: "Invalid params" });

      const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
      const endMonth = month === 12 ? 1 : month + 1;
      const endYear = month === 12 ? year + 1 : year;
      const endDate = `${endYear}-${String(endMonth).padStart(2, "0")}-01`;
      const data = await storage.getCCSummary(startDate, endDate);
      const monthName = new Date(year, month - 1, 1).toLocaleString("es-AR", { month: "long", year: "numeric" });

      const wb = XLSX.utils.book_new();

      // Sheet 1: main table
      const sheet1Data = [
        ["Cliente", "Saldo Mes Anterior", "Facturación", "Cobranza", "Retenciones", "Saldo", "% del Fiado"],
        ...data.customers.map((r) => [
          r.customerName,
          r.saldoMesAnterior,
          r.facturacion,
          r.cobranza,
          r.retenciones,
          r.saldo,
          parseFloat(r.pctFiado.toFixed(2)),
        ]),
        ["TOTAL", data.totals.saldoMesAnterior, data.totals.facturacion, data.totals.cobranza, data.totals.retenciones, data.totals.saldo, ""],
      ];
      const ws1 = XLSX.utils.aoa_to_sheet(sheet1Data);
      XLSX.utils.book_append_sheet(wb, ws1, "Cuentas Corrientes");

      // Sheet 2: summary
      const sheet2Data = [
        [`Resumen ${monthName}`],
        [],
        ["Período", "Venta"],
        ...data.semanas.map((s) => [`${s.label} (${s.start}-${s.end})`, s.total]),
        [],
        ["Venta del Mes", data.ventaMes],
        ["Bultos Mes", data.bultosMes],
        ["Promedio Venta x Día", data.promedioDia],
        ["Ganancia Bruta Mes", data.gananciaMes],
        ["Promedio Ganancia x Día", data.promedioGanancia],
        ["Margen Bruto %", parseFloat(data.margenPct.toFixed(2)) + "%"],
      ];
      const ws2 = XLSX.utils.aoa_to_sheet(sheet2Data);
      XLSX.utils.book_append_sheet(wb, ws2, "Resumen");

      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="CC-${monthName}.xlsx"`);
      return res.send(buf);
    } catch (e: any) {
      console.error("CC export error:", e);
      return res.status(500).json({ error: e.message });
    }
  });

  // ─── Suppliers CRUD ────────────────────────────────────────────────────────────
  app.get("/api/suppliers", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getSuppliers());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/suppliers/:id", requireAuth, async (req, res) => {
    try {
      const s = await storage.getSupplier(Number(req.params.id));
      if (!s) return res.status(404).json({ error: "Not found" });
      return res.json(s);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/suppliers", requireAuth, async (req, res) => {
    try {
      const data = insertSupplierSchema.parse(req.body);
      return res.json(await storage.createSupplier(data));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.patch("/api/suppliers/:id", requireAuth, async (req, res) => {
    try {
      const data = insertSupplierSchema.partial().parse(req.body);
      return res.json(await storage.updateSupplier(Number(req.params.id), data));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/suppliers/:id", requireAuth, async (req, res) => {
    try {
      await storage.deactivateSupplier(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── AP CC ─────────────────────────────────────────────────────────────────────
  // GET /api/ap/cc/summary?month=2&year=2026  OR  ?dateFrom=...&dateTo=...
  app.get("/api/ap/cc/summary", requireAuth, async (req, res) => {
    try {
      const range = parseCCDateRange(req.query as Record<string, any>);
      if (!range) return res.status(400).json({ error: "Invalid date params" });
      return res.json(await storage.getAPCCSummary(range.startDate, range.endDate));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // GET /api/ap/cc/export?month=2&year=2026 — resumen CC proveedores en XLSX
  app.get("/api/ap/cc/export", requireAuth, async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);
      if (!month || !year) return res.status(400).json({ error: "Invalid params" });
      const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
      const endMonth = month === 12 ? 1 : month + 1;
      const endYear = month === 12 ? year + 1 : year;
      const endDate = `${endYear}-${String(endMonth).padStart(2, "0")}-01`;
      const data = await storage.getAPCCSummary(startDate, endDate);
      const monthName = new Date(year, month - 1, 1).toLocaleString("es-AR", { month: "long", year: "numeric" });

      const wb = XLSX.utils.book_new();
      const sheetData = [
        ["Proveedor", "Saldo Anterior", "Facturación", "Pagos", "Saldo Actual", "% Deuda"],
        ...data.suppliers.map((r) => [
          r.supplierName, r.saldoMesAnterior, r.facturacion, r.cobranza, r.saldo,
          parseFloat(r.pct.toFixed(2)),
        ]),
        ["TOTAL", data.totals.saldoMesAnterior, data.totals.facturacion, data.totals.cobranza, data.totals.saldo, ""],
      ];
      const ws = XLSX.utils.aoa_to_sheet(sheetData);
      XLSX.utils.book_append_sheet(wb, ws, "CC Proveedores");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="CC-Proveedores-${monthName}.xlsx"`);
      return res.send(buf);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/ap/cc/:supplierId", requireAuth, async (req, res) => {
    try {
      const supplierId = Number(req.params.supplierId);
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);
      if (!month || !year) return res.status(400).json({ error: "month/year required" });
      return res.json(await storage.getAPCCSupplierDetail(supplierId, month, year));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/ap/payments", requireAuth, async (req, res) => {
    try {
      const data = insertSupplierPaymentSchema.parse(req.body);
      const errFecha = errorFechaPago(data.date);
      if (errFecha) return res.status(400).json({ error: errFecha });
      // Endoso de cheque de cartera: si no se cargó nota, auto-describir el pago con el
      // cheque endosado (contraparte + Nº) para poder identificarlo en la CC del proveedor.
      const chequeInfo0 = req.body.chequeInfo as { tipo?: string; chequeCarteraId?: number } | undefined;
      if (data.method === "CHEQUE" && chequeInfo0?.tipo === "cartera" && chequeInfo0.chequeCarteraId
          && !(data.notes && data.notes.trim())) {
        const chs = await storage.getCheques();
        const ch = (chs as any[]).find((c) => c.id === chequeInfo0.chequeCarteraId);
        if (ch) data.notes = `Cheque ${ch.contraparte} endosado${ch.numero ? ` Nº${ch.numero}` : ""}`;
      }
      // Anti-duplicado (09/12/2026): mismo proveedor, mismo importe, ±7 días → 409 salvo force=true.
      if (req.body.force !== true) {
        const coincidencias = await storage.getCoincidenciasPago({ tipo: "proveedor", entityId: data.supplierId, amount: parseFloat(String(data.amount)), date: String(data.date).slice(0, 10) });
        if (coincidencias.length > 0) return res.status(409).json({ error: "Ya existe un pago igual", coincidencias });
      }
      const payment = await storage.createSupplierPayment(data, req.session.userId!);
      // Imputar a las compras elegidas (purchaseIds[]) o FIFO sobre todas si no se eligió ninguna.
      // Si el pago apunta a una compra puntual (purchaseId), esa imputación la maneja el netting legacy.
      if (!data.purchaseId) {
        const purchaseIds: number[] = Array.isArray(req.body.purchaseIds)
          ? (req.body.purchaseIds as unknown[]).map(Number).filter((n) => !isNaN(n))
          : [];
        await storage.applySupplierPaymentToPurchases(payment.id, data.supplierId, parseFloat(String(data.amount)), purchaseIds);
      }
      const cuentaId = req.body.cuentaId ? Number(req.body.cuentaId) : null;
      if (cuentaId) {
        await storage.createMovimientoCuenta({
          cuentaId, signo: "egreso", monto: parseFloat(String(data.amount)),
          concepto: `Pago proveedor`, origenTipo: "pago", origenId: String(payment.id),
        });
      }
      // Circuito cheques para pagos a proveedores
      if (data.method === "CHEQUE") {
        const chequeInfo = req.body.chequeInfo as {
          tipo?: "cartera" | "propio"; chequeCarteraId?: number; fechaCobro?: string; numero?: string;
        } | undefined;
        const allCuentas = await storage.getCuentasFinancieras();
        const chequeCuenta = (allCuentas as any[]).find((c: any) => c.tipo === "cheque");

        if (chequeInfo?.tipo === "cartera" && chequeInfo.chequeCarteraId) {
          // Endosar cheque de cartera (vinculado al pago para poder revertir si se borra)
          await storage.patchCheque(chequeInfo.chequeCarteraId, { estado: "endosado", supplierPaymentId: payment.id });
          if (chequeCuenta) {
            const supplier = await storage.getSupplier(data.supplierId);
            await storage.createMovimientoCuenta({
              cuentaId: chequeCuenta.id, signo: "egreso",
              monto: parseFloat(String(data.amount)),
              concepto: `Cheque endosado a ${supplier?.name ?? "proveedor"}`,
              origenTipo: "cheque_endosado", origenId: String(chequeInfo.chequeCarteraId),
            });
          }
        } else if (chequeInfo?.tipo === "propio" && chequeInfo.fechaCobro) {
          // Cheque propio: crear obligacion + cheque emitido (Galicia no baja hasta pagar la obligacion)
          const supplier = await storage.getSupplier(data.supplierId);
          const supplierName = supplier?.name ?? "Proveedor";
          const numeroCheque = chequeInfo.numero?.trim() || null;
          const obs = await storage.createObligaciones([{
            concepto: numeroCheque
              ? `Cheque propio Nº${numeroCheque} — ${supplierName}`
              : `Cheque propio — ${supplierName}`,
            tipo: "proveedor",
            monto: parseFloat(String(data.amount)),
            fechaVencimiento: chequeInfo.fechaCobro,
            notas: data.notes ?? null,
          }]);
          await storage.createCheque({
            tipo: "emitido",
            numero: numeroCheque, // número del talonario — clave para cruzar con ECHEQ de Galicia
            monto: parseFloat(String(data.amount)),
            fechaCobro: chequeInfo.fechaCobro,
            estado: "en_cartera",
            contraparte: supplierName,
            supplierId: data.supplierId, // vínculo por ID (contraparte se mantiene por compat)
            obligacionId: obs[0].id,
            supplierPaymentId: payment.id, // permite limpiar cheque+obligación si se borra el pago
          });
        }
      }
      return res.json(payment);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/ap/payments/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteMovimientoCuentaByOrigen("pago", req.params.id);
      await storage.deleteSupplierPayment(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/ap/pending-purchases/:supplierId", requireAuth, async (req, res) => {
    try {
      const excludePaymentId = req.query.excludePaymentId ? Number(req.query.excludePaymentId) : undefined;
      return res.json(await storage.getPendingPurchasesForSupplier(Number(req.params.supplierId), excludePaymentId));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Re-imputar un pago EXISTENTE a compras elegidas a mano (reasignar; sin tocar el saldo).
  // Reescribe sus supplier_payment_purchase_links según purchaseIds[] (reparte por fecha, parcial la última).
  app.post("/api/ap/payments/:id/impute", requireAuth, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const purchaseIds: number[] = Array.isArray(req.body.purchaseIds)
        ? (req.body.purchaseIds as unknown[]).map(Number).filter((n) => !isNaN(n))
        : [];
      const pay = await storage.getSupplierPaymentById(id);
      if (!pay) return res.status(404).json({ error: "Pago no encontrado" });
      await storage.applySupplierPaymentToPurchases(id, pay.supplierId, parseFloat(String(pay.amount)), purchaseIds);
      return res.json({ ok: true, imputadas: purchaseIds.length });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // Quitar la imputación de un pago (borra los links; NO borra el pago; saldo intacto). Reversible.
  app.post("/api/ap/payments/:id/clear-imputacion", requireAuth, async (req, res) => {
    try {
      await storage.clearSupplierPaymentImputation(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/ap/empties/:supplierId", requireAuth, async (req, res) => {
    try {
      return res.json(await storage.getSupplierEmptiesDetail(Number(req.params.supplierId)));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Vendedor ───────────────────────────────────────────────────────────────
  app.get("/api/vendedor/dashboard", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const { from, to } = req.query as { from?: string; to?: string };
      if (!from || !to) return res.status(400).json({ error: "from and to are required" });

      // 17/11: "Total ventas" del vendedor en NETO sin IVA (pedido de Joaquín). Antes iba con IVA.
      const salesRow = await db.execute(drizzleSql`
        SELECT
          COALESCE(SUM(
            CASE
              WHEN oi.price_per_unit::numeric = 0 THEN 0
              ELSE oi.quantity::numeric * oi.price_per_unit::numeric
            END
          ), 0) AS ventas,
          COALESCE(SUM(
            CASE
              WHEN oi.price_per_unit::numeric = 0 THEN 0
              ELSE c.commission_pct::numeric / 100 * oi.quantity::numeric * oi.price_per_unit::numeric
            END
          ), 0) AS comisiones
        FROM orders o
        JOIN customers c ON c.id = o.customer_id
        JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.status = 'approved'
          AND o.order_date >= ${from}::timestamp
          AND o.order_date < ${to}::timestamp
          AND c.salesperson_name = ${user.name}
      `);

      const clientesRow = await db.execute(drizzleSql`
        SELECT COUNT(*)::int AS total
        FROM customers
        WHERE salesperson_name = ${user.name} AND active = true
      `);

      const r = (salesRow.rows as any[])[0] ?? {};
      const clientesTotal = ((clientesRow.rows as any[])[0]?.total) ?? 0;
      let ventas = parseFloat(r.ventas ?? "0");
      // 16/11: comisión del período = habilitada por cobranzas de esas fechas (+ pedidos saldados por facturación)
      let comisiones = (await comisionesMod.comisionesEnRango(user.name, from.slice(0, 10), to.slice(0, 10))).total;
      // 17/11: comisión total devengada por los pedidos del período y lo que de esos pedidos falta cobrar
      let { total: comisionTotal, pendiente: comisionPendiente } = await comisionesMod.pedidosEnRango(user.name, from.slice(0, 10), to.slice(0, 10));
      // Si el rango es exactamente un mes con histórico cargado (sin pedidos), usar esos valores
      const ym = from.slice(0, 7);
      const [yy, mm] = from.split("-").map(Number);
      const nextFirst = mm === 12 ? `${yy + 1}-01-01` : `${yy}-${String(mm + 1).padStart(2, "0")}-01`;
      const isFullMonth = from === `${ym}-01` && to === nextFirst;
      const ov = storage.vendedorHistOverride(user.name, ym);
      if (isFullMonth && ov) { ventas = ov.facturacion; comisiones = ov.comisiones; comisionTotal = ov.comisiones; comisionPendiente = 0; }
      return res.json({
        ventas,
        comisiones,
        comisionTotal,
        comisionPendiente,
        clientesAsignados: Number(clientesTotal),
      });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // 16/11/2026: comisiones del vendedor logueado (por cliente, por pedido, resumen del mes, cierres)
  app.get("/api/vendedor/comisiones", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      return res.json(await comisionesMod.getComisionesVendedor(user.name));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/dashboard-monthly", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      return res.json(await storage.getVendedorMonthly(user.name));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/dashboard-extra", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      return res.json(await storage.getVendedorDashboardExtra(user.name));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/orders", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const { date } = req.query as { date?: string };

      const rows = await db.execute(drizzleSql`
        SELECT
          o.id,
          o.folio,
          o.order_date::text AS "orderDate",
          o.status,
          o.total::text AS total,
          o.remito_num AS "remitoNum",
          c.name AS "customerName",
          COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since))) AS "hasIva",
          COALESCE(o.comision_pct, 0)::text AS "commissionPct",
          o.comision_saldada AS "comisionSaldada",
          COUNT(oi.id)::int AS "itemCount",
          COALESCE(SUM(
            CASE
              WHEN oi.price_per_unit::numeric = 0 THEN 0
              WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
              ELSE oi.quantity::numeric * oi.price_per_unit::numeric
            END
          ), 0)::text AS "totalConIva"
        FROM orders o
        JOIN customers c ON c.id = o.customer_id
        LEFT JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE c.salesperson_name = ${user.name}
          ${date ? drizzleSql`AND o.order_date::date = ${date}::date` : drizzleSql``}
        GROUP BY o.id, o.folio, o.order_date, o.status, o.total, o.remito_num, c.name, c.has_iva, c.iva_since, o.comision_pct, o.comision_saldada
        ORDER BY o.order_date DESC, o.id DESC
      `);
      return res.json(rows.rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/orders/:id", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const order = await storage.getOrder(Number(req.params.id));
      if (!order) return res.status(404).json({ error: "Not found" });
      if (order.customer.salespersonName !== user.name && !esAdmin(req.session.userRole)) {
        return res.status(403).json({ error: "Forbidden" });
      }
      // Strip cost fields from items
      const safeItems = order.items.map(({ costPerUnit: _c, overrideCostPerUnit: _oc, margin: _m, ...rest }: any) => rest);
      return res.json({ ...order, items: safeItems });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/customers", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      // 16/11: alias camelCase de los campos que usa la pantalla (SELECT * devuelve snake_case)
      const rows = await db.execute(drizzleSql`
        SELECT *, has_iva AS "hasIva", bolsa_fv AS "bolsaFv", salesperson_name AS "salespersonName", comision_alta::text AS "comisionAlta",
          lat::text AS lat, lng::text AS lng, geo_address AS "geoAddress", geo_precision AS "geoPrecision", delivery_from AS "deliveryFrom", delivery_to AS "deliveryTo"
        FROM customers
        WHERE salesperson_name = ${user.name} AND active = true
        ORDER BY name
      `);
      return res.json(rows.rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Cuenta corriente del vendedor (17/11): solo lectura, solo sus clientes ─────────────
  // Misma fuente que la CC del admin (getCCSummary / getCCCustomerDetail / getPendingOrdersForCustomer).
  // La CC se unifica en el padre: si el vendedor tiene una sede, ve la cuenta del padre (como el admin).
  // NUNCA se devuelven ganancia/margen/promedios del resumen: el vendedor no ve costos ni márgenes.
  async function cuentasDelVendedor(name: string): Promise<Set<number>> {
    const rows = await db.execute(drizzleSql`
      SELECT c.id, c.parent_customer_id AS pid FROM customers c WHERE c.salesperson_name = ${name} AND c.active = true`);
    const ids = new Set<number>();
    for (const r of rows.rows as any[]) ids.add(Number(r.pid ?? r.id));
    return ids;
  }

  app.get("/api/vendedor/cc/summary", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const range = parseCCDateRange(req.query as Record<string, any>);
      if (!range) return res.status(400).json({ error: "Invalid date params" });
      const [data, mias] = await Promise.all([storage.getCCSummary(range.startDate, range.endDate), cuentasDelVendedor(user.name)]);
      const customersOut = data.customers.filter((r: any) => mias.has(Number(r.customerId)));
      const totals = customersOut.reduce((a: any, r: any) => ({
        saldoMesAnterior: a.saldoMesAnterior + r.saldoMesAnterior, facturacion: a.facturacion + r.facturacion,
        cobranza: a.cobranza + r.cobranza, retenciones: a.retenciones + r.retenciones, saldo: a.saldo + r.saldo, fiado: a.fiado + r.fiado,
      }), { saldoMesAnterior: 0, facturacion: 0, cobranza: 0, retenciones: 0, saldo: 0, fiado: 0 });
      return res.json({ month: data.month, year: data.year, customers: customersOut, totals });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/cc/customer/:id", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const customerId = Number(req.params.id);
      const range = parseCCDateRange(req.query as Record<string, any>);
      if (!range) return res.status(400).json({ error: "Invalid date params" });
      const mias = await cuentasDelVendedor(user.name);
      if (!mias.has(customerId) && !esAdmin(req.session.userRole)) return res.status(403).json({ error: "Forbidden" });
      const data = await storage.getCCCustomerDetail(customerId, range.startDate, range.endDate);
      if (!data) return res.status(404).json({ error: "Customer not found" });
      if ((data as any).isChild) return res.json(data);
      // Ficha del cliente: solo lo que la pantalla muestra (sin notas internas ni campos administrativos)
      const c = (data as any).customer;
      return res.json({ ...data, customer: { id: c.id, name: c.name, hasIva: !!c.hasIva, ccType: c.ccType ?? null, phone: c.phone ?? null, city: c.city ?? null } });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/vendedor/cc/pending-orders/:id", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const customerId = Number(req.params.id);
      const mias = await cuentasDelVendedor(user.name);
      if (!mias.has(customerId) && !esAdmin(req.session.userRole)) return res.status(403).json({ error: "Forbidden" });
      return res.json(await storage.getPendingOrdersForCustomer(customerId));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Recorridos (18/11/2026): pedidos de un día con ubicación, horario de entrega y bultos ─────────────
  // Admin y administrativo (el vendedor queda afuera por la whitelist). Bultos = CAJON + BOLSA + BANDEJA (misma regla
  // que isBulto en storage); los kilos sueltos, atados y unidades se informan aparte. Las líneas "Bolsa FV" no cuentan.
  // Pedidos del día con cliente, ubicación, asignación y bultos (compartido por admin y galpón)
  async function recorridosDelDia(date: string) {
    const rows = await db.execute(drizzleSql`
        SELECT o.id, o.folio, o.remito_num AS "remitoNum", o.status, o.notes,
          o.camioneta_id AS "camionetaId", o.recorrido, o.orden_entrega AS "ordenEntrega",
          c.id AS "customerId", c.name AS "customerName", c.address, c.city, c.phone,
          c.lat::text AS lat, c.lng::text AS lng, c.geo_address AS "geoAddress", c.geo_precision AS "geoPrecision", c.delivery_from AS "deliveryFrom", c.delivery_to AS "deliveryTo",
          COALESCE(SUM(CASE WHEN oi.bolsa_type IS NULL AND upper(oi.unit) IN ('CAJON','BOLSA','BANDEJA') THEN oi.quantity::numeric END), 0)::float AS bultos,
          COALESCE(SUM(CASE WHEN oi.bolsa_type IS NULL AND upper(oi.unit) = 'KG' THEN oi.quantity::numeric END), 0)::float AS kg,
          COALESCE(SUM(CASE WHEN oi.bolsa_type IS NULL AND upper(oi.unit) = 'ATADO' THEN oi.quantity::numeric END), 0)::float AS atados,
          -- 18/11 equivalencias de Joaquín: atados → bultos según producto (puerro/verdeo/perejil/cilantro 5 = 1;
          -- espinaca/remolacha/tomillo/orégano/ciboulette/acelga 10 = 1; albahaca 12 = 1; rúcula 24 = 1; resto 10 = 1)
          COALESCE(SUM(CASE WHEN oi.bolsa_type IS NULL AND upper(oi.unit) = 'ATADO' THEN oi.quantity::numeric / (CASE
            WHEN COALESCE(p.name, oi.raw_product_name, '') ~* 'puerro|verdeo|perejil|cilantro' THEN 5
            WHEN COALESCE(p.name, oi.raw_product_name, '') ~* 'albahaca' THEN 12
            WHEN COALESCE(p.name, oi.raw_product_name, '') ~* 'r[uú]cula' THEN 24
            ELSE 10 END) END), 0)::float AS "atadosBultos",
          COALESCE(SUM(CASE WHEN oi.bolsa_type IS NULL AND upper(oi.unit) = 'MAPLE' THEN oi.quantity::numeric END), 0)::float AS maples,
          COALESCE(SUM(CASE WHEN oi.bolsa_type IS NULL AND upper(oi.unit) = 'UNIDAD' THEN oi.quantity::numeric END), 0)::float AS unidades,
          COUNT(oi.id) FILTER (WHERE oi.bolsa_type IS NULL)::int AS items
        FROM orders o
        JOIN customers c ON c.id = o.customer_id
        LEFT JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.order_date::date = ${date}::date AND o.status IN ('approved', 'draft')
        GROUP BY o.id, c.id
        ORDER BY c.delivery_from NULLS LAST, c.name, o.id`);
    return rows.rows as any[];
  }
  app.get("/api/recorridos", requireAuth, async (req, res) => {
    try {
      const date = String(req.query.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date (YYYY-MM-DD) es obligatorio" });
      return res.json(await recorridosDelDia(date));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  // Galpón (18/11): lo que necesita la hoja "Imprimir recorrido": pedidos con asignación (sin teléfono ni notas),
  // camionetas disponibles y horas de salida del día. Nunca montos.
  app.get("/api/galpon/recorridos", requireGalpon, async (req, res) => {
    try {
      const date = String(req.query.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date (YYYY-MM-DD) es obligatorio" });
      const [pedidos, camionetas, salidas] = await Promise.all([
        recorridosDelDia(date),
        db.execute(drizzleSql`SELECT id, nombre, patente, capacidad FROM camionetas WHERE disponible = true ORDER BY nombre`),
        db.execute(drizzleSql`SELECT camioneta_id AS "camionetaId", recorrido, salida FROM recorrido_salidas WHERE fecha = ${date}::date`),
      ]);
      return res.json({
        pedidos: pedidos.map(({ phone: _p, notes: _n, ...r }) => r),
        camionetas: camionetas.rows, salidas: salidas.rows,
      });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Camionetas (18/11/2026): flota fija + disponibilidad ───────────────────────────────────────
  app.get("/api/camionetas", requireAuth, async (_req, res) => {
    try {
      const r = await db.execute(drizzleSql`SELECT id, nombre, patente, capacidad, disponible FROM camionetas ORDER BY disponible DESC, nombre`);
      return res.json(r.rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  const camionetaBody = z.object({ nombre: z.string().trim().min(1), patente: z.string().trim().nullable().optional(), capacidad: z.number().int().min(1), disponible: z.boolean().optional() });
  app.post("/api/camionetas", requireAuth, async (req, res) => {
    try {
      const b = camionetaBody.parse(req.body);
      const r = await db.execute(drizzleSql`INSERT INTO camionetas (nombre, patente, capacidad, disponible) VALUES (${b.nombre}, ${b.patente ?? null}, ${b.capacidad}, ${b.disponible ?? true}) RETURNING id, nombre, patente, capacidad, disponible`);
      return res.status(201).json(r.rows[0]);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.patch("/api/camionetas/:id", requireAuth, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const b = camionetaBody.partial().parse(req.body);
      const cur = (await db.execute(drizzleSql`SELECT id, nombre, patente, capacidad, disponible FROM camionetas WHERE id = ${id}`)).rows[0] as any;
      if (!cur) return res.status(404).json({ error: "Camioneta no encontrada" });
      const nombre = b.nombre ?? cur.nombre, patente = b.patente === undefined ? cur.patente : b.patente, capacidad = b.capacidad ?? cur.capacidad, disponible = b.disponible ?? cur.disponible;
      const r = await db.execute(drizzleSql`UPDATE camionetas SET nombre = ${nombre}, patente = ${patente}, capacidad = ${capacidad}, disponible = ${disponible} WHERE id = ${id} RETURNING id, nombre, patente, capacidad, disponible`);
      // Si deja de estar disponible, sus pedidos de hoy en adelante vuelven a "sin asignar"
      if (cur.disponible && !disponible) {
        await db.execute(drizzleSql`UPDATE orders SET camioneta_id = NULL, recorrido = NULL, orden_entrega = NULL WHERE camioneta_id = ${id} AND order_date::date >= CURRENT_DATE`);
      }
      return res.json(r.rows[0]);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/camionetas/:id", requireAuth, async (req, res) => {
    try {
      if (!esAdmin(req.session.userRole)) return res.status(403).json({ error: "Solo administrador" });
      await db.execute(drizzleSql`DELETE FROM camionetas WHERE id = ${Number(req.params.id)}`); // orders.camioneta_id → NULL (ON DELETE SET NULL)
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Horas de salida por día / camioneta / recorrido
  app.get("/api/recorridos/salidas", requireAuth, async (req, res) => {
    try {
      const date = String(req.query.date ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "date (YYYY-MM-DD) es obligatorio" });
      const r = await db.execute(drizzleSql`SELECT camioneta_id AS "camionetaId", recorrido, salida FROM recorrido_salidas WHERE fecha = ${date}::date`);
      return res.json(r.rows);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.put("/api/recorridos/salidas", requireAuth, async (req, res) => {
    try {
      const b = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), camionetaId: z.number().int(), recorrido: z.number().int().min(1), salida: z.string().nullable() }).parse(req.body);
      await db.execute(drizzleSql`
        INSERT INTO recorrido_salidas (fecha, camioneta_id, recorrido, salida) VALUES (${b.date}::date, ${b.camionetaId}, ${b.recorrido}, ${b.salida})
        ON CONFLICT (fecha, camioneta_id, recorrido) DO UPDATE SET salida = EXCLUDED.salida`);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // Asignar un pedido a camioneta + recorrido + orden de entrega. Renumera 1..n el recorrido destino (y el de origen
  // si cambió) para que nunca haya dos pedidos con el mismo orden. camionetaId null = quitar la asignación.
  app.patch("/api/recorridos/pedido/:id", requireAuth, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const b = z.object({ camionetaId: z.number().int().nullable(), recorrido: z.number().int().min(1).nullable().optional(), ordenEntrega: z.number().int().min(1).nullable().optional() }).parse(req.body);
      const cur = (await db.execute(drizzleSql`SELECT id, order_date::date::text AS fecha, camioneta_id AS cam, recorrido AS rec FROM orders WHERE id = ${id}`)).rows[0] as any;
      if (!cur) return res.status(404).json({ error: "Pedido no encontrado" });
      const renumerar = async (cam: number, rec: number, primero?: number, pos?: number) => {
        const rows = (await db.execute(drizzleSql`
          SELECT id FROM orders WHERE order_date::date = ${cur.fecha}::date AND camioneta_id = ${cam} AND recorrido = ${rec} AND status IN ('approved','draft') AND id <> ${id}
          ORDER BY orden_entrega NULLS LAST, id`)).rows.map((r: any) => Number(r.id));
        if (primero != null) rows.splice(Math.min(Math.max((pos ?? rows.length + 1) - 1, 0), rows.length), 0, primero);
        if (rows.length === 0) return;
        // Un solo UPDATE para todo el recorrido (antes era uno por pedido: con la base lejana sumaba ~1 s)
        const valores = drizzleSql.join(rows.map((oid, i) => drizzleSql`(${oid}::int, ${i + 1}::int)`), drizzleSql`, `);
        await db.execute(drizzleSql`UPDATE orders AS o SET orden_entrega = v.n FROM (VALUES ${valores}) AS v(id, n) WHERE o.id = v.id`);
      };
      if (b.camionetaId == null) {
        await db.execute(drizzleSql`UPDATE orders SET camioneta_id = NULL, recorrido = NULL, orden_entrega = NULL WHERE id = ${id}`);
        if (cur.cam != null) await renumerar(Number(cur.cam), Number(cur.rec ?? 1));
      } else {
        const rec = b.recorrido ?? (Number(cur.cam) === b.camionetaId && cur.rec != null ? Number(cur.rec) : 1);
        await db.execute(drizzleSql`UPDATE orders SET camioneta_id = ${b.camionetaId}, recorrido = ${rec} WHERE id = ${id}`);
        await renumerar(b.camionetaId, rec, id, b.ordenEntrega ?? undefined);
        if (cur.cam != null && (Number(cur.cam) !== b.camionetaId || Number(cur.rec) !== rec)) await renumerar(Number(cur.cam), Number(cur.rec ?? 1));
      }
      const out = (await db.execute(drizzleSql`SELECT camioneta_id AS "camionetaId", recorrido, orden_entrega AS "ordenEntrega" FROM orders WHERE id = ${id}`)).rows[0];
      return res.json(out);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Lista de Precios ──────────────────────────────────────────────────────
  app.get("/api/price-list", requireAuth, async (_req, res) => {
    try { return res.json(await storage.getPriceList()); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/price-list", requireAuth, async (req, res) => {
    try {
      const data = insertPriceListItemSchema.parse(req.body);
      return res.status(201).json(await storage.createPriceListItem(data, req.session.userId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.patch("/api/price-list/:id", requireAuth, async (req, res) => {
    try {
      const data = insertPriceListItemSchema.partial().parse(req.body);
      return res.json(await storage.updatePriceListItem(Number(req.params.id), data, req.session.userId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/price-list/:id", requireAuth, async (req, res) => {
    try {
      await storage.deletePriceListItem(Number(req.params.id), req.session.userId);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/price-list/reorder", requireAuth, async (req, res) => {
    try {
      const { ids } = req.body as { ids: number[] };
      await storage.reorderPriceListItems(ids);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/vendedor/customers", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const data = insertCustomerSchema.parse({ ...req.body, salespersonName: user.name });
      return res.status(201).json(await storage.createCustomer(data));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.patch("/api/vendedor/customers/:id", requireVendedor, async (req, res) => {
    try {
      const user = await storage.getUserById(req.session.userId!);
      if (!user) return res.status(401).json({ error: "User not found" });
      const customer = await storage.getCustomer(Number(req.params.id));
      if (!customer) return res.status(404).json({ error: "Not found" });
      if (customer.salespersonName !== user.name && !esAdmin(req.session.userRole)) {
        return res.status(403).json({ error: "Forbidden" });
      }
      const data = insertCustomerSchema.partial().parse(req.body);
      return res.json(await storage.updateCustomer(Number(req.params.id), data));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── GALPÓN (requireGalpon) — NUNCA devolver costos/precios/márgenes ──────────
  app.get("/api/galpon/stock", requireGalpon, async (_req, res) => {
    try {
      return res.json(await storage.getGalponStock());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Ajustes de stock del galpón — SIN plata (includeMoney=false)
  app.get("/api/galpon/stock-adjustments", requireGalpon, async (_req, res) => {
    try {
      return res.json(await storage.getStockAdjustments(false));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Deshacer un ajuste de peso (el galpón puede deshacer SUS correcciones; límite hoy/ayer)
  app.post("/api/galpon/stock-adjustments/:id/revert-weight", requireGalpon, async (req, res) => {
    try {
      const result = await storage.revertGalponWeightAdjustment(Number(req.params.id), req.session.userId);
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/galpon/products/:id/purchase-history", requireGalpon, async (req, res) => {
    try {
      return res.json(await storage.getGalponProductPurchaseHistory(Number(req.params.id)));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Corregir SOLO el peso por envase de una línea de compra (dispara recálculo de costo/stock).
  // La respuesta NO incluye costos: solo confirma el guardado.
  app.patch("/api/galpon/purchase-item/:id", requireGalpon, async (req, res) => {
    try {
      const weight = parseFloat(req.body?.weightPerPackage);
      if (!(weight > 0)) return res.status(400).json({ error: "Peso inválido" });
      const result = await storage.galponSetPurchaseItemWeight(Number(req.params.id), weight, req.session.userId);
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.get("/api/galpon/products", requireGalpon, async (_req, res) => {
    try {
      return res.json(await storage.getGalponProducts());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── GALPÓN: Pedidos (sin precios/costos/márgenes) ───────────────────────────
  app.get("/api/galpon/orders", requireGalpon, async (req, res) => {
    try {
      return res.json(await storage.getGalponOrders((req.query.date as string) || undefined));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/galpon/orders/:id", requireGalpon, async (req, res) => {
    try {
      const o = await storage.getGalponOrder(Number(req.params.id));
      if (!o) return res.status(404).json({ error: "Pedido no encontrado" });
      return res.json(o);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // El galpón solo edita pedidos en BORRADOR (no toca stock; se materializa al aprobar el admin).
  async function galponAssertDraft(orderId: number, res: Response): Promise<any | null> {
    const order = await storage.getOrder(orderId);
    if (!order) { res.status(404).json({ error: "Pedido no encontrado" }); return null; }
    if (order.status !== "draft") { res.status(400).json({ error: "Solo se pueden editar pedidos en borrador" }); return null; }
    return order;
  }

  app.patch("/api/galpon/orders/:id/items/:itemId", requireGalpon, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const order = await galponAssertDraft(orderId, res);
      if (!order) return;
      await storage.ensureOrderSnapshot(orderId); // A-13: el original queda guardado antes de la primera edición del galpón
      // SOLO cantidad/unidad/producto/alias — se ignora cualquier campo de precio/costo
      const patch: any = {};
      if (req.body.quantity !== undefined) patch.quantity = String(req.body.quantity);
      if (req.body.unit !== undefined) patch.unit = String(req.body.unit);
      if (req.body.productId !== undefined) patch.productId = req.body.productId;
      // Alias de nombre: solo texto para remito/factura. No es precio ni costo.
      if (req.body.aliasNombre !== undefined) patch.aliasNombre = req.body.aliasNombre == null ? null : String(req.body.aliasNombre);
      await storage.updateOrderItem(orderId, Number(req.params.itemId), patch, order.customerId);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/galpon/orders/:id/items", requireGalpon, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const order = await galponAssertDraft(orderId, res);
      if (!order) return;
      await storage.ensureOrderSnapshot(orderId);
      await storage.addOrderItem(orderId, {
        quantity: String(req.body.quantity),
        unit: String(req.body.unit),
        productId: req.body.productId ?? null,
      });
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.delete("/api/galpon/orders/:id/items/:itemId", requireGalpon, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const order = await galponAssertDraft(orderId, res);
      if (!order) return;
      await storage.ensureOrderSnapshot(orderId);
      await storage.deleteOrderItem(orderId, Number(req.params.itemId));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // A-13: notas del encargado del galpón (campo propio, separado de las notas del bot)
  app.patch("/api/galpon/orders/:id/notes", requireGalpon, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const body = z.object({ galponNotes: z.string().max(2000).nullable() }).parse(req.body);
      await storage.setGalponNotes(orderId, body.galponNotes);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/galpon/orders/:id/confirm", requireGalpon, async (req, res) => {
    try {
      const orderId = Number(req.params.id);
      const result = await storage.confirmGalponOrder(orderId, req.session.userId!);
      // A-13: aviso de faltantes para el cliente (productos del original que el galpón sacó o dejó en 0). Joaquín lo edita antes de aprobar.
      try {
        await storage.ensureOrderSnapshot(orderId, "al_confirmar"); // sin ediciones previas: original = actual (sin faltantes)
        const faltantes = await storage.computeFaltantes(orderId);
        await storage.setAvisoFaltantes(orderId, storage.textoAvisoFaltantes(faltantes));
      } catch (e: any) { console.error("[galpon] aviso faltantes:", e.message); }
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Facturas Electrónicas ARCA ───────────────────────────────────────────────

  // Diagnóstico WSAA — solo para admin, eliminar en producción estable
  app.get("/api/invoices/wsaa-test", requireAuth, async (req, res) => {
    const certRaw  = process.env.ARCA_CERT ?? "";
    const keyRaw   = process.env.ARCA_KEY  ?? "";
    const certNorm = certRaw.replace(/\\n/g, "\n").trim();
    const keyNorm  = keyRaw.replace(/\\n/g, "\n").trim();

    const certLines = certNorm.split("\n");
    const certInfo = {
      hasBeginCert:    certLines[0]?.includes("BEGIN CERTIFICATE"),
      hasEndCert:      certLines[certLines.length - 1]?.includes("END CERTIFICATE"),
      lineCount:       certLines.length,
      firstLine:       certLines[0],
      lastLine:        certLines[certLines.length - 1],
      totalChars:      certNorm.length,
      rawHasLiteralNewlines: certRaw.includes("\\n"),
      rawHasCR: certRaw.includes("\r"),
      rawHasQuotes: certRaw.startsWith('"') || certRaw.startsWith("'"),
    };
    const keyLines = keyNorm.split("\n");
    const keyInfo = {
      hasBeginKey:  keyLines[0]?.includes("BEGIN"),
      hasEndKey:    keyLines[keyLines.length - 1]?.includes("END"),
      lineCount:    keyLines.length,
      firstLine:    keyLines[0],
    };

    // Try to parse the cert with node-forge
    let certParsed: any = null;
    try {
      const forgeImport = await import("node-forge");
      const forge = (forgeImport as any).default ?? forgeImport;
      const cert = forge.pki.certificateFromPem(certNorm);
      certParsed = {
        subject: cert.subject.attributes.map((a: any) => `${a.shortName}=${a.value}`).join(", "),
        issuer:  cert.issuer.attributes.map((a: any) => `${a.shortName}=${a.value}`).join(", "),
        validFrom: cert.validity.notBefore,
        validTo:   cert.validity.notAfter,
        serialNumber: cert.serialNumber,
      };
    } catch (err: any) {
      certParsed = { parseError: err.message };
    }

    // Try calling WSAA
    let wsaaResult: any = null;
    try {
      const { getLastVoucher: glv } = await import("./arca");
      const last = await glv(6);
      wsaaResult = { ok: true, lastFacturaB: last };
    } catch (e: any) {
      wsaaResult = { ok: false, error: e.message };
    }

    return res.json({ certInfo, keyInfo, certParsed, wsaaResult });
  });
  app.post("/api/invoices/create", requireAuth, async (req, res) => {
    try {
      const body = z.object({
        orderId: z.number().optional(),
        orderIds: z.array(z.number()).optional(), // A-13: varios pedidos en una factura
        invoiceType: z.enum(["A", "B", "C"]),
        description: z.string().optional(),
        /** 1=Resp.Inscripto 4=Exento 5=ConsumidorFinal 6=Monotributista 13=MonotributistaSocial */
        condicionIva: z.number().int().default(5),
        /** true = el subtotal del ítem ya incluye IVA → calcular neto dividiendo */
        ivaIncluido: z.boolean().optional(),
        /** Modo de presentación del PDF, elegido al emitir — se persiste y es el único modo válido */
        detailMode: z.enum(["completo", "agrupado"]).default("agrupado"),
      }).parse(req.body);
      const orderIds = body.orderIds?.length ? body.orderIds : body.orderId ? [body.orderId] : [];
      if (!orderIds.length) return res.status(400).json({ error: "orderId requerido" });
      const invoice = await emitirFactura({ orderIds, invoiceType: body.invoiceType, condicionIva: body.condicionIva, ivaIncluido: body.ivaIncluido, detailMode: body.detailMode, description: body.description });
      return res.json(invoice);
    } catch (e: any) {
      const msg = e.message ?? "Error emitiendo factura";
      const code = /no encontrado/.test(msg) ? 404 : /aprobado|CUIT|ya tiene factura|se factura a/.test(msg) ? 400 : 500;
      return res.status(code).json({ error: msg });
    }
  });

  // A-13: nota de crédito por diferencia (el pedido facturado se modificó y vale menos)
  app.get("/api/invoices/:id/diferencia", requireAuth, async (req, res) => {
    try {
      const d = await diferenciaFacturada(Number(req.params.id));
      return res.json(d ? { total: Number(d.diff.total.toFixed(2)), iva: Number(d.diff.totalIVA.toFixed(2)), acreditado: d.acreditado } : null);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.post("/api/invoices/:id/credit-note-diff", requireAuth, async (req, res) => {
    try {
      const { condicionIva } = z.object({ condicionIva: z.number().int().optional() }).parse(req.body ?? {});
      const nc = await emitirNotaCreditoDiferencia(Number(req.params.id), condicionIva);
      enviarNotaCreditoAuto(nc.id).catch((e) => console.error("[A-13] envío NC:", e.message));
      return res.json(nc);
    } catch (e: any) { return res.status(400).json({ error: e.message ?? "Error emitiendo nota de crédito" }); }
  });

  app.get("/api/invoices", requireAuth, async (req, res) => {
    try {
      const customerId = req.query.customerId ? Number(req.query.customerId) : undefined;
      const orderId    = req.query.orderId    ? Number(req.query.orderId)    : undefined;
      const from = req.query.from as string | undefined;
      const to   = req.query.to   as string | undefined;
      const list = await storage.getInvoices({ customerId, orderId, from, to });
      // A-13: estado del envío por WhatsApp de cada factura (último estado por teléfono)
      const envios = await storage.listWaOutboundForRefs("factura", list.map((i: any) => i.id));
      return res.json(list.map((i: any) => ({ ...i, envios: envios[i.id] ?? [] })));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/invoices/:id", requireAuth, async (req, res) => {
    try {
      const inv = await storage.getInvoiceById(Number(req.params.id));
      if (!inv) return res.status(404).json({ error: "Factura no encontrada" });
      return res.json(inv);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/invoices/:id/credit-note", requireAuth, async (req, res) => {
    try {
      const invoiceId = Number(req.params.id);
      const { condicionIva } = z.object({ condicionIva: z.number().int().optional() }).parse(req.body);

      const invData = await storage.getInvoiceById(invoiceId);
      if (!invData) return res.status(404).json({ error: "Factura no encontrada" });

      const existing = await storage.getCreditNoteByInvoiceId(invoiceId);
      if (existing) return res.status(400).json({ error: "Ya existe una nota de crédito para esta factura" });

      const { invoice, customer, order } = invData;

      // NC type codes — A=3, B=8, C=13
      const ncTypes: Record<string, number> = { A: 3, B: 8, C: 13 };
      const origTypes: Record<string, number> = { A: 1, B: 6, C: 11 };
      const ncCbteTipo  = ncTypes[invoice.invoiceType];
      const origCbteTipo = origTypes[invoice.invoiceType];
      if (!ncCbteTipo) return res.status(400).json({ error: "Tipo de factura no soportado para NC" });

      // Original voucher number extracted from invoiceNumber (e.g. "A-0004-00000001" → 1)
      const origNumber = parseInt(invoice.invoiceNumber.split("-").pop() ?? "0", 10);

      const lastVoucher = await getLastVoucher(ncCbteTipo);
      const nextNumber  = lastVoucher + 1;

      // Recalculate IVA breakdown from order items (same logic as invoice creation)
      let neto105 = 0, iva105 = 0, neto21 = 0, iva21 = 0;
      for (const item of order.items) {
        const rate = ivaRateOf(item.product); // products.iva_rate (única fuente)
        const is21 = rate >= 0.2;
        const sub  = parseFloat((item as any).subtotal ?? "0") || 0;
        const isFacturaB = invoice.invoiceType === "B";
        const netSub = isFacturaB ? sub / (1 + rate) : sub;
        if (is21) { neto21 += netSub; iva21 += netSub * rate; }
        else      { neto105 += netSub; iva105 += netSub * rate; }
      }
      const totalNeto = neto105 + neto21;
      const totalIVA  = iva105 + iva21;

      const iva: { Id: number; BaseImp: number; Importe: number }[] = [];
      if (neto105 > 0) iva.push({ Id: 4, BaseImp: parseFloat(neto105.toFixed(2)), Importe: parseFloat(iva105.toFixed(2)) });
      if (neto21  > 0) iva.push({ Id: 5, BaseImp: parseFloat(neto21.toFixed(2)),  Importe: parseFloat(iva21.toFixed(2))  });

      const docTipo  = invoice.invoiceType === "A" ? 80 : 99;
      const docNro   = invoice.invoiceType === "A" ? parseInt((customer.cuit ?? "").replace(/\D/g, "")) : 0;
      // condicionIva from request body > stored in invoice > fallback by type
      const condicion = condicionIva ?? (invoice as any).condicionIvaReceptorId ?? (invoice.invoiceType === "A" ? 1 : 5);

      const now = new Date();
      const cbteDate = parseInt(`${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`);

      const { CAE, CAEFchVto } = await createVoucher({
        CantReg: 1,
        PtoVta: 4,
        CbteTipo: ncCbteTipo,
        Concepto: 1,
        DocTipo: docTipo,
        DocNro: docNro,
        CbteDesde: nextNumber,
        CbteHasta: nextNumber,
        CbteFch: cbteDate,
        ImpTotal: parseFloat((totalNeto + totalIVA).toFixed(2)),
        ImpTotConc: 0,
        ImpNeto: parseFloat(totalNeto.toFixed(2)),
        ImpOpEx: 0,
        ImpIVA: parseFloat(totalIVA.toFixed(2)),
        ImpTrib: 0,
        MonId: "PES",
        MonCotiz: 1,
        CondicionIVAReceptorId: condicion,
        Iva: iva,
        CbtesAsoc: [{ Tipo: origCbteTipo, PtoVta: 4, Nro: origNumber }],
      });

      const formattedNumber = `NC-${invoice.invoiceType}-0004-${String(nextNumber).padStart(8, "0")}`;
      const creditNote = await storage.createCreditNote({
        invoiceId,
        customerId: invoice.customerId,
        creditNoteType: invoice.invoiceType,
        creditNoteNumber: formattedNumber,
        pointOfSale: 4,
        cae: String(CAE),
        caeExpiry: String(CAEFchVto),
        total: String((totalNeto + totalIVA).toFixed(2)),
        ivaAmount: String(totalIVA.toFixed(2)),
        condicionIvaReceptorId: condicion,
        description: `NC de ${invoice.invoiceNumber}`,
        // Desglose por alícuota (17/12/2026): los mismos importes que se mandaron a ARCA en `Iva`.
        neto105: neto105.toFixed(2), iva105: iva105.toFixed(2), neto21: neto21.toFixed(2), iva21: iva21.toFixed(2),
      });

      // Clear invoice number from order so it can be re-invoiced
      await storage.updateOrderInvoiceNumber(invoice.orderId, null);

      return res.json(creditNote);
    } catch (e: any) {
      return res.status(500).json({ error: e.message ?? "Error emitiendo nota de crédito" });
    }
  });

  // ─── Socios & Retiros ─────────────────────────────────────────────────────
  app.get("/api/caja/socios", requireAuth, async (_req, res) => {
    try { return res.json(await storage.getSocios()); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/caja/retiros", requireAuth, async (_req, res) => {
    try { return res.json(await storage.getCajaRetiros()); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/caja/retiros", requireAuth, async (req, res) => {
    try {
      const { socioId, monto, fecha, notas } = req.body;
      if (!socioId || !monto || !fecha) return res.status(400).json({ error: "socioId, monto, fecha requeridos" });
      const retiro = await storage.createRetiro({
        socioId: parseInt(socioId), monto: parseFloat(monto),
        fecha, origen: "manual", notas: notas || null,
      });
      return res.json(retiro);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/caja/retiros/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteRetiro(parseInt(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Cuentas Financieras ──────────────────────────────────────────────────
  app.get("/api/caja/cuentas", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getCuentasFinancieras());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.put("/api/caja/cuentas/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const saldoBase = parseFloat(req.body.saldo_base);
      if (isNaN(id) || isNaN(saldoBase)) return res.status(400).json({ error: "Datos inválidos" });
      await storage.updateCuentaFinanciera(id, saldoBase);
      const cuentas = await storage.getCuentasFinancieras();
      return res.json(cuentas.find(c => c.id === id) ?? {});
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Caja ───────────────────────────────────────────────────────────────────
  app.get("/api/caja/summary", requireAuth, async (req, res) => {
    try {
      const from = (req.query.from as string) || new Date().toISOString().slice(0, 10);
      const to   = (req.query.to   as string) || new Date().toISOString().slice(0, 10);
      return res.json(await storage.getCajaSummary(from, to));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/caja/movements", requireAuth, async (req: any, res) => {
    try {
      const parsed = insertCajaMovementSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
      const m = await storage.createCajaMovement(parsed.data as any, req.session.userId!);
      const cuentaId = req.body.cuentaId ? Number(req.body.cuentaId) : null;
      if (cuentaId) {
        await storage.createMovimientoCuenta({
          cuentaId, signo: parsed.data.type, monto: parseFloat(String(parsed.data.amount)),
          concepto: parsed.data.description ?? "", origenTipo: "manual", origenId: String(m.id),
        });
      }
      // Auto-crear retiro si categoría = "Retiro" y viene socioId
      if (parsed.data.category === "Retiro" && req.body.socioId) {
        const socioId = parseInt(req.body.socioId);
        if (!isNaN(socioId)) {
          await storage.createRetiro({
            socioId, monto: parseFloat(String(parsed.data.amount)),
            fecha: parsed.data.date, origen: "movimiento",
            movimientoRef: String(m.id),
            notas: parsed.data.description ?? null,
          });
        }
      }
      return res.json(m);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/caja/movements/:id", requireAuth, async (req, res) => {
    try {
      await storage.deleteMovimientoCuentaByOrigen("manual", req.params.id);
      await storage.deleteRetiroByMovimientoRef(req.params.id);
      await storage.deleteCajaMovement(Number(req.params.id));
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/caja/trend", requireAuth, async (req, res) => {
    try {
      const months = Math.min(24, Math.max(2, parseInt(req.query.months as string) || 6));
      return res.json(await storage.getCajaTrend(months));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/caja/balance", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getCajaBalance());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Cheques ─────────────────────────────────────────────────────────────────
  app.get("/api/caja/cheques", requireAuth, async (_req, res) => {
    try { return res.json(await storage.getCheques()); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Crear cheque en cartera manualmente
  app.post("/api/caja/cheques", requireAuth, async (req, res) => {
    try {
      const { monto, fechaCobro, contraparte, notas, numero } = req.body;
      if (!monto || !fechaCobro || !contraparte) return res.status(400).json({ error: "Campos requeridos: monto, fechaCobro, contraparte" });
      const cheque = await storage.createCheque({
        tipo: "recibido", numero: (numero ?? "").trim() || null, monto: parseFloat(monto), fechaCobro,
        estado: "en_cartera", contraparte, notas: notas ?? null,
      });
      return res.json(cheque);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Eliminar cheque en cartera
  app.delete("/api/caja/cheques/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const cheque = (await storage.getCheques() as any[]).find((c: any) => c.id === id);
      if (!cheque) return res.status(404).json({ error: "Cheque no encontrado" });
      if (cheque.estado === "depositado" || cheque.estado === "cobrado")
        return res.status(400).json({ error: "No se puede eliminar un cheque depositado o cobrado" });
      await storage.deleteCheque(id);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/caja/cheques/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { accion, comision, contraparte, cuentaDestinoId, monto, fechaCobro, numero, gastoCategoria, gastoFecha } = req.body;
      const allCuentas = await storage.getCuentasFinancieras();
      const chequeCuenta = (allCuentas as any[]).find((c: any) => c.tipo === "cheque");
      const galiciaCuenta = (allCuentas as any[]).find((c: any) => c.tipo === "banco");

      const todosCheques = await storage.getCheques();
      const cheque = (todosCheques as any[]).find((c: any) => c.id === id);
      if (!cheque) return res.status(404).json({ error: "Cheque no encontrado" });
      if (cheque.estado !== "en_cartera") return res.status(400).json({ error: "El cheque no está en cartera" });

      if (accion === "depositar") {
        const comisionNum = parseFloat(comision ?? 0) || 0;
        const destinoId = cuentaDestinoId ? parseInt(cuentaDestinoId) : galiciaCuenta?.id;
        await storage.patchCheque(id, { estado: "depositado", cuentaDestinoId: destinoId ?? null, comision: comisionNum });
        if (chequeCuenta) {
          await storage.createMovimientoCuenta({
            cuentaId: chequeCuenta.id, signo: "egreso", monto: cheque.monto,
            concepto: `Cheque depositado de ${cheque.contraparte}`,
            origenTipo: "cheque_depositado", origenId: String(id),
          });
        }
        if (destinoId) {
          await storage.createMovimientoCuenta({
            cuentaId: destinoId, signo: "ingreso", monto: cheque.monto - comisionNum,
            concepto: `Depósito cheque de ${cheque.contraparte}`,
            origenTipo: "cheque_deposito_destino", origenId: String(id),
          });
        }
      } else if (accion === "endosar") {
        const nuevaContraparte = contraparte || cheque.contraparte;
        await storage.patchCheque(id, { estado: "endosado", contraparte: nuevaContraparte });
        if (chequeCuenta) {
          await storage.createMovimientoCuenta({
            cuentaId: chequeCuenta.id, signo: "egreso", monto: cheque.monto,
            concepto: `Cheque endosado a ${nuevaContraparte}`,
            origenTipo: "cheque_endosado", origenId: String(id),
          });
        }
        // Opcional: registrar el endoso como gasto en "egresos por categoría".
        // NO lleva cuentaId → no genera un 2º movimiento de cuenta (ya lo descuenta el endoso de arriba).
        if (gastoCategoria) {
          await storage.createCajaMovement({
            date: gastoFecha || new Date().toISOString().slice(0, 10),
            type: "egreso",
            description: `Cheque endosado a ${nuevaContraparte}${cheque.numero ? ` (nº ${cheque.numero})` : ""}`,
            amount: String(cheque.monto),
            category: String(gastoCategoria),
            method: "CHEQUE",
          } as any, (req as any).session?.userId ?? null);
        }
      } else if (accion === "editar") {
        // Editar datos del cheque en cartera (monto, fecha de cobro, de quién, número)
        await storage.patchCheque(id, {
          ...(monto !== undefined ? { monto: parseFloat(monto) } : {}),
          ...(fechaCobro !== undefined ? { fechaCobro } : {}),
          ...(contraparte !== undefined ? { contraparte } : {}),
          ...(numero !== undefined ? { numero: (numero ?? "").trim() || null } : {}),
        });
        // Cheque propio emitido → mantener SINCRONIZADA su obligación vinculada:
        // fecha_vencimiento = fecha de cobro, monto = monto del cheque. Antes quedaban descalzados.
        if (cheque.obligacion_id && (fechaCobro !== undefined || monto !== undefined)) {
          await storage.patchObligacion(cheque.obligacion_id, {
            ...(fechaCobro !== undefined ? { fechaVencimiento: fechaCobro } : {}),
            ...(monto !== undefined ? { monto: String(parseFloat(monto)) } : {}),
          });
        }
      }
      return res.json(await storage.getCheques().then(cs => (cs as any[]).find(c => c.id === id)));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Obligaciones ────────────────────────────────────────────────────────────
  app.get("/api/caja/obligaciones", requireAuth, async (_req, res) => {
    try { return res.json(await storage.getObligaciones()); }
    catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/caja/obligaciones/:id/pagos", requireAuth, async (req, res) => {
    try {
      return res.json(await storage.getObligacionPagos(parseInt(req.params.id)));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/caja/obligaciones", requireAuth, async (req, res) => {
    try {
      const { concepto, tipo, monto, moneda, fechaVencimiento, notas, cuotas, cuotaInicial, mensual } = req.body;
      if (!concepto || !tipo || !monto || !fechaVencimiento)
        return res.status(400).json({ error: "Campos requeridos: concepto, tipo, monto, fechaVencimiento" });

      const currency = moneda ?? "ARS";
      const n = parseInt(cuotas) || 1;
      if (n <= 1) {
        const created = await storage.createObligaciones([{ concepto, tipo, monto: parseFloat(monto), moneda: currency, fechaVencimiento, notas }]);
        return res.json(created[0]);
      }

      const startAt = Math.max(1, Math.min(parseInt(cuotaInicial) || 1, n));
      const grupoCuota = `gc-${Date.now()}`;
      const items = [];
      let base = new Date(fechaVencimiento + "T12:00:00Z");
      for (let i = startAt; i <= n; i++) {
        // mensual=true → same monto every month (recurring expense like rent/salary)
        // mensual=false (cuotas) → same amount per installment (user enters the per-cuota amount)
        const montoI = parseFloat(monto);
        const vencimiento = `${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2,"0")}-${String(base.getUTCDate()).padStart(2,"0")}`;
        const label = mensual ? concepto : `${concepto} ${i} de ${n}`;
        items.push({ concepto: label, tipo, monto: montoI, moneda: currency,
          fechaVencimiento: vencimiento, grupoCuota, numeroCuota: i, totalCuotas: n, notas });
        base.setUTCMonth(base.getUTCMonth() + 1);
      }
      const created = await storage.createObligaciones(items);
      return res.json(created);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.patch("/api/caja/obligaciones/:id", requireAuth, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const { estado, cuentaPagoId, montoPagado, cotizacion } = req.body;

      // Revert mode (marcar como pendiente)
      if (estado === "pendiente") {
        await storage.deleteMovimientoCuentaByOrigen("obligacion", String(id));
        const updated = await storage.patchObligacion(id, { estado: "pendiente", pagadoAt: null, cuentaPagoId: null, pagoParcial: false });
        return res.json(updated);
      }

      // Payment mode: requires montoPagado
      if (montoPagado !== undefined) {
        const montoNum = parseFloat(montoPagado);
        if (isNaN(montoNum) || montoNum <= 0) return res.status(400).json({ error: "Monto inválido" });

        const obs = await storage.getObligaciones();
        const ob = obs.find((o: any) => o.id === id);
        if (!ob) return res.status(404).json({ error: "Obligación no encontrada" });

        const montoOriginal = parseFloat(ob.monto);
        const isFullPayment = montoNum >= montoOriginal;
        const isUSD = (ob.moneda ?? "ARS") === "USD";
        const cotz = cotizacion ? parseFloat(cotizacion) : 1;
        const montoARS = isUSD ? montoNum * cotz : montoNum;

        const patch: Record<string, any> = {
          cuentaPagoId: cuentaPagoId ? parseInt(cuentaPagoId) : null,
        };

        if (isFullPayment) {
          patch.estado = "pagado";
          patch.pagadoAt = new Date().toISOString();
          patch.pagoParcial = false;
        } else {
          // Partial: reduce monto in the obligation's currency, keep pendiente
          patch.estado = "pendiente";
          patch.monto = String(Math.round((montoOriginal - montoNum) * 100) / 100);
          patch.pagoParcial = true;
        }

        const cuentas = await storage.getCuentasFinancieras();
        const cuenta = cuentaPagoId ? cuentas.find((c: any) => c.id === parseInt(cuentaPagoId)) : null;
        const isMP = cuenta?.tipo === "mp";

        // (M8-c) Aplicar el pago a la obligación Y registrar el pago en el historial de forma
        // ATÓMICA: si el registro falla, se revierte todo y el error se propaga (es imposible que
        // quede una obligación pagada sin su registro de pago, y no pasa en silencio).
        const { obligacion: updated } = await storage.payObligacion(id, patch, {
          fecha: new Date().toISOString().slice(0, 10),
          monto: montoNum,
          moneda: ob.moneda ?? "ARS",
          cotizacion: isUSD ? cotz : null,
          montoArs: montoARS,
          cuentaPagoId: cuentaPagoId ? parseInt(cuentaPagoId) : null,
        });

        // Recién con el pago YA aplicado + registrado, generamos los movimientos de plata (feeds).
        // (Si la operación atómica de arriba falla, no se mueve nada de plata.)
        if (cuenta && !isMP) {
          await storage.createMovimientoCuenta({
            cuentaId: cuenta.id,
            signo: "egreso",
            monto: montoARS,
            concepto: ob.concepto,
            origenTipo: "obligacion",
            origenId: null, // null allows multiple partial payments
          });
        }

        // Feed de egresos (caja_movements) — DECISIÓN B2 (evita doble conteo):
        //  • Pago por BANCO/TRANSFERENCIA/CHEQUE → NO se crea el gasto acá, porque el
        //    egreso ya lo trae el extracto de Galicia/MP. La obligación queda solo como
        //    recordatorio (estado=pagado). El saldo igual se ajusta arriba (movimiento_cuenta).
        //  • Pago en EFECTIVO → SÍ se crea el gasto: es la ÚNICA fuente (no hay extracto),
        //    además de descontar del saldo de Efectivo (movimiento_cuenta de arriba).
        if (cuenta?.tipo === "efectivo") {
          try {
            await storage.createCajaMovement({
              date: new Date().toISOString().slice(0, 10),
              type: "egreso",
              description: ob.concepto,
              amount: String(montoARS),
              category: ob.tipo,
              method: "EFECTIVO",
            }, req.session.userId!);
          } catch (e) { console.error("caja_movement creation failed:", e); }
        }

        // Si es pago completo, marcar cheque vinculado como cobrado
        if (isFullPayment) {
          try {
            const linkedCheques = await storage.getCheques();
            for (const ch of (linkedCheques as any[]).filter((c: any) => c.obligacion_id === id)) {
              await storage.patchCheque(ch.id, { estado: "cobrado" });
            }
          } catch {}
        }
        return res.json(updated);
      }

      // Legacy fallback (estado directo)
      const patch: { estado?: string; cuentaPagoId?: number | null; pagadoAt?: string | null } = {};
      if (estado) patch.estado = estado;
      if (cuentaPagoId !== undefined) patch.cuentaPagoId = cuentaPagoId ? parseInt(cuentaPagoId) : null;
      const updated = await storage.patchObligacion(id, patch);
      return res.json(updated);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Edit obligación (with optional group propagation)
  app.put("/api/caja/obligaciones/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { concepto, tipo, monto, moneda, fechaVencimiento, notas, propagate, pagoParcial } = req.body;

      const obs = await storage.getObligaciones();
      const ob = obs.find((o: any) => o.id === id);
      if (!ob) return res.status(404).json({ error: "Obligación no encontrada" });

      const editData: Record<string, any> = {};
      if (concepto !== undefined) editData.concepto = concepto;
      if (tipo !== undefined) editData.tipo = tipo;
      if (monto !== undefined) editData.monto = String(parseFloat(monto));
      if (moneda !== undefined) editData.moneda = moneda;
      if (fechaVencimiento !== undefined) editData.fechaVencimiento = fechaVencimiento;
      if (notas !== undefined) editData.notas = notas;
      if (pagoParcial !== undefined) editData.pagoParcial = pagoParcial;

      const updated = await storage.patchObligacion(id, editData);

      // Propagate to future group members if requested
      if (propagate && ob.grupo_cuota) {
        const groupData: Record<string, any> = {};
        if (concepto !== undefined) groupData.concepto = concepto;
        if (tipo !== undefined) groupData.tipo = tipo;
        if (monto !== undefined) groupData.monto = String(parseFloat(monto));
        if (moneda !== undefined) groupData.moneda = moneda;
        if (notas !== undefined) groupData.notas = notas;
        await storage.updateObligacionesGrupo(ob.grupo_cuota, id, groupData);
      }

      return res.json(updated);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/caja/obligaciones/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      await storage.deleteMovimientoCuentaByOrigen("obligacion", String(id));
      await storage.deleteObligacion(id);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Mercado Pago (proxy) ────────────────────────────────────────────────────
  // Cache del merchant user ID (se resuelve una vez, luego se reutiliza)
  let _mpMerchantId: string | null = null;
  async function getMpMerchantId(token: string): Promise<string | null> {
    if (_mpMerchantId) return _mpMerchantId;
    try {
      const ac = new AbortController();
      const t  = setTimeout(() => ac.abort(), 5000);
      try {
        const r = await fetch("https://api.mercadopago.com/v1/users/me", {
          headers: { Authorization: `Bearer ${token}` }, signal: ac.signal,
        });
        if (r.ok) { const d = await r.json(); _mpMerchantId = String(d.id); }
      } finally { clearTimeout(t); }
    } catch {}
    return _mpMerchantId;
  }

  app.get("/api/mp/balance", requireAuth, async (_req, res) => {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) return res.json({ available_balance: null, unavailable: true });
    try {
      const r = await fetch("https://api.mercadopago.com/v1/account/balance", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = await r.json();
      if (!r.ok) {
        // Loguear el error exacto para diagnóstico en Render
        console.warn(`[MP balance] HTTP ${r.status}:`, JSON.stringify(body));
        return res.json({ available_balance: null, unavailable: true, _debug: { status: r.status, body } });
      }
      return res.json(body);
    } catch (e: any) {
      console.warn("[MP balance] exception:", e.message);
      return res.json({ available_balance: null, unavailable: true });
    }
  });

  app.get("/api/mp/movements", requireAuth, async (req, res) => {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) return res.status(503).json({ error: "MP_ACCESS_TOKEN no configurado" });
    try {
      const { from, to, type, status } = req.query as Record<string, string | undefined>;

      // Default: primer día del mes actual
      const now = new Date();
      const pad2 = (n: number) => String(n).padStart(2, "0");
      const firstOfMonth = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`;
      const effectiveFrom = from ?? firstOfMonth;

      // end_date: explicit `to` param → midnight of that day (ART); no `to` → exact current moment so today's payments are included
      const endDateIso = to ? `${to}T23:59:59.999-03:00` : new Date().toISOString();

      const baseParams = new URLSearchParams();
      baseParams.set("range", "date_created");
      baseParams.set("begin_date", `${effectiveFrom}T00:00:00.000-03:00`);
      baseParams.set("end_date", endDateIso);
      if (status) baseParams.set("status", status);
      baseParams.set("sort", "date_created");
      baseParams.set("criteria", "desc");

      // Paginación completa — MP devuelve máx 50 por request
      const LIMIT = 50;
      const rawPayments: any[] = [];
      let offset = 0;
      let mpData: any = {};

      while (true) {
        const pageParams = new URLSearchParams(baseParams);
        pageParams.set("limit", String(LIMIT));
        pageParams.set("offset", String(offset));
        const url = `https://api.mercadopago.com/v1/payments/search?${pageParams.toString()}`;

        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 15000);
        let r: Response;
        try {
          r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: abort.signal });
        } finally {
          clearTimeout(timer);
        }

        const body = await r.json();
        if (!r.ok) {
          console.error("[MP movements] error", r.status, JSON.stringify(body));
          return res.status(r.status).json({ error: `MP error ${r.status}`, detail: body });
        }

        mpData = body;
        const page: any[] = body.results ?? body.elements ?? [];
        rawPayments.push(...page);

        const pagingTotal: number = body.paging?.total ?? 0;
        const firstDate = page[0]?.date_created ?? "-";
        const lastDate  = page[page.length - 1]?.date_created ?? "-";
        console.log(`[mp] página offset=${offset} → ${page.length} items, total MP=${pagingTotal} | rango: ${lastDate} → ${firstDate}`);
        // Solo parar en página vacía o parcial — paging.total puede ser inexacto
        if (page.length < LIMIT) break;
        if (offset >= 10000) break;  // límite de seguridad
        offset += LIMIT;
      }
      console.log(`[mp] total fetcheado: ${rawPayments.length} movimientos (${effectiveFrom} → ${to ?? "hoy"})`);


      // ── Detectar merchant ID desde los propios datos (más fiable que /users/me) ──
      // El merchant aparece como payer_id en sus egresos Y como collector_id en sus ingresos.
      // NO usar collector.id anidado (es el ID del cobrador externo, ej. Uber).
      // Solo usar campos top-level: payer_id + collector_id.
      if (!_mpMerchantId) {
        const freq = new Map<string, number>();
        for (const p of rawPayments) {
          const pid = String(p.payer_id ?? "");
          if (pid && pid !== "0") freq.set(pid, (freq.get(pid) ?? 0) + 1);
          const cid = String(p.collector_id ?? "");
          if (cid && cid !== "0") freq.set(cid, (freq.get(cid) ?? 0) + 1);
        }
        let best = 0;
        for (const [id, n] of freq) { if (n > best) { best = n; _mpMerchantId = id; } }
      }
      const merchantId = _mpMerchantId;

      const movements: any[] = rawPayments.map((p: any) => {
        // ── Dirección ─────────────────────────────────────────────────────────
        // payer_id (top-level) para egresos, payer.id para ingresos
        const payerIdRaw   = String(p.payer_id   ?? p.payer?.id   ?? "");
        const collIdRaw    = String(p.collector_id ?? p.collector?.id ?? "");
        // Egreso: yo soy el payer Y no soy el collector (evita falso positivo en self-transfers)
        const isOutgoing   = merchantId
          ? (payerIdRaw === merchantId && collIdRaw !== merchantId)
          : false;

        // ── Monto bruto ───────────────────────────────────────────────────────
        const grossAmount: number = Math.abs(parseFloat(String(p.transaction_amount ?? 0)));

        // ── Comisión desde charges_details (fee_details siempre vacío en este token) ─
        const chargesArr: any[] = Array.isArray(p.charges_details) ? p.charges_details : [];
        const feeAmount: number = chargesArr.length > 0
          ? chargesArr.reduce((s, c) => s + Math.abs(parseFloat(String(c.amounts?.original ?? 0))), 0)
          : 0;

        // ── Neto ──────────────────────────────────────────────────────────────
        // Ingreso: gross - fee = net_received
        // Egreso: gross + fee = total_paid (lo que salió de mi cuenta)
        const netAmount: number = isOutgoing ? grossAmount + feeAmount : grossAmount - feeAmount;

        // ── Nombre de la otra parte ───────────────────────────────────────────
        let displayName: string | null = null;
        if (isOutgoing) {
          // Destinatario: intentar todos los campos disponibles en orden
          const collFirst    = String(p.collector?.first_name ?? "").trim();
          const collLast     = String(p.collector?.last_name  ?? "").trim();
          const collFullName = [collFirst, collLast].filter(Boolean).join(" ");
          const collNick     = String(p.collector?.nickname   ?? "").trim();
          const collEmail    = String(p.collector?.email      ?? "").toLowerCase().trim();
          const stmtDesc     = String(p.statement_descriptor  ?? "").trim();
          const descMatch    = (p.description ?? "").match(/transferencia a (.+)/i);

          if (collFullName) {
            displayName = collFullName;
          } else if (collNick) {
            displayName = collNick;
          } else if (stmtDesc && stmtDesc.toLowerCase() !== "mercadopago") {
            displayName = stmtDesc;
          } else if (descMatch) {
            displayName = descMatch[1].trim();
          } else if (collEmail && !collEmail.includes("noreply")) {
            displayName = collEmail;
          }
        } else {
          // Pagador: email > nombre (first_name/last_name) > descripción del banco
          const email: string = p.payer?.email ?? "";
          const payerFirstName = String(p.payer?.first_name ?? "").trim();
          const payerLastName  = String(p.payer?.last_name  ?? "").trim();
          const payerFullName  = [payerFirstName, payerLastName].filter(Boolean).join(" ");
          const bankOwnerName  = String(p.transaction_details?.payer_bank_info?.owner_name ?? "").trim();
          if (email && email !== "vegetalesargentinos.srl@gmail.com") {
            displayName = email;
          } else if (payerFullName) {
            displayName = payerFullName;
          } else if (bankOwnerName) {
            displayName = bankOwnerName;
          }
        }

        return {
          ...p,
          date_created: p.date_created ?? p.date_approved,
          total: p.transaction_amount ?? p.total,
          type: p.payment_type_id ?? p.operation_type ?? "payment",
          fee: { amount: feeAmount },
          isOutgoing,
          grossAmount,
          feeAmount,
          netAmount,
          displayName,
        };
      });

      // Fetch órdenes del período UNA sola vez con query liviana y linkear en memoria (evita N+1)
      const rangeFrom = effectiveFrom;
      const rangeTo   = to ?? (movements[0]?.date_created ?? "").slice(0, 10);
      let periodOrders: { id: number; folio: string; total: string }[] = [];
      if (rangeFrom && rangeTo) {
        const rows = await db.execute(
          drizzleSql`SELECT id, folio, total FROM orders WHERE order_date::date >= ${rangeFrom}::date AND order_date::date <= ${rangeTo}::date`
        );
        periodOrders = rows.rows as any[];
      }

      const enriched = movements.map((mov: any) => {
        const movAmount = Math.abs(parseFloat(String(mov.total ?? mov.amount ?? 0)));
        if (movAmount === 0) return { ...mov, linkedOrderId: null, linkedOrderFolio: null };
        const linked = (periodOrders as any[]).find((o: any) => {
          const orderTotal = parseFloat(String(o.total ?? "0"));
          return orderTotal > 0 && Math.abs(orderTotal - movAmount) / movAmount <= 0.05;
        });
        return { ...mov, linkedOrderId: linked?.id ?? null, linkedOrderFolio: linked?.folio ?? null };
      });

      // Embed category from DB overrides (tabla puede no existir aún si la migración no corrió)
      const mpIds = enriched.map((m: any) => String(m.id));
      let catMap: Map<string, number | null> = new Map();
      try {
        catMap = await storage.getMpMovementOverridesMap(mpIds);
      } catch (_) { /* tabla no existe todavía, continuar sin categorías */ }

      // Fetch stored payer identifiers from settlement report sync
      let identifierMap: Map<string, any> = new Map();
      try {
        identifierMap = await storage.getMpMovementIdentifierMap(mpIds);
      } catch (_) {}

      // Compute candidate identifiers — separados por dirección del pago
      const withCandidates = enriched.map((m: any) => {
        const candidates: string[] = [];

        if (m.isOutgoing) {
          // EGRESO: identificar al COBRADOR (a quien le pagamos)
          // collector.identification.number = su CUIT/CBU → único y correcto
          const collIdNum = String(m.collector?.identification?.number ?? "").replace(/[\s-]/g, "").toLowerCase();
          if (collIdNum.length >= 10) candidates.push(collIdNum);
          const collId = String(m.collector_id ?? m.collector?.id ?? "");
          if (collId && collId !== "0" && collId !== merchantId) candidates.push(`mp:${collId}`);
          if (m.displayName) candidates.push((m.displayName as string).toLowerCase().trim());
        } else {
          // INGRESO: lógica según operation_type
          const opType: string = String(m.operation_type ?? "").toLowerCase();

          if (opType === "money_transfer") {
            // MP-a-MP (QR, transferencia entre cuentas MP)
            // payer.email es el email real del pagador (si ≠ propio)
            const payEmail = String(m.payer?.email ?? "").toLowerCase().trim();
            if (payEmail && payEmail.includes("@") && payEmail !== "vegetalesargentinos.srl@gmail.com" && !payEmail.includes("noreply")) {
              candidates.push(payEmail);
            } else {
              // Fallback: mp:payer.id si es distinto al merchant
              const payId = String(m.payer_id ?? m.payer?.id ?? "");
              if (payId && payId !== "0" && payId !== merchantId) candidates.push(`mp:${payId}`);
            }
          } else if (opType === "account_fund") {
            // Transferencia bancaria externa — payer.email es siempre el propio, inútil
            // Usar bank_transfer_id como identificador único de la transacción (no reutilizable)
            const btId = String(m.transaction_details?.bank_transfer_id ?? "").trim();
            if (btId && btId !== "0") candidates.push(`bank_transfer:${btId}`);
            // No agregar email ni payer.id (serían nuestros propios datos)
          } else {
            // Otros tipos: intentar por stored identifier o mp:payer.id
            const stored = identifierMap.get(String(m.id));
            if (stored?.payerIdentifier) candidates.push(stored.payerIdentifier.toLowerCase().trim());
            const payId = String(m.payer_id ?? m.payer?.id ?? "");
            if (payId && payId !== "0" && payId !== merchantId) candidates.push(`mp:${payId}`);
          }
        }

        // Nunca usar el propio email como identificador
        const filtered_ = candidates.filter(c => c !== "vegetalesargentinos.srl@gmail.com");
        const rawIdentifier: string | null = filtered_[0] ?? null;
        return { ...m, rawIdentifier, _candidates: filtered_ };
      });

      // Batch lookup — todos los candidatos de todos los movimientos
      const allCandidates = [...new Set(withCandidates.flatMap((m: any) => m._candidates as string[]))];
      let contactsMap: Map<string, any> = new Map();
      try {
        contactsMap = await storage.getBankContactsByIdentifiers(allCandidates);
      } catch (e: any) { console.warn("[contacts] lookup failed:", e.message); }

      // Batch-fetch bank_payment_links for all movements
      let paymentLinksMap: Map<string, any[]> = new Map();
      try {
        paymentLinksMap = await storage.getBankPaymentLinksByMovements(mpIds);
      } catch (_) {}

      // ── Fix 1: asegurar contacto Pago Debin en bank_contacts ────────────────
      const PAGO_DEBIN_ID = "pago_debin_propio";
      const PAGO_DEBIN_NAME = "Vegetales Argentinos Galicia";
      try {
        const existing = await storage.getBankContactsByIdentifiers([PAGO_DEBIN_ID]);
        if (!existing.has(PAGO_DEBIN_ID)) {
          await storage.createBankContact({ identifier: PAGO_DEBIN_ID, displayName: PAGO_DEBIN_NAME, type: "banco", entityId: null });
        }
      } catch (_) {}


      const withCats = withCandidates.map((m: any) => {
        const candidates = m._candidates as string[];
        // Primer candidato que matchee en bank_contacts
        const contact = candidates.map(c => contactsMap.get(c.toLowerCase().trim())).find(Boolean);
        const { _candidates: _, ...cleanM } = m;

        // Fix 1: Pago Debin → siempre Vegetales Argentinos Galicia
        const isPayoDebin = !m.isOutgoing && String(m.description ?? "").trim() === "Pago Debin";
        if (isPayoDebin) {
          const debinContact = contactsMap.get(PAGO_DEBIN_ID) ?? { displayName: PAGO_DEBIN_NAME, type: "banco", entityId: null, id: null };
          return {
            ...cleanM,
            categoryId: catMap.get(String(m.id)) ?? null,
            identified: true,
            displayName: PAGO_DEBIN_NAME,
            contactType: debinContact.type ?? "banco",
            entityId: debinContact.entityId ?? null,
            contactId: (debinContact as any).id ?? null,
            bankPaymentLinks: paymentLinksMap.get(String(m.id)) ?? [],
          };
        }

        return {
          ...cleanM,
          categoryId: catMap.get(String(m.id)) ?? null,
          identified: !!contact,
          displayName: contact ? contact.displayName : (m.displayName ?? null),
          contactType: contact?.type ?? null,
          entityId: contact?.entityId ?? null,
          contactId: contact?.id ?? null,
          bankPaymentLinks: paymentLinksMap.get(String(m.id)) ?? [],
        };
      });

      // (Los flags de "Pago a proveedor" se calculan más abajo, sobre allMovements — así también
      //  los movimientos importados por XLSX reciben el botón, no solo los de la API live.)

      // Reconciliación banco→caja:
      //  (1) movimientos CATEGORIZADOS → su monto principal = transferido (gross), separando la comisión.
      //  (2) TODO movimiento con comisión → un egreso en "Comisiones" (categorizado o no), así el total de
      //      comisiones en egresos coincide con el total del período en Bancos.
      // Solo reescribe lo que cambió (idempotente y barato en cada fetch).
      try {
        const allMovs = (withCats as any[]).filter((m: any) => (m.grossAmount ?? m.netAmount ?? 0) > 0 || (m.feeAmount ?? 0) > 0);
        if (allMovs.length > 0) {
          const allCats = await storage.getBankCategories();
          const catNameMap = new Map(allCats.map(c => [c.id, c.name]));
          const mainAmounts = await storage.getCajaAmountsBySourceIds(allMovs.map(m => `mp:${String(m.id)}`));
          const feeAmounts = await storage.getCajaAmountsBySourceIds(allMovs.map(m => `mp:${String(m.id)}:fee`));
          let syncedMain = 0, syncedFee = 0;
          for (const m of allMovs) {
            const sourceId = `mp:${String(m.id)}`;
            const movDate = (m.date_created ?? "").slice(0, 10);
            const movDesc = String(m.displayName || m.description || (m.isOutgoing ? "Pago banco" : "Cobro banco"));
            const gross = parseFloat(String(m.grossAmount ?? m.netAmount ?? 0));
            const fee = parseFloat(String(m.feeAmount ?? 0));
            // (1) principal solo si está categorizado y el monto guardado no es el gross
            if (m.categoryId != null && gross > 0) {
              const existing = mainAmounts.get(sourceId);
              if (existing == null || Math.abs(existing - gross) >= 0.01) {
                await storage.reconcileMpCajaMovement({
                  sourceId, date: movDate, type: (m.isOutgoing ? "egreso" : "ingreso"),
                  description: movDesc, gross, category: catNameMap.get(m.categoryId as number) ?? "Sin categoría",
                });
                syncedMain++;
              }
            }
            // (2) comisión para TODOS los movimientos con fee (o quitarla si ya no hay)
            const existingFee = feeAmounts.get(`${sourceId}:fee`) ?? 0;
            const wantFee = fee > 0.005 ? fee : 0;
            if (Math.abs(existingFee - wantFee) >= 0.01) {
              await storage.syncMpFee({ sourceId, fee: wantFee, date: movDate, description: movDesc });
              syncedFee++;
            }
          }
          if (syncedMain > 0 || syncedFee > 0) console.log(`[caja reconcile] principal:${syncedMain} comisiones:${syncedFee}`);
        }
      } catch (backfillErr: any) {
        console.warn("[caja reconcile] error:", backfillErr.message);
      }

      // ── Merge XLSX movements (missing from payments API) ─────────────────────
      let xlsxMovements: any[] = [];
      let xlsxDebug = { raw: 0, filtered: 0, merged: 0, error: "" };
      try {
        const xlsxRaw = await storage.getMpXlsxMovements(effectiveFrom, to ?? undefined);
        xlsxDebug.raw = xlsxRaw.length;
        const existingIds = new Set(rawPayments.map((p: any) => String(p.id)));
        const xlsxFiltered = xlsxRaw.filter(r => !existingIds.has(String(r.mp_id)));
        xlsxDebug.filtered = xlsxFiltered.length;
        console.log(`[mp-xlsx merge] from=${effectiveFrom} to=${to ?? "null"} raw=${xlsxRaw.length} filtered=${xlsxFiltered.length} existingPayments=${existingIds.size}`);
        // Log fecha_ts for first 3 rows to confirm it's populated after sync
        if (xlsxRaw.length > 0) {
          const sample = xlsxRaw.slice(0, 3).map((r: any) => `${r.mp_id}:${r.fecha_ts ?? "NULL"}`);
          console.log(`[mp-xlsx merge] sample fecha_ts: ${sample.join(" | ")}`);
        }

        if (xlsxFiltered.length > 0) {
          const xlsxIds = xlsxFiltered.map(r => `xlsx_${r.mp_id}`);
          let xlsxCatMap = new Map<string, number | null>();
          let xlsxPayLinksMap = new Map<string, any[]>();
          try { xlsxCatMap = await storage.getMpMovementOverridesMap(xlsxIds); } catch (_) {}
          try { xlsxPayLinksMap = await storage.getBankPaymentLinksByMovements(xlsxIds); } catch (_) {}

          xlsxMovements = xlsxFiltered.map(r => {
            const id = `xlsx_${r.mp_id}`;
            const isOutgoing = (r.monto_neto_debitado ?? 0) > 0;
            const gross = Math.abs(r.monto_bruto ?? (isOutgoing ? r.monto_neto_debitado : r.monto_neto_acreditado)) || 0;
            const fee = r.fee_amount ?? 0;
            const net = isOutgoing ? Math.abs(r.monto_neto_debitado ?? 0) : Math.abs(r.monto_neto_acreditado ?? 0);
            // TEMA 1: use full timestamp from fecha_ts if available, fallback to date + 12:00
            const dateCreated = r.fecha_ts
              ? r.fecha_ts
              : r.fecha ? `${r.fecha}T12:00:00.000-03:00` : "";
            return {
              id,
              date_created: dateCreated,
              type: "bank_transfer",
              description: r.descripcion,
              status: "approved",
              isOutgoing,
              grossAmount: gross,
              feeAmount: fee,
              netAmount: net,
              displayName: null,
              rawIdentifier: `xlsx:${r.mp_id}`,
              identified: false,
              categoryId: xlsxCatMap.get(id) ?? null,
              contactType: null,
              entityId: null,
              contactId: null,
              bankPaymentLinks: xlsxPayLinksMap.get(id) ?? [],
              source: "xlsx" as const,
              operation_type: isOutgoing ? "money_transfer" : "account_fund",
            };
          });
          xlsxDebug.merged = xlsxMovements.length;

          // TEMA 2: batch-lookup bank_contacts for xlsx movements using rawIdentifier
          if (xlsxMovements.length > 0) {
            const xlsxRawIds = xlsxMovements.map((m: any) => m.rawIdentifier as string).filter(Boolean);
            try {
              const xlsxContactsMap = await storage.getBankContactsByIdentifiers(xlsxRawIds);
              console.log(`[xlsx-contacts] ${xlsxRawIds.length} ids → ${xlsxContactsMap.size} matches`);
              xlsxMovements = xlsxMovements.map((m: any) => {
                const contact = xlsxContactsMap.get((m.rawIdentifier ?? "").toLowerCase().trim());
                if (!contact) return m;
                return {
                  ...m,
                  identified: true,
                  displayName: contact.displayName,
                  contactType: contact.type,
                  entityId: contact.entityId ?? null,
                  contactId: contact.id,
                };
              });
            } catch (e: any) {
              console.warn("[xlsx-contacts] lookup failed:", e.message);
            }
          }
        }
      } catch (xlsxErr: any) {
        xlsxDebug.error = xlsxErr.message;
        console.warn("[mp-xlsx] fetch error:", xlsxErr.message);
      }

      // Reconciliación de comisiones de movimientos XLSX-only (no estaban en payments API,
      // por eso el loop anterior no los sincronizó). Sin esto, el total de "Comisiones" en
      // egresos queda por debajo del total de comisiones que muestra Bancos.
      // Se usa el mismo sourceId base `mp:{mpId}` que el payments API → idempotente, sin duplicar.
      try {
        const xlsxWithFee = (xlsxMovements as any[]).filter((m) => (m.feeAmount ?? 0) > 0.005);
        if (xlsxWithFee.length > 0) {
          const rawId = (m: any) => String(m.id).replace(/^xlsx_/, "");
          const existingXlsxFees = await storage.getCajaAmountsBySourceIds(xlsxWithFee.map((m) => `mp:${rawId(m)}:fee`));
          let syncedXlsxFee = 0;
          for (const m of xlsxWithFee) {
            const sourceId = `mp:${rawId(m)}`;
            const fee = parseFloat(String(m.feeAmount ?? 0));
            const existing = existingXlsxFees.get(`${sourceId}:fee`) ?? 0;
            if (Math.abs(existing - fee) >= 0.01) {
              await storage.syncMpFee({
                sourceId, fee,
                date: String(m.date_created ?? "").slice(0, 10),
                description: String(m.displayName || m.description || "Comisión MP"),
              });
              syncedXlsxFee++;
            }
          }
          if (syncedXlsxFee > 0) console.log(`[caja reconcile xlsx] comisiones:${syncedXlsxFee}`);
        }
      } catch (feeErr: any) {
        console.warn("[caja reconcile xlsx] error:", feeErr.message);
      }

      // Merge payments + xlsx, sorted by date desc
      const allMovements: any[] = [...withCats, ...xlsxMovements];
      allMovements.sort((a, b) =>
        new Date(b.date_created ?? 0).getTime() - new Date(a.date_created ?? 0).getTime()
      );

      // Cobros de clientes (09/12/2026): vinculado a un pago cargado a mano (payments.movement_ref) o
      // marcado "ya registrado" (bank_cobro_registrado) → dejan de figurar pendientes sin crear otro pago.
      try {
        const linkedCobros = await storage.getLinkedCobroRefs();
        const cobroRegistrados = await storage.getCobroRegistrados();
        for (const m of allMovements) {
          m.yaVinculadoCobro = linkedCobros.has(String(m.id));
          m.yaRegistradoCobro = cobroRegistrados.has(String(m.id));
        }
      } catch (_) {}

      // Pago a proveedor: marcar movimientos categorizados "Pago a proveedor" (egresos) pendientes de
      // aplicar a CC — espejo del lado Galicia. yaAplicado = supplier_payment con ese movement_ref;
      // yaRegistrado = marcado a mano (tabla bank_prov_registrado). Corre sobre allMovements (live + XLSX)
      // para que los pagos a proveedor importados por Excel también muestren el botón. No rompe el feed.
      try {
        const provCats = new Map((await storage.getBankCategories()).map((c: any) => [c.id, c.name]));
        const provApplied = await storage.getAppliedSupplierRefs();
        const provRegistrados = await storage.getProvRegistrados();
        const provSuppliers = await storage.getSuppliers();
        const matchSup = (txt: any) => {
          const L = String(txt ?? "").toUpperCase(); if (!L) return null;
          for (const s of provSuppliers as any[]) {
            const t = String(s.name).toUpperCase().split(/[\s\-]+/).filter((x: string) => x.length >= 4);
            if (t.some((x: string) => L.includes(x))) return s;
          }
          return null;
        };
        for (const m of allMovements) {
          const catName = provCats.get(m.categoryId ?? -1) ?? null;
          const esProv = !!m.isOutgoing && catName === "Pago a proveedor";
          const yaAplicadoProv = provApplied.has(String(m.id));
          const yaRegistradoProv = esProv && !yaAplicadoProv && provRegistrados.has(String(m.id));
          const esPagoProvPend = esProv && !yaAplicadoProv && !yaRegistradoProv;
          m.yaAplicadoProv = yaAplicadoProv;
          m.yaRegistradoProv = yaRegistradoProv;
          m.esPagoProvPend = esPagoProvPend;
          if (esPagoProvPend) { const sm = matchSup(m.displayName || m.description); m.suggestedSupplierId = sm?.id ?? null; m.suggestedSupplierName = sm?.name ?? null; }
        }
      } catch (e) { /* no romper el feed MP */ }

      return res.json({ ...mpData, results: allMovements, _debug_xlsx_merged: xlsxDebug });
    } catch (e: any) {
      const msg = (e as any)?.name === "AbortError" ? "Timeout al conectar con Mercado Pago" : e.message;
      return res.status(500).json({ error: msg });
    }
  });

  // ─── Bank Categories ─────────────────────────────────────────────────────────
  // ─── Lector Galicia (paso 6): subir extracto CSV/XLSX ────────────────────────
  // ─── Impuestos (17/12/2026, Bloque A) — solo admin y administrativo ─────────────
  // Lectura sobre todo el sistema; escribe solo en sus tablas (ver server/impuestos.ts).
  const requireImpuestos = async (req: Request, res: Response, next: NextFunction) => {
    if (!req.session.userId) return res.status(401).json({ error: "Not authenticated" });
    const u = await storage.getUserById(req.session.userId);
    if (!u || !["admin", "administrativo"].includes(u.role)) return res.status(403).json({ error: "Forbidden" });
    (req as any).impUserId = u.id;
    next();
  };
  app.get("/api/impuestos/resumen", requireImpuestos, async (req, res) => {
    try {
      const anio = Number(req.query.anio), mes = Number(req.query.mes);
      if (!Number.isInteger(anio) || !Number.isInteger(mes) || mes < 1 || mes > 12) return res.status(400).json({ error: "anio y mes requeridos" });
      return res.json(await impuestos.resumenMes(anio, mes));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.get("/api/impuestos/pendientes", requireImpuestos, async (_req, res) => {
    try { return res.json(await impuestos.pendientes()); } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  // Subir un archivo de Mis Comprobantes. dryRun=1 → solo calcula (no escribe nada).
  app.post("/api/impuestos/arca/importar", requireImpuestos, galiciaUpload.single("file"), async (req: any, res) => {
    try {
      if (!req.file?.buffer) return res.status(400).json({ error: "Falta el archivo (campo 'file')" });
      const d = String(req.query.direccion ?? "").toUpperCase();
      const direccionEsperada = d === "EMITIDO" || d === "RECIBIDO" ? d : undefined;
      const dryRun = req.query.dryRun === "1";
      return res.json(await impuestos.importarArca(req.file.buffer, { direccionEsperada, nombreArchivo: req.file.originalname, dryRun, userId: req.impUserId }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/categorizar", requireImpuestos, async (req: any, res) => {
    try {
      const b = z.object({
        direccion: z.enum(["EMITIDO", "RECIBIDO"]), cuit: z.string(),
        categoria: z.enum(["MERCADERIA", "COMBUSTIBLE", "OTRA", "EXCLUIDA", "VENTA"]),
        supplierId: z.number().int().nullish(), customerId: z.number().int().nullish(), concepto: z.string().nullish(),
      }).parse(req.body);
      return res.json(await impuestos.categorizarContraparte(b, req.impUserId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Impuestos Bloque B: facturas recibidas, lo que falta facturar, imputación y PDF del mes ───
  const mesDe = (req: any) => {
    const anio = Number(req.query.anio), mes = Number(req.query.mes);
    if (!Number.isInteger(anio) || !Number.isInteger(mes) || mes < 1 || mes > 12) throw new Error("anio y mes requeridos");
    return { anio, mes };
  };
  const seccionDe = (v: any): facturasImp.Seccion => { if (v === "facturas" || v === "combustible" || v === "otras") return v; throw new Error("sección inválida"); };
  const idDe = (v: any) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw new Error("id inválido"); return n; };
  app.get("/api/impuestos/storage", requireImpuestos, (_req, res) => res.json(estadoStorage()));
  app.get("/api/impuestos/proveedores", requireImpuestos, async (req, res) => {
    try { const { anio, mes } = mesDe(req); return res.json(await facturar.proveedoresMes(anio, mes)); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.patch("/api/impuestos/proveedores/:id/hace-factura", requireImpuestos, async (req, res) => {
    try { return res.json(await facturar.setHaceFactura(idDe(req.params.id), z.object({ valor: z.boolean() }).parse(req.body).valor)); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.get("/api/impuestos/proveedores/:id/facturas", requireImpuestos, async (req, res) => {
    try { return res.json(await facturar.facturasProveedor(idDe(req.params.id))); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // Compras con lo que les falta facturar (excluir = como si ESA factura no estuviera, para re-imputarla)
  app.get("/api/impuestos/proveedores/:id/compras", requireImpuestos, async (req, res) => {
    try {
      const excluir = req.query.excluir ? idDe(req.query.excluir) : undefined;
      const e = await facturar.estadoProveedor(idDe(req.params.id), { excluirComprobanteId: excluir });
      return res.json({ compras: e.compras, ajustes: e.ajustes, facturadoDeMas: e.facturadoDeMas });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.get("/api/impuestos/proveedores/:id/ajustes", requireImpuestos, async (req, res) => {
    try { return res.json(await facturar.ajustesProveedor(idDe(req.params.id))); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/ajustes", requireImpuestos, async (req: any, res) => {
    try {
      const b = z.object({ supplierId: z.number().int(), fecha: z.string(), monto: z.number(), nota: z.string() }).parse(req.body);
      return res.json(await facturar.agregarAjuste(b, req.impUserId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/impuestos/ajustes/:id", requireImpuestos, async (req, res) => {
    try { return res.json(await facturar.borrarAjuste(idDe(req.params.id))); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/saldos-iniciales", requireImpuestos, async (req: any, res) => {
    try {
      const b = z.object({ saldos: z.array(z.object({ supplierId: z.number().int(), monto: z.number().min(0) })) }).parse(req.body);
      return res.json(await facturar.guardarSaldosIniciales(b.saldos, { dryRun: req.query.dryRun === "1", userId: req.impUserId }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // Imputación factura → compras. purchaseIds vacío/null = lo más viejo primero. dryRun=1 → antes/después sin escribir.
  app.post("/api/impuestos/comprobantes/:id/imputar", requireImpuestos, async (req: any, res) => {
    try {
      const b = z.object({ purchaseIds: z.array(z.number().int()).nullable() }).parse(req.body);
      return res.json(await facturar.imputar(idDe(req.params.id), b.purchaseIds, { dryRun: req.query.dryRun === "1", userId: req.impUserId }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/impuestos/comprobantes/:id/imputacion", requireImpuestos, async (req, res) => {
    try { return res.json(await facturar.quitarImputacion(idDe(req.params.id))); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/facturas/leer", requireImpuestos, galiciaUpload.array("files", 20), async (req: any, res) => {
    try {
      const files = (req.files ?? []) as any[];
      if (!files.length) return res.status(400).json({ error: "Faltan los archivos (campo 'files')" });
      return res.json(await facturasImp.leerArchivos(files, req.impUserId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/facturas/confirmar", requireImpuestos, async (req: any, res) => {
    try {
      const b = z.object({ items: z.array(facturasImp.ItemConfirmar).min(1) }).parse(req.body);
      return res.json(await facturasImp.confirmar(b.items, { dryRun: req.query.dryRun === "1", userId: req.impUserId }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/comprobantes/:id/archivo", requireImpuestos, galiciaUpload.single("file"), async (req: any, res) => {
    try {
      if (!req.file?.buffer) return res.status(400).json({ error: "Falta el archivo (campo 'file')" });
      return res.json(await facturasImp.adjuntarArchivo(idDe(req.params.id), req.file, req.impUserId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.get("/api/impuestos/archivos/:id", requireImpuestos, async (req, res) => {
    try {
      const a = await facturasImp.archivo(idDe(req.params.id));
      if (!a) return res.status(404).json({ error: "Archivo no encontrado" });
      res.setHeader("Content-Type", a.mime);
      res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(a.nombre)}`);
      res.setHeader("Cache-Control", "private, max-age=3600");
      return res.end(a.buffer);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  app.get("/api/impuestos/comprobantes", requireImpuestos, async (req, res) => {
    try {
      const { anio, mes } = mesDe(req);
      const filas = await facturasImp.comprobantesMes(anio, mes, seccionDe(req.query.seccion));
      return res.json(filas.map(({ storagePath, ...f }) => ({ ...f, comprobante: facturasImp.nombreComprobante(f.tipo, f.puntoVenta, f.numero) })));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // PDF del mes: portada (totales + índice) y los PDF por fecha, unidos en el hilo aparte de PDFs.
  app.get("/api/impuestos/pdf-mes", requireImpuestos, async (req, res) => {
    try {
      const { anio, mes } = mesDe(req); const seccion = seccionDe(req.query.seccion);
      const t0 = Date.now();
      const unir = await facturasImp.jobPdfMes(anio, mes, seccion);
      const bytes = await generarPdf({ kind: "unir", unir });
      const nombre = `${{ facturas: "facturas", combustible: "combustible", otras: "otras" }[seccion]}-${anio}-${String(mes).padStart(2, "0")}.pdf`;
      console.log(`[impuestos] PDF ${nombre}: ${unir.filas.length} comprobantes, ${bytes.length} bytes, ${Date.now() - t0} ms`);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${nombre}"`);
      res.setHeader("Content-Length", String(bytes.length));
      return res.end(Buffer.from(bytes));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // ─── Impuestos Bloque C: Retenciones. La retención la crea la pantalla con POST /api/payments (RETENCION),
  // igual que "+ Retención" de la CC; acá solo se lee el certificado, se chequean duplicados y se guarda el PDF.
  app.get("/api/impuestos/retenciones", requireImpuestos, async (req, res) => {
    try {
      const { anio, mes } = mesDe(req);
      const r = await retencionesImp.retencionesMes(anio, mes);
      return res.json({ ...r, filas: r.filas.map(({ storagePath, mime, ...f }) => f) });
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/retenciones/leer", requireImpuestos, galiciaUpload.array("files", 20), async (req: any, res) => {
    try {
      const files = (req.files ?? []) as any[];
      if (!files.length) return res.status(400).json({ error: "Faltan los archivos (campo 'files')" });
      return res.json(await retencionesImp.leerCertificados(files, req.impUserId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/retenciones/chequear", requireImpuestos, async (req, res) => {
    try {
      const b = z.object({ customerId: z.number().int(), impuesto: z.enum(["IVA", "GANANCIAS", "IIBB", "SIRTAC", "OTRO"]), numero: z.string(), monto: z.number().positive(), fecha: z.string() }).parse(req.body);
      return res.json(await retencionesImp.chequear(b));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/retenciones/vincular", requireImpuestos, async (req, res) => {
    try {
      const b = z.object({ archivoId: z.number().int(), paymentId: z.number().int() }).parse(req.body);
      return res.json(await retencionesImp.vincular(b.archivoId, b.paymentId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.post("/api/impuestos/retenciones/:paymentId/archivo", requireImpuestos, galiciaUpload.single("file"), async (req: any, res) => {
    try {
      if (!req.file?.buffer) return res.status(400).json({ error: "Falta el archivo (campo 'file')" });
      return res.json(await retencionesImp.adjuntarAPago(idDe(req.params.paymentId), req.file, req.impUserId));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  app.get("/api/impuestos/retenciones/pdf-mes", requireImpuestos, async (req, res) => {
    try {
      const { anio, mes } = mesDe(req);
      const t0 = Date.now();
      const unir = await retencionesImp.jobPdfRetenciones(anio, mes);
      const bytes = await generarPdf({ kind: "unir", unir });
      const nombre = `retenciones-${anio}-${String(mes).padStart(2, "0")}.pdf`;
      console.log(`[impuestos] PDF ${nombre}: ${unir.filas.length} certificados, ${bytes.length} bytes, ${Date.now() - t0} ms`);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${nombre}"`);
      res.setHeader("Content-Length", String(bytes.length));
      return res.end(Buffer.from(bytes));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  app.post("/api/galicia/upload", requireAuth, galiciaUpload.single("file"), async (req: any, res) => {
    try {
      if (!req.file?.buffer) return res.status(400).json({ error: "Falta el archivo (campo 'file')" });
      const dryRun = req.query.dryRun === "1" || req.body?.dryRun === "1";
      const result = await storage.importGaliciaExtracto(req.file.buffer, { dryRun });
      return res.json({ ok: true, dryRun, ...result });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Movimientos de Galicia para la vista de Banco (B1, solo lectura) — misma forma que MP.
  app.get("/api/galicia/movements", requireAuth, async (req, res) => {
    try {
      const { from, to } = req.query as Record<string, string | undefined>;
      const results = await storage.getGaliciaMovementsForView(from, to);
      return res.json({ results });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Corregir la categoría de UN movimiento de Galicia a mano (B4). NO crea reglas (sin aprendizaje).
  // id va en el body (el id de Galicia tiene ':' y no es apto para path param).
  app.put("/api/galicia/movements/category", requireAuth, async (req, res) => {
    try {
      const { id, categoryId, socioId, dryRun } = req.body as { id?: string; categoryId?: number | null; socioId?: number | null; dryRun?: boolean };
      if (!id) return res.status(400).json({ error: "id requerido" });
      let name: string | null = null;
      if (categoryId != null) {
        const cats = await storage.getBankCategories();
        name = (cats as any[]).find((c: any) => c.id === categoryId)?.name ?? null;
      }
      const result = await storage.setGaliciaCategory(id, name, { dryRun: dryRun === true, socioId: socioId ?? null });
      return res.json({ ok: true, dryRun: dryRun === true, ...result });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Cruce ECHEQ del extracto ↔ cheque emitido (Paso B). dryRun=1 → solo simula (rollback).
  app.post("/api/galicia/reconciliar-cheques", requireAuth, async (req: any, res) => {
    try {
      const dryRun = req.query.dryRun === "1" || req.body?.dryRun === "1";
      const result = await storage.reconcileChequesEmitidos({ dryRun });
      return res.json({ ok: true, dryRun, ...result });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Cruce de cheques RECIBIDOS depositados ↔ créditos del extracto Galicia (dryRun=1 → no aplica)
  app.post("/api/galicia/reconciliar-cheques-recibidos", requireAuth, async (req: any, res) => {
    try {
      const dryRun = req.query.dryRun === "1" || req.body?.dryRun === "1";
      const result = await storage.reconcileChequesRecibidos({ dryRun });
      return res.json({ ok: true, dryRun, ...result });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.get("/api/bank-categories", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getBankCategories());
    } catch (_) {
      // Tabla puede no existir aún si la migración no corrió — devolver array vacío
      return res.json([]);
    }
  });

  app.post("/api/bank-categories", requireAuth, async (req, res) => {
    try {
      const { name, afectaEgresos } = req.body as { name?: string; afectaEgresos?: boolean };
      if (!name?.trim()) return res.status(400).json({ error: "Nombre requerido" });
      return res.json(await storage.createBankCategory(name.trim(), afectaEgresos !== false));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.put("/api/bank-categories/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { name } = req.body as { name?: string };
      if (!name?.trim()) return res.status(400).json({ error: "Nombre requerido" });
      return res.json(await storage.updateBankCategory(id, name.trim()));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.put("/api/mp/movements/:mpId/category", requireAuth, async (req, res) => {
    try {
      const { mpId } = req.params;
      const { categoryId, amount, fee, date, isOutgoing, description } = req.body as {
        categoryId: number | null;
        amount?: number;   // monto TRANSFERIDO (gross), sin comisión
        fee?: number;      // comisión de MP → va a categoría "Comisiones"
        date?: string;
        isOutgoing?: boolean;
        description?: string;
      };
      await storage.setMpMovementCategory(mpId, categoryId ?? null);

      const sourceId = `mp:${mpId}`;
      if (categoryId != null && amount != null && amount > 0) {
        const cats = await storage.getBankCategories();
        const catName = cats.find(c => c.id === categoryId)?.name ?? "Sin categoría";
        const socioRaw = req.body.socioId != null ? parseInt(String(req.body.socioId)) : NaN;
        const movDate = date ?? new Date().toISOString().slice(0, 10);
        const movDesc = description || (isOutgoing ? "Pago banco" : "Cobro banco");
        await storage.reconcileMpCajaMovement({
          sourceId, date: movDate, type: isOutgoing ? "egreso" : "ingreso",
          description: movDesc, gross: parseFloat(String(amount)), category: catName,
          socioId: catName === "Retiro" && !isNaN(socioRaw) ? socioRaw : null,
        });
        await storage.syncMpFee({ sourceId, fee: fee != null ? parseFloat(String(fee)) : 0, date: movDate, description: movDesc });
      } else {
        await storage.deleteBankMovementFromCaja(sourceId); // borra el principal, la comisión y el retiro
      }

      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Bank Contacts ────────────────────────────────────────────────────────────
  app.get("/api/bank-contacts", requireAuth, async (_req, res) => {
    try {
      return res.json(await storage.getBankContacts());
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.post("/api/bank-contacts", requireAuth, async (req, res) => {
    try {
      const { identifier, displayName, type, entityId } = req.body as {
        identifier: string; displayName: string; type: string; entityId?: number | null;
      };
      if (!identifier?.trim()) return res.status(400).json({ error: "identifier requerido" });
      if (!displayName?.trim()) return res.status(400).json({ error: "displayName requerido" });
      if (!type?.trim()) return res.status(400).json({ error: "type requerido" });
      const contact = await storage.createBankContact({
        identifier: identifier.trim(),
        displayName: displayName.trim(),
        type,
        entityId: entityId ?? null,
      });
      return res.json(contact);
    } catch (e: any) {
      if ((e as any).code === "23505") return res.status(409).json({ error: "Ese identificador ya existe" });
      return res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/bank-contacts/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { displayName, type, entityId } = req.body as { displayName?: string; type?: string; entityId?: number | null };
      const contact = await storage.updateBankContact(id, {
        ...(displayName ? { displayName: displayName.trim() } : {}),
        ...(type ? { type } : {}),
        ...(entityId !== undefined ? { entityId: entityId ?? null } : {}),
      });
      return res.json(contact);
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  app.delete("/api/bank-contacts/:id", requireAuth, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      await storage.deleteBankContact(id);
      return res.json({ ok: true });
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── MP Report Sync ────────────────────────────────────────────
  app.post('/api/mp/sync-report', requireAuth, async (_req, res) => {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) return res.status(500).json({ error: 'MP_ACCESS_TOKEN no configurado' });
    try {
      const result = await syncMpReport(token);
      return res.json(result);
    } catch (e: any) {
      return res.status(500).json({ error: e.message });
    }
  });

    // ─── Pedidos pendientes por cliente (para vincular pagos MP) ──────────────
  app.get("/api/customers/:id/pedidos-pendientes", requireAuth, async (req, res) => {
    try {
      const customerId = parseInt(req.params.id);
      const pending = await storage.getPendingOrdersForCustomer(customerId);
      return res.json(pending.map(o => ({
        ...o,
        pendingAmount: String((parseFloat(o.total) - parseFloat(o.paidAmount)).toFixed(2)),
      })));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // ─── Bank Payment Links — vincular movimiento MP a pedidos ───────────────
  app.post("/api/bank-payment-links", requireAuth, async (req, res) => {
    try {
      const { movementId, customerId, date, notes, links, galiciaId, loadCuit, dryRun } = req.body as {
        movementId: string; customerId: number; date: string; notes?: string;
        links: Array<{ pedidoId: number; montoAplicado: number }>;
        galiciaId?: string; loadCuit?: string; dryRun?: boolean;
      };
      if (!movementId) return res.status(400).json({ error: "movementId requerido" });
      if (!customerId) return res.status(400).json({ error: "customerId requerido" });
      if (!Array.isArray(links) || links.length === 0) return res.status(400).json({ error: "links requerido" });
      const totalAmount = links.reduce((s, l) => s + (l.montoAplicado || 0), 0);

      // DRY-RUN: preview del efecto en la CC, SIN escribir nada. El pago baja la deuda
      // exactamente por el monto (solo aumenta la cobranza del cliente).
      if (dryRun === true) {
        const summary = await storage.getCCSummary("2000-01-01", new Date().toISOString().slice(0, 10));
        const cust = (summary.customers as any[]).find(c => c.customerId === customerId);
        const saldoAntes = cust?.saldo ?? 0;
        return res.json({ dryRun: true, customerId, customerName: cust?.customerName ?? null, totalAmount, saldoAntes, saldoDespues: Math.round(saldoAntes - totalAmount) });
      }

      const result = await storage.applyBankMovementToOrders({
        movementId, customerId, date: date ?? new Date().toISOString().slice(0, 10),
        notes, links, userId: req.session.userId!, galiciaId, loadCuit,
      });
      return res.json(result);
    } catch (e: any) { return res.status(/no se duplica/.test(e.message ?? "") ? 409 : 500).json({ error: e.message }); }
  });

  // ── Anti-duplicado de pagos (09/12/2026) ──────────────────────────────────────
  // Pagos cargados a mano que coinciden con un movimiento (mismo tercero, mismo importe, ±7 días).
  app.get("/api/bank/coincidencias", requireAuth, async (req, res) => {
    try {
      const q = req.query as Record<string, string | undefined>;
      const tipo = q.tipo === "proveedor" ? "proveedor" : "cliente";
      const entityId = Number(q.entityId); const amount = Number(q.amount);
      if (!entityId || !(amount > 0)) return res.json([]);
      return res.json(await storage.getCoincidenciasPago({ tipo, entityId, amount, date: String(q.date ?? "").slice(0, 10), dias: q.dias ? Number(q.dias) : 7 }));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });
  // Vincular el movimiento a un pago ya cargado a mano (no crea pago, no toca la CC).
  app.post("/api/bank/vincular-pago", requireAuth, async (req, res) => {
    try {
      const { tipo, paymentId, movementId, galiciaId } = req.body as { tipo?: string; paymentId?: number; movementId?: string; galiciaId?: string };
      if (!movementId || !paymentId) return res.status(400).json({ error: "movementId y paymentId requeridos" });
      return res.json(await storage.vincularPagoMovimiento({ tipo: tipo === "proveedor" ? "proveedor" : "cliente", paymentId: Number(paymentId), movementId: String(movementId), galiciaId }));
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });
  // "Pago ya registrado" para cobros de clientes, MP o Galicia (NO toca la CC).
  app.post("/api/bank/cobro/ya-registrado", requireAuth, async (req, res) => {
    try {
      const { id } = req.body as { id?: string };
      if (!id) return res.status(400).json({ error: "id requerido" });
      return res.json(await storage.marcarCobroYaRegistrado(String(id)));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Marcar un cobro de Galicia como "ya registrado" a mano (NO toca CC, deja de figurar pendiente).
  app.post("/api/galicia/cobro/ya-registrado", requireAuth, async (req, res) => {
    try {
      const { id } = req.body as { id?: string };
      if (!id) return res.status(400).json({ error: "id requerido" });
      return res.json(await storage.marcarCobroGaliciaYaRegistrado(id));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  // Aplicar un movimiento de banco a la CC de un proveedor (baja su deuda). dryRun=preview.
  app.post("/api/bank/supplier-payment", requireAuth, async (req: any, res) => {
    try {
      const { movementId, supplierId, amount, date, method, galiciaId, dryRun, purchaseIds } = req.body as {
        movementId?: string; supplierId?: number; amount?: number; date?: string;
        method?: string; galiciaId?: string; dryRun?: boolean; purchaseIds?: number[];
      };
      if (!movementId) return res.status(400).json({ error: "movementId requerido" });
      if (!supplierId) return res.status(400).json({ error: "supplierId requerido" });
      if (!(amount && amount > 0)) return res.status(400).json({ error: "amount inválido" });
      const result = await storage.applyBankMovementToSupplier({
        movementId, supplierId, amount, date: date ?? new Date().toISOString().slice(0, 10),
        method, galiciaId, userId: req.session.userId, dryRun: dryRun === true,
        purchaseIds: Array.isArray(purchaseIds) ? purchaseIds.map(Number).filter((n) => !isNaN(n)) : undefined,
      });
      return res.json(result);
    } catch (e: any) { return res.status(400).json({ error: e.message }); }
  });

  // Marcar un pago a proveedor de Galicia como "ya registrado" (NO toca CC).
  app.post("/api/galicia/pago-proveedor/ya-registrado", requireAuth, async (req, res) => {
    try {
      const { id } = req.body as { id?: string };
      if (!id) return res.status(400).json({ error: "id requerido" });
      return res.json(await storage.marcarPagoProveedorYaRegistrado(id));
    } catch (e: any) { return res.status(500).json({ error: e.message }); }
  });

  return httpServer;
}
