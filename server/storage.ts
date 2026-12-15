import { db } from "./db";
import {
  users, customers, products, purchases, purchaseItems,
  stockMovements, productCostHistory, orders, orderItems,
  priceHistory, remitos, productUnits, payments, withholdings, paymentOrderLinks, paymentLines,
  suppliers, supplierPayments, supplierPaymentPurchaseLinks, clientGroups, clientGroupMembers, priceListItems,
  invoices, cajaMovements, bankCategories, mpMovementOverrides, bankContacts, bankPaymentLinks,
  mpMovementIdentifiers,
  creditNotes,
  cuentasFinancieras,
  orderIntakeLogs, customerContacts, waPendingNumbers, waQuestions, customerProductMemory, customerAliases, waInbox, botRules,
  purchaseReceiptLogs, supplierProductMemory, supplierReceiptHints,
  type OrderIntakeLog, type CustomerContact, type WaPendingNumber, type WaQuestion, type PurchaseReceiptLog,
  type User, type Customer, type Product, type Purchase,
  type PurchaseItem, type Order,
  type OrderItem, type PriceHistory, type Remito, type ProductUnit,
  type Payment, type Withholding, type InsertPayment, type InsertWithholding,
  type Supplier, type SupplierPayment, type InsertSupplier, type InsertSupplierPayment,
  type PriceListItem, type InsertPriceListItem,
  type Invoice, type InsertInvoice,
  type CreditNote, type InsertCreditNote,
  type CajaMovement, type InsertCajaMovement,
  type BankCategory,
  type BankContact, type InsertBankContact,
  type MpMovementIdentifier,
  appSettings, orderSnapshots, waOutbound, invoiceOrders, invoiceQueue, messageTemplates, aiUsage, costRates, priceListHistory,
} from "@shared/schema";
type MessageTemplateRow = typeof messageTemplates.$inferSelect;
type WaOutboundRow = typeof waOutbound.$inferSelect;
type InvoiceQueueRow = typeof invoiceQueue.$inferSelect;
import { eq, desc, asc, and, or, sql as drizzleSql, ne, gte, lt, lte, between, inArray } from "drizzle-orm";
import { dbEnumToCanonical } from "@shared/units";
import { ivaRateOf, hasIvaOn } from "@shared/iva";
import { esCantidadVaga } from "@shared/cantidad-vaga";
import * as comisiones from "./comisiones";
import bcrypt from "bcryptjs";
import { getHistoricalMonthStats, isHistoricalMonth, listHistoricalMonths } from "./historical-stats";

// ─── CC Helpers ────────────────────────────────────────────────────────────────
// La tasa de IVA sale de products.iva_rate (única fuente, helper compartido). Ver M6.

// Items enriched with product name/category + tasa de IVA para el cálculo
type RawOrderItem = {
  orderId: number;
  customerId: number;
  orderDate: string; // ISO date string
  quantity: string;
  pricePerUnit: string | null;
  costPerUnit: string;
  overrideCostPerUnit: string | null;
  unit: string;
  productName: string;
  productCategory: string;
  ivaRate?: string | null; // tasa del producto (products.iva_rate)
  ivaOverride?: boolean | null; // orders.iva_override (IVA forzado por pedido; null = según el cliente)
};

// Compute billing amount for one item (with or without IVA)
function itemBilling(item: RawOrderItem, hasIva: boolean): number {
  if (!item.pricePerUnit || parseFloat(item.pricePerUnit) === 0) return 0;
  const subtotal = parseFloat(item.quantity) * parseFloat(item.pricePerUnit);
  return hasIva ? subtotal * (1 + ivaRateOf(item)) : subtotal;
}

// Compute gross profit for one item (revenue with IVA minus cost)
function itemProfit(item: RawOrderItem, hasIva: boolean): number {
  const qty = parseFloat(item.quantity);
  const cost = parseFloat(item.overrideCostPerUnit ?? item.costPerUnit ?? "0");
  return itemBilling(item, hasIva) - qty * cost;
}

// Forma REAL que devuelven las queries crudas de obligacion_pagos: snake_case + numeric
// casteado a float (distinta del $inferSelect de Drizzle, que es camelCase + string). M8.
type ObligacionPagoRow = {
  id: number; obligacion_id: number; fecha: string; monto: number; moneda: string;
  cotizacion: number | null; monto_ars: number; cuenta_pago_id: number | null; created_at: string | Date;
};

// Is this unit a "bulto" (physical box/bag)?
const BULTO_UNITS = new Set(["CAJON", "BOLSA", "BANDEJA"]);
function isBulto(unit: string): boolean {
  return BULTO_UNITS.has(unit.toUpperCase());
}

// Históricos de ventas/comisiones cargados a mano para meses sin pedidos (por vendedor + YYYY-MM).
// Si un mes tiene override, se usa ese valor (en el banner mensual y en el gráfico) en vez de calcular.
const VENDEDOR_HIST: Record<string, Record<string, { facturacion: number; comisiones: number }>> = {
  Juan: {
    "2026-01": { facturacion: 707300, comisiones: 35365 },
    "2026-02": { facturacion: 5644580, comisiones: 282229 },
    "2026-03": { facturacion: 6003480, comisiones: 300174 },
  },
};

// Match leyenda del extracto Galicia → socio: el PRIMER nombre y el APELLIDO (última palabra) del socio tienen que
// aparecer como palabras enteras en la leyenda, en cualquier orden. Normaliza acentos ("JOAQUIN" vs "Joaquín").
// Ej: "JOAQUIN ALBERTO COLI | 20415442654 | VARIOS" → Joaquín Coli. 30/10: antes bastaba el primer nombre, y
// cualquier proveedor llamado Federico se tomaba como retiro; "VIDUHEIRO SERGIO DAN" (proveedor) no matchea.
function _normName(s: string): string {
  return String(s ?? "").toUpperCase()
    .replace(/[ÁÀÄÂÃ]/g, "A").replace(/[ÉÈËÊ]/g, "E").replace(/[ÍÌÏÎ]/g, "I")
    .replace(/[ÓÒÖÔÕ]/g, "O").replace(/[ÚÙÜÛ]/g, "U");
}
export function matchSocioByLeyenda(leyenda: string | null | undefined, socios: { id: number; nombre: string }[]): number | null {
  const L = _normName(leyenda ?? "");
  if (!L) return null;
  const palabras = new Set(L.split(/[^A-Z]+/).filter(Boolean));
  for (const s of socios) {
    const partes = _normName(s.nombre).split(/[^A-Z]+/).filter(Boolean);
    const first = partes[0] ?? "", last = partes[partes.length - 1] ?? "";
    if (first.length >= 3 && last.length >= 3 && palabras.has(first) && palabras.has(last)) return s.id;
  }
  return null;
}

// A-12: ids de los últimos renglones insertados por addItemsToOrder (el bot los necesita para preguntar/corregir)
/** Contexto de costos en memoria (ver _costContext). */
type CostCtx = {
  pus: Map<number, any[]>;                                                      // product_units por producto, orden por id
  ultimaCompraEnvase: Map<string, { unit: string; weightPerPackage: string | null }>; // "productId:ENVASE" → última compra en ese envase
  ultimoPesoCompra: Map<number, string>;                                        // productId → weight_per_package de la última compra con peso > 0
};
const PKG_BOLSA = ['bolsa', 'bolsa_propia'];

let lastAddedItemIds: number[] = [];

// Costo vigente por unidad, consulta a consulta. Función de módulo (no método) para poder pasarla como
// fallback a _costFromCtx sin referenciar `this` (eso rompe la inferencia de tipos de `storage`).
async function costForUnitDb(productId: number, unit: string, tx: any = db, ignoreStock = false): Promise<string> {
  const canonical = dbEnumToCanonical(unit);
  const isPackageUnit = ['CAJON', 'BOLSA', 'BANDEJA'].includes(canonical);

  // 1) Coincidencia exacta — SOLO para unidades base (no CAJON/BOLSA/BANDEJA)
  // Las unidades de envase siempre derivan del row base para evitar rows CAJON del modelo antiguo
  if (!isPackageUnit) {
    const [exactPu] = await tx.select().from(productUnits)
      .where(and(eq(productUnits.productId, productId), eq(productUnits.unit, canonical)))
      .limit(1);
    if (exactPu && parseFloat(exactPu.avgCost as string) > 0) {
      if (ignoreStock || parseFloat(exactPu.stockQty as string) > 0) return exactPu.avgCost as string;
      // Hay costo histórico pero sin stock — intentar derivar de otra fila base con stock
    }
    // 1b) Fallback cross-unit: buscar otra fila base con stock para derivar el costo
    // Cubre: KG order con ATADO/UNIDAD stock (cost_kg = altCost/wpu)
    //        MAPLE/UNIDAD order cuando la otra es la que tiene stock (huevos)
    if (!ignoreStock) {
      const [altBase] = await tx.select().from(productUnits)
        .where(and(
          eq(productUnits.productId, productId),
          drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
          drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
          drizzleSql`${productUnits.unit} != ${canonical}`,
          drizzleSql`${productUnits.stockQty}::numeric > 0`,
          drizzleSql`${productUnits.avgCost}::numeric > 0`,
        ))
        .orderBy(drizzleSql`${productUnits.stockQty}::numeric DESC`)
        .limit(1);
      if (altBase) {
        const altCost = parseFloat(altBase.avgCost as string);
        const altWpu = parseFloat(altBase.weightPerUnit as string ?? "0");
        // MAPLE ↔ UNIDAD: misma unidad conceptual (huevos, 1 MAPLE = 1 UNIDAD = 1 docena)
        if (['MAPLE','UNIDAD'].includes(canonical) && ['MAPLE','UNIDAD'].includes(altBase.unit)) {
          return altBase.avgCost as string;
        }
        // KG order: altBase es ATADO o UNIDAD con wpu = KG por unidad → cost_per_KG = altCost / wpu
        if (canonical === 'KG' && altWpu > 0) {
          return (altCost / altWpu).toFixed(4);
        }
      }
    }
    return "0"; // hay costo histórico pero sin stock (o no hay fallback viable)
  }

  // 2) Unidad de envase: derivar de fila base × weight_per_package
  // CRÍTICO: solo buscar filas base que NO sean unidades de envase (excluye rows CAJON mal marcados)
  // Ordenar por stockQty DESC para preferir filas con stock real sobre filas históricas vacías
  if (isPackageUnit) {
    // La última compra de ese envase dice qué trae adentro (KG, ATADO, MAPLE...). La fila base
    // del costo tiene que ser ESA unidad: un cajón de remolacha trae atados, uno de champignon
    // trae kg. Antes se tomaba "la fila con más stock" y podía mezclar unidades.
    const [lastPkgPi] = await tx.select({ unit: purchaseItems.unit })
      .from(purchaseItems)
      .where(and(eq(purchaseItems.productId, productId), eq(purchaseItems.purchaseUnit, canonical as any)))
      .orderBy(desc(purchaseItems.id))
      .limit(1);
    const baseConds = [
      eq(productUnits.productId, productId),
      drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
      drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
    ];
    let [baseRow] = lastPkgPi
      ? await tx.select().from(productUnits)
          .where(and(...baseConds, eq(productUnits.unit, dbEnumToCanonical(lastPkgPi.unit as string))))
          .limit(1)
      : [undefined];
    if (!baseRow) {
      [baseRow] = await tx.select().from(productUnits)
        .where(and(...baseConds))
        .orderBy(drizzleSql`${productUnits.stockQty}::numeric DESC, ${productUnits.avgCost}::numeric DESC`)
        .limit(1);
    }
    if (baseRow && parseFloat(baseRow.avgCost as string) > 0) {
      if (ignoreStock || parseFloat(baseRow.stockQty as string) > 0) {
        const [recentPi] = await tx.select({ weightPerPackage: purchaseItems.weightPerPackage })
          .from(purchaseItems)
          .where(and(
            eq(purchaseItems.productId, productId),
            eq(purchaseItems.purchaseUnit, canonical as any),
          ))
          .orderBy(desc(purchaseItems.id))
          .limit(1);
        let wpu = recentPi?.weightPerPackage ? parseFloat(recentPi.weightPerPackage as string) : 0;
        // Factor explícito por envase: para envases que se VENDEN pero no se COMPRAN
        // (ej. rúcula por BANDEJA = 12 atados). La fila product_units del propio envase con
        // weight_per_unit > 0 manda antes que el factor genérico de la fila base (que sería el del cajón).
        if (wpu === 0) {
          const [pkgRow] = await tx.select({ weightPerUnit: productUnits.weightPerUnit })
            .from(productUnits)
            .where(and(eq(productUnits.productId, productId), eq(productUnits.unit, canonical)))
            .limit(1);
          wpu = parseFloat(pkgRow?.weightPerUnit as string ?? "0");
        }
        if (wpu === 0) wpu = parseFloat(baseRow.weightPerUnit as string ?? "0");
        // Fallback para datos viejos sin purchaseUnit: cualquier compra con weightPerPackage > 0
        if (wpu === 0) {
          const [anyPi] = await tx.select({ weightPerPackage: purchaseItems.weightPerPackage })
            .from(purchaseItems)
            .where(and(
              eq(purchaseItems.productId, productId),
              drizzleSql`${purchaseItems.weightPerPackage}::numeric > 0`,
            ))
            .orderBy(desc(purchaseItems.id))
            .limit(1);
          wpu = parseFloat(anyPi?.weightPerPackage as string ?? "0");
        }
        // Huevos: 1 CAJON = 12 MAPLES siempre (constante universal)
        if (wpu === 0 && baseRow.unit === "MAPLE") wpu = 12;
        if (wpu > 0) return (parseFloat(baseRow.avgCost as string) * wpu).toFixed(4);
      }
      return "0"; // base tiene costo pero sin stock
    }
  }

  // 3 & 4: solo cuando ignoreStock=true (ej. rinde de producto nunca comprado)
  if (ignoreStock) {
    const [p] = await tx.select().from(products).where(eq(products.id, productId)).limit(1);
    if (p?.averageCost && parseFloat(p.averageCost as string) > 0) return p.averageCost as string;
    const [lastPi] = await tx.select({ costPerUnit: purchaseItems.costPerUnit })
      .from(purchaseItems)
      .where(eq(purchaseItems.productId, productId))
      .orderBy(desc(purchaseItems.id))
      .limit(1);
    if (lastPi?.costPerUnit && parseFloat(lastPi.costPerUnit as string) > 0) return lastPi.costPerUnit as string;
  }

  return "0";
}

export type NotaCC = {
  id: number; customerId: number; customerName: string; tipo: "ND" | "NC"; fecha: string; numero: string; concepto: string | null;
  total: number;      // siempre positivo
  aplicado: number;   // suma de vínculos con signo (ND +, NC −)
  pendiente: number;  // (ND: +total, NC: −total) − aplicado
};

export const storage = {
  // ─── Auth ─────────────────────────────────────────────────────────────────
  async getUserByEmail(email: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
    return user;
  },

  async getUserById(id: number): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
    return user;
  },

  async verifyPassword(plain: string, hash: string): Promise<boolean> {
    return bcrypt.compare(plain, hash);
  },

  // ─── Users ────────────────────────────────────────────────────────────────
  async getUsers(): Promise<User[]> {
    return db.select().from(users).orderBy(asc(users.name));
  },

  async createUser(data: { name: string; email: string; password: string; role: "admin" | "operator" | "vendedor" | "galpon" | "administrativo" }): Promise<User> {
    const passwordHash = await bcrypt.hash(data.password, 10);
    const [user] = await db.insert(users).values({
      name: data.name,
      email: data.email,
      passwordHash,
      role: data.role,
    }).returning();
    return user;
  },

  // ─── Customers ────────────────────────────────────────────────────────────
  async getCustomers(): Promise<Customer[]> {
    return db.select().from(customers).orderBy(asc(customers.name));
  },

  async getCustomer(id: number): Promise<Customer | undefined> {
    const [c] = await db.select().from(customers).where(eq(customers.id, id)).limit(1);
    return c;
  },

  async createCustomer(data: Omit<typeof customers.$inferInsert, "id" | "createdAt">): Promise<Customer> {
    const [c] = await db.insert(customers).values(data).returning();
    return c;
  },

  async updateCustomer(id: number, data: Partial<typeof customers.$inferInsert>): Promise<Customer> {
    const [c] = await db.update(customers).set(data).where(eq(customers.id, id)).returning();
    return c;
  },

  async deleteCustomer(id: number): Promise<void> {
    await db.update(customers).set({ active: false }).where(eq(customers.id, id));
  },

  // ─── Products ─────────────────────────────────────────────────────────────
  async getProducts(filters?: { category?: string; search?: string }): Promise<Product[]> {
    const conditions = [eq(products.active, true)];
    if (filters?.category) conditions.push(drizzleSql`${products.category} = ${filters.category}`);
    if (filters?.search) conditions.push(drizzleSql`upper(${products.name}) LIKE ${'%' + filters.search.toUpperCase() + '%'}`);
    return db.select().from(products)
      .where(conditions.length === 1 ? conditions[0] : and(...conditions as any))
      .orderBy(asc(products.name));
  },

  async getProduct(id: number): Promise<Product | undefined> {
    const [p] = await db.select().from(products).where(eq(products.id, id)).limit(1);
    return p;
  },

  async createProduct(data: Omit<typeof products.$inferInsert, "id" | "createdAt" | "averageCost" | "currentStock">): Promise<Product> {
    const [p] = await db.insert(products).values({ ...data, sku: null, averageCost: "0", currentStock: "0" }).returning();
    return p;
  },

  async updateProduct(id: number, data: Partial<typeof products.$inferInsert>, units?: string[]): Promise<Product> {
    const [p] = await db.update(products).set(data).where(eq(products.id, id)).returning();
    return p;
  },

  async deleteProduct(id: number): Promise<void> {
    await db.update(products).set({ active: false }).where(eq(products.id, id));
  },

  // ─── Price History ─────────────────────────────────────────────────────────
  async getLastPrice(customerId: number, productId: number): Promise<PriceHistory | undefined> {
    const [record] = await db
      .select()
      .from(priceHistory)
      .where(and(eq(priceHistory.customerId, customerId), eq(priceHistory.productId, productId)))
      .orderBy(desc(priceHistory.createdAt))
      .limit(1);
    return record;
  },

  async savePriceHistory(customerId: number, productId: number, pricePerUnit: string, orderId: number): Promise<void> {
    await db.insert(priceHistory).values({ customerId, productId, pricePerUnit, orderId });
  },

  // ─── Purchases ────────────────────────────────────────────────────────────
  async getPurchases(date?: string): Promise<(Purchase & { itemCount: number; bultos: number })[]> {
    let all: Purchase[];
    if (date) {
      all = await db.select().from(purchases)
        .where(drizzleSql`${purchases.purchaseDate}::date = ${date}::date`)
        .orderBy(desc(purchases.createdAt));
    } else {
      all = await db.select().from(purchases).orderBy(desc(purchases.createdAt));
    }
    const result = await Promise.all(
      all.map(async (p) => {
        const items = await db.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, p.id));
        // Bultos = lo cargado como CAJON o BOLSA (misma lógica que el dashboard)
        const bultos = items.reduce((s, it) => {
          const pu = String((it as any).purchaseUnit ?? "").toUpperCase();
          const u = String(it.unit ?? "").toUpperCase();
          if (pu === "CAJON" || pu === "BOLSA") return s + (parseFloat(String((it as any).purchaseQty ?? "0")) || 0);
          if (u === "CAJON" || u === "BOLSA") return s + (parseFloat(String(it.quantity ?? "0")) || 0);
          return s;
        }, 0);
        return { ...p, itemCount: items.length, bultos };
      })
    );
    return result;
  },

  async getPurchase(id: number): Promise<(Purchase & { items: (PurchaseItem & { product: Product })[] }) | undefined> {
    const [p] = await db.select().from(purchases).where(eq(purchases.id, id)).limit(1);
    if (!p) return undefined;
    const items = await db.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, id));
    const itemsWithProducts = await Promise.all(
      items.map(async (item) => {
        const [product] = await db.select().from(products).where(eq(products.id, item.productId)).limit(1);
        return { ...item, product };
      })
    );
    return { ...p, items: itemsWithProducts };
  },

  async createPurchase(data: {
    folio: string;
    supplierName: string;
    supplierId?: number | null;
    paymentMethod?: string;
    purchaseDate: Date;
    notes?: string;
    createdBy: number;
    totalEmptyCostExtra?: string;
    items: {
      productId: number;
      quantity: string;
      unit: string;
      costPerUnit: string;
      costPerPurchaseUnit?: string;
      purchaseQty?: string;
      purchaseUnit?: string;
      weightPerPackage?: string;
      emptyCost?: string;
    }[];
    confirm?: boolean; // true = el usuario ya vio y aceptó las advertencias
  }): Promise<Purchase> {
    if (!data.confirm) {
      const warnings = await this._purchaseWarnings(data.items);
      if (warnings.length > 0) throw Object.assign(new Error(warnings.join("\n")), { code: "CONFIRM_REQUIRED", warnings });
    }
    // Pre-compute totals (no DB)
    let total = 0;
    let totalEmptyCost = 0;
    const itemsWithSubtotal = data.items.map((item) => {
      // Use original purchase-unit price when available to avoid floating-point
      // accumulation errors from costPerBase × totalBaseQty.
      const subtotal = item.costPerPurchaseUnit && item.purchaseQty
        ? Math.round(parseFloat(item.purchaseQty) * parseFloat(item.costPerPurchaseUnit) * 100) / 100
        : Math.round(parseFloat(item.quantity) * parseFloat(item.costPerUnit) * 100) / 100;
      total += subtotal;
      const emptyCost = parseFloat(item.emptyCost ?? "0") || 0;
      const emptyQty = item.purchaseQty ? parseFloat(item.purchaseQty) : parseFloat(item.quantity);
      totalEmptyCost += emptyCost * emptyQty;
      return { ...item, subtotal: subtotal.toFixed(2) };
    });
    // Add any global empty cost not tied to a specific item (e.g., for KG/ATADO purchases)
    totalEmptyCost += parseFloat(data.totalEmptyCostExtra ?? "0") || 0;

    const purchaseDateStr = data.purchaseDate.toISOString().slice(0, 10);

    return db.transaction(async (tx) => {
      const isAutoPayment = data.paymentMethod === "efectivo" || data.paymentMethod === "transferencia";
      const [purchase] = await tx.insert(purchases).values({
        folio: data.folio,
        supplierName: data.supplierName,
        supplierId: data.supplierId ?? null,
        paymentMethod: data.paymentMethod ?? "cuenta_corriente",
        isPaid: isAutoPayment,
        totalEmptyCost: totalEmptyCost.toFixed(2),
        purchaseDate: data.purchaseDate,
        notes: data.notes,
        createdBy: data.createdBy,
        total: (total + totalEmptyCost).toFixed(2),
      }).returning();

      // Auto-create supplier payment for cash/transfer purchases
      if (isAutoPayment && data.supplierId) {
        const dateStr = data.purchaseDate.toISOString().slice(0, 10);
        await tx.insert(supplierPayments).values({
          supplierId: data.supplierId,
          date: dateStr,
          amount: (total + totalEmptyCost).toFixed(2),
          method: data.paymentMethod === "efectivo" ? "EFECTIVO" : "TRANSFERENCIA",
          notes: `Pago automático compra ${data.folio}`,
          purchaseId: purchase.id,
          createdBy: data.createdBy,
        });
      }

      await tx.insert(purchaseItems).values(
        itemsWithSubtotal.map((item) => ({
          purchaseId: purchase.id,
          productId: item.productId,
          quantity: item.quantity,
          unit: item.unit as any,
          costPerUnit: item.costPerUnit,
          subtotal: item.subtotal,
          ...(item.purchaseQty ? { purchaseQty: item.purchaseQty } : {}),
          ...(item.purchaseUnit ? { purchaseUnit: item.purchaseUnit as any } : {}),
          ...(item.weightPerPackage ? { weightPerPackage: item.weightPerPackage } : {}),
          ...(item.emptyCost && parseFloat(item.emptyCost) > 0 ? { emptyCost: item.emptyCost } : {}),
          ...(item.costPerPurchaseUnit ? { costPerPurchaseUnit: item.costPerPurchaseUnit } : {}),
        }))
      );

      // Ordenar por productId para adquirir locks en orden consistente → evita deadlocks
      const sortedItems = [...data.items].sort((a, b) => a.productId - b.productId);

      for (const item of sortedItems) {
        // FOR UPDATE: serializa escrituras concurrentes de stock/costo sobre el mismo producto
        const [product] = await tx.select().from(products)
          .where(eq(products.id, item.productId))
          .for('update')
          .limit(1);
        if (!product) continue;

        // item.quantity y item.costPerUnit ya vienen en unidad base (frontend convierte)
        const newQty = parseFloat(item.quantity);
        const newCost = parseFloat(item.costPerUnit);
        const baseUnitCanonical = dbEnumToCanonical(item.unit); // e.g. KG, MAPLE, ATADO

        // Datos del envase (si la compra fue en CAJON/BOLSA/BANDEJA)
        const purchaseQtyNum = item.purchaseQty ? parseFloat(item.purchaseQty) : 0;
        const weightPerPackage = item.weightPerPackage ? parseFloat(item.weightPerPackage) : 0;
        const isPackagePurchase = !!(item.purchaseUnit && weightPerPackage > 0 && purchaseQtyNum > 0);

        // ── product_units: UNA SOLA FILA por producto (unidad base) ─────────────
        const [existingPU] = await tx.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, baseUnitCanonical)))
          .for('update')
          .limit(1);

        let newPuAvgCost: number;
        let newWeightPerUnit: number;

        if (existingPU) {
          const puStock = parseFloat(existingPU.stockQty as string);
          const puCost = parseFloat(existingPU.avgCost as string);
          newPuAvgCost = newCost === 0
            ? puCost
            : (puStock + newQty === 0 ? newCost : (puStock * puCost + newQty * newCost) / (puStock + newQty));

          // Recalcular weight_per_unit como promedio ponderado de unidades base por envase
          if (isPackagePurchase) {
            const oldWPU = parseFloat(existingPU.weightPerUnit as string ?? "0");
            if (oldWPU > 0 && puStock > 0) {
              const oldPackages = puStock / oldWPU;
              newWeightPerUnit = (oldPackages * oldWPU + purchaseQtyNum * weightPerPackage) / (oldPackages + purchaseQtyNum);
            } else {
              newWeightPerUnit = weightPerPackage;
            }
          } else {
            newWeightPerUnit = parseFloat(existingPU.weightPerUnit as string ?? "0");
          }

          const puUpdate: Record<string, any> = {
            stockQty: (puStock + newQty).toFixed(4),
            avgCost: newPuAvgCost.toFixed(4),
            baseUnit: baseUnitCanonical,
            isActive: true, // reactivar si fue desactivado desde la vista de stock
          };
          if (isPackagePurchase) {
            puUpdate.weightPerUnit = newWeightPerUnit.toFixed(4);
          } else if (baseUnitCanonical === "MAPLE" && parseFloat(existingPU.weightPerUnit as string ?? "0") === 0) {
            puUpdate.weightPerUnit = "12.0000"; // Huevos: 1 CAJON = 12 MAPLES siempre
          }

          await tx.update(productUnits).set(puUpdate).where(eq(productUnits.id, existingPU.id));
        } else {
          newPuAvgCost = newCost;
          newWeightPerUnit = weightPerPackage;
          await tx.insert(productUnits).values({
            productId: item.productId,
            unit: baseUnitCanonical,
            avgCost: newCost.toFixed(4),
            stockQty: newQty.toFixed(4),
            baseUnit: baseUnitCanonical,
            isActive: true,
            ...(weightPerPackage > 0
              ? { weightPerUnit: weightPerPackage.toFixed(4) }
              : baseUnitCanonical === "MAPLE"
              ? { weightPerUnit: "12.0000" } // Huevos: 1 CAJON = 12 MAPLES siempre
              : {}),
          });
        }

        // ── products.currentStock + averageCost: costo promedio ponderado ─────────
        const currentStock = parseFloat(product.currentStock as string);
        const currentAvgCost = parseFloat(product.averageCost as string);
        const newAvgCost = newCost === 0
          ? currentAvgCost
          : (currentStock + newQty === 0 ? newCost : (currentStock * currentAvgCost + newQty * newCost) / (currentStock + newQty));
        const previousCost = product.averageCost as string;

        await tx.update(products).set({
          currentStock: (currentStock + newQty).toFixed(4),
          averageCost: newAvgCost.toFixed(4),
        }).where(eq(products.id, item.productId));

        await tx.insert(stockMovements).values({
          productId: item.productId,
          movementType: "in",
          quantity: item.quantity,
          unitCost: item.costPerUnit,
          referenceId: purchase.id,
          referenceType: "purchase",
          notes: `Compra ${data.folio}`,
        });

        await tx.insert(productCostHistory).values({
          productId: item.productId,
          averageCost: newAvgCost.toFixed(4),
          previousCost,
          purchaseId: purchase.id,
        });
      }

      // Costo = PROMEDIO PONDERADO MÓVIL (WMA), el modelo oficial. El avg ya se calculó
      // inline arriba (product_units y products) con (stock·costo + qty·compra)/(stock+qty);
      // con stock 0 resetea limpio al costo de la compra. Acá sólo propagamos
      // products.average_cost desde las filas base. NO se pisa con FIFO (fijo al comprar,
      // quieto al vender). Ver AUDITORIA-COSTOS.md §14-20.
      const affectedPids = Array.from(new Set(data.items.map((i) => i.productId)));
      for (const pid of affectedPids) {
        await this._recalcProductSummary(pid, tx);
      }

      return purchase;
    });

    // Después de confirmar la transacción: actualizar costPerUnit en pedidos borrador
    // para los productos comprados (fuera de la tx para no enlentecerla).
    const purchasedProductIds = data.items.map((i) => i.productId);
    await this._syncDraftOrderItemCosts(purchasedProductIds).catch((err) => {
      console.error("SYNC draft order costs failed (non-fatal):", err);
    });

    return purchase;
  },

  // Actualiza costPerUnit en order_items de pedidos borrador para los productos dados.
  async _syncDraftOrderItemCosts(productIds: number[]): Promise<void> {
    if (!productIds.length) return;
    const draftItems = await db
      .select({ id: orderItems.id, productId: orderItems.productId, unit: orderItems.unit })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(and(
        drizzleSql`${orders.status} = 'draft'`,
        inArray(orderItems.productId, productIds),
      ));
    for (const item of draftItems) {
      const freshCost = await this._getCostForUnit(item.productId, item.unit as string);
      await db.update(orderItems).set({ costPerUnit: freshCost }).where(eq(orderItems.id, item.id));
    }
  },

  async generatePurchaseFolio(): Promise<string> {
    const [row] = await db
      .select({ maxNum: drizzleSql<number>`COALESCE(MAX(CAST(REPLACE(folio, 'OC-', '') AS INTEGER)), 0)` })
      .from(purchases)
      .where(drizzleSql`folio LIKE 'OC-%'`);
    const nextNum = (Number(row?.maxNum) || 0) + 1;
    return `OC-${String(nextNum).padStart(5, "0")}`;
  },

  // ── Helper: obtener costo por unidad para un producto dado ──────────────────
  // ignoreStock=false (default): retorna "0" si no hay stock — el costo solo existe si hay mercadería
  // ignoreStock=true: retorna el último costo conocido sin importar el stock (para rinde / display de dialog)
  // Unidades base en las que este producto cuenta su stock (filas product_units con base_unit,
  // excluyendo envases). REGLA (usuario, 2026-09-30): el stock se cuenta en la unidad que viene
  // adentro de lo que se compra (morrón: cajón con KG → KG; huevo: cajón con MAPLES → MAPLE).
  // Un producto puede tener más de una si de verdad se compra de dos formas (remolacha: atados o kg).
  async _baseUnitsOf(productId: number, tx: any = db): Promise<string[]> {
    const rows = await tx.select({ unit: productUnits.unit }).from(productUnits)
      .where(and(
        eq(productUnits.productId, productId),
        drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
        drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
      ));
    return rows.map((r: any) => String(r.unit));
  },

  // Rechaza contar/ajustar stock en una unidad que el producto no usa. Así el conteo del galpón
  // ("7 morrones" en UNIDAD) no crea una fila de stock paralela con costo propio, que era el
  // origen de los costos disparatados (morrón verde por cajón a $11.046 en vez de $35.000).
  async _assertBaseUnitAllowed(productId: number, canonicalUnit: string, tx: any = db): Promise<void> {
    const bases = await this._baseUnitsOf(productId, tx);
    if (bases.length === 0 || bases.includes(canonicalUnit)) return;
    const [p] = await tx.select({ name: products.name }).from(products).where(eq(products.id, productId)).limit(1);
    throw new Error(`${p?.name ?? "Producto " + productId}: el stock se cuenta en ${bases.join(" / ")}, no en ${canonicalUnit}. Contalo en ${bases.join(" o ")}.`);
  },

  // Advertencias al cargar una compra (se muestran al usuario y debe confirmarlas):
  //  (a) la línea viene en una unidad base que el producto no usa (crearía una fila de stock nueva)
  //  (b) el costo por unidad base se va más de 3× (para arriba o abajo) de la última compra en esa unidad
  async _purchaseWarnings(
    items: { productId: number; unit: string; costPerUnit: string }[],
    excludePurchaseId: number | null = null,
    tx: any = db,
  ): Promise<string[]> {
    const warnings: string[] = [];
    for (const item of items) {
      const unit = dbEnumToCanonical(item.unit);
      if (['CAJON', 'BOLSA', 'BANDEJA'].includes(unit)) continue;
      const [p] = await tx.select({ name: products.name }).from(products).where(eq(products.id, item.productId)).limit(1);
      const name = p?.name ?? `Producto ${item.productId}`;
      const bases = await this._baseUnitsOf(item.productId, tx);
      if (bases.length > 0 && !bases.includes(unit)) {
        warnings.push(`${name}: se compra en ${bases.join(" / ")} y esta línea está en ${unit}. ¿Es correcto?`);
      }
      const cost = parseFloat(item.costPerUnit);
      if (cost > 0) {
        const res: any = await tx.execute(drizzleSql`
          SELECT pi.cost_per_unit::float AS c FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
          WHERE pi.product_id = ${item.productId} AND pi.unit::text = ${unit} AND pi.cost_per_unit::numeric > 0
            AND (${excludePurchaseId}::int IS NULL OR pi.purchase_id <> ${excludePurchaseId}::int)
          ORDER BY pu.purchase_date DESC, pi.id DESC LIMIT 1
        `);
        const last = (res.rows ?? res)[0]?.c as number | undefined;
        if (last && last > 0 && (cost > last * 3 || cost < last / 3)) {
          warnings.push(`${name}: costo $${Math.round(cost)} por ${unit} contra $${Math.round(last)} en la última compra. ¿Está bien la unidad y el precio?`);
        }
      }
    }
    return warnings;
  },

  // ─── 29/10: contexto de costos en memoria ──────────────────────────────────────────────────
  // Misma lógica que _getCostForUnit (y que la conversión de envases de approveOrder) pero sobre filas
  // pre-cargadas: 3 consultas por pedido en vez de 1–3 por línea. Las filas de product_units son objetos
  // vivos: approveOrder les descuenta stock en memoria para que la línea siguiente vea el mismo estado que
  // veía con las consultas una por una. No hay (product_id, unit) duplicados en product_units (verificado
  // 29/10); el desempate por id replica el orden físico de la consulta sin ORDER BY.
  async _costContext(productIds: (number | null | undefined)[], tx: any = db): Promise<CostCtx> {
    const ids = Array.from(new Set(productIds.filter((x): x is number => typeof x === "number")));
    const ctx: CostCtx = { pus: new Map(), ultimaCompraEnvase: new Map(), ultimoPesoCompra: new Map() };
    if (ids.length === 0) return ctx;
    const puRows: any[] = await tx.select().from(productUnits).where(inArray(productUnits.productId, ids)).orderBy(asc(productUnits.id));
    for (const r of puRows) { const arr = ctx.pus.get(r.productId) ?? []; arr.push(r); ctx.pus.set(r.productId, arr); }
    const idsSql = drizzleSql.join(ids.map((i) => drizzleSql`${i}`), drizzleSql`, `);
    // Última compra por (producto, envase): qué unidad trae adentro y cuánto pesa (recentPi / lastPkgPi)
    const a: any = await tx.execute(drizzleSql`SELECT DISTINCT ON (product_id, purchase_unit) product_id, purchase_unit, unit, weight_per_package FROM purchase_items WHERE product_id IN (${idsSql}) AND purchase_unit IS NOT NULL ORDER BY product_id, purchase_unit, id DESC`);
    for (const r of (a.rows ?? a)) ctx.ultimaCompraEnvase.set(`${r.product_id}:${r.purchase_unit}`, { unit: r.unit, weightPerPackage: r.weight_per_package });
    // Última compra con peso > 0 (anyPi), para datos viejos sin purchase_unit
    const b: any = await tx.execute(drizzleSql`SELECT DISTINCT ON (product_id) product_id, weight_per_package FROM purchase_items WHERE product_id IN (${idsSql}) AND weight_per_package::numeric > 0 ORDER BY product_id, id DESC`);
    for (const r of (b.rows ?? b)) ctx.ultimoPesoCompra.set(Number(r.product_id), r.weight_per_package);
    return ctx;
  },

  /** Igual que _getCostForUnit pero sobre el contexto en memoria. Los pasos 3 y 4 (solo ignoreStock=true:
   *  producto sin filas con costo) no dependen del stock, así que se delegan a la versión con consultas. */
  // `fallback` (pasos 3 y 4) lo pasa el que llama: referenciar this._getCostForUnit acá rompe la inferencia de tipos de `storage`.
  async _costFromCtx(ctx: CostCtx, productId: number, unit: string, ignoreStock = false, fallback?: any /* (productId, unit) => Promise<string>; tipado any: con tipo función TS degrada la inferencia de `storage` */): Promise<string> {
    const canonical = dbEnumToCanonical(unit);
    const PKG = ['CAJON', 'BOLSA', 'BANDEJA'];
    const isPackageUnit = PKG.includes(canonical);
    const rows = ctx.pus.get(productId) ?? [];
    const stock = (r: any) => parseFloat(r.stockQty as string);
    const cost = (r: any) => parseFloat(r.avgCost as string);
    if (!isPackageUnit) {
      const exactPu = rows.find((r) => r.unit === canonical);
      if (exactPu && cost(exactPu) > 0) {
        if (ignoreStock || stock(exactPu) > 0) return exactPu.avgCost as string;
      }
      if (!ignoreStock) {
        const altBase = rows
          .filter((r) => r.baseUnit != null && !PKG.includes(r.unit) && r.unit !== canonical && stock(r) > 0 && cost(r) > 0)
          .sort((x, y) => (stock(y) - stock(x)) || (x.id - y.id))[0];
        if (altBase) {
          const altCost = cost(altBase);
          const altWpu = parseFloat(altBase.weightPerUnit as string ?? "0");
          if (['MAPLE', 'UNIDAD'].includes(canonical) && ['MAPLE', 'UNIDAD'].includes(altBase.unit)) return altBase.avgCost as string;
          if (canonical === 'KG' && altWpu > 0) return (altCost / altWpu).toFixed(4);
        }
      }
      return "0";
    }
    const lastPkgPi = ctx.ultimaCompraEnvase.get(`${productId}:${canonical}`);
    const baseRows = rows.filter((r) => r.baseUnit != null && !PKG.includes(r.unit));
    let baseRow = lastPkgPi ? baseRows.find((r) => r.unit === dbEnumToCanonical(lastPkgPi.unit)) : undefined;
    if (!baseRow) baseRow = [...baseRows].sort((x, y) => (stock(y) - stock(x)) || (cost(y) - cost(x)) || (x.id - y.id))[0];
    if (baseRow && cost(baseRow) > 0) {
      if (ignoreStock || stock(baseRow) > 0) {
        let wpu = lastPkgPi?.weightPerPackage ? parseFloat(lastPkgPi.weightPerPackage) : 0;
        if (wpu === 0) { const pkgRow = rows.find((r) => r.unit === canonical); wpu = parseFloat(pkgRow?.weightPerUnit as string ?? "0"); }
        if (wpu === 0) wpu = parseFloat(baseRow.weightPerUnit as string ?? "0");
        if (wpu === 0) wpu = parseFloat(ctx.ultimoPesoCompra.get(productId) ?? "0");
        if (wpu === 0 && baseRow.unit === "MAPLE") wpu = 12;
        if (wpu > 0) return (cost(baseRow) * wpu).toFixed(4);
      }
      return "0";
    }
    if (ignoreStock && fallback) return fallback(productId, unit);
    return "0";
  },

  /** Costo vigente por unidad con consultas a la base (ver costForUnitDb). */
  async _getCostForUnit(productId: number, unit: string, tx: any = db, ignoreStock = false): Promise<string> {
    return costForUnitDb(productId, unit, tx, ignoreStock);
  },

  async getLastPriceByUnit(productId: number, customerId: number, unit: string): Promise<string | null> {
    const canonical = unit.trim().toUpperCase();
    // Busca en todos los miembros del grupo (cliente + peers) juntos, más reciente primero.
    // Así el precio más nuevo de CUALQUIER miembro del grupo siempre gana.
    const peerIds = await this._getGroupPeerIds(customerId);
    const allIds = [customerId, ...peerIds];
    const allIdsSql = drizzleSql.join(allIds.map((id) => drizzleSql`${id}`), drizzleSql`, `);
    const result = await db.execute(drizzleSql`
      SELECT oi.price_per_unit
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.product_id = ${productId}
        AND o.customer_id = ANY(ARRAY[${allIdsSql}]::int[])
        AND upper(oi.unit::text) = ${canonical}
        AND o.status = 'approved'
        AND oi.price_per_unit::numeric > 0
      ORDER BY o.approved_at DESC NULLS LAST, o.order_date DESC, o.id DESC
      LIMIT 1
    `);
    // REGLA DEL GRUPO (confirmada por el usuario 2026-09-30): el último precio de cada
    // producto+unidad es el último aprobado de CUALQUIER miembro del grupo, sin preferir
    // al propio cliente. La propagación de cambios va solo a borradores de pares.
    const rows = result.rows as any[];
    if (rows.length > 0) return String(rows[0].price_per_unit);
    return null;
  },

  async _getGroupPeerIds(customerId: number): Promise<number[]> {
    const ids = new Set<number>();
    // 1) Grupos de precio MANUALES (client_group_members) — ej. QUINQUELA-MARQUESA,
    //    COMO SIEMPRE-MESTIZO, que comparten precio pero NO son padre-hijo.
    const memberships = await db
      .select({ groupId: clientGroupMembers.groupId })
      .from(clientGroupMembers)
      .where(eq(clientGroupMembers.customerId, customerId));
    if (memberships.length > 0) {
      const groupIds = memberships.map((m) => m.groupId);
      const peers = await db
        .select({ customerId: clientGroupMembers.customerId })
        .from(clientGroupMembers)
        .where(and(inArray(clientGroupMembers.groupId, groupIds), ne(clientGroupMembers.customerId, customerId)));
      for (const p of peers) ids.add(p.customerId);
    }
    // 2) Grupo por PADRE: todos los hijos del mismo padre + el padre. Así CUALQUIER
    //    cliente del mismo grupo padre comparte precios automáticamente, sin depender
    //    del nombre ni de una carga manual en client_group_members.
    const [me] = await db
      .select({ parentId: customers.parentCustomerId })
      .from(customers).where(eq(customers.id, customerId)).limit(1);
    const rootId = me?.parentId ?? customerId; // hijo → su padre; padre/standalone → él mismo
    const family = await db
      .select({ id: customers.id })
      .from(customers)
      .where(or(eq(customers.parentCustomerId, rootId), eq(customers.id, rootId)));
    for (const f of family) if (f.id !== customerId) ids.add(f.id);
    return [...ids];
  },

  async _recalcProductSummary(pid: number, tx: any = db): Promise<void> {
    // Solo agregar entradas de la unidad base del producto para evitar mezclar unidades (KG + CAJON)
    const [product] = await tx.select({ unit: products.unit }).from(products).where(eq(products.id, pid)).limit(1);
    const baseUnit = product ? dbEnumToCanonical(product.unit) : null;
    const allPu = await tx.select().from(productUnits).where(
      baseUnit
        ? and(eq(productUnits.productId, pid), eq(productUnits.unit, baseUnit))
        : eq(productUnits.productId, pid)
    );
    const totalStock = allPu.reduce((s: number, p: any) => s + Number(p.stockQty), 0);
    if (totalStock > 0) {
      const weightedAvg = allPu.reduce((s: number, p: any) => s + Number(p.stockQty) * Number(p.avgCost), 0) / totalStock;
      await tx.update(products).set({
        currentStock: totalStock.toFixed(4),
        averageCost: weightedAvg.toFixed(4),
      }).where(eq(products.id, pid));
    } else {
      // Stock is zero: preserve last known averageCost, only zero the stock count
      await tx.update(products).set({ currentStock: "0" }).where(eq(products.id, pid));
    }
  },

  // Recalcula el costo en base a las compras MÁS RECIENTES que componen el stock
  // actual (no el promedio perpetuo que arrastra picos históricos ya vendidos).
  // Implementa "el costo = lo que pagué por lo que efectivamente tengo en stock".
  async _recomputeCostFromStock(pid: number, tx: any = db): Promise<void> {
    // Fila base con stock (prioriza la marcada como base_unit; ignora cajón/bolsa)
    const baseRes: any = await tx.execute(drizzleSql`
      SELECT id, unit, stock_qty::float AS st FROM product_units
      WHERE product_id = ${pid} AND stock_qty::float > 0
        AND unit NOT IN ('CAJON','BOLSA','BANDEJA')
      ORDER BY (base_unit IS NOT NULL) DESC, stock_qty::float DESC LIMIT 1
    `);
    const baseRow = (baseRes.rows ?? baseRes)[0];
    if (!baseRow) return; // sin stock → preservar último costo conocido
    const stock = Number(baseRow.st);
    // Compras de la misma unidad base, de la más reciente a la más vieja
    const itemsRes: any = await tx.execute(drizzleSql`
      SELECT pi.quantity::float AS q, pi.cost_per_unit::float AS c
      FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
      WHERE pi.product_id = ${pid} AND pi.unit = ${baseRow.unit}
      ORDER BY p.purchase_date DESC, pi.id DESC
    `);
    const items = itemsRes.rows ?? itemsRes;
    let remaining = stock, sum = 0;
    for (const it of items) {
      if (remaining <= 0) break;
      const take = Math.min(Number(it.q), remaining);
      sum += take * Number(it.c);
      remaining -= take;
    }
    const covered = stock - remaining;
    if (covered <= 0) return; // no hay compras que matcheen → no tocar el costo
    const cost = (sum / covered).toFixed(4);
    await tx.execute(drizzleSql`UPDATE product_units SET avg_cost = ${cost} WHERE id = ${baseRow.id}`);
    await tx.execute(drizzleSql`UPDATE products SET average_cost = ${cost} WHERE id = ${pid}`);
  },

  // Recomputa product_units.weight_per_unit (kg por envase del producto) como el promedio
  // ponderado por CANTIDAD DE ENVASES de los pesos de las compras que cubren el stock actual,
  // recorriendo de la más reciente hacia atrás (MISMA ventana que el costo FIFO en
  // _recomputeCostFromStock) → costo y peso quedan coherentes (mismo conjunto de compras).
  // Ej.: stock 244kg cubierto por 11 cajón@16 (176kg) + 4 cajón@17 (68kg) → (11×16+4×17)/15 = 16.27.
  async _recomputeWeightPerUnitFromStock(pid: number, tx: any = db): Promise<void> {
    const baseRes: any = await tx.execute(drizzleSql`
      SELECT id, unit, stock_qty::float AS st FROM product_units
      WHERE product_id = ${pid} AND unit NOT IN ('CAJON','BOLSA','BANDEJA')
      ORDER BY (base_unit IS NOT NULL) DESC, stock_qty::float DESC LIMIT 1
    `);
    const baseRow = (baseRes.rows ?? baseRes)[0];
    if (!baseRow) return;
    const stock = Number(baseRow.st);
    const itemsRes: any = await tx.execute(drizzleSql`
      SELECT pi.quantity::float AS q, pi.weight_per_package::float AS wpp
      FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id
      WHERE pi.product_id = ${pid} AND pi.unit = ${baseRow.unit}
      ORDER BY p.purchase_date DESC, pi.id DESC
    `);
    const items = itemsRes.rows ?? itemsRes;
    if (items.length === 0) return;

    // Sin stock: usar el peso por envase de la compra más reciente (no hay stock que ponderar)
    if (stock <= 0) {
      const latestPkg = items.find((it: any) => Number(it.wpp) > 0);
      if (latestPkg) await tx.execute(drizzleSql`UPDATE product_units SET weight_per_unit = ${Number(latestPkg.wpp).toFixed(4)} WHERE id = ${baseRow.id}`);
      return;
    }

    // Ventana FIFO: cubrir el stock (en kg base) de la más reciente hacia atrás.
    // El peso es el promedio ponderado por envases: weight_per_unit = kg_cubiertos / envases_cubiertos.
    let remaining = stock, totalKg = 0, totalEnvases = 0;
    for (const it of items) {
      if (remaining <= 0) break;
      const take = Math.min(Number(it.q), remaining);
      remaining -= take;
      const wpp = Number(it.wpp);
      if (wpp > 0) { totalKg += take; totalEnvases += take / wpp; }
    }
    if (totalEnvases <= 0) return; // no hay compras por envase en la ventana → no tocar
    const wpu = totalKg / totalEnvases;
    await tx.execute(drizzleSql`UPDATE product_units SET weight_per_unit = ${wpu.toFixed(4)} WHERE id = ${baseRow.id}`);
  },

  async deletePurchase(id: number): Promise<void> {
    await db.transaction(async (tx) => {
      const items = await tx.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, id));

      for (const item of items) {
        // item.unit es la unidad base (ej. "kg", "maple") — revertir solo esa fila
        const canonicalUnit = dbEnumToCanonical(item.unit as any);
        const [pu] = await tx.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, canonicalUnit)))
          .limit(1);
        if (pu) {
          const newStock = Number(pu.stockQty) - Number(item.quantity);
          // Preserve avgCost — only floor stock at 0
          await tx.update(productUnits).set({ stockQty: Math.max(0, newStock).toFixed(4) }).where(eq(productUnits.id, pu.id));
        }
        // No revertir el row de unidad de envase (CAJON/BOLSA) — ya no existe en el modelo nuevo
      }

      const affectedProductIds = Array.from(new Set(items.map((i) => i.productId)));
      for (const pid of affectedProductIds) {
        await this._recalcProductSummary(pid, tx);
      }

      await tx.delete(stockMovements)
        .where(and(eq(stockMovements.referenceType, "purchase"), eq(stockMovements.referenceId, id)));
      await tx.delete(productCostHistory).where(eq(productCostHistory.purchaseId, id));
      // Pago automático (efectivo/transferencia) vinculado a la compra:
      // borrarlo también, si no la FK supplier_payments.purchase_id bloquea el DELETE.
      // El cascade de supplier_payment_purchase_links limpia imputaciones si hubiera.
      await tx.delete(supplierPayments).where(eq(supplierPayments.purchaseId, id));
      await tx.delete(purchaseItems).where(eq(purchaseItems.purchaseId, id));
      await tx.delete(purchases).where(eq(purchases.id, id));
    });
  },

  async updatePurchase(id: number, data: {
    supplierName: string;
    supplierId?: number | null;
    affectsStock?: boolean; // global: si false, el edit NO toca el stock actual (sólo registro/CC/costo)
    purchaseDate: Date;
    notes?: string;
    totalEmptyCost?: string;
    items: { productId: number; quantity: string; unit: "KG" | "UNIDAD" | "CAJON" | "BOLSA" | "ATADO" | "MAPLE" | "BANDEJA"; costPerUnit: string; costPerPurchaseUnit?: string; purchaseQty?: string; purchaseUnit?: string; weightPerPackage?: string; affectsStock?: boolean }[];
    confirm?: boolean; // true = el usuario ya vio y aceptó las advertencias
  }): Promise<Purchase> {
    if (!data.confirm) {
      const warnings = await this._purchaseWarnings(data.items, id);
      if (warnings.length > 0) throw Object.assign(new Error(warnings.join("\n")), { code: "CONFIRM_REQUIRED", warnings });
    }
    return db.transaction(async (tx) => {
      const purchaseDateStr = data.purchaseDate.toISOString().slice(0, 10);

      // ── Pre-lock de todos los productos afectados (viejos + nuevos) ─────────────
      // Adquirir locks en orden ascendente de productId para evitar deadlocks entre
      // transacciones concurrentes que toquen los mismos productos.
      const oldItems = await tx.select().from(purchaseItems).where(eq(purchaseItems.purchaseId, id));
      const allProductIds = Array.from(new Set([
        ...oldItems.map((i) => i.productId),
        ...data.items.map((i) => i.productId),
      ])).sort((a, b) => a - b);
      for (const pid of allProductIds) {
        await tx.select({ id: products.id }).from(products)
          .where(eq(products.id, pid))
          .for('update')
          .limit(1);
      }

      // ── Detección de items SIN CAMBIOS ────────────────────────────────────────
      // Para no re-tocar el stock de líneas que ya estaban (y ya fueron contabilizadas),
      // sólo se revierte/reaplica el stock de items removidos, cambiados o agregados.
      // Esto evita inflar el stock al editar una compra vieja (ej. cambiar el proveedor).
      // costo a 2 decimales para absorber ruido de redondeo en items por envase (cajón/bolsa)
      const itemSig = (productId: number, unit: any, quantity: any, costPerUnit: any) =>
        `${productId}|${dbEnumToCanonical(unit)}|${(parseFloat(String(quantity)) || 0).toFixed(4)}|${(parseFloat(String(costPerUnit)) || 0).toFixed(2)}`;
      const oldSigCount = new Map<string, number>();
      for (const it of oldItems) {
        const s = itemSig(it.productId, it.unit, it.quantity, it.costPerUnit);
        oldSigCount.set(s, (oldSigCount.get(s) ?? 0) + 1);
      }
      // Items nuevos que coinciden exactamente con uno viejo = "sin cambios"
      const unchangedNewSet = new Set<object>();
      const keepOldCount = new Map<string, number>();
      const matchCount = new Map(oldSigCount);
      for (const it of data.items) {
        const s = itemSig(it.productId, it.unit, it.quantity, it.costPerUnit);
        if ((matchCount.get(s) ?? 0) > 0) {
          matchCount.set(s, matchCount.get(s)! - 1);
          unchangedNewSet.add(it);
          keepOldCount.set(s, (keepOldCount.get(s) ?? 0) + 1);
        }
      }
      // affectsStock=false (línea sólo financiera) o item sin cambios → no toca stock
      const itemAffectsStock = (it: any) => it.affectsStock !== false && !unchangedNewSet.has(it);
      // Flag global: si el usuario eligió "no afectar stock", el edit no toca el inventario
      // (sólo actualiza el registro de la compra, la CC del proveedor y el costo).
      const stockEnabled = data.affectsStock !== false;

      // ── PHASE 1: Revertir items anteriores (sólo los que cambiaron/se removieron) ─
      for (const item of (stockEnabled ? oldItems : [])) {
        const sig = itemSig(item.productId, item.unit, item.quantity, item.costPerUnit);
        if ((keepOldCount.get(sig) ?? 0) > 0) { keepOldCount.set(sig, keepOldCount.get(sig)! - 1); continue; } // sin cambios → no revertir
        const canonicalUnit = dbEnumToCanonical(item.unit as any);
        const [pu] = await tx.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, canonicalUnit)))
          .for('update')
          .limit(1);
        if (pu) {
          const newStock = Number(pu.stockQty) - Number(item.quantity);
          // C3 FIX: permitir el negativo intermedio (NO floorear acá). Si esta línea
          // se reaplica en PHASE 2 (mismo prod+unidad: cambio de cantidad/peso/precio),
          // el negativo se netea con el reaplique y queda el DELTA correcto. El floor
          // final (post-PHASE 2) limpia los que queden negativos (líneas removidas o
          // reaplicadas que no recuperan stock) y los desactiva. Preserva avgCost.
          // Antes flooreaba a 0 acá → inflaba el stock al editar compras viejas ya vendidas.
          await tx.update(productUnits)
            .set({ stockQty: newStock.toFixed(4) })
            .where(eq(productUnits.id, pu.id));
        }
      }
      const oldProductIds = Array.from(new Set(oldItems.map((i) => i.productId)));
      for (const pid of oldProductIds) {
        await this._recalcProductSummary(pid, tx);
      }

      // Capturar el costo anterior (post-reversal = costo sin esta compra) para auditoría
      const previousCostMap = new Map<number, string>();
      for (const pid of Array.from(new Set(data.items.map((i) => i.productId)))) {
        const [p] = await tx.select({ averageCost: products.averageCost })
          .from(products).where(eq(products.id, pid)).limit(1);
        if (p) previousCostMap.set(pid, p.averageCost as string);
      }

      // ── PHASE 2: Aplicar nuevos items ─────────────────────────────────────────
      let total = 0;
      const emptyCostAmount = parseFloat(data.totalEmptyCost ?? "0") || 0;
      const itemsWithSubtotal = data.items.map((item) => {
        const subtotal = item.costPerPurchaseUnit && item.purchaseQty
          ? Math.round(Number(item.purchaseQty) * Number(item.costPerPurchaseUnit) * 100) / 100
          : Math.round(Number(item.quantity) * Number(item.costPerUnit) * 100) / 100;
        total += subtotal;
        return { ...item, subtotal: subtotal.toFixed(2) };
      });

      // Procesar en orden de productId (locks ya adquiridos arriba)
      const sortedNewItems = [...data.items].sort((a, b) => a.productId - b.productId);
      for (const item of sortedNewItems) {
        if (!stockEnabled || !itemAffectsStock(item)) continue; // global off, sin cambios, o línea sólo financiera → no toca stock
        const newQty = Number(item.quantity);
        const newCost = Number(item.costPerUnit);
        const canonicalUnit = dbEnumToCanonical(item.unit);
        const purchaseQtyNum = item.purchaseQty ? parseFloat(item.purchaseQty) : 0;
        const weightPerPackage = item.weightPerPackage ? parseFloat(item.weightPerPackage) : 0;
        const isPackagePurchase = !!(item.purchaseUnit && weightPerPackage > 0 && purchaseQtyNum > 0);

        const [existingPU] = await tx.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, canonicalUnit)))
          .for('update')
          .limit(1);

        let newPuAvgCost: number;
        let newWeightPerUnit: number;

        if (existingPU) {
          const puStock = Number(existingPU.stockQty);
          const puCost = Number(existingPU.avgCost);
          // Costo PROMEDIO PONDERADO MÓVIL (WMA) al editar. Política (AUDITORIA-COSTOS.md §16):
          //  · newCost===0 (bonificación/rinde) → conservar el costo actual
          //  · puStock < 0 (post-revert negativo = stock < cantidad de la línea, mercadería ya
          //    vendida): NO recalcular, dejar el costo como está. La des-mezcla del WMA no es
          //    válida ahí; el ajuste de STOCK sí se aplica normal. Nunca rompe ni da negativo.
          //  · normal: (stock·costo + qty·compra)/(stock+qty); stock 0 → reset al costo nuevo.
          newPuAvgCost = newCost === 0
            ? puCost
            : puStock < 0
            ? puCost
            : (puStock + newQty) === 0
            ? newCost
            : (puStock * puCost + newQty * newCost) / (puStock + newQty);

          // BUG 3 FIX: recalcular weightPerUnit como promedio ponderado (igual que createPurchase)
          if (isPackagePurchase) {
            const oldWPU = parseFloat(existingPU.weightPerUnit as string ?? "0");
            if (oldWPU > 0 && puStock > 0) {
              const oldPackages = puStock / oldWPU;
              newWeightPerUnit = (oldPackages * oldWPU + purchaseQtyNum * weightPerPackage) / (oldPackages + purchaseQtyNum);
            } else {
              newWeightPerUnit = weightPerPackage;
            }
          } else {
            newWeightPerUnit = parseFloat(existingPU.weightPerUnit as string ?? "0");
          }

          const isPackageCanonical = ['CAJON', 'BOLSA', 'BANDEJA'].includes(canonicalUnit);
          const puUpdate: Record<string, any> = {
            stockQty: (puStock + newQty).toFixed(4),
            avgCost: newPuAvgCost.toFixed(4),
            ...(!isPackageCanonical ? { baseUnit: canonicalUnit } : {}),
            isActive: true, // reactivar si fue desactivado desde la vista de stock
          };
          if (isPackagePurchase) {
            puUpdate.weightPerUnit = newWeightPerUnit.toFixed(4);
          } else if (canonicalUnit === "MAPLE" && parseFloat(existingPU.weightPerUnit as string ?? "0") === 0) {
            puUpdate.weightPerUnit = "12.0000"; // Huevos: 1 CAJON = 12 MAPLES siempre
          }
          await tx.update(productUnits).set(puUpdate).where(eq(productUnits.id, existingPU.id));
        } else {
          newPuAvgCost = newCost;
          newWeightPerUnit = weightPerPackage;
          const isPackageCanonical = ['CAJON', 'BOLSA', 'BANDEJA'].includes(canonicalUnit);
          const insertData: Record<string, any> = {
            productId: item.productId,
            unit: canonicalUnit,
            avgCost: newCost.toFixed(4),
            stockQty: newQty.toFixed(4),
            ...(!isPackageCanonical ? { baseUnit: canonicalUnit } : {}),
            isActive: true,
          };
          if (weightPerPackage > 0) {
            insertData.weightPerUnit = weightPerPackage.toFixed(4);
          } else if (canonicalUnit === "MAPLE") {
            insertData.weightPerUnit = "12.0000"; // Huevos: 1 CAJON = 12 MAPLES siempre
          }
          await tx.insert(productUnits).values(insertData);
        }

      }

      // ── C3 FIX: floor final de negativos ──────────────────────────────────────
      // Tras netear revert (PHASE 1) + reaplique (PHASE 2), cualquier fila que haya
      // quedado en negativo (línea removida, o reaplicada que no recupera stock) se
      // floorea a 0 y se desactiva (evita stock fantasma). Corre ANTES del resumen y
      // del FIFO para que lean stock limpio. lte(...,"0") también desactiva las filas
      // que quedaron en 0 exacto, replicando la prevención de fantasma del PHASE 1 viejo.
      if (stockEnabled) {
        for (const pid of allProductIds) {
          await tx.update(productUnits)
            .set({ stockQty: "0", isActive: false })
            .where(and(eq(productUnits.productId, pid), lte(productUnits.stockQty, "0")));
        }
      }

      const newProductIds = Array.from(new Set(data.items.map((i) => i.productId)));
      for (const pid of newProductIds) {
        await this._recalcProductSummary(pid, tx);
      }

      // ── Actualizar cabecera de compra ─────────────────────────────────────────
      const [updated] = await tx.update(purchases).set({
        supplierName: data.supplierName,
        ...(data.supplierId !== undefined ? { supplierId: data.supplierId } : {}),
        purchaseDate: data.purchaseDate,
        notes: data.notes,
        totalEmptyCost: emptyCostAmount.toFixed(2),
        total: (total + emptyCostAmount).toFixed(2),
      }).where(eq(purchases.id, id)).returning();

      // ── BUG 4 FIX: AP Sync — actualizar supplier_payment vinculado si existe ──
      // Para compras pagadas con efectivo/transferencia hay un supplier_payment
      // auto-creado con purchaseId. Si el total cambió, actualizar su monto.
      await tx.update(supplierPayments)
        .set({
          amount: (total + emptyCostAmount).toFixed(2),
          ...(data.supplierId !== undefined && data.supplierId !== null ? { supplierId: data.supplierId } : {}),
        })
        .where(eq(supplierPayments.purchaseId, id));

      // ── Reemplazar purchase_items ─────────────────────────────────────────────
      await tx.delete(purchaseItems).where(eq(purchaseItems.purchaseId, id));
      await tx.insert(purchaseItems).values(
        itemsWithSubtotal.map((item) => ({
          purchaseId: id,
          productId: item.productId,
          quantity: item.quantity,
          unit: item.unit,
          costPerUnit: item.costPerUnit,
          subtotal: item.subtotal,
          ...(item.purchaseQty ? { purchaseQty: item.purchaseQty } : {}),
          ...(item.purchaseUnit ? { purchaseUnit: item.purchaseUnit as any } : {}),
          ...(item.weightPerPackage ? { weightPerPackage: item.weightPerPackage } : {}),
          ...(item.costPerPurchaseUnit ? { costPerPurchaseUnit: item.costPerPurchaseUnit } : {}),
        }))
      );

      // ── Auditoría: regenerar movimientos_stock y productCostHistory ───────────
      await tx.delete(stockMovements)
        .where(and(eq(stockMovements.referenceType, "purchase"), eq(stockMovements.referenceId, id)));
      await tx.delete(productCostHistory).where(eq(productCostHistory.purchaseId, id));

      for (const item of (stockEnabled ? data.items : [])) {
        // Líneas sólo financieras (no afectan stock) → sin movimiento ni cost history
        if (item.affectsStock === false) continue;
        // Leer producto con su averageCost ya recalculado en PHASE 2
        const [product] = await tx.select().from(products)
          .where(eq(products.id, item.productId)).limit(1);
        if (!product) continue;
        await tx.insert(stockMovements).values({
          productId: item.productId,
          movementType: "in",
          quantity: item.quantity,
          unitCost: item.costPerUnit,
          referenceId: id,
          referenceType: "purchase",
          notes: `Compra ${updated.folio} (editada)`,
        });
        await tx.insert(productCostHistory).values({
          productId: item.productId,
          averageCost: product.averageCost as string,
          // previousCost = costo ANTES de re-aplicar esta compra (capturado post-reversal)
          previousCost: previousCostMap.get(item.productId) ?? product.averageCost as string,
          purchaseId: id,
        });
      }

      // ── Costo = PROMEDIO PONDERADO MÓVIL (WMA) ────────────────────────────────
      // El avg se calculó en PHASE 2 (product_units) con la política de edición y se
      // propagó a products via _recalcProductSummary (arriba). NO se pisa con FIFO: el
      // modelo oficial es WMA (fijo al comprar, quieto al vender). Ver AUDITORIA-COSTOS.md §14-20.

      // Nota: costos en pedidos borrador del mismo día se actualizan al aprobar
      // via _getCostForUnit (el SYNC era fuente de transacciones lentas).

      return updated;
    });
  },

  async getAdjustmentMovements(): Promise<Array<{ id: number; productId: number; productName: string; category: string; unit: string; movementType: string; quantity: string; avgCost: string | null; notes: string | null; createdAt: string }>> {
    const rows = await db.execute(drizzleSql`
      SELECT
        sm.id,
        sm.product_id AS "productId",
        p.name AS "productName",
        COALESCE(p.category, 'Sin categoría') AS category,
        COALESCE(pu.unit, 'KG') AS unit,
        sm.movement_type AS "movementType",
        sm.quantity::text AS quantity,
        COALESCE(pu.avg_cost, p.average_cost)::text AS "avgCost",
        sm.notes,
        sm.created_by AS "createdBy",
        u.name AS "createdByName",
        sm.created_at::text AS "createdAt"
      FROM stock_movements sm
      JOIN products p ON p.id = sm.product_id
      LEFT JOIN product_units pu ON pu.id = sm.reference_id
      LEFT JOIN users u ON u.id = sm.created_by
      WHERE sm.reference_type = 'adjustment'
        AND sm.notes NOT ILIKE 'Ajuste peso galpón%'  -- los de peso van en la vista unificada (reference_id = purchase_item)
      ORDER BY sm.created_at DESC
      LIMIT 1000
    `);
    return rows.rows as any[];
  },

  // ─── Vista unificada de Ajustes de stock (pre-venta + post-venta) ────────────
  // Consolida desde stock_movements: ajuste de peso del galpón (pre), merma/rinde
  // (manual + de pedidos, post), correcciones. SOLO LECTURA (no recalcula nada).
  // includeMoney=false → versión galpón (sin unitCost/value).
  async getStockAdjustments(includeMoney = true): Promise<any[]> {
    const res: any = await db.execute(drizzleSql`
      SELECT
        sm.id,
        (sm.created_at - interval '3 hours')::text AS created_at,  -- UTC → hora Argentina (UTC-3)
        sm.product_id,
        p.name AS product_name,
        COALESCE(p.category, 'Sin categoría') AS category,
        COALESCE(p.unit::text, 'KG') AS unit,
        sm.movement_type,
        sm.quantity::float AS quantity,
        sm.unit_cost::float AS unit_cost,
        sm.reference_type,
        sm.reference_id,
        sm.notes,
        sm.created_by,
        u.name AS created_by_name
      FROM stock_movements sm
      JOIN products p ON p.id = sm.product_id
      LEFT JOIN users u ON u.id = sm.created_by
      WHERE (
              sm.reference_type = 'adjustment'
              OR (sm.reference_type = 'order' AND sm.notes ILIKE '%Rinde%')
            )
        AND sm.notes NOT ILIKE 'Reversión%'
        AND COALESCE(sm.notes,'') <> 'REVERTIDO'
      ORDER BY sm.created_at DESC
      LIMIT 2000
    `);
    const rows = (res.rows ?? res) as any[];
    // Ventana "hoy/ayer" en hora Argentina (UTC-3), igual que created_at arriba, para que
    // una merma cargada a la noche AR (que en UTC cae al día siguiente) siga siendo "hoy".
    const AR_OFFSET = 3 * 3600000;
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const todayISO = iso(new Date(Date.now() - AR_OFFSET));
    const yestISO = iso(new Date(Date.now() - AR_OFFSET - 86400000));

    return rows.map((r) => {
      const notes: string = r.notes ?? "";
      const rt: string = r.reference_type;
      // Clasificación del tipo
      let tipo = "correccion", label = "Ajuste", section = "post", revert: string | null = null;
      if (/^Ajuste peso galpón/i.test(notes)) { tipo = "ajuste_peso"; label = "Ajuste de peso"; section = "pre"; revert = notes.includes("(deshecho)") ? null : "galpon_weight"; }
      else if (notes === "Merma") { tipo = "merma"; label = "Merma"; section = "post"; revert = "merma_rinde"; }
      else if (notes === "Rinde") { tipo = "rinde"; label = "Rinde"; section = "post"; revert = "merma_rinde"; }
      else if (rt === "order" && /Rinde/i.test(notes)) { tipo = "rinde_pedido"; label = "Rinde (pedido)"; section = "post"; revert = null; }

      const qty = Number(r.quantity) || 0;
      const sign = r.movement_type === "out" ? -1 : 1; // out = perdido, in = ganado/apareció
      const unitCost = r.unit_cost != null ? Number(r.unit_cost) : 0;
      const value = sign * qty * unitCost; // ganado/perdido en $
      const dateISO = (r.created_at ?? "").slice(0, 10);
      const revertible = revert != null && (dateISO === todayISO || dateISO === yestISO);

      const base: any = {
        id: r.id,
        createdAt: r.created_at,
        productId: r.product_id,
        productName: r.product_name,
        category: r.category,
        unit: r.unit,
        movementType: r.movement_type,
        quantity: qty,            // Δ en unidad base (siempre positivo; el signo va por movementType)
        tipo, label, section,
        createdBy: r.created_by ?? null,
        createdByName: r.created_by_name ?? null,
        revertKind: revertible ? revert : null,
        revertible,
        notes,
      };
      if (includeMoney) { base.unitCost = unitCost; base.value = value; }
      return base;
    });
  },

  // Deshacer un AJUSTE DE PESO del galpón: vuelve al peso anterior reusando el método
  // targeted (galponSetPurchaseItemWeight). Límite hoy/ayer. Marca el original (deshecho).
  async revertGalponWeightAdjustment(movementId: number, userId?: number): Promise<{ ok: true }> {
    const [mv] = await db.select().from(stockMovements).where(eq(stockMovements.id, movementId)).limit(1);
    if (!mv) throw new Error("Ajuste no encontrado");
    const notes = mv.notes ?? "";
    if (!/^Ajuste peso galpón/i.test(notes)) throw new Error("Este ajuste no es un ajuste de peso del galpón");
    if (notes.includes("(deshecho)")) throw new Error("Este ajuste ya fue deshecho");
    const d = (mv.createdAt as Date).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    if (d !== today && d !== yest) throw new Error("Solo se pueden deshacer ajustes de hoy o ayer");

    // Peso anterior: parsear "OLD→NEW" de las notas
    const m = notes.match(/(\d+(?:[.,]\d+)?)\s*→/);
    if (!m) throw new Error("No se pudo determinar el peso anterior");
    const oldWeight = parseFloat(m[1].replace(",", "."));
    if (!(oldWeight > 0)) throw new Error("Peso anterior inválido");

    const purchaseItemId = mv.referenceId as number;
    if (!purchaseItemId) throw new Error("No se pudo ubicar la línea de compra del ajuste");

    // Volver al peso anterior (el targeted reajusta stock + costo WMA, mismo que validamos)
    await this.galponSetPurchaseItemWeight(purchaseItemId, oldWeight, userId);
    // Marcar el original como deshecho (oculta el botón; no se vuelve a deshacer)
    await db.update(stockMovements).set({ notes: `${notes} (deshecho)` }).where(eq(stockMovements.id, movementId));
    return { ok: true };
  },

  // Elementos extra del dashboard del vendedor — TODO filtrado por su salesperson_name (sus clientes/pedidos).
  async getVendedorDashboardExtra(salespersonName: string) {
    // Venta con IVA (misma lógica que /api/vendedor/dashboard)
    const iva = drizzleSql`CASE
      WHEN oi.price_per_unit::numeric = 0 THEN 0
      WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
      ELSE oi.quantity::numeric * oi.price_per_unit::numeric END`;
    const monthStart = drizzleSql`date_trunc('month', CURRENT_DATE)`;
    const monthEnd = drizzleSql`date_trunc('month', CURRENT_DATE) + interval '1 month'`;

    // 1) Clientes inactivos: asignados + activos + con AL MENOS un pedido; días desde el último pedido >= 7.
    //    (Los que nunca pidieron quedan fuera por el JOIN.)
    const inactivos = await db.execute(drizzleSql`
      SELECT c.id, c.name, c.phone, (CURRENT_DATE - MAX(o.order_date)::date) AS dias
      FROM customers c
      JOIN orders o ON o.customer_id = c.id
      WHERE c.salesperson_name = ${salespersonName} AND c.active = true
      GROUP BY c.id, c.name, c.phone
      HAVING (CURRENT_DATE - MAX(o.order_date)::date) >= 7
      ORDER BY dias DESC
    `);

    // 2) Ventas por día del mes actual (solo sus ventas aprobadas). 17/11: NETO sin IVA (pedido de Joaquín);
    //    el resto del dashboard sigue con IVA.
    const neto = drizzleSql`CASE WHEN oi.price_per_unit::numeric = 0 THEN 0 ELSE oi.quantity::numeric * oi.price_per_unit::numeric END`;
    const ventasPorDia = await db.execute(drizzleSql`
      SELECT o.order_date::date::text AS dia, COALESCE(SUM(${neto}), 0)::float AS total
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE o.status = 'approved' AND c.salesperson_name = ${salespersonName}
        AND o.order_date >= ${monthStart} AND o.order_date < ${monthEnd}
      GROUP BY o.order_date::date
      ORDER BY o.order_date::date
    `);

    // 3) Últimos pedidos cargados (cualquier estado), del vendedor
    const ultimosPedidos = await db.execute(drizzleSql`
      SELECT o.id, o.folio, o.order_date::date::text AS fecha, o.status,
             c.name AS cliente, o.total::float AS total
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      WHERE c.salesperson_name = ${salespersonName}
      ORDER BY o.created_at DESC
      LIMIT 8
    `);

    // 4) Top 5 clientes del mes por facturación — unificando sedes del mismo dueño (parent_customer_id)
    const topClientes = await db.execute(drizzleSql`
      WITH ventas AS (
        SELECT COALESCE(c.parent_customer_id, c.id) AS gid, (${iva}) AS v
        FROM orders o
        JOIN customers c ON c.id = o.customer_id
        JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.status = 'approved' AND c.salesperson_name = ${salespersonName}
          AND o.order_date >= ${monthStart} AND o.order_date < ${monthEnd}
      )
      SELECT pc.id, pc.name, COALESCE(SUM(ventas.v), 0)::float AS total
      FROM ventas
      JOIN customers pc ON pc.id = ventas.gid
      GROUP BY pc.id, pc.name
      HAVING COALESCE(SUM(ventas.v), 0) > 0
      ORDER BY total DESC
      LIMIT 5
    `);

    return {
      inactivos: (inactivos.rows as any[]).map((r) => ({
        id: Number(r.id), name: String(r.name), phone: r.phone ? String(r.phone) : null, dias: Number(r.dias),
        bucket: Number(r.dias) >= 14 ? "roja" : "naranja",
      })),
      ventasPorDia: (ventasPorDia.rows as any[]).map((r) => ({ dia: String(r.dia), total: Number(r.total) })),
      ultimosPedidos: (ultimosPedidos.rows as any[]).map((r) => ({
        id: Number(r.id), folio: String(r.folio), fecha: String(r.fecha),
        status: String(r.status), cliente: String(r.cliente), total: Number(r.total),
      })),
      topClientes: (topClientes.rows as any[]).map((r) => ({ id: Number(r.id), name: String(r.name), total: Number(r.total) })),
    };
  },

  // Override de histórico para un vendedor en un mes (YYYY-MM); null si no hay
  vendedorHistOverride(salespersonName: string, ym: string): { facturacion: number; comisiones: number } | null {
    return VENDEDOR_HIST[salespersonName]?.[ym] ?? null;
  },

  // Facturación + comisiones mes a mes del año en curso (del vendedor). Usa el override donde exista.
  async getVendedorMonthly(salespersonName: string) {
    const year = new Date().getFullYear();
    const curMonth = new Date().getMonth() + 1;
    const rows = await db.execute(drizzleSql`
      SELECT to_char(o.order_date, 'YYYY-MM') AS ym,
        COALESCE(SUM(
          CASE
            WHEN oi.price_per_unit::numeric = 0 THEN 0
            WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            ELSE oi.quantity::numeric * oi.price_per_unit::numeric
          END
        ), 0)::float AS facturacion,
        COALESCE(SUM(
          CASE WHEN oi.price_per_unit::numeric = 0 THEN 0
            ELSE c.commission_pct::numeric / 100 * oi.quantity::numeric * oi.price_per_unit::numeric END
        ), 0)::float AS comisiones
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE o.status = 'approved' AND c.salesperson_name = ${salespersonName}
        AND o.order_date >= ${`${year}-01-01`}::timestamp AND o.order_date < ${`${year + 1}-01-01`}::timestamp
      GROUP BY to_char(o.order_date, 'YYYY-MM')
    `);
    const map = new Map((rows.rows as any[]).map((r) => [String(r.ym), { facturacion: Number(r.facturacion), comisiones: Number(r.comisiones) }]));
    // 16/11: la comisión del mes es la habilitada por cobranzas de ese mes (+ pedidos saldados por facturación)
    const porMes = await comisiones.comisionesPorMes(salespersonName, year);
    // 17/11: comisión total devengada por los pedidos de cada mes (para el tooltip del gráfico)
    const devengadas = await comisiones.devengadasPorMes(salespersonName, `${year}-01-01`, `${year + 1}-01-01`);
    const MES = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
    const out: { month: string; label: string; facturacion: number; comisiones: number; comisionTotal: number }[] = [];
    for (let m = 1; m <= curMonth; m++) {
      const ym = `${year}-${String(m).padStart(2, "0")}`;
      const ov = this.vendedorHistOverride(salespersonName, ym);
      const v = ov ?? { facturacion: map.get(ym)?.facturacion ?? 0, comisiones: porMes.get(ym) ?? 0 };
      out.push({ month: ym, label: MES[m - 1], facturacion: v.facturacion, comisiones: v.comisiones, comisionTotal: ov ? ov.comisiones : (devengadas.get(ym) ?? 0) });
    }
    return out;
  },

  // ─── Orders ───────────────────────────────────────────────────────────────
  async getNextRemitoFolio(): Promise<string> {
    const [last] = await db.select().from(remitos).orderBy(desc(remitos.id)).limit(1);
    const num = last ? parseInt(last.folio.replace("VA-", "")) + 1 : 1;
    return `VA-${String(num).padStart(6, "0")}`;
  },

  async getOrders(date?: string): Promise<(Order & { customerName: string; itemCount: number; suggestedRemito: string; hasIva: boolean; totalConIva: string; totalCosto: string; dudaCount: number })[]> {
    let all: Order[];
    if (date) {
      all = await db
        .select()
        .from(orders)
        .where(drizzleSql`${orders.orderDate}::date = ${date}::date`)
        .orderBy(desc(orders.createdAt));
    } else {
      all = await db.select().from(orders).orderBy(desc(orders.createdAt));
    }
    // Compute the global next remito folio base (we'll increment per order in draft status for display)
    const [lastRemito] = await db.select().from(remitos).orderBy(desc(remitos.id)).limit(1);
    let nextRemitoNum = lastRemito ? parseInt(lastRemito.folio.replace("VA-", "")) + 1 : 1;

    // Pre-fetch all products for IVA calculation
    const allProducts = await db.select().from(products);
    const products_cache = new Map(allProducts.map((p) => [p.id, p]));

    const result = await Promise.all(
      all.map(async (o) => {
        const [customer] = await db.select().from(customers).where(eq(customers.id, o.customerId)).limit(1);
        const items = await db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
        // For approved orders with a remito, show existing remito folio
        let suggestedRemito = `VA-${String(nextRemitoNum).padStart(6, "0")}`;
        if (o.remitoNum != null) {
          suggestedRemito = `VA-${String(o.remitoNum).padStart(5, "0")}`;
        } else if (o.remitoId) {
          const [existingRemito] = await db.select().from(remitos).where(eq(remitos.id, o.remitoId)).limit(1);
          suggestedRemito = existingRemito?.folio ?? suggestedRemito;
        } else if (o.status === "draft") {
          nextRemitoNum++;
        }
        // Compute IVA total and costo for this order
        let totalConIva = parseFloat(o.total as string);
        let totalCosto = 0;
        const orderHasIva = hasIvaOn(customer, o.orderDate, o.ivaOverride);
        if (orderHasIva) {
          totalConIva = items.reduce((sum, item) => {
            if (!item.pricePerUnit) return sum;
            const subtotal = parseFloat(item.quantity as string) * parseFloat(item.pricePerUnit as string);
            const productRow = item.productId ? products_cache.get(item.productId) : null;
            const rate = ivaRateOf(productRow);
            return sum + subtotal * (1 + rate);
          }, 0);
        }
        totalCosto = items.reduce((sum, item) => {
          const qty = parseFloat(item.quantity as string);
          const cost = parseFloat((item.overrideCostPerUnit ?? item.costPerUnit ?? "0") as string);
          return sum + qty * cost;
        }, 0);

        // A-01: líneas en duda (IA/WhatsApp) para el chip de la pantalla Pedidos
        const dudaCount = items.filter((it) => it.parseStatus === "duda").length;
        return { ...o, customerName: customer?.name ?? "", itemCount: items.length, suggestedRemito, hasIva: orderHasIva, totalConIva: totalConIva.toFixed(2), totalCosto: totalCosto.toFixed(2), dudaCount };
      })
    );
    return result;
  },

  async getOrder(id: number, opts?: { sinCostos?: boolean }): Promise<(Order & { customer: Customer; items: (OrderItem & { product: Product })[] }) | undefined> {
    // 29/10: 2 consultas (pedido+cliente, líneas+producto) en vez de una por línea. En borradores, el costo vigente por
    // línea se sigue calculando (en paralelo) porque depende del stock actual.
    const [row] = await db.select({ o: orders, c: customers }).from(orders).innerJoin(customers, eq(customers.id, orders.customerId)).where(eq(orders.id, id)).limit(1);
    if (!row) return undefined;
    const o = row.o, customer = row.c;
    const rows = await db.select({ item: orderItems, product: products }).from(orderItems).leftJoin(products, eq(products.id, orderItems.productId)).where(eq(orderItems.orderId, id)).orderBy(asc(orderItems.id));
    // Borrador: costo vigente por línea (depende del stock actual) con el contexto en memoria: 3 consultas por pedido,
    // no 1–3 por línea. sinCostos=true cuando el que llama no usa costPerUnit (aprobar, editar línea).
    const ctx = o.status === 'draft' && !opts?.sinCostos ? await this._costContext(rows.map((r) => r.item.productId)) : null;
    const itemsWithProducts = await Promise.all(
      rows.map(async ({ item, product }) => {
        // Bolsa FV: siempre costo $0. Pedido borrador: costo según stock actual (evita costos históricos stale).
        let costPerUnit = item.costPerUnit;
        if ((item as any).bolsaType && (item as any).bolsaType !== 'sin_stock') costPerUnit = "0";
        else if (ctx && item.productId) costPerUnit = await this._costFromCtx(ctx, item.productId, item.unit as string);
        return { ...item, costPerUnit, product: (product ?? null) as unknown as Product };
      })
    );
    return { ...o, customer, items: itemsWithProducts };
  },

  async getDraftOrderByCustomerAndDate(customerId: number, date: string): Promise<Order | undefined> {
    const [o] = await db
      .select()
      .from(orders)
      .where(
        drizzleSql`${orders.customerId} = ${customerId} AND ${orders.status} = 'draft' AND ${orders.orderDate}::date = ${date}::date`
      )
      .limit(1);
    return o;
  },

  async createOrderFromIntake(data: {
    folio: string;
    customerId: number;
    orderDate: Date;
    notes?: string;
    createdBy: number;
    source?: string | null; // A-01: 'intake' | 'whatsapp'
    items: {
      productId: number | null;
      quantity: string;
      unit: string;
      rawProductName?: string;
      parseStatus?: string;
    }[];
  }): Promise<Order> {
    const remitoNum = await this.getNextRemitoNumForCustomer(data.customerId);
    const [order] = await db.insert(orders).values({
      folio: data.folio,
      customerId: data.customerId,
      orderDate: data.orderDate,
      notes: data.notes,
      createdBy: data.createdBy,
      total: "0",
      status: "draft",
      lowMarginConfirmed: false,
      remitoNum,
      source: data.source ?? null,
    }).returning();
    await comisiones.fijarComisionPedido(order.id); // 16/11: alta del cliente (si falta) y % de comisión del pedido

    const itemsToInsert = await Promise.all(
      data.items.map(async (item) => {
        let costPerUnit = "0";
        if (item.productId) {
          costPerUnit = await this._getCostForUnit(item.productId, item.unit ?? "KG");
        }
        let pricePerUnit = (item as any).pricePerUnit != null ? String((item as any).pricePerUnit) : null as any;
        // Bug A fix: si el front no mandó un precio válido (>0), buscarlo server-side
        // (cliente + peers del grupo, unidad exacta). Hace el precio determinístico,
        // independiente del timing del prefill async del navegador. Si el front ya mandó
        // un precio válido, se respeta y NO se pisa. No hay fallback de unidad (Bug B intacto).
        if ((!pricePerUnit || parseFloat(pricePerUnit) === 0) && item.productId) {
          const looked = await this.getLastPriceByUnit(item.productId, data.customerId, item.unit ?? "KG");
          if (looked && parseFloat(looked) > 0) pricePerUnit = looked;
        }
        const subtotal = pricePerUnit && item.quantity
          ? (parseFloat(pricePerUnit) * parseFloat(String(item.quantity))).toFixed(4)
          : "0";
        return {
          orderId: order.id,
          productId: item.productId ?? null,
          quantity: item.quantity,
          unit: (item.unit as any) ?? "KG",
          pricePerUnit,
          costPerUnit,
          margin: null as any,
          subtotal,
          rawProductName: item.rawProductName ?? null,
          parseStatus: item.parseStatus ?? "ok",
          dudaBot: item.parseStatus === "duda",
        };
      })
    );

    if (itemsToInsert.length > 0) {
      // A-12: los ids de los renglones (en el mismo orden que items) para que el bot pueda preguntar/corregir
      const inserted = await db.insert(orderItems).values(itemsToInsert).returning({ id: orderItems.id });
      // Recalcular el total del pedido a partir de los subtotales (antes quedaba en 0)
      const total = itemsToInsert.reduce((s, it) => s + (parseFloat(String(it.subtotal ?? "0")) || 0), 0);
      await db.update(orders).set({ total: total.toFixed(2) }).where(eq(orders.id, order.id));
      return { ...order, total: total.toFixed(2), itemIds: inserted.map((r) => r.id) } as Order & { itemIds: number[] };
    }

    return order;
  },

  /** A-12: igual que addItemsToOrder pero devuelve los ids de los renglones insertados (mismo orden). */
  async addItemsToOrderWithIds(orderId: number, items: {
    productId: number | null; quantity: string; unit: string; pricePerUnit?: string | null; rawProductName?: string; parseStatus?: string;
  }[]): Promise<number[]> {
    lastAddedItemIds = [];
    await this.addItemsToOrder(orderId, items);
    return lastAddedItemIds;
  },

  async addItemsToOrder(orderId: number, items: {
    productId: number | null;
    quantity: string;
    unit: string;
    pricePerUnit?: string | null;
    rawProductName?: string;
    parseStatus?: string;
  }[]): Promise<void> {
    // customerId del pedido — necesario para el lookup de precio server-side (Bug A fix)
    const [ord] = await db.select({ customerId: orders.customerId }).from(orders).where(eq(orders.id, orderId)).limit(1);
    const orderCustomerId = ord?.customerId ?? null;
    const itemsToInsert = await Promise.all(
      items.map(async (item) => {
        let costPerUnit = "0";
        if (item.productId) {
          costPerUnit = await this._getCostForUnit(item.productId, item.unit ?? "KG");
        }
        let pricePerUnit = item.pricePerUnit != null ? String(item.pricePerUnit) : null as any;
        // Bug A fix: si no llega precio válido (>0), buscarlo server-side (cliente + peers del grupo,
        // unidad exacta). Respeta un precio válido enviado por el front. Sin fallback de unidad (Bug B intacto).
        if ((!pricePerUnit || parseFloat(pricePerUnit) === 0) && item.productId && orderCustomerId) {
          const looked = await this.getLastPriceByUnit(item.productId, orderCustomerId, item.unit ?? "KG");
          if (looked && parseFloat(looked) > 0) pricePerUnit = looked;
        }
        const subtotal = pricePerUnit && item.quantity
          ? (parseFloat(pricePerUnit) * parseFloat(String(item.quantity))).toFixed(4)
          : "0";
        return {
          orderId,
          productId: item.productId ?? null,
          quantity: item.quantity,
          unit: (item.unit as any) ?? "KG",
          pricePerUnit,
          costPerUnit,
          margin: null as any,
          subtotal,
          rawProductName: item.rawProductName ?? null,
          parseStatus: item.parseStatus ?? "ok",
          dudaBot: item.parseStatus === "duda",
        };
      })
    );
    if (itemsToInsert.length > 0) {
      const inserted = await db.insert(orderItems).values(itemsToInsert).returning({ id: orderItems.id });
      lastAddedItemIds = inserted.map((r) => r.id); // A-12: ids para el bot (ver addItemsToOrderWithIds)
      // Recalculate order total after inserting items
      const allItems = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      const total = allItems.reduce((s, i) => s + Number(i.subtotal), 0);
      await db.update(orders).set({ total: total.toFixed(2) }).where(eq(orders.id, orderId));
    }
  },

  async replaceOrderItems(orderId: number, items: {
    productId: number | null;
    quantity: string;
    unit: string;
    rawProductName?: string;
    parseStatus?: string;
  }[]): Promise<void> {
    await db.delete(orderItems).where(eq(orderItems.orderId, orderId));
    await this.addItemsToOrder(orderId, items);
    // Total is recalculated inside addItemsToOrder; no override needed here
  },

  async deleteOrder(id: number): Promise<void> {
    await db.transaction(async (tx) => {
      const [order] = await tx.select().from(orders).where(eq(orders.id, id)).limit(1);
      if (!order) throw new Error("Pedido no encontrado");

      const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, id));

      // Revert stock impact for approved orders
      if (order.status === "approved") {
        for (const item of items) {
          if (!item.productId) continue;
          const oiCanonical = dbEnumToCanonical(item.unit as string);
          const qty = Number(item.quantity);

          // Buscar fila de unidad base (modelo nuevo) — preferir la que coincide con la unidad del item
          const [baseUnitPu] = await tx.select().from(productUnits)
            .where(and(
              eq(productUnits.productId, item.productId),
              drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
              drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
            ))
            .orderBy(drizzleSql`CASE WHEN ${productUnits.unit} = ${oiCanonical} THEN 0 ELSE 1 END`)
            .limit(1);

          let restoreQty = qty;
          let puToRestore: typeof baseUnitPu | null = baseUnitPu ?? null;

          if (baseUnitPu) {
            if (oiCanonical !== baseUnitPu.unit && ['CAJON', 'BOLSA', 'BANDEJA'].includes(oiCanonical)) {
              const wpu = parseFloat(baseUnitPu.weightPerUnit as string ?? "0");
              restoreQty = qty * (wpu > 0 ? wpu : 1);
            }
          } else {
            const [oldPu] = await tx.select().from(productUnits)
              .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, oiCanonical)))
              .limit(1);
            puToRestore = oldPu ?? null;
          }

          if (puToRestore) {
            const newStock = Number(puToRestore.stockQty) + restoreQty;
            await tx.update(productUnits).set({ stockQty: newStock.toFixed(4) }).where(eq(productUnits.id, puToRestore.id));
          }
        }

        const affectedProductIds = Array.from(new Set(
          items.filter((i) => i.productId != null).map((i) => i.productId!)
        ));
        for (const pid of affectedProductIds) {
          await this._recalcProductSummary(pid, tx);
        }

        // Delete the "out" stock movements created on approval
        await tx.delete(stockMovements)
          .where(and(eq(stockMovements.referenceType, "order"), eq(stockMovements.referenceId, id)));
      }

      // Break circular FK (orders.remitoId ↔ remitos.orderId) before deleting
      if (order.remitoId) {
        await tx.update(orders).set({ remitoId: null }).where(eq(orders.id, id));
        await tx.delete(remitos).where(eq(remitos.id, order.remitoId));
      }

      // Null out price_history references (FK is nullable, no cascade)
      await tx.update(priceHistory).set({ orderId: null }).where(eq(priceHistory.orderId, id));
      await tx.delete(orderItems).where(eq(orderItems.orderId, id));
      await tx.delete(orders).where(eq(orders.id, id));
    });
  },

  async updateOrderItem(
    orderId: number,
    itemId: number,
    patch: {
      quantity?: string;
      unit?: string;
      productId?: number | null;
      pricePerUnit?: string | null;
      overrideCostPerUnit?: string | null;
      bolsaType?: string | null;
      isBonification?: boolean;
      aliasNombre?: string | null;
      parseStatus?: "ok";
    },
    customerId: number,
  ): Promise<{ item: OrderItem; orderTotal: string }> {
    return db.transaction(async (tx) => {
      // Lock del pedido (FOR UPDATE): serializa PATCHes concurrentes al mismo pedido.
      // El galpón manda un PATCH por campo (fire-and-forget) y con la latencia
      // Render↔Supabase las transacciones se superponen: un patch que no tocaba la
      // cantidad recalculaba el subtotal con un snapshot viejo y pisaba el correcto
      // (ej. brócoli VA-001203: qty 4 × $3200 con subtotal viejo 1,5 × $3200).
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update").limit(1);
      const [item] = await tx.select().from(orderItems).where(
        and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId))
      ).for("update").limit(1);
      if (!item) throw new Error("Item not found");

      const isApproved = order?.status === "approved";
      const hasStructuralChange =
        patch.quantity !== undefined ||
        patch.unit !== undefined ||
        patch.productId !== undefined;

      // STEP 1: Revert old stock contribution for approved orders
      if (isApproved && hasStructuralChange && item.productId) {
        const oldCanonical = dbEnumToCanonical(item.unit as string);
        const oldQty = Number(item.quantity);

        const [oldBaseUnitPu] = await tx.select().from(productUnits)
          .where(and(
            eq(productUnits.productId, item.productId),
            drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
            drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
          ))
          .orderBy(drizzleSql`CASE WHEN ${productUnits.unit} = ${oldCanonical} THEN 0 ELSE 1 END`)
          .limit(1);

        let restoreQty = oldQty;
        let oldPuToRestore: typeof oldBaseUnitPu | null = oldBaseUnitPu ?? null;

        if (oldBaseUnitPu) {
          if (oldCanonical !== oldBaseUnitPu.unit && ['CAJON', 'BOLSA', 'BANDEJA'].includes(oldCanonical)) {
            const wpu = parseFloat(oldBaseUnitPu.weightPerUnit as string ?? "0");
            restoreQty = oldQty * (wpu > 0 ? wpu : 1);
          }
        } else {
          const [fallbackPu] = await tx.select().from(productUnits)
            .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, oldCanonical)))
            .limit(1);
          oldPuToRestore = fallbackPu ?? null;
        }

        if (oldPuToRestore) {
          const restoredStock = Number(oldPuToRestore.stockQty) + restoreQty;
          await tx.update(productUnits).set({ stockQty: restoredStock.toFixed(4) }).where(eq(productUnits.id, oldPuToRestore.id));
        }
        await this._recalcProductSummary(item.productId, tx);
      }

      // STEP 2: Compute new field values
      const newProductId = patch.productId !== undefined ? patch.productId : item.productId;
      const newUnit = patch.unit ?? (item.unit as string);

      // 04/11: si en un BORRADOR cambia la unidad o el producto y no viene un precio explícito, el precio se vuelve a
      // buscar para la combinación nueva (último aprobado del grupo, igual que al crear). Antes quedaba el precio de la
      // unidad vieja: un cajón de manzana cobrado a $6.000 (precio del kg), o repollo en UNIDAD a $1.800 (abril)
      // que el galpón pasaba a KG con ese mismo precio. Si no hay precio para la unidad nueva queda vacío, para que
      // Joaquín lo complete antes de aprobar. Aprobados no se tocan.
      const cambioUnidadOProducto =
        (patch.unit !== undefined && patch.unit.toUpperCase() !== String(item.unit).toUpperCase()) ||
        (patch.productId !== undefined && patch.productId !== item.productId);
      let precioReResuelto: string | null | undefined;
      if (!isApproved && cambioUnidadOProducto && patch.pricePerUnit === undefined && newProductId && !(item as any).bolsaType && !patch.bolsaType) {
        precioReResuelto = await this.getLastPriceByUnit(newProductId, customerId, newUnit);
      }

      // Look up new cost from product_units when product or unit changes.
      // 06/11: también cuando solo cambia la UNIDAD de una línea en borrador (misma regla que el precio): antes el
      // cost_per_unit guardado quedaba el de la unidad vieja (cajón $8.000 en una línea que pasó a atados). La pantalla y
      // la aprobación lo recalculan en vivo, pero la lista de pedidos usa el guardado. Aprobados no se tocan.
      let newCostPerUnit: string | undefined;
      if (patch.productId !== undefined && patch.productId !== null) {
        newCostPerUnit = await this._getCostForUnit(patch.productId, newUnit, tx);
      } else if (!isApproved && cambioUnidadOProducto && newProductId && !(item as any).bolsaType && !patch.bolsaType) {
        newCostPerUnit = await this._getCostForUnit(newProductId, newUnit, tx);
      }

      // Effective cost for margin calculation: override > new product cost > existing cost
      const overrideVal = patch.overrideCostPerUnit !== undefined
        ? patch.overrideCostPerUnit
        : ((item as any).overrideCostPerUnit as string | null);
      const baseCost = newCostPerUnit ?? (item.costPerUnit as string);
      const effectiveCost = overrideVal ? Number(overrideVal) : Number(baseCost);

      // Auto-fill price for bolsa FV: when toggling bolsa type on an item with no price,
      // fetch the last known sale price from price_history (same unit, prefer customer-specific)
      let bolsaAutoPrice: number | null = null;
      if (patch.bolsaType && ['bolsa', 'bolsa_propia'].includes(patch.bolsaType) &&
          !patch.pricePerUnit && newProductId) {
        const existingPriceNum = item.pricePerUnit ? Number(item.pricePerUnit as string) : 0;
        if (existingPriceNum === 0) {
          const unitForLookup = newUnit.toUpperCase();
          const [ph] = await tx.select().from(priceHistory)
            .where(and(
              eq(priceHistory.productId, newProductId),
              eq(priceHistory.customerId, customerId),
              eq(priceHistory.unit, unitForLookup),
              drizzleSql`${priceHistory.pricePerUnit}::numeric > 0`,
            ))
            .orderBy(desc(priceHistory.createdAt)).limit(1);
          if (ph) {
            bolsaAutoPrice = Number(ph.pricePerUnit);
          } else {
            const [phAny] = await tx.select().from(priceHistory)
              .where(and(
                eq(priceHistory.productId, newProductId),
                eq(priceHistory.unit, unitForLookup),
                drizzleSql`${priceHistory.pricePerUnit}::numeric > 0`,
              ))
              .orderBy(desc(priceHistory.createdAt)).limit(1);
            if (phAny) bolsaAutoPrice = Number(phAny.pricePerUnit);
          }
        }
      }

      const qty = Number(patch.quantity ?? (item.quantity as string));
      const existingPrice = item.pricePerUnit ? Number(item.pricePerUnit as string) : null;
      const newPriceRaw = patch.pricePerUnit !== undefined ? patch.pricePerUnit : null;
      const price = newPriceRaw !== undefined && newPriceRaw !== null
        ? Number(newPriceRaw)
        : precioReResuelto !== undefined
          ? (precioReResuelto !== null ? Number(precioReResuelto) : null)
          : (bolsaAutoPrice ?? existingPrice);
      const margin = price && price > 0 ? (price - effectiveCost) / price : null;

      // El subtotal NO se calcula acá en JS: se recalcula en SQL sobre la fila ya
      // actualizada (ver más abajo), para que sea atómico aunque otro patch
      // concurrente haya cambiado cantidad o precio en el medio.
      const updateData: Record<string, any> = {};
      if (patch.quantity !== undefined) updateData.quantity = qty.toFixed(4);
      if (patch.unit !== undefined) updateData.unit = patch.unit;
      if (patch.productId !== undefined) updateData.productId = patch.productId;
      if (patch.pricePerUnit !== undefined) updateData.pricePerUnit = patch.pricePerUnit;
      else if (precioReResuelto !== undefined) updateData.pricePerUnit = precioReResuelto;
      else if (bolsaAutoPrice !== null) updateData.pricePerUnit = bolsaAutoPrice.toFixed(2);
      if (patch.overrideCostPerUnit !== undefined) updateData.overrideCostPerUnit = patch.overrideCostPerUnit;
      if (newCostPerUnit !== undefined) updateData.costPerUnit = newCostPerUnit;
      if (margin !== null) updateData.margin = margin.toFixed(4);
      if (patch.bolsaType !== undefined) updateData.bolsaType = patch.bolsaType;
      if (patch.isBonification !== undefined) updateData.isBonification = patch.isBonification;
      // Alias de nombre: solo texto para remito/factura-PDF. Vacío → NULL (cae al nombre real).
      if (patch.aliasNombre !== undefined) {
        const a = patch.aliasNombre?.trim();
        updateData.aliasNombre = a ? a : null;
      }
      // A-01: una línea que el bot dejó en duda queda revisada si la confirman o si le cambian cantidad/unidad/producto
      // 25/11: si cambian cantidad/unidad/producto, la duda del bot quedó resuelta de verdad (el galpón ya no ve "pidió: …");
      // "confirmar" sin tocar nada la deja marcada para que el galpón aplique su criterio.
      if (hasStructuralChange && (item as any).dudaBot) updateData.dudaBot = false;
      if ((item as any).parseStatus === "duda" && (patch.parseStatus === "ok" || hasStructuralChange)) {
        updateData.parseStatus = "ok";
        // A-13 (15/10): el bot aprende de la confirmación o corrección: ese renglón del cliente → este producto/unidad/cantidad
        const raw = (item as any).rawProductName as string | null;
        // 25/11: confirmar sin cambios un renglón de cantidad vaga ("una ramita") no enseña nada (memorizaría el 1 del modelo)
        if (raw && newProductId && !(!hasStructuralChange && esCantidadVaga(raw))) {
          const qtyFinal = patch.quantity !== undefined ? parseFloat(patch.quantity) : Number(item.quantity);
          this.upsertCustomerMemory({ customerId, productId: newProductId, hint: raw, quantity: qtyFinal, unit: newUnit, source: hasStructuralChange ? "correccion" : "confirmacion" })
            .catch((e: any) => console.error("[memoria] no se pudo guardar:", e.message));
        }
      }

      if (Object.keys(updateData).length > 0) {
        await tx.update(orderItems).set(updateData).where(eq(orderItems.id, itemId));
      }
      // Subtotal SIEMPRE recalculado en SQL con los valores persistidos de la fila
      // (cantidad × precio actuales) — misma semántica que el cálculo JS anterior:
      // sin precio o precio ≤ 0 → subtotal 0 (bonificación / ítem sin precio).
      const [updated] = await tx.update(orderItems).set({
        subtotal: drizzleSql`CASE WHEN ${orderItems.pricePerUnit} IS NULL OR ${orderItems.pricePerUnit} <= 0 THEN 0 ELSE round(${orderItems.quantity} * ${orderItems.pricePerUnit}, 2) END` as any,
      }).where(eq(orderItems.id, itemId)).returning();

      // Recalculate order total
      const allItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      const total = allItems.reduce((s, i) => s + Number(i.subtotal), 0);
      await tx.update(orders).set({ total: total.toFixed(2) }).where(eq(orders.id, orderId));

      // Save price history when price is explicitly set and a product is linked
      if (patch.pricePerUnit && newProductId) {
        const unitForHistory = newUnit.toUpperCase();
        await tx.insert(priceHistory).values({ customerId, productId: newProductId, pricePerUnit: patch.pricePerUnit, unit: unitForHistory, orderId });
        // Propagate to group peers: write price_history + update their draft order_items
        const groupPeerIds = await this._getGroupPeerIds(customerId);
        if (groupPeerIds.length > 0) {
          await tx.insert(priceHistory).values(
            groupPeerIds.map((peerId) => ({
              customerId: peerId,
              productId: newProductId as number,
              pricePerUnit: patch.pricePerUnit as string,
              unit: unitForHistory,
              orderId,
            }))
          );
          // Sync price in peers' draft orders (same as approveOrder does)
          const peerIdsSql = drizzleSql.join(groupPeerIds.map((pid) => drizzleSql`${pid}`), drizzleSql`, `);
          await tx.execute(drizzleSql`
            UPDATE order_items oi
            SET
              price_per_unit = ${patch.pricePerUnit},
              subtotal = (oi.quantity::numeric * ${patch.pricePerUnit}::numeric)
            FROM orders o
            WHERE oi.order_id = o.id
              AND oi.product_id = ${newProductId}
              AND UPPER(oi.unit::text) = ${unitForHistory}
              AND o.customer_id = ANY(ARRAY[${peerIdsSql}]::int[])
              AND o.status = 'draft'
          `);
          // Recalcular el total de los borradores de pares que recibieron el precio.
          // Antes solo se actualizaba el subtotal de la línea y orders.total quedaba
          // con el valor viejo si el borrador se aprobaba sin tocarlo.
          await tx.execute(drizzleSql`
            UPDATE orders o
            SET total = (SELECT COALESCE(SUM(oi.subtotal::numeric), 0) FROM order_items oi WHERE oi.order_id = o.id)
            WHERE o.status = 'draft'
              AND o.customer_id = ANY(ARRAY[${peerIdsSql}]::int[])
              AND EXISTS (
                SELECT 1 FROM order_items oi
                WHERE oi.order_id = o.id AND oi.product_id = ${newProductId} AND UPPER(oi.unit::text) = ${unitForHistory}
              )
          `);
        }
      }

      // STEP 3: Apply new stock deduction for approved orders
      if (isApproved && hasStructuralChange && newProductId) {
        const newCanonical = dbEnumToCanonical(newUnit);

        const [newBaseUnitPu] = await tx.select().from(productUnits)
          .where(and(eq(productUnits.productId, newProductId), drizzleSql`${productUnits.baseUnit} IS NOT NULL`))
          .limit(1);

        let deductQty = qty;
        let newPuToDeduct: typeof newBaseUnitPu | null = newBaseUnitPu ?? null;

        if (newBaseUnitPu) {
          if (newCanonical !== newBaseUnitPu.unit && ['CAJON', 'BOLSA', 'BANDEJA'].includes(newCanonical)) {
            const wpu = parseFloat(newBaseUnitPu.weightPerUnit as string ?? "0");
            deductQty = qty * (wpu > 0 ? wpu : 1);
          }
        } else {
          const [fallbackPu] = await tx.select().from(productUnits)
            .where(and(eq(productUnits.productId, newProductId), eq(productUnits.unit, newCanonical)))
            .limit(1);
          newPuToDeduct = fallbackPu ?? null;
        }

        if (newPuToDeduct) {
          const deductedStock = Number(newPuToDeduct.stockQty) - deductQty;
          await tx.update(productUnits).set({ stockQty: Math.max(0, deductedStock).toFixed(4) }).where(eq(productUnits.id, newPuToDeduct.id));
        }
        await this._recalcProductSummary(newProductId, tx);
      }

      return { item: updated, orderTotal: total.toFixed(2) };
    });
  },

  async updateOrderItemPrice(orderId: number, itemId: number, pricePerUnit: string): Promise<OrderItem> {
    const order = await this.getOrder(orderId);
    if (!order) throw new Error("Order not found");
    const { item } = await this.updateOrderItem(orderId, itemId, { pricePerUnit }, order.customerId);
    return item;
  },

  async addOrderItem(
    orderId: number,
    data: {
      quantity: string;
      unit: string;
      productId: number | null;
      pricePerUnit?: string | null;
      bolsaType?: string | null;
    },
  ): Promise<{ item: OrderItem; orderTotal: string }> {
    return db.transaction(async (tx) => {
      // Mismo lock que updateOrderItem: serializa contra patches concurrentes del pedido
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update").limit(1);
      if (!order) throw new Error("Order not found");
      const isApproved = order.status === "approved";

      let costPerUnit = "0";
      if (data.productId && !data.bolsaType) {
        costPerUnit = await this._getCostForUnit(data.productId, data.unit, tx);
      }

      const qty = Number(data.quantity);
      const price = data.pricePerUnit ? Number(data.pricePerUnit) : null;
      const subtotal = price && price > 0 ? qty * price : 0;
      const effectiveCost = data.bolsaType ? 0 : Number(costPerUnit);
      const margin = price && price > 0 ? (price - effectiveCost) / price : null;

      const [item] = await tx.insert(orderItems).values({
        orderId,
        productId: data.productId ?? null,
        quantity: qty.toFixed(4),
        unit: data.unit as any,
        pricePerUnit: data.pricePerUnit ?? null,
        costPerUnit: data.bolsaType ? "0" : costPerUnit,
        subtotal: subtotal.toFixed(2),
        margin: margin !== null ? margin.toFixed(4) : null,
        bolsaType: data.bolsaType ?? null,
      } as any).returning();

      const allItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      const total = allItems.reduce((s, i) => s + Number(i.subtotal), 0);
      await tx.update(orders).set({ total: total.toFixed(2) }).where(eq(orders.id, orderId));

      if (isApproved && data.productId && !data.bolsaType) {
        const newCanonical = dbEnumToCanonical(data.unit);
        const [baseUnitPu] = await tx.select().from(productUnits)
          .where(and(
            eq(productUnits.productId, data.productId),
            drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
            drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
          ))
          .orderBy(drizzleSql`CASE WHEN ${productUnits.unit} = ${newCanonical} THEN 0 ELSE 1 END`)
          .limit(1);
        let deductQty = qty;
        let puToUpdate: typeof baseUnitPu | null = baseUnitPu ?? null;
        if (baseUnitPu) {
          if (newCanonical !== baseUnitPu.unit && ['CAJON', 'BOLSA', 'BANDEJA'].includes(newCanonical)) {
            const wpu = parseFloat(baseUnitPu.weightPerUnit as string ?? "0");
            deductQty = qty * (wpu > 0 ? wpu : 1);
          }
        } else {
          const [fallbackPu] = await tx.select().from(productUnits)
            .where(and(eq(productUnits.productId, data.productId), eq(productUnits.unit, newCanonical)))
            .limit(1);
          puToUpdate = fallbackPu ?? null;
        }
        if (puToUpdate) {
          const newStock = Number(puToUpdate.stockQty) - deductQty;
          await tx.update(productUnits).set({ stockQty: Math.max(0, newStock).toFixed(4) }).where(eq(productUnits.id, puToUpdate.id));
        }
        await this._recalcProductSummary(data.productId, tx);
      }

      return { item, orderTotal: total.toFixed(2) };
    });
  },

  async deleteOrderItem(orderId: number, itemId: number): Promise<{ orderTotal: string }> {
    return db.transaction(async (tx) => {
      // Mismo lock que updateOrderItem: serializa contra patches concurrentes del pedido
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for("update").limit(1);
      if (!order) throw new Error("Order not found");

      const [item] = await tx.select().from(orderItems).where(
        and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId))
      ).limit(1);
      if (!item) throw new Error("Item not found");

      const isApproved = order.status === "approved";
      const hasBolsaType = !!(item as any).bolsaType;

      if (isApproved && item.productId && !hasBolsaType) {
        const oldCanonical = dbEnumToCanonical(item.unit as string);
        const oldQty = Number(item.quantity);
        const [oldBaseUnitPu] = await tx.select().from(productUnits)
          .where(and(
            eq(productUnits.productId, item.productId),
            drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
            drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
          ))
          .orderBy(drizzleSql`CASE WHEN ${productUnits.unit} = ${oldCanonical} THEN 0 ELSE 1 END`)
          .limit(1);
        let restoreQty = oldQty;
        let puToRestore: typeof oldBaseUnitPu | null = oldBaseUnitPu ?? null;
        if (oldBaseUnitPu) {
          if (oldCanonical !== oldBaseUnitPu.unit && ['CAJON', 'BOLSA', 'BANDEJA'].includes(oldCanonical)) {
            const wpu = parseFloat(oldBaseUnitPu.weightPerUnit as string ?? "0");
            restoreQty = oldQty * (wpu > 0 ? wpu : 1);
          }
        } else {
          const [fallbackPu] = await tx.select().from(productUnits)
            .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, oldCanonical)))
            .limit(1);
          puToRestore = fallbackPu ?? null;
        }
        if (puToRestore) {
          const restored = Number(puToRestore.stockQty) + restoreQty;
          await tx.update(productUnits).set({ stockQty: restored.toFixed(4) }).where(eq(productUnits.id, puToRestore.id));
        }
        await this._recalcProductSummary(item.productId, tx);
      }

      await tx.delete(orderItems).where(eq(orderItems.id, itemId));

      const allItems = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      const total = allItems.reduce((s, i) => s + Number(i.subtotal), 0);
      await tx.update(orders).set({ total: total.toFixed(2) }).where(eq(orders.id, orderId));

      return { orderTotal: total.toFixed(2) };
    });
  },

  async getBolsaFvStats(from: string, to: string, type?: string): Promise<{
    rows: { orderId: number; orderFolio: string; orderDate: Date; customerName: string; productName: string | null; quantity: string; unit: string; pricePerUnit: string | null; subtotal: string; bolsaType: string }[];
    grandTotal: number;
  }> {
    const conditions = [
      eq(orders.status, "approved"),
      drizzleSql`${orderItems}.bolsa_type IS NOT NULL`,
      drizzleSql`${orderItems}.bolsa_type != 'sin_stock'`,
      drizzleSql`${customers}.bolsa_fv = true`,
      drizzleSql`${orders.orderDate}::date >= ${from}::date`,
      drizzleSql`${orders.orderDate}::date < ${to}::date`,
    ];
    if (type && type !== "all") {
      conditions.push(drizzleSql`${orderItems}.bolsa_type = ${type}`);
    }

    const rows = await db
      .select({
        orderId: orders.id,
        orderFolio: orders.folio,
        orderDate: orders.orderDate,
        customerName: customers.name,
        productName: products.name,
        quantity: orderItems.quantity,
        unit: orderItems.unit,
        pricePerUnit: orderItems.pricePerUnit,
        subtotal: orderItems.subtotal,
        bolsaType: drizzleSql<string>`${orderItems}.bolsa_type`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .innerJoin(customers, eq(orders.customerId, customers.id))
      .leftJoin(products, eq(orderItems.productId, products.id))
      .where(and(...conditions))
      .orderBy(desc(orders.orderDate)) as any[];

    const grandTotal = rows.reduce((s: number, r: any) => s + Number(r.subtotal ?? 0), 0);
    return { rows, grandTotal };
  },

  async getNextRemitoNumForCustomer(customerId: number): Promise<number> {
    const [row] = await db
      .select({ maxNum: drizzleSql<number | null>`MAX(remito_num)` })
      .from(orders)
      .where(drizzleSql`customer_id = ${customerId} AND remito_num IS NOT NULL`);
    return (Number(row?.maxNum) || 0) + 1;
  },

  async generateOrderFolio(): Promise<string> {
    const [row] = await db
      .select({ maxNum: drizzleSql<number>`COALESCE(MAX(CAST(SUBSTRING(folio FROM 4) AS INTEGER)), 0)` })
      .from(orders)
      .where(drizzleSql`folio ~ '^(VA|PV)-\\d+$'`);
    const nextNum = (Number(row?.maxNum) || 0) + 1;
    return `VA-${String(nextNum).padStart(6, "0")}`;
  },

  async createOrder(data: {
    folio: string;
    customerId: number;
    orderDate: Date;
    notes?: string;
    lowMarginConfirmed: boolean;
    createdBy: number;
    items: { productId: number; quantity: string; unit: string; pricePerUnit: string }[];
  }): Promise<Order> {
    let total = 0;
    const itemsEnriched = await Promise.all(
      data.items.map(async (item) => {
        const costPerUnit = parseFloat(await this._getCostForUnit(item.productId, item.unit));
        const price = parseFloat(item.pricePerUnit);
        const margin = price > 0 ? (price - costPerUnit) / price : 0;
        const subtotal = parseFloat(item.quantity) * price;
        total += subtotal;
        return {
          ...item,
          costPerUnit: costPerUnit.toFixed(4),
          margin: margin.toFixed(4),
          subtotal: subtotal.toFixed(2),
        };
      })
    );

    const remitoNum = await this.getNextRemitoNumForCustomer(data.customerId);
    const [order] = await db.insert(orders).values({
      folio: data.folio,
      customerId: data.customerId,
      orderDate: data.orderDate,
      notes: data.notes,
      lowMarginConfirmed: data.lowMarginConfirmed,
      createdBy: data.createdBy,
      total: total.toFixed(2),
      status: "draft",
      remitoNum,
    }).returning();
    await comisiones.fijarComisionPedido(order.id); // 16/11: alta del cliente (si falta) y % de comisión del pedido

    await db.insert(orderItems).values(
      itemsEnriched.map((item) => ({
        orderId: order.id,
        productId: item.productId,
        quantity: item.quantity,
        unit: item.unit as any,
        pricePerUnit: item.pricePerUnit,
        costPerUnit: item.costPerUnit,
        margin: item.margin,
        subtotal: item.subtotal,
      }))
    );

    return order;
  },

  async approveOrder(id: number, userId: number, decisions?: Record<number, "zero" | "rinde" | "prorate">): Promise<Order> {
    const order = await this.getOrder(id, { sinCostos: true }); // el costo se recalcula acá por línea; el de getOrder no se usa
    if (!order) throw new Error("Order not found");
    if (order.status !== "draft") throw new Error("Order is not in draft status");
    await comisiones.fijarComisionPedido(id, true); // 16/11: red de seguridad si el pedido quedó sin % (no pisa uno fijado)

    // Guard: all items must have a price before approval
    const unpricedItems = order.items.filter((i) => !i.pricePerUnit || parseFloat(i.pricePerUnit as string) === 0);
    if (unpricedItems.length > 0) {
      throw new Error(`${unpricedItems.length} producto(s) sin precio. Completá los precios antes de aprobar.`);
    }

    const groupPeerIds = await this._getGroupPeerIds(order.customerId);

    // Build price map from approved order items ("productId:UNIT" → pricePerUnit)
    const priceMap = new Map<string, string>();
    for (const item of order.items) {
      if (item.productId && item.unit && item.pricePerUnit && parseFloat(item.pricePerUnit as string) > 0) {
        priceMap.set(`${item.productId}:${(item.unit as string).toUpperCase()}`, item.pricePerUnit as string);
      }
    }

    return db.transaction(async (tx) => {
      // 29/10: misma lógica línea por línea que antes, pero (1) las lecturas van en lote al principio
      // (productos bloqueados FOR UPDATE, product_units, compras) y (2) las escrituras van en lote al final.
      // El estado que ve cada línea (stock ya descontado por una línea anterior del mismo producto) se
      // mantiene en memoria, igual que lo veía la transacción consulta por consulta.
      const PKG = ['CAJON', 'BOLSA', 'BANDEJA'];
      const productIds = Array.from(new Set(order.items.filter((i) => i.productId && !PKG_BOLSA.includes((i as any).bolsaType)).map((i) => i.productId as number)));
      const prodMap = new Map<number, any>();
      if (productIds.length > 0) {
        const locked: any[] = await tx.select().from(products).where(inArray(products.id, productIds)).for('update');
        for (const p of locked) prodMap.set(p.id, p);
      }
      const ctx = await this._costContext(productIds, tx);
      const stockOf = (r: any) => parseFloat(r.stockQty as string);

      const fallbackRinde: (pid: number, u: string) => Promise<string> = (pid, u) => costForUnitDb(pid, u, tx, true);
      const itemUpdates: { id: number; cost: string; margin: string | null }[] = [];
      const movimientos: any[] = [];
      const puFinal = new Map<number, string>();      // product_units.id → stock_qty final
      const prodFinal = new Map<number, string>();    // products.id → current_stock final
      const precios: any[] = [];                       // price_history (propio + pares), en orden

      for (const item of order.items) {
        if (!item.productId) continue;
        // Bolsa FV items: no stock deduction, cost stays 0
        if (PKG_BOLSA.includes((item as any).bolsaType)) continue;

        const qty = parseFloat(item.quantity as string);
        const oiCanonical = dbEnumToCanonical(item.unit as string);

        const product = prodMap.get(item.productId);
        if (!product) continue;
        const rows: any[] = ctx.pus.get(item.productId) ?? [];

        // Fila de unidad base (modelo nuevo). Prioridad: (1) tiene stock, (2) exact match, (3) más stock.
        const baseUnitPu = rows
          .filter((r) => r.baseUnit != null && !PKG.includes(r.unit))
          .sort((x, y) => ((stockOf(x) > 0 ? 0 : 1) - (stockOf(y) > 0 ? 0 : 1)) || ((x.unit === oiCanonical ? 0 : 1) - (y.unit === oiCanonical ? 0 : 1)) || (stockOf(y) - stockOf(x)) || (x.id - y.id))[0];

        let deductQty = qty;
        let wpuForBase = 1;
        let puToUpdate: any = baseUnitPu ?? null;

        if (baseUnitPu) {
          if (oiCanonical !== baseUnitPu.unit && PKG.includes(oiCanonical)) {
            const recentPi = ctx.ultimaCompraEnvase.get(`${item.productId}:${oiCanonical}`);
            let wpu = recentPi?.weightPerPackage ? parseFloat(recentPi.weightPerPackage) : 0;
            if (wpu === 0) { const pkgRow = rows.find((r) => r.unit === oiCanonical); wpu = parseFloat(pkgRow?.weightPerUnit as string ?? "0"); }
            if (wpu === 0) wpu = parseFloat(baseUnitPu.weightPerUnit as string ?? "0");
            if (wpu === 0) wpu = parseFloat(ctx.ultimoPesoCompra.get(item.productId) ?? "0");
            if (wpu === 0 && baseUnitPu.unit === "MAPLE") wpu = 12;
            wpuForBase = wpu > 0 ? wpu : 1;
            deductQty = qty * wpuForBase;
          }
        } else {
          puToUpdate = rows.find((r) => r.unit === oiCanonical) ?? null;
        }

        const currentStock = parseFloat(product.currentStock as string);
        const availableQtyBase = puToUpdate ? stockOf(puToUpdate) : currentStock;

        const freshCostStr = await this._costFromCtx(ctx, item.productId, oiCanonical);
        const freshCost = parseFloat(freshCostStr);
        const baseCostStr = freshCostStr;

        const decision = decisions?.[item.id];
        if (decision === "zero") {
          itemUpdates.push({ id: item.id, cost: "0", margin: "1.0000" });
          continue;
        }

        let effectiveCostStr: string;
        let movementCostStr: string;
        let deductFromStock: number;
        let outQty: string;

        if (decision === "rinde") {
          effectiveCostStr = await this._costFromCtx(ctx, item.productId, oiCanonical, true, fallbackRinde);
          movementCostStr = (parseFloat(effectiveCostStr) / wpuForBase).toFixed(4);
          deductFromStock = Math.max(0, availableQtyBase);
          outQty = (deductFromStock).toFixed(4);
          const excessQty = deductQty - deductFromStock;
          if (excessQty > 0) {
            movimientos.push({ productId: item.productId, movementType: "in", quantity: excessQty.toFixed(4), unitCost: movementCostStr, referenceId: id, referenceType: "order", notes: `Rinde — Pedido ${order.folio}`, createdBy: userId });
          }
        } else if (decision === "prorate") {
          const baseFreshCost = freshCost / wpuForBase;
          const proratedCost = deductQty > 0 && freshCost > 0 ? (availableQtyBase * freshCost) / deductQty : 0;
          effectiveCostStr = proratedCost.toFixed(4);
          movementCostStr = baseFreshCost.toFixed(4);
          deductFromStock = Math.max(0, availableQtyBase);
          outQty = (deductFromStock).toFixed(4);
        } else {
          effectiveCostStr = baseCostStr;
          movementCostStr = (parseFloat(baseCostStr) / wpuForBase).toFixed(4);
          deductFromStock = deductQty;
          outQty = deductQty.toFixed(4);
        }

        const movementNotes = (decision === "rinde" || decision === "prorate")
          ? `Stock insuficiente (${decision}) — Pedido ${order.folio}`
          : `Pedido ${order.folio}`;

        const price = parseFloat(item.pricePerUnit as string ?? "0");
        const newMargin = price > 0 && parseFloat(effectiveCostStr) > 0
          ? ((price - parseFloat(effectiveCostStr)) / price).toFixed(4)
          : null;
        itemUpdates.push({ id: item.id, cost: effectiveCostStr, margin: newMargin });

        if (parseFloat(outQty) > 0) {
          movimientos.push({ productId: item.productId, movementType: "out", quantity: outQty, unitCost: movementCostStr, referenceId: id, referenceType: "order", notes: movementNotes, createdBy: userId });
        }

        // Descuento en product_units (piso 0) y products.current_stock (piso 0), reflejado en memoria
        if (puToUpdate) {
          const nuevoPu = Math.max(0, stockOf(puToUpdate) - deductFromStock).toFixed(4);
          puToUpdate.stockQty = nuevoPu;
          puFinal.set(puToUpdate.id, nuevoPu);
        }
        const nuevoProd = Math.max(0, currentStock - deductFromStock).toFixed(4);
        product.currentStock = nuevoProd;
        prodFinal.set(item.productId, nuevoProd);

        precios.push({ customerId: order.customerId, productId: item.productId, pricePerUnit: item.pricePerUnit as string, unit: item.unit as string, orderId: id });
        for (const peerId of groupPeerIds) precios.push({ customerId: peerId, productId: item.productId as number, pricePerUnit: item.pricePerUnit as string, unit: item.unit as string, orderId: id });
      }

      // ── Escrituras en lote (una sentencia por tabla) ──
      if (itemUpdates.length > 0) {
        const vals = drizzleSql.join(itemUpdates.map((u) => drizzleSql`(${u.id}::int, ${u.cost}::numeric, ${u.margin}::numeric)`), drizzleSql`, `);
        await tx.execute(drizzleSql`UPDATE order_items AS oi SET cost_per_unit = v.cost, margin = COALESCE(v.margin, oi.margin) FROM (VALUES ${vals}) AS v(id, cost, margin) WHERE oi.id = v.id`);
      }
      if (movimientos.length > 0) await tx.insert(stockMovements).values(movimientos);
      if (puFinal.size > 0) {
        const vals = drizzleSql.join(Array.from(puFinal, ([pid, q]) => drizzleSql`(${pid}::int, ${q}::numeric)`), drizzleSql`, `);
        await tx.execute(drizzleSql`UPDATE product_units AS pu SET stock_qty = v.q FROM (VALUES ${vals}) AS v(id, q) WHERE pu.id = v.id`);
      }
      if (prodFinal.size > 0) {
        const vals = drizzleSql.join(Array.from(prodFinal, ([pid, q]) => drizzleSql`(${pid}::int, ${q}::numeric)`), drizzleSql`, `);
        await tx.execute(drizzleSql`UPDATE products AS p SET current_stock = v.q FROM (VALUES ${vals}) AS v(id, q) WHERE p.id = v.id`);
      }
      if (precios.length > 0) await tx.insert(priceHistory).values(precios);

      // Sync prices to all open (draft) orders from group peers
      if (groupPeerIds.length > 0 && priceMap.size > 0) {
        const peerIdsSql = drizzleSql.join(groupPeerIds.map((pid) => drizzleSql`${pid}`), drizzleSql`, `);
        for (const [key, price] of priceMap) {
          const [productIdStr, unit] = key.split(":");
          const productId = parseInt(productIdStr);
          await tx.execute(drizzleSql`
            UPDATE order_items oi
            SET
              price_per_unit = ${price},
              subtotal = (oi.quantity::numeric * ${price}::numeric)
            FROM orders o
            WHERE oi.order_id = o.id
              AND oi.product_id = ${productId}
              AND UPPER(oi.unit::text) = ${unit}
              AND o.customer_id = ANY(ARRAY[${peerIdsSql}]::int[])
              AND o.status = 'draft'
          `);
        }
        // Recalcular el total de los borradores de pares tocados por la sincronización
        await tx.execute(drizzleSql`
          UPDATE orders o
          SET total = (SELECT COALESCE(SUM(oi.subtotal::numeric), 0) FROM order_items oi WHERE oi.order_id = o.id)
          WHERE o.status = 'draft'
            AND o.customer_id = ANY(ARRAY[${peerIdsSql}]::int[])
        `);
      }

      // Generate remito
      const [lastRemito] = await tx.select().from(remitos).orderBy(desc(remitos.id)).limit(1);
      const remitoNum = lastRemito ? parseInt(lastRemito.folio.replace("VA-", "")) + 1 : 1;
      const remitoFolio = `VA-${String(remitoNum).padStart(6, "0")}`;

      const [remito] = await tx.insert(remitos).values({
        folio: remitoFolio,
        orderId: id,
        customerId: order.customerId,
      }).returning();

      // Update order status. El total se recalcula SIEMPRE desde las líneas al aprobar:
      // el pedido pudo recibir precios propagados desde pares sin que nadie lo editara.
      const [updated] = await tx.update(orders).set({
        status: "approved",
        approvedBy: userId,
        approvedAt: new Date(),
        remitoId: remito.id,
        total: drizzleSql`(SELECT COALESCE(SUM(oi.subtotal::numeric), 0) FROM order_items oi WHERE oi.order_id = ${orders.id})` as any,
      }).where(eq(orders.id, id)).returning();

      return updated;
    });
  },

  async getRemito(id: number): Promise<(Remito & { order: Order & { customer: Customer; items: (OrderItem & { product: Product })[] } }) | undefined> {
    const [r] = await db.select().from(remitos).where(eq(remitos.id, id)).limit(1);
    if (!r) return undefined;
    const order = await this.getOrder(r.orderId);
    if (!order) return undefined;
    return { ...r, order };
  },

  async getRemitoByOrderId(orderId: number): Promise<Remito | undefined> {
    const [r] = await db.select().from(remitos).where(eq(remitos.orderId, orderId)).limit(1);
    return r;
  },

  // ─── Load List ─────────────────────────────────────────────────────────────
  async getLoadListByDate(date: string, includeDrafts: boolean): Promise<{
    summary: { date: string; ordersCount: number; customersCount: number; rowsCount: number; shortagesCount: number };
    rows: Array<{ productId: number; productName: string; unit: string; totalQty: number; stockQty: number; diffQty: number; customersCount: number; customerNames: string[]; allProductStock: Array<{ unit: string; qty: number }> }>;
    pending: Array<{ orderId: number; orderFolio: string; customerName: string; rawText: string; qty: number | null; unit: string | null }>;
  }> {
    const statusFilter = includeDrafts
      ? drizzleSql`${orders.status} IN ('approved','draft')`
      : eq(orders.status, "approved");

    const dayOrders = await db
      .select({ id: orders.id, folio: orders.folio, customerId: orders.customerId, status: orders.status })
      .from(orders)
      .where(and(statusFilter, drizzleSql`${orders.orderDate}::date = ${date}::date`));

    if (dayOrders.length === 0) {
      return { summary: { date, ordersCount: 0, customersCount: 0, rowsCount: 0, shortagesCount: 0 }, rows: [], pending: [] };
    }

    const customerIds = Array.from(new Set(dayOrders.map((o) => o.customerId)));
    const allCustomers = await db.select({ id: customers.id, name: customers.name }).from(customers)
      .where(drizzleSql`${customers.id} = ANY(ARRAY[${drizzleSql.join(customerIds.map(id => drizzleSql`${id}`), drizzleSql`, `)}]::int[])`);
    const customerMap = new Map(allCustomers.map((c) => [c.id, c.name]));

    const orderIds = dayOrders.map((o) => o.id);
    const orderCustomerMap = new Map(dayOrders.map((o) => [o.id, o.customerId]));
    const orderFolioMap = new Map(dayOrders.map((o) => [o.id, o.folio]));

    const allItems = await db.select().from(orderItems)
      .where(drizzleSql`${orderItems.orderId} = ANY(ARRAY[${drizzleSql.join(orderIds.map(id => drizzleSql`${id}`), drizzleSql`, `)}]::int[])`);

    // Pending: items with no productId
    const pending: Array<{ orderId: number; orderFolio: string; customerName: string; rawText: string; qty: number | null; unit: string | null }> = [];
    const resolvedItems = allItems.filter((item) => {
      // Bolsa FV items don't require stock picking — exclude from load list
      if ((item as any).bolsaType && ['bolsa', 'bolsa_propia'].includes((item as any).bolsaType)) return false;
      if (!item.productId) {
        const cid = orderCustomerMap.get(item.orderId);
        pending.push({
          orderId: item.orderId,
          orderFolio: orderFolioMap.get(item.orderId) ?? "",
          customerName: cid ? (customerMap.get(cid) ?? "?") : "?",
          rawText: item.rawProductName ?? "?",
          qty: item.quantity ? parseFloat(item.quantity as string) : null,
          unit: item.unit ?? null,
        });
        return false;
      }
      return true;
    });

    // Load product names and categories
    const productIds = Array.from(new Set(resolvedItems.map((i) => i.productId as number)));
    const allProducts = productIds.length > 0
      ? await db.select({ id: products.id, name: products.name, category: products.category }).from(products)
          .where(drizzleSql`${products.id} = ANY(ARRAY[${drizzleSql.join(productIds.map(id => drizzleSql`${id}`), drizzleSql`, `)}]::int[])`)
      : [];
    const productNameMap = new Map(allProducts.map((p) => [p.id, p.name]));
    const productCategoryMap = new Map(allProducts.map((p) => [p.id, p.category ?? ""]));

    // Load stock from product_units (incluir weightPerUnit para conversión de envases)
    const allPU = productIds.length > 0
      ? await db.select({
            productId: productUnits.productId,
            unit: productUnits.unit,
            stockQty: productUnits.stockQty,
            weightPerUnit: productUnits.weightPerUnit,
          })
          .from(productUnits)
          .where(drizzleSql`${productUnits.productId} = ANY(ARRAY[${drizzleSql.join(productIds.map(id => drizzleSql`${id}`), drizzleSql`, `)}]::int[])`)
      : [];

    // stockMap: unidad exacta (para base units)
    const stockMap = new Map<string, number>();
    // baseStockMap: stock en unidad base por producto (KG/UNIDAD/MAPLE/ATADO)
    const baseStockMap = new Map<number, number>();
    // wpuMap: key "pid-UNIT" (desde purchase_items) o "pid" (desde product_units, fallback)
    const wpuMap = new Map<string, number>();

    for (const pu of allPU) {
      const canonUnit = dbEnumToCanonical(pu.unit as string);
      const stockVal = parseFloat(pu.stockQty as string ?? "0");
      stockMap.set(`${pu.productId}-${canonUnit}`, stockVal);
      if (!["CAJON", "BOLSA", "BANDEJA"].includes(canonUnit)) {
        // Quedarse con la fila base de MÁS stock (evita que una fila vieja en 0 de otra
        // unidad base pise la real). Coherente con la selección de approveOrder.
        if (stockVal > (baseStockMap.get(pu.productId) ?? -Infinity)) baseStockMap.set(pu.productId, stockVal);
        const wpu = parseFloat(pu.weightPerUnit as string ?? "0");
        if (Number.isFinite(wpu) && wpu > 0) wpuMap.set(`${pu.productId}`, wpu);
      }
    }

    // Para productos pedidos en envase, buscar wpu exacto por tipo en purchase_items
    const packagePids = [...new Set(
      resolvedItems
        .filter((i) => ["CAJON", "BOLSA", "BANDEJA"].includes(dbEnumToCanonical(i.unit as string)))
        .map((i) => i.productId as number),
    )];
    if (packagePids.length > 0) {
      // OJO Postgres: 'NaN'::numeric > 0 es TRUE, así que el filtro > 0 no excluye NaN.
      // Hay datos con weight_per_package = 'NaN' (ej. BROTE DE SOJA) → excluir explícitamente.
      const wpuRows = await db.execute(drizzleSql.raw(`
        SELECT DISTINCT ON (product_id, purchase_unit::text)
          product_id, purchase_unit::text AS pu, weight_per_package::numeric AS wpu
        FROM purchase_items
        WHERE product_id = ANY(ARRAY[${packagePids.join(",")}]::int[])
          AND purchase_unit IS NOT NULL
          AND weight_per_package IS NOT NULL
          AND weight_per_package::text <> 'NaN'
          AND weight_per_package::numeric > 0
        ORDER BY product_id, purchase_unit::text, id DESC
      `));
      for (const row of wpuRows.rows as any[]) {
        const wpu = parseFloat(row.wpu);
        // Guard defensivo: nunca dejar entrar NaN/inválido/≤0 al wpuMap
        if (Number.isFinite(wpu) && wpu > 0) wpuMap.set(`${row.product_id}-${row.pu}`, wpu);
      }
    }

    // Retorna stock en la misma unidad que el pedido (convirtiendo envases vía wpu)
    const stockForUnit = (pid: number, canonUnit: string): number => {
      if (["CAJON", "BOLSA", "BANDEJA"].includes(canonUnit)) {
        const base = baseStockMap.get(pid) ?? 0;
        const wpu = wpuMap.get(`${pid}-${canonUnit}`) ?? wpuMap.get(`${pid}`) ?? 0;
        // Guard: un wpu NaN/inválido nunca debe propagar NaN al stock convertido
        return Number.isFinite(wpu) && wpu > 0 ? base / wpu : 0;
      }
      return stockMap.get(`${pid}-${canonUnit}`) ?? 0;
    };

    // Stock de todas las unidades por producto (para detectar "duda" en el frontend)
    const productAllStock = new Map<number, Array<{ unit: string; qty: number }>>();
    for (const pu of allPU) {
      const qty = parseFloat(pu.stockQty as string ?? "0");
      if (qty > 0) {
        const canonUnit = dbEnumToCanonical(pu.unit as string);
        if (!productAllStock.has(pu.productId)) productAllStock.set(pu.productId, []);
        productAllStock.get(pu.productId)!.push({ unit: canonUnit, qty });
      }
    }

    // ── Consolidación por PRODUCTO (fix doble conteo entre unidades) ───────────
    // Toda la demanda del producto se lleva a unidad BASE (kg), se resta el stock UNA
    // sola vez, y el faltante se expresa en la unidad de compra (envase si se pidió en
    // envase; si no, la unidad base). El desglose por unidad queda informativo
    // (demandByUnit). ANTES cada unidad se comparaba contra el stock ENTERO → el mismo
    // stock se contaba N veces y escondía faltantes. Ver AUDITORIA-LISTA-CARGA.md.
    const PACKAGE_UNITS = ["CAJON", "BOLSA", "BANDEJA"];
    // wpu = unidades base por 1 unidad de pedido. Base → 1. Envase → wpu del tipo (guarda
    // contra NaN/≤0: si no hay wpu confiable devuelve 0 = "no convertible").
    const wpuForUnit = (pid: number, canonUnit: string): number => {
      if (!PACKAGE_UNITS.includes(canonUnit)) return 1;
      const wpu = wpuMap.get(`${pid}-${canonUnit}`) ?? wpuMap.get(`${pid}`) ?? 0;
      return Number.isFinite(wpu) && wpu > 0 ? wpu : 0;
    };

    type Row = { productId: number; productName: string; category: string; unit: string; totalQty: number; stockQty: number; diffQty: number; customerSet: Set<number>; customerNames: string[]; allProductStock: Array<{ unit: string; qty: number }>; demandByUnit: Array<{ unit: string; qty: number }> };

    // Agrupar líneas por PRODUCTO
    const byProduct = new Map<number, typeof resolvedItems>();
    for (const item of resolvedItems) {
      const pid = item.productId as number;
      if (!byProduct.has(pid)) byProduct.set(pid, []);
      byProduct.get(pid)!.push(item);
    }

    const rowMap = new Map<number, Row>();
    for (const [pid, lines] of byProduct) {
      const demandByUnitMap = new Map<string, number>();   // unidad de pedido → qty (informativo)
      const customerSet = new Set<number>();
      const packageBaseDemand = new Map<string, number>(); // envase canónico → demanda en base
      const baseDemand = new Map<string, number>();        // unidad base canónica → qty
      let totalDemandBase = 0;
      for (const item of lines) {
        const qty = item.quantity ? parseFloat(item.quantity as string) : 0;
        const canon = dbEnumToCanonical(item.unit as string);
        demandByUnitMap.set(item.unit, (demandByUnitMap.get(item.unit) ?? 0) + qty);
        const cid = orderCustomerMap.get(item.orderId);
        if (cid !== undefined) customerSet.add(cid);
        if (PACKAGE_UNITS.includes(canon)) {
          const wpu = wpuForUnit(pid, canon);
          // guard: si no hay wpu confiable, sumar crudo (no rompe; no infla con NaN)
          const baseQty = wpu > 0 ? qty * wpu : qty;
          totalDemandBase += baseQty;
          packageBaseDemand.set(canon, (packageBaseDemand.get(canon) ?? 0) + baseQty);
        } else {
          totalDemandBase += qty;
          baseDemand.set(canon, (baseDemand.get(canon) ?? 0) + qty);
        }
      }
      // Unidad de compra: el envase de mayor demanda si se pidió en envase; si no, la base más pedida.
      let buyUnit: string;
      if (packageBaseDemand.size > 0) buyUnit = [...packageBaseDemand.entries()].sort((a, b) => b[1] - a[1])[0][0];
      else if (baseDemand.size > 0) buyUnit = [...baseDemand.entries()].sort((a, b) => b[1] - a[1])[0][0];
      else buyUnit = dbEnumToCanonical(lines[0].unit as string);
      const wpuBuy = wpuForUnit(pid, buyUnit) || 1; // base → 1; envase → wpu (>0); guard → 1
      const stockBase = baseStockMap.get(pid) ?? 0;
      const totalQty = totalDemandBase / wpuBuy;  // demanda total en unidad de compra
      const stockQty = stockBase / wpuBuy;        // stock en unidad de compra (restado UNA sola vez)
      rowMap.set(pid, {
        productId: pid,
        productName: productNameMap.get(pid) ?? "?",
        category: productCategoryMap.get(pid) ?? "",
        unit: buyUnit,
        totalQty, stockQty, diffQty: stockQty - totalQty,
        customerSet, customerNames: [],
        allProductStock: productAllStock.get(pid) ?? [],
        demandByUnit: [...demandByUnitMap.entries()].map(([unit, qty]) => ({ unit, qty })),
      });
    }

    const CATEGORY_ORDER: Record<string, number> = {
      "Fruta": 0, "Verdura": 1, "Hortaliza Liviana": 2,
      "Hortaliza Pesada": 3, "Hongos/Hierbas": 4, "Huevos": 5,
    };

    const rows = Array.from(rowMap.values()).map((r) => ({
      productId: r.productId,
      productName: r.productName,
      category: r.category,
      unit: r.unit,
      totalQty: r.totalQty,
      stockQty: r.stockQty,
      diffQty: r.diffQty,
      customersCount: r.customerSet.size,
      customerNames: Array.from(r.customerSet).map((id) => customerMap.get(id) ?? "?"),
      allProductStock: r.allProductStock,
      demandByUnit: r.demandByUnit,
    }));

    rows.sort((a, b) => {
      const catA = CATEGORY_ORDER[a.category] ?? 99;
      const catB = CATEGORY_ORDER[b.category] ?? 99;
      if (catA !== catB) return catA - catB;
      return a.productName.localeCompare(b.productName);
    });

    const shortagesCount = rows.filter((r) => r.diffQty < 0).length;
    const uniqueCustomers = new Set(dayOrders.map((o) => o.customerId));

    return {
      summary: { date, ordersCount: dayOrders.length, customersCount: uniqueCustomers.size, rowsCount: rows.length, shortagesCount },
      rows,
      pending,
    };
  },

  // ─── Product Units ──────────────────────────────────────────────────────────

  async getProductUnits(productId: number): Promise<ProductUnit[]> {
    return db.select().from(productUnits)
      .where(and(eq(productUnits.productId, productId), eq(productUnits.isActive, true)));
  },

  async getAllProductUnitsStock(filters?: { category?: string; search?: string; onlyInStock?: boolean }): Promise<(ProductUnit & { product: Product; packageUnit?: string | null })[]> {
    const onlyInStock = filters?.onlyInStock !== false; // default true
    const puConditions: any[] = [eq(productUnits.isActive, true), eq(products.active, true)];
    if (onlyInStock) puConditions.push(drizzleSql`${productUnits.stockQty} > 0`);

    // Single JOIN query instead of N+1 parallel queries
    const rows = await db.select({ pu: productUnits, product: products })
      .from(productUnits)
      .innerJoin(products, eq(productUnits.productId, products.id))
      .where(and(...puConditions));

    const PACKAGE_UNITS = new Set(['CAJON', 'BOLSA', 'BANDEJA']);
    const result = rows
      .filter((r) => {
        if (PACKAGE_UNITS.has(r.pu.unit)) return false;
        if (filters?.category && r.product.category !== filters.category) return false;
        if (filters?.search && !r.product.name.toUpperCase().includes(filters.search.toUpperCase())) return false;
        return true;
      })
      .map((r) => ({ ...r.pu, product: r.product }));

    // Envase (CAJON/BOLSA/BANDEJA) del purchase_item más reciente por producto — para mostrar el
    // equivalente en cajón/bolsa junto a la unidad base (ej. en la hoja de control de stock).
    const prodIds = Array.from(new Set(result.map((r) => r.productId)));
    const pkgMap = new Map<number, string>();
    if (prodIds.length > 0) {
      const pkgRows = (await db.execute(drizzleSql.raw(`
        SELECT DISTINCT ON (pi.product_id) pi.product_id AS "productId", pi.purchase_unit AS "packageUnit"
        FROM purchase_items pi
        JOIN purchases p ON p.id = pi.purchase_id
        WHERE pi.product_id = ANY(ARRAY[${prodIds.join(",")}]::int[])
          AND pi.purchase_unit IN ('CAJON','BOLSA','BANDEJA')
        ORDER BY pi.product_id, p.purchase_date DESC, pi.id DESC
      `))).rows as any[];
      for (const r of pkgRows) pkgMap.set(Number(r.productId), String(r.packageUnit));
    }

    return result
      .map((r) => ({ ...r, packageUnit: pkgMap.get(r.productId) ?? null }))
      .sort((a, b) => a.product.name.localeCompare(b.product.name));
  },

  async upsertProductUnit(productId: number, unit: string): Promise<ProductUnit> {
    const PACKAGE_UNITS = new Set(['CAJON', 'BOLSA', 'BANDEJA']);
    const isBase = !PACKAGE_UNITS.has(unit);
    const [existing] = await db.select().from(productUnits)
      .where(and(eq(productUnits.productId, productId), eq(productUnits.unit, unit)))
      .limit(1);
    if (existing) {
      const needsBaseUnit = isBase && !existing.baseUnit;
      if (!existing.isActive || needsBaseUnit) {
        const [updated] = await db.update(productUnits)
          .set({ isActive: true, ...(needsBaseUnit ? { baseUnit: unit } : {}) })
          .where(eq(productUnits.id, existing.id)).returning();
        return updated;
      }
      return existing;
    }
    const [created] = await db.insert(productUnits).values({
      productId, unit, avgCost: "0", stockQty: "0",
      ...(isBase ? { baseUnit: unit } : {}),
    }).returning();
    return created;
  },

  async deactivateProductUnit(id: number): Promise<void> {
    await db.update(productUnits).set({ isActive: false }).where(eq(productUnits.id, id));
  },

  async adjustProductUnitStock(id: number, adjustment: number, notes?: string, avgCost?: number, weightPerUnit?: number): Promise<ProductUnit> {
    const [pu] = await db.select().from(productUnits).where(eq(productUnits.id, id)).limit(1);
    if (!pu) throw new Error("ProductUnit not found");

    let updated = pu;

    // Actualizar weightPerUnit si se especificó (independiente del adjustment)
    if (weightPerUnit !== undefined && weightPerUnit >= 0) {
      await db.update(productUnits)
        .set({ weightPerUnit: weightPerUnit.toFixed(4) })
        .where(eq(productUnits.id, id));
    }

    if (adjustment !== 0) {
      const newStock = parseFloat(pu.stockQty as string) + adjustment;
      const updateFields: Record<string, any> = { stockQty: newStock.toFixed(4) };
      if (avgCost !== undefined) updateFields.avgCost = avgCost.toFixed(4);
      [updated] = await db.update(productUnits).set(updateFields).where(eq(productUnits.id, id)).returning();
      // Sync products.currentStock
      const allPu = await db.select().from(productUnits).where(eq(productUnits.productId, pu.productId));
      const totalStock = allPu.reduce((s, p) => s + parseFloat(p.stockQty as string), 0);
      await db.update(products).set({ currentStock: totalStock.toFixed(4) }).where(eq(products.id, pu.productId));
      // Record in stock_movements
      await db.insert(stockMovements).values({
        productId: pu.productId,
        movementType: adjustment >= 0 ? "in" : "out",
        quantity: Math.abs(adjustment).toFixed(4),
        unitCost: (avgCost !== undefined ? avgCost : parseFloat(pu.avgCost as string)).toFixed(4),
        referenceType: "adjustment",
        referenceId: pu.id,
        notes: notes ?? null,
      });
    } else if (avgCost !== undefined) {
      // Cost-only update: no movement recorded
      [updated] = await db.update(productUnits)
        .set({ avgCost: avgCost.toFixed(4) })
        .where(eq(productUnits.id, id))
        .returning();
    }

    // Sync products.averageCost if cost was updated
    if (avgCost !== undefined) {
      const allPu = await db.select().from(productUnits).where(eq(productUnits.productId, pu.productId));
      const totalStockForAvg = allPu.reduce((s, p) => s + parseFloat(p.stockQty as string), 0);
      const weightedCost = totalStockForAvg > 0
        ? allPu.reduce((s, p) => s + parseFloat(p.stockQty as string) * parseFloat(p.avgCost as string), 0) / totalStockForAvg
        : avgCost;
      await db.update(products).set({ averageCost: weightedCost.toFixed(4) }).where(eq(products.id, pu.productId));
    }

    return updated;
  },

  // Revierte (total o parcial) un ajuste de Merma/Rinde, limitado a hoy/ayer.
  // Atómico. No toca fórmulas: reduce/marca el movimiento original (los totales se recalculan en vivo)
  // y corrige el stock guardado (product_units + products). Registra un movimiento de auditoría neutro.
  async revertStockAdjustment(movementId: number, qtyToRevert: number, userId?: number): Promise<{ ok: boolean }> {
    return db.transaction(async (tx) => {
      const [mv] = await tx.select().from(stockMovements)
        .where(and(eq(stockMovements.id, movementId), eq(stockMovements.referenceType, "adjustment")))
        .limit(1);
      if (!mv) throw new Error("Ajuste no encontrado");
      const note = mv.notes ?? "";
      if (note !== "Merma" && note !== "Rinde") throw new Error("Solo se pueden revertir ajustes de Merma o Rinde");

      // Límite hoy/ayer (fecha del servidor)
      const g = await tx.execute(drizzleSql`SELECT (created_at::date >= CURRENT_DATE - 1) AS ok FROM stock_movements WHERE id = ${movementId}`);
      if (!(g.rows[0] as any)?.ok) throw new Error("Solo se pueden revertir ajustes de hoy o ayer");

      const origQty = parseFloat(mv.quantity as string);
      if (!(qtyToRevert > 0)) throw new Error("La cantidad a revertir debe ser mayor a 0");
      if (qtyToRevert > origQty + 1e-6) throw new Error(`No se puede revertir más que la cantidad original (${origQty.toFixed(2)})`);
      const qty = Math.min(qtyToRevert, origQty);

      const puId = mv.referenceId as number;
      const [pu] = await tx.select().from(productUnits).where(eq(productUnits.id, puId)).limit(1);
      if (!pu) throw new Error("Unidad de stock del ajuste no encontrada");
      const currentStock = parseFloat(pu.stockQty as string);
      const isMerma = note === "Merma"; // movimiento 'out' (bajó stock)

      // Revertir un Rinde saca stock → validar que alcance. Revertir una Merma siempre es seguro.
      if (!isMerma && currentStock < qty - 1e-6) {
        throw new Error("No se puede revertir: la mercadería del rinde ya se usó/vendió (stock insuficiente)");
      }

      // 1) Corregir el stock real
      const newStock = isMerma ? currentStock + qty : currentStock - qty;
      await tx.update(productUnits)
        .set({ stockQty: Math.max(0, newStock).toFixed(4), isActive: true })
        .where(eq(productUnits.id, puId));
      const allPu = await tx.select().from(productUnits).where(eq(productUnits.productId, mv.productId));
      const totalStock = allPu.reduce((s, p) => s + parseFloat(p.stockQty as string), 0);
      await tx.update(products).set({ currentStock: totalStock.toFixed(4) }).where(eq(products.id, mv.productId));

      // 2) Reducir / marcar el ajuste original (sin tocar fórmulas — los totales son en vivo)
      const remaining = origQty - qty;
      if (remaining <= 1e-6) {
        // Total: notes sin %Merma%/%Rinde% → sale de TODOS los totales. El tipo se infiere de movement_type.
        await tx.update(stockMovements).set({ notes: "REVERTIDO" }).where(eq(stockMovements.id, movementId));
      } else {
        await tx.update(stockMovements).set({ quantity: remaining.toFixed(4) }).where(eq(stockMovements.id, movementId));
      }

      // 3) Auditoría: movimiento neutro (no matchea Merma/Rinde, no impacta ningún total)
      const [prod] = await tx.select({ name: products.name }).from(products).where(eq(products.id, mv.productId)).limit(1);
      await tx.insert(stockMovements).values({
        productId: mv.productId,
        movementType: isMerma ? "in" : "out",
        quantity: qty.toFixed(4),
        unitCost: mv.unitCost as string,
        referenceType: "adjustment",
        referenceId: puId,
        notes: `Reversión — ${prod?.name ?? ""} (${qty.toFixed(2)} de ${origQty.toFixed(2)})`,
        createdBy: userId ?? null,
      });

      return { ok: true };
    });
  },

  async resetAllStock(asMerma: boolean): Promise<{ affected: number }> {
    const allPu = await db.select().from(productUnits)
      .where(drizzleSql`${productUnits.stockQty}::numeric > 0 AND ${productUnits.isActive} = true`);
    if (allPu.length === 0) return { affected: 0 };

    for (const pu of allPu) {
      const currentQty = parseFloat(pu.stockQty as string);
      if (asMerma) {
        await db.insert(stockMovements).values({
          productId: pu.productId,
          movementType: "out",
          quantity: currentQty.toFixed(4),
          unitCost: pu.avgCost as string,
          referenceType: "adjustment",
          referenceId: pu.id,
          notes: "Merma",
        });
      }
      await db.update(productUnits).set({ stockQty: "0" }).where(eq(productUnits.id, pu.id));
      await db.update(products).set({ currentStock: "0" }).where(eq(products.id, pu.productId));
    }
    return { affected: allPu.length };
  },

  // [ELIMINADO 2026-06] recalcAllStockCosts (botón "Recalcular Costos"): corría un WMA
  // sobre stock_movements, un ledger inconsistente (mezcla kg base de compras con bultos
  // de ventas) → divergía hasta ±29% del FIFO oficial y podía corromper el costo de casi
  // todo el catálogo de un click. El modelo de costo único del sistema es FIFO
  // (_recomputeCostFromStock), que NO usa el ledger. Ver AUDITORIA-COSTOS.md.

  // ─── Stock check pre-aprobación ──────────────────────────────────────────────
  // Retorna ítems del pedido con stock insuficiente y los datos necesarios para
  // que el frontend muestre el dialog de decisión.
  async checkOrderStock(orderId: number): Promise<{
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
  }[]> {
    const order = await this.getOrder(orderId);
    if (!order) throw new Error("Order not found");

    const issues: Awaited<ReturnType<typeof this.checkOrderStock>> = [];

    for (const item of order.items) {
      if (!item.productId) continue;
      if (['bolsa', 'bolsa_propia'].includes((item as any).bolsaType)) continue;

      const qty = parseFloat(item.quantity as string);
      const oiCanonical = dbEnumToCanonical(item.unit as string);

      // Buscar fila base (modelo nuevo) — prioridad: (1) tiene stock, (2) exact match, (3) más stock.
      // Evita que MAPLE(stock=0) gane sobre UNIDAD(stock=36) cuando el pedido es MAPLE.
      const [baseUnitPu] = await db.select().from(productUnits)
        .where(and(
          eq(productUnits.productId, item.productId),
          drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
          drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
        ))
        .orderBy(
          drizzleSql`CASE WHEN ${productUnits.stockQty}::numeric > 0 THEN 0 ELSE 1 END`,
          drizzleSql`CASE WHEN ${productUnits.unit} = ${oiCanonical} THEN 0 ELSE 1 END`,
          drizzleSql`${productUnits.stockQty}::numeric DESC`,
        )
        .limit(1);

      let deductQtyBase = qty;
      let wpu = 0;
      let stockQtyBase = 0;

      if (baseUnitPu) {
        stockQtyBase = parseFloat(baseUnitPu.stockQty as string);
        if (oiCanonical !== baseUnitPu.unit && ['CAJON', 'BOLSA', 'BANDEJA'].includes(oiCanonical)) {
          const [recentPi] = await db.select({ weightPerPackage: purchaseItems.weightPerPackage })
            .from(purchaseItems)
            .where(and(eq(purchaseItems.productId, item.productId as number), eq(purchaseItems.purchaseUnit, oiCanonical as any)))
            .orderBy(desc(purchaseItems.id))
            .limit(1);
          wpu = recentPi?.weightPerPackage
            ? parseFloat(recentPi.weightPerPackage as string)
            : parseFloat(baseUnitPu.weightPerUnit as string ?? "0");
          if (wpu === 0) {
            const [anyPi] = await db.select({ weightPerPackage: purchaseItems.weightPerPackage })
              .from(purchaseItems)
              .where(and(
                eq(purchaseItems.productId, item.productId as number),
                drizzleSql`${purchaseItems.weightPerPackage}::numeric > 0`,
              ))
              .orderBy(desc(purchaseItems.id))
              .limit(1);
            wpu = parseFloat(anyPi?.weightPerPackage as string ?? "0");
          }
          // Huevos: 1 CAJON = 12 MAPLES siempre (constante universal)
          if (wpu === 0 && baseUnitPu.unit === "MAPLE") wpu = 12;
          deductQtyBase = qty * (wpu > 0 ? wpu : 1);
        }
      } else {
        // Modelo antiguo
        const [oldPu] = await db.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, oiCanonical)))
          .limit(1);
        stockQtyBase = oldPu ? parseFloat(oldPu.stockQty as string) : 0;
      }

      if (stockQtyBase >= deductQtyBase) continue; // stock suficiente

      const knownCostStr = await this._getCostForUnit(item.productId, oiCanonical, db, true);
      const knownCostBase = parseFloat(knownCostStr);
      const availableQtyDisplay = wpu > 0 ? stockQtyBase / wpu : stockQtyBase;

      issues.push({
        itemId: item.id,
        productId: item.productId,
        productName: (item as any).product?.name ?? "Producto",
        orderedQty: qty,
        orderedUnit: oiCanonical,
        orderedQtyBase: deductQtyBase,
        availableQtyBase: stockQtyBase,
        availableQtyDisplay,
        wpu,
        status: stockQtyBase <= 0 ? "zero" : "insufficient",
        knownCostBase,
      });
    }

    return issues;
  },

  async getProductPurchaseHistory(productId: number, limit = 10) {
    const rows = await db
      .select({
        purchaseDate: purchases.purchaseDate,
        supplierName: purchases.supplierName,
        purchaseQty: purchaseItems.purchaseQty,
        purchaseUnit: purchaseItems.purchaseUnit,
        weightPerPackage: purchaseItems.weightPerPackage,
        quantity: purchaseItems.quantity,
        costPerUnit: purchaseItems.costPerUnit,
        costPerPurchaseUnit: purchaseItems.costPerPurchaseUnit,
      })
      .from(purchaseItems)
      .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
      .where(eq(purchaseItems.productId, productId))
      .orderBy(desc(purchases.purchaseDate), desc(purchases.id))
      .limit(limit);
    return rows;
  },

  // ─── GALPÓN (solo lectura, SIN costos) ───────────────────────────────────────
  // REGLA DE ORO: estos SELECT NUNCA incluyen avg_cost, cost_per_unit, ni ninguna
  // columna de costo/precio. Los costos no salen del servidor para el rol galpón.
  async getGalponStock(): Promise<{ productId: number; productName: string; category: string | null; unit: string; stockQty: string; weightPerUnit: string | null }[]> {
    const PACKAGE_UNITS = new Set(['CAJON', 'BOLSA', 'BANDEJA']);
    const rows = await db.select({
      productId: productUnits.productId,
      productName: products.name,
      category: products.category,
      unit: productUnits.unit,
      stockQty: productUnits.stockQty,
      weightPerUnit: productUnits.weightPerUnit,
    })
      .from(productUnits)
      .innerJoin(products, eq(productUnits.productId, products.id))
      .where(and(
        eq(productUnits.isActive, true),
        eq(products.active, true),
        drizzleSql`${productUnits.stockQty} > 0`,
      ));
    return rows
      .filter((r) => !PACKAGE_UNITS.has(r.unit))
      .sort((a, b) => a.productName.localeCompare(b.productName));
  },

  // Últimas compras de un producto SIN precios (para la vista galpón)
  async getGalponProductPurchaseHistory(productId: number, limit = 10): Promise<{ itemId: number; purchaseDate: Date; supplierName: string; purchaseQty: string | null; purchaseUnit: string | null; weightPerPackage: string | null; quantity: string }[]> {
    return db.select({
      itemId: purchaseItems.id,
      purchaseDate: purchases.purchaseDate,
      supplierName: purchases.supplierName,
      purchaseQty: purchaseItems.purchaseQty,
      purchaseUnit: purchaseItems.purchaseUnit,
      weightPerPackage: purchaseItems.weightPerPackage,
      quantity: purchaseItems.quantity,
    })
      .from(purchaseItems)
      .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
      .where(eq(purchaseItems.productId, productId))
      .orderBy(desc(purchases.purchaseDate), desc(purchases.id))
      .limit(limit);
  },

  // Último weight_per_package usado para un producto + proveedor (sugerencia de compra).
  // Devuelve null si no hay compras previas de esa combinación.
  // ─── 25/11: compras desde la foto de la boleta ──────────────────────────────
  /** Qué le compramos a este proveedor (últimos `days` días): producto + envase, veces, último costo por envase, peso y vacío. */
  async getSupplierPurchaseHistory(supplierId: number, days = 120): Promise<{ productId: number; name: string; purchaseUnit: string; times: number; lastDate: string; lastCost: number | null; lastWeight: number | null; lastEmpty: number | null }[]> {
    const rows = await db.execute(drizzleSql`
      SELECT pi.product_id AS "productId", p.name, COALESCE(pi.purchase_unit, pi.unit)::text AS "purchaseUnit", count(*)::int AS times,
             to_char(max(pu.purchase_date), 'YYYY-MM-DD') AS "lastDate",
             (array_agg(COALESCE(pi.cost_per_purchase_unit, pi.cost_per_unit)::float ORDER BY pu.purchase_date DESC, pi.id DESC))[1] AS "lastCost",
             (array_agg(pi.weight_per_package::float ORDER BY pu.purchase_date DESC, pi.id DESC) FILTER (WHERE pi.weight_per_package IS NOT NULL))[1] AS "lastWeight",
             (array_agg(pi.empty_cost::float ORDER BY pu.purchase_date DESC, pi.id DESC))[1] AS "lastEmpty"
      FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id JOIN products p ON p.id = pi.product_id
      WHERE pu.supplier_id = ${supplierId} AND pu.purchase_date >= now() - make_interval(days => ${days}::int)
      GROUP BY pi.product_id, p.name, COALESCE(pi.purchase_unit, pi.unit)
      ORDER BY count(*) DESC, max(pu.purchase_date) DESC`);
    return (rows.rows as any[]).map((r) => ({
      productId: Number(r.productId), name: String(r.name), purchaseUnit: String(r.purchaseUnit), times: Number(r.times), lastDate: String(r.lastDate),
      lastCost: r.lastCost == null ? null : Number(r.lastCost), lastWeight: r.lastWeight == null ? null : Number(r.lastWeight), lastEmpty: r.lastEmpty == null ? null : Number(r.lastEmpty),
    }));
  },
  /** Forma de pago más usada con el proveedor (últimos 120 días) y cuántas veces. */
  async getSupplierPaymentHabit(supplierId: number): Promise<{ method: string; times: number; total: number } | null> {
    const rows = await db.execute(drizzleSql`
      SELECT payment_method AS method, count(*)::int AS times, (SELECT count(*)::int FROM purchases WHERE supplier_id = ${supplierId} AND purchase_date >= now() - interval '120 days') AS total
      FROM purchases WHERE supplier_id = ${supplierId} AND purchase_date >= now() - interval '120 days'
      GROUP BY payment_method ORDER BY count(*) DESC, max(purchase_date) DESC LIMIT 1`);
    const r = (rows.rows as any[])[0];
    return r ? { method: String(r.method ?? "cuenta_corriente"), times: Number(r.times), total: Number(r.total) } : null;
  },
  /** Peso por envase conocido del producto (fila base de product_units) para cuando el proveedor nunca lo trajo. */
  async getKnownWeightsPerPackage(): Promise<Map<number, { weight: number; baseUnit: string }>> {
    const rows = await db.execute(drizzleSql`
      SELECT DISTINCT ON (product_id) product_id AS "productId", weight_per_unit::float AS w, unit
      FROM product_units WHERE base_unit IS NOT NULL AND unit NOT IN ('CAJON','BOLSA','BANDEJA') AND weight_per_unit::numeric > 0
      ORDER BY product_id, stock_qty DESC, id`);
    return new Map((rows.rows as any[]).map((r) => [Number(r.productId), { weight: Number(r.w), baseUnit: String(r.unit) }]));
  },
  async getSupplierMemory(supplierId: number): Promise<{ hint: string; productId: number; unit: string; weightPerPackage: number | null }[]> {
    const rows = await db.select().from(supplierProductMemory).where(eq(supplierProductMemory.supplierId, supplierId)).orderBy(desc(supplierProductMemory.updatedAt));
    return rows.map((r) => ({ hint: r.hint, productId: r.productId, unit: r.unit, weightPerPackage: r.weightPerPackage == null ? null : Number(r.weightPerPackage) }));
  },
  async upsertSupplierMemory(d: { supplierId: number; hint: string; productId: number; unit: string; weightPerPackage?: number | null; source?: string }): Promise<void> {
    const hint = d.hint.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!hint) return;
    await db.insert(supplierProductMemory)
      .values({ supplierId: d.supplierId, hint, productId: d.productId, unit: d.unit, weightPerPackage: d.weightPerPackage == null ? null : String(d.weightPerPackage), source: d.source ?? "compra" })
      .onConflictDoUpdate({ target: [supplierProductMemory.supplierId, supplierProductMemory.hint], set: { productId: d.productId, unit: d.unit, weightPerPackage: d.weightPerPackage == null ? null : String(d.weightPerPackage), source: d.source ?? "compra", updatedAt: new Date() } });
  },
  async getSupplierReceiptHints(): Promise<{ supplierId: number; hint: string }[]> {
    const rows = await db.select({ supplierId: supplierReceiptHints.supplierId, hint: supplierReceiptHints.hint }).from(supplierReceiptHints).orderBy(asc(supplierReceiptHints.id));
    return rows;
  },
  async addSupplierReceiptHint(supplierId: number, hint: string): Promise<void> {
    const h = hint.replace(/\s+/g, " ").trim().slice(0, 200);
    if (!h) return;
    await db.insert(supplierReceiptHints).values({ supplierId, hint: h }).onConflictDoNothing();
  },
  async createReceiptLog(d: { userId: number | null; supplierId: number | null; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; proposal: unknown }): Promise<number> {
    const [row] = await db.insert(purchaseReceiptLogs).values(d as any).returning({ id: purchaseReceiptLogs.id });
    return row.id;
  },
  async getReceiptLog(id: number): Promise<PurchaseReceiptLog | undefined> {
    const [row] = await db.select().from(purchaseReceiptLogs).where(eq(purchaseReceiptLogs.id, id)).limit(1);
    return row;
  },
  async finishReceiptLog(id: number, d: { purchaseId: number; supplierId: number | null; final: unknown }): Promise<void> {
    await db.update(purchaseReceiptLogs).set({ purchaseId: d.purchaseId, supplierId: d.supplierId, final: d.final as any }).where(eq(purchaseReceiptLogs.id, id));
  },

  async getLastWeightForProductSupplier(productId: number, supplierId: number): Promise<number | null> {
    const [row] = await db
      .select({ wpp: purchaseItems.weightPerPackage })
      .from(purchaseItems)
      .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
      .where(and(
        eq(purchaseItems.productId, productId),
        eq(purchases.supplierId, supplierId),
        drizzleSql`${purchaseItems.weightPerPackage} IS NOT NULL`,
        drizzleSql`${purchaseItems.weightPerPackage}::numeric > 0`,
      ))
      .orderBy(desc(purchases.purchaseDate), desc(purchaseItems.id))
      .limit(1);
    return row?.wpp != null ? parseFloat(row.wpp as string) : null;
  },

  // Corregir el peso por envase (weight_per_package) de UNA línea de compra.
  // Enfoque TARGETED y seguro (NO usa updatePurchase, que tiene el bug de piso-en-0 al
  // revertir y además cambia el id del item): aplica el DELTA exacto de stock, recalcula
  // el costo por kg de esa línea (precio del envase fijo) y recomputa el costo del producto
  // (FIFO). Mantiene el mismo id de la línea. SOLO toca el peso, nada de precios/cantidades.
  async galponSetPurchaseItemWeight(itemId: number, newWeight: number, userId?: number): Promise<{ ok: true; weightPerPackage: number }> {
    if (!(newWeight > 0)) throw new Error("Peso inválido");
    return db.transaction(async (tx) => {
      const [item] = await tx.select().from(purchaseItems).where(eq(purchaseItems.id, itemId)).for('update').limit(1);
      if (!item) throw new Error("Línea de compra no encontrada");
      if (!item.purchaseUnit || item.purchaseQty == null) throw new Error("Esta línea no es por envase (cajón/bolsa); no tiene peso por envase");

      // Lock del producto para serializar con compras/aprobaciones concurrentes
      await tx.select({ id: products.id }).from(products).where(eq(products.id, item.productId)).for('update').limit(1);

      const pq = parseFloat(item.purchaseQty as string);
      const oldQty = parseFloat(item.quantity as string);
      const oldCost = parseFloat(item.costPerUnit as string); // costo/u de la línea ANTES de corregir (para des-mezclar el WMA)
      // Precio del envase (cost_per_purchase_unit) NO cambia. Si faltara, se deriva.
      const cpp = item.costPerPurchaseUnit != null
        ? parseFloat(item.costPerPurchaseUnit as string)
        : parseFloat(item.costPerUnit as string) * parseFloat((item.weightPerPackage as string) ?? "0");
      const newQty = pq * newWeight;
      const newCost = cpp / newWeight;
      const deltaQty = newQty - oldQty;
      const canonicalUnit = dbEnumToCanonical(item.unit as any);

      // 1) La línea de compra (mismo id)
      await tx.update(purchaseItems).set({
        quantity: newQty.toFixed(4),
        costPerUnit: newCost.toFixed(4),
        weightPerPackage: newWeight.toFixed(4),
        costPerPurchaseUnit: cpp.toFixed(2),
        // subtotal = cpp × purchase_qty → no cambia
      }).where(eq(purchaseItems.id, itemId));

      // 2) Movimiento de stock de esa compra (log de auditoría; el costo lo da el FIFO, no el ledger)
      await tx.update(stockMovements).set({
        quantity: newQty.toFixed(4),
        unitCost: newCost.toFixed(4),
      }).where(and(
        eq(stockMovements.referenceType, "purchase"),
        eq(stockMovements.referenceId, item.purchaseId),
        eq(stockMovements.productId, item.productId),
      ));

      // 3) Stock actual: aplicar SOLO el delta y recalcular el costo con PROMEDIO PONDERADO
      //    MÓVIL (WMA). Política (AUDITORIA-COSTOS.md §17): des-mezcla la línea vieja y mezcla
      //    la corregida; si stock < oldQty (mercadería ya vendida) o el dato es inconsistente,
      //    deja el costo como está. Nunca rompe ni da negativo.
      const [pu] = await tx.select().from(productUnits)
        .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, canonicalUnit)))
        .for('update').limit(1);
      if (pu) {
        const stock = parseFloat(pu.stockQty as string);
        const avg = parseFloat(pu.avgCost as string);
        const ns = Math.max(0, stock + deltaQty);
        const EPS = 1e-6;
        let newAvg = avg;                                   // default: conservar (cubre el caso borde)
        const exLine = stock - oldQty;                      // stock SIN esta línea
        if (exLine > EPS) {
          const preCost = (stock * avg - oldQty * oldCost) / exLine; // costo del stock sin esta línea
          if (preCost >= 0) {
            const newStock = exLine + newQty;
            if (newStock > EPS) newAvg = (preCost * exLine + newQty * newCost) / newStock;
          }
        } else if (exLine > -EPS) {
          newAvg = newCost;                                 // todo el stock es esta línea → costo corregido
        } // else stock < oldQty (ya vendido) → conservar avg
        await tx.update(productUnits)
          .set({ stockQty: ns.toFixed(4), avgCost: newAvg.toFixed(4) })
          .where(eq(productUnits.id, pu.id));
      }

      // 4) Propagar el costo (WMA, seteado arriba) a products via _recalcProductSummary, y
      //    recomputar el peso por envase (independiente del costo). NO se pisa con FIFO.
      await this._recalcProductSummary(item.productId, tx);
      await this._recomputeWeightPerUnitFromStock(item.productId, tx);

      // 5) Movimiento de AUDITORÍA (solo RASTRO; NO mueve stock ni costo — eso ya lo hizo el
      //    targeted via product_units arriba). Es un registro para el historial de ajustes.
      //    Como el stock/costo salen de product_units (no de sumar movimientos), insertar este
      //    log NO genera doble descuento ni recalcula nada.
      const [prodRow] = await tx.select({ name: products.name }).from(products).where(eq(products.id, item.productId)).limit(1);
      const oldWeight = parseFloat(item.weightPerPackage as string ?? "0");
      await tx.insert(stockMovements).values({
        productId: item.productId,
        movementType: deltaQty < 0 ? "out" : "in",
        quantity: Math.abs(deltaQty).toFixed(4),
        unitCost: newCost.toFixed(4),
        referenceType: "adjustment",
        referenceId: itemId, // purchase_item id → permite "deshacer" (volver al peso anterior)
        notes: `Ajuste peso galpón: ${prodRow?.name ?? ""} ${item.purchaseUnit} ${oldWeight}→${newWeight}kg (Δ ${deltaQty >= 0 ? "+" : ""}${deltaQty.toFixed(2)} kg)`,
        createdBy: userId ?? null,
      });

      return { ok: true, weightPerPackage: newWeight };
    });
  },

  // ─── GALPÓN: Pedidos (SIN dinero) ────────────────────────────────────────────
  // REGLA DE ORO: estos SELECT NUNCA incluyen price_per_unit, cost_per_unit, margin,
  // subtotal ni total. Solo cliente, producto, cantidad, unidad, estado y el flag galpón.
  async getGalponOrders(date?: string): Promise<any[]> {
    const dateCond = date ? drizzleSql`WHERE o.order_date::date = ${date}::date` : drizzleSql``;
    const rows: any = await db.execute(drizzleSql`
      SELECT o.id, o.folio, o.remito_num AS "remitoNum", o.order_date AS "orderDate", o.status,
             o.galpon_confirmed AS "galponConfirmed",
             c.name AS "customerName",
             u.name AS "createdByName",
             (SELECT COUNT(*)::int FROM order_items oi WHERE oi.order_id = o.id) AS "itemCount"
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      LEFT JOIN users u ON u.id = o.created_by
      ${dateCond}
      ORDER BY o.created_at DESC
    `);
    return rows.rows ?? rows;
  },

  async getGalponOrder(id: number): Promise<any | undefined> {
    const ordRes: any = await db.execute(drizzleSql`
      SELECT o.id, o.folio, o.remito_num AS "remitoNum", o.order_date AS "orderDate", o.status, o.notes,
             o.galpon_notes AS "galponNotes", o.source,
             o.galpon_confirmed AS "galponConfirmed",
             c.name AS "customerName", c.address, c.city, c.phone,
             c.bolsa_fv AS "bolsaFv",
             r.issued_at AS "remitoIssuedAt",
             u.name AS "createdByName"
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      LEFT JOIN users u ON u.id = o.created_by
      LEFT JOIN remitos r ON r.order_id = o.id
      WHERE o.id = ${id}
    `);
    const order = (ordRes.rows ?? ordRes)[0];
    if (!order) return undefined;
    const itemsRes: any = await db.execute(drizzleSql`
      SELECT oi.id, oi.product_id AS "productId", oi.quantity, oi.unit,
             COALESCE(p.name, oi.raw_product_name) AS "productName",
             oi.alias_nombre AS "aliasNombre",
             oi.bolsa_type AS "bolsaType",
             oi.raw_product_name AS "rawProductName", oi.duda_bot AS "dudaBot"
      FROM order_items oi
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE oi.order_id = ${id}
      ORDER BY oi.id
    `);
    return { ...order, items: itemsRes.rows ?? itemsRes };
  },

  // Lista de productos para el selector del galpón (SIN costo)
  async getGalponProducts(): Promise<{ id: number; name: string; unit: string; category: string | null }[]> {
    const rows = await db.select({ id: products.id, name: products.name, unit: products.unit, category: products.category })
      .from(products).where(eq(products.active, true)).orderBy(asc(products.name));
    return rows as any;
  },

  async confirmGalponOrder(id: number, userId: number): Promise<{ id: number; galponConfirmed: boolean }> {
    const res: any = await db.execute(drizzleSql`
      UPDATE orders SET galpon_confirmed = true, galpon_confirmed_at = NOW(), galpon_confirmed_by = ${userId}
      WHERE id = ${id}
      RETURNING id, galpon_confirmed AS "galponConfirmed"
    `);
    return (res.rows ?? res)[0];
  },

  // ─── A-13: pedido original (antes del galpón), faltantes, notas del galpón ───
  /** Guarda las líneas actuales como "original" si todavía no hay resguardo. Se llama antes de la primera edición del galpón. */
  async ensureOrderSnapshot(orderId: number, reason = "antes_galpon"): Promise<boolean> {
    const [existing] = await db.select({ id: orderSnapshots.id }).from(orderSnapshots).where(eq(orderSnapshots.orderId, orderId)).limit(1);
    if (existing) return false;
    const rows = await db.execute(drizzleSql`
      SELECT oi.product_id AS "productId", COALESCE(p.name, oi.raw_product_name) AS name, oi.unit, oi.quantity::float AS quantity
      FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ${orderId} ORDER BY oi.id`);
    const items = (rows.rows as any[]).map((r) => ({ productId: r.productId == null ? null : Number(r.productId), name: r.name ?? null, unit: r.unit, quantity: Number(r.quantity) }));
    await db.insert(orderSnapshots).values({ orderId, items, reason }).onConflictDoNothing();
    return true;
  },
  async getOrderSnapshot(orderId: number): Promise<{ items: { productId: number | null; name: string | null; unit: string; quantity: number }[]; createdAt: Date } | null> {
    const [row] = await db.select().from(orderSnapshots).where(eq(orderSnapshots.orderId, orderId)).limit(1);
    return row ? { items: row.items as any, createdAt: row.createdAt } : null;
  },
  /** Faltantes totales: productos del original que ya no están en el pedido o quedaron en 0 (parciales no cuentan). */
  async computeFaltantes(orderId: number): Promise<string[]> {
    const snap = await this.getOrderSnapshot(orderId);
    if (!snap) return [];
    const rows = await db.execute(drizzleSql`SELECT product_id AS "productId", quantity::float AS quantity FROM order_items WHERE order_id = ${orderId}`);
    const actual = new Map<number, number>();
    for (const r of rows.rows as any[]) if (r.productId != null) actual.set(Number(r.productId), (actual.get(Number(r.productId)) ?? 0) + Number(r.quantity));
    const out: string[] = [];
    const seen = new Set<number>();
    for (const it of snap.items) {
      if (it.productId == null || it.quantity <= 0 || seen.has(it.productId)) continue;
      seen.add(it.productId);
      if ((actual.get(it.productId) ?? 0) <= 0) out.push((it.name ?? "producto").toLowerCase());
    }
    return out;
  },
  /** "El morrón amarillo y la ciboulette están en faltante." */
  textoAvisoFaltantes(nombres: string[]): string {
    if (!nombres.length) return "";
    const lista = nombres.length === 1 ? `El ${nombres[0]} está` : `${nombres.slice(0, -1).map((n, i) => (i === 0 ? "El " : "") + n).join(", ")} y ${nombres[nombres.length - 1]} están`;
    return `${lista.charAt(0).toUpperCase()}${lista.slice(1)} en faltante.`;
  },
  async setAvisoFaltantes(orderId: number, texto: string | null): Promise<void> {
    await db.update(orders).set({ avisoFaltantes: texto }).where(eq(orders.id, orderId));
  },
  async setGalponNotes(orderId: number, texto: string | null): Promise<void> {
    await db.update(orders).set({ galponNotes: texto?.trim() ? texto.trim() : null }).where(eq(orders.id, orderId));
  },

  // ── Helper: peso por envase para CAJON/BOLSA/BANDEJA ─────────────────────────
  // Busca el weightPerPackage de la última compra con ese purchaseUnit para el producto.
  // Si no encuentra (o es 0), cae al fallback (weightPerUnit del row base).
  async _resolveWpu(productId: number, packageUnit: string, fallbackWpu: number): Promise<number> {
    const [lastPi] = await db
      .select({ weightPerPackage: purchaseItems.weightPerPackage })
      .from(purchaseItems)
      .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
      .where(and(
        eq(purchaseItems.productId, productId),
        drizzleSql`${purchaseItems.purchaseUnit}::text = ${packageUnit}`,
      ))
      .orderBy(desc(purchases.purchaseDate))
      .limit(1);
    const wpu = parseFloat(lastPi?.weightPerPackage as string ?? '0');
    if (wpu > 0) return wpu;
    if (fallbackWpu > 0) return fallbackWpu;
    // Fallback para datos viejos sin purchaseUnit: buscar cualquier compra con weightPerPackage > 0
    const [anyPi] = await db
      .select({ weightPerPackage: purchaseItems.weightPerPackage })
      .from(purchaseItems)
      .where(and(
        eq(purchaseItems.productId, productId),
        drizzleSql`${purchaseItems.weightPerPackage}::numeric > 0`,
      ))
      .orderBy(desc(purchaseItems.id))
      .limit(1);
    return parseFloat(anyPi?.weightPerPackage as string ?? '0');
  },

  async addStockAdjustments(items: { productId: number; unit: string; qty: number }[]): Promise<void> {
    const PACKAGE_UNITS = new Set(['CAJON', 'BOLSA', 'BANDEJA']);

    for (const item of items) {
      const canonicalUnit = item.unit.trim().toUpperCase();

      if (PACKAGE_UNITS.has(canonicalUnit)) {
        // Package unit (CAJON/BOLSA/BANDEJA): convert to base unit row
        const [baseUnitPu] = await db.select().from(productUnits)
          .where(and(
            eq(productUnits.productId, item.productId),
            drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
          ))
          .limit(1);

        if (baseUnitPu) {
          // Use weightPerPackage from the last purchase (most precise), fallback to stored average
          const fallback = parseFloat(baseUnitPu.weightPerUnit as string ?? '0');
          const wpu = await this._resolveWpu(item.productId, canonicalUnit, fallback);
          const addQty = wpu > 0 ? item.qty * wpu : item.qty;
          const newStock = parseFloat(baseUnitPu.stockQty as string) + addQty;
          const updateSet: Record<string, any> = { stockQty: newStock.toFixed(4), isActive: true };
          // Persistir wpu si el row no lo tenía (para que futuras ventas en CAJON resuelvan el costo)
          if (wpu > 0 && parseFloat(baseUnitPu.weightPerUnit as string ?? '0') === 0) {
            updateSet.weightPerUnit = wpu.toFixed(4);
          }
          await db.update(productUnits)
            .set(updateSet)
            .where(eq(productUnits.id, baseUnitPu.id));
        } else {
          // No base unit row: create a KG row and add qty directly
          const [existingKg] = await db.select().from(productUnits)
            .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, 'KG')))
            .limit(1);
          if (existingKg) {
            const newStock = parseFloat(existingKg.stockQty as string) + item.qty;
            await db.update(productUnits)
              .set({ stockQty: newStock.toFixed(4), isActive: true, baseUnit: 'KG' })
              .where(eq(productUnits.id, existingKg.id));
          } else {
            await db.insert(productUnits).values({
              productId: item.productId,
              unit: 'KG',
              avgCost: '0',
              stockQty: item.qty.toFixed(4),
              isActive: true,
              baseUnit: 'KG',
            });
          }
        }
      } else {
        // Base unit (KG/UNIDAD/ATADO/MAPLE/etc.): upsert and set baseUnit
        await this._assertBaseUnitAllowed(item.productId, canonicalUnit);
        const [existing] = await db.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, canonicalUnit)))
          .limit(1);
        if (existing) {
          const newStock = parseFloat(existing.stockQty as string) + item.qty;
          await db.update(productUnits)
            .set({ stockQty: newStock.toFixed(4), isActive: true, baseUnit: canonicalUnit })
            .where(eq(productUnits.id, existing.id));
        } else {
          await db.insert(productUnits).values({
            productId: item.productId,
            unit: canonicalUnit,
            avgCost: '0',
            stockQty: item.qty.toFixed(4),
            isActive: true,
            baseUnit: canonicalUnit,
          });
        }
      }

      const allPu = await db.select().from(productUnits).where(eq(productUnits.productId, item.productId));
      const totalStock = allPu.reduce((s, p) => s + parseFloat(p.stockQty as string), 0);
      await db.update(products).set({ currentStock: totalStock.toFixed(4) }).where(eq(products.id, item.productId));
    }
  },

  // Reemplaza el stock de cada item al valor exacto indicado.
  // mode="merma_rinde": registra movimientos (Merma si baja, Rinde si sube)
  // mode="correction": solo actualiza el valor sin registrar movimientos
  async setStockAdjustments(
    items: { productId: number; unit: string; qty: number }[],
    mode: "merma_rinde" | "correction",
    userId?: number,
  ): Promise<void> {
    const PACKAGE_UNITS = new Set(['CAJON', 'BOLSA', 'BANDEJA']);

    // ── Step 1: resolve each input item to its base-unit product_units row ──────
    type Resolved = { productId: number; puId: number; targetQty: number; currentQty: number; currentAvgCost: string };
    const resolved: Resolved[] = [];
    const listedPuIds = new Set<number>();

    for (const item of items) {
      const canonicalUnit = item.unit.trim().toUpperCase();
      let targetQty = item.qty;
      let pu: typeof productUnits.$inferSelect | undefined;

      if (PACKAGE_UNITS.has(canonicalUnit)) {
        // CAJON/BOLSA/BANDEJA → find base unit row and convert qty
        // Excluir CAJON/BOLSA/BANDEJA para evitar rows del modelo antiguo mal marcados
        const [baseRow] = await db.select().from(productUnits)
          .where(and(
            eq(productUnits.productId, item.productId),
            drizzleSql`${productUnits.baseUnit} IS NOT NULL`,
            drizzleSql`${productUnits.unit} NOT IN ('CAJON','BOLSA','BANDEJA')`,
          ))
          .limit(1);
        if (baseRow) {
          const fallback = parseFloat(baseRow.weightPerUnit as string ?? '0');
          const wpu = await this._resolveWpu(item.productId, canonicalUnit, fallback);
          targetQty = wpu > 0 ? item.qty * wpu : item.qty;
          pu = baseRow;
        }
      } else {
        // Base unit (KG/UNIDAD/ATADO/MAPLE/etc.)
        await this._assertBaseUnitAllowed(item.productId, canonicalUnit);
        const [existing] = await db.select().from(productUnits)
          .where(and(eq(productUnits.productId, item.productId), eq(productUnits.unit, canonicalUnit)))
          .limit(1);
        if (existing) {
          pu = existing;
        } else {
          // No row yet — look up cost from last purchase before creating
          let initCost = '0';
          const [lastPi] = await db
            .select({ costPerUnit: purchaseItems.costPerUnit })
            .from(purchaseItems)
            .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
            .where(eq(purchaseItems.productId, item.productId))
            .orderBy(desc(purchases.purchaseDate))
            .limit(1);
          if (lastPi && parseFloat(lastPi.costPerUnit as string) > 0) {
            initCost = lastPi.costPerUnit as string;
          }
          const [created] = await db.insert(productUnits).values({
            productId: item.productId, unit: canonicalUnit,
            avgCost: initCost, stockQty: targetQty.toFixed(4), isActive: true, baseUnit: canonicalUnit,
          }).returning();
          listedPuIds.add(created.id);
          resolved.push({ productId: item.productId, puId: created.id, targetQty, currentQty: 0, currentAvgCost: initCost });
          continue;
        }
      }

      if (!pu) continue;
      listedPuIds.add(pu.id);
      resolved.push({
        productId: item.productId,
        puId: pu.id,
        targetQty,
        currentQty: parseFloat(pu.stockQty as string),
        currentAvgCost: pu.avgCost as string,
      });
    }

    // ── Step 2: resolve cost for each listed item ────────────────────────────────
    // Priority: existing avgCost (if > 0), else last purchase costPerUnit (already in base unit)
    const affectedProductIds = new Set<number>();

    for (const r of resolved) {
      let resolvedCost = r.currentAvgCost;
      if (parseFloat(resolvedCost) <= 0) {
        const [lastPi] = await db
          .select({ costPerUnit: purchaseItems.costPerUnit })
          .from(purchaseItems)
          .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
          .where(eq(purchaseItems.productId, r.productId))
          .orderBy(desc(purchases.purchaseDate))
          .limit(1);
        if (lastPi && parseFloat(lastPi.costPerUnit as string) > 0) {
          resolvedCost = lastPi.costPerUnit as string;
        }
      }

      const diff = r.targetQty - r.currentQty;
      if (mode === "merma_rinde" && Math.abs(diff) > 0.0001) {
        await db.insert(stockMovements).values({
          productId: r.productId,
          movementType: diff < 0 ? "out" : "in",
          quantity: Math.abs(diff).toFixed(4),
          unitCost: resolvedCost,
          referenceType: "adjustment",
          referenceId: r.puId,
          notes: diff < 0 ? "Merma" : "Rinde",
          createdBy: userId ?? null,
        });
      }

      const setFields: Partial<typeof productUnits.$inferInsert> = { stockQty: r.targetQty.toFixed(4), isActive: true };
      if (parseFloat(r.currentAvgCost) <= 0 && parseFloat(resolvedCost) > 0) {
        setFields.avgCost = resolvedCost;
      }
      await db.update(productUnits).set(setFields).where(eq(productUnits.id, r.puId));
      affectedProductIds.add(r.productId);
    }

    // ── Step 3: zero out all other product_units rows that weren't listed ────────
    // (This is a full inventory replacement — only what was listed exists now)
    const allStockedPus = await db.select().from(productUnits)
      .where(drizzleSql`${productUnits.stockQty}::numeric > 0.0001`);

    for (const pu of allStockedPus) {
      if (listedPuIds.has(pu.id)) continue; // already handled above

      const currentQty = parseFloat(pu.stockQty as string);
      if (mode === "merma_rinde" && currentQty > 0.0001) {
        await db.insert(stockMovements).values({
          productId: pu.productId,
          movementType: "out",
          quantity: currentQty.toFixed(4),
          unitCost: pu.avgCost as string,
          referenceType: "adjustment",
          referenceId: pu.id,
          notes: "Merma",
          createdBy: userId ?? null,
        });
      }
      await db.update(productUnits).set({ stockQty: "0.0000", isActive: false }).where(eq(productUnits.id, pu.id));
      affectedProductIds.add(pu.productId);
    }

    // ── Step 4: sync products.currentStock for every affected product ────────────
    for (const productId of affectedProductIds) {
      const allPu = await db.select().from(productUnits).where(eq(productUnits.productId, productId));
      const totalStock = allPu.reduce((s, p) => s + parseFloat(p.stockQty as string), 0);
      await db.update(products).set({ currentStock: totalStock.toFixed(4) }).where(eq(products.id, productId));
    }
  },

  async bulkImportProducts(lines: { name: string; unit: string }[]): Promise<{ created: number; unitsAdded: number }> {
    let created = 0;
    let unitsAdded = 0;
    for (const line of lines) {
      const normalizedName = line.name.trim().toUpperCase();
      const canonicalUnit = line.unit.trim().toUpperCase(); // already canonicalized by caller

      // Find or create product (no SKU)
      let [existing] = await db.select().from(products)
        .where(drizzleSql`upper(${products.name}) = ${normalizedName}`)
        .limit(1);

      if (!existing) {
        const [created_] = await db.insert(products).values({
          name: normalizedName,
          sku: null,
          description: "",
          unit: "KG" as any,
          category: "Verdura",
          averageCost: "0",
          currentStock: "0",
        }).returning();
        existing = created_;
        created++;
      }

      // Upsert product_unit
      const [existingPu] = await db.select().from(productUnits)
        .where(and(eq(productUnits.productId, existing.id), eq(productUnits.unit, canonicalUnit)))
        .limit(1);

      if (!existingPu) {
        await db.insert(productUnits).values({ productId: existing.id, unit: canonicalUnit, avgCost: "0", stockQty: "0" });
        unitsAdded++;
      } else if (!existingPu.isActive) {
        await db.update(productUnits).set({ isActive: true }).where(eq(productUnits.id, existingPu.id));
        unitsAdded++;
      }
    }
    return { created, unitsAdded };
  },

  // B) Set units for a product (idempotent diff: add new, soft-delete removed)
  async setProductUnits(productId: number, desiredUnits: string[]): Promise<ProductUnit[]> {
    const normalized = desiredUnits.map((u) => u.trim().toUpperCase());

    // Get currently active units
    const currentActive = await db.select().from(productUnits)
      .where(and(eq(productUnits.productId, productId), eq(productUnits.isActive, true)));

    const currentUnitSet = new Set(currentActive.map((pu) => pu.unit));
    const desiredSet = new Set(normalized);

    // Package units never have their own base_unit row — they derive from the base unit
    const PACKAGE_UNITS = new Set(['CAJON', 'BOLSA', 'BANDEJA']);

    // Fix pre-existing active base unit rows that lack base_unit (one-time migration per save)
    for (const pu of currentActive) {
      if (!PACKAGE_UNITS.has(pu.unit) && !pu.baseUnit) {
        await db.update(productUnits).set({ baseUnit: pu.unit }).where(eq(productUnits.id, pu.id));
      }
    }

    // Units to add (desired but not currently active)
    for (const unit of normalized) {
      if (!currentUnitSet.has(unit)) {
        // Check if exists but inactive
        const [inactive] = await db.select().from(productUnits)
          .where(and(eq(productUnits.productId, productId), eq(productUnits.unit, unit)))
          .limit(1);
        if (inactive) {
          // Restore + set base_unit for base units
          await db.update(productUnits)
            .set({ isActive: true, ...(!PACKAGE_UNITS.has(unit) ? { baseUnit: unit } : {}) })
            .where(eq(productUnits.id, inactive.id));
        } else {
          // Insert new row; base units get base_unit = unit so the system can find them
          await db.insert(productUnits).values({
            productId, unit, avgCost: "0", stockQty: "0",
            ...(!PACKAGE_UNITS.has(unit) ? { baseUnit: unit } : {}),
          });
        }
      }
    }

    // Units to remove (currently active but not in desired)
    for (const pu of currentActive) {
      if (!desiredSet.has(pu.unit)) {
        const stock = parseFloat(pu.stockQty as string);
        // Check if has stock movements
        const movements = await db.select().from(stockMovements)
          .where(eq(stockMovements.productId, productId))
          .limit(1);
        const hasHistory = stock !== 0 || movements.length > 0;
        if (hasHistory) {
          // Soft disable
          await db.update(productUnits).set({ isActive: false }).where(eq(productUnits.id, pu.id));
        } else {
          // Safe to delete
          await db.delete(productUnits).where(eq(productUnits.id, pu.id));
        }
      }
    }

    // Return updated active units
    const result = await db.select().from(productUnits)
      .where(and(eq(productUnits.productId, productId), eq(productUnits.isActive, true)));
    return result;
  },

  // ─── Cuentas Corrientes ────────────────────────────────────────────────────

  async createPayment(data: InsertPayment, userId: number): Promise<Payment> {
    const [p] = await db.insert(payments).values({ ...data, createdBy: userId }).returning();
    return p;
  },

  async createWithholding(data: InsertWithholding, userId: number): Promise<Withholding> {
    const [w] = await db.insert(withholdings).values({ ...data, createdBy: userId }).returning();
    return w;
  },

  async createPaymentLine(data: { paymentId: number; method: string; amount: number; cuentaId?: number | null; chequeId?: number | null }): Promise<{ id: number }> {
    const [row] = await db.insert(paymentLines).values({
      paymentId: data.paymentId, method: data.method, amount: String(data.amount),
      cuentaId: data.cuentaId ?? null, chequeId: data.chequeId ?? null,
    }).returning({ id: paymentLines.id });
    return row;
  },

  async deletePayment(id: number): Promise<void> {
    // Limpiar movimientos de cuenta de las líneas (efectivo/transferencia) de un pago compuesto.
    // Los cheques de las líneas se borran abajo por payment_id (deleteCheque limpia sus movimientos).
    const lineas = (await db.execute(drizzleSql`SELECT id FROM payment_lines WHERE payment_id = ${id}`)).rows as any[];
    for (const l of lineas) { await this.deleteMovimientoCuentaByOrigen("cobro_linea", String(l.id)); }
    // Borrar los cheques recibidos vinculados a este pago (payment_id) para no dejarlos huérfanos
    // en cartera. Solo los de ESTE pago; los viejos (payment_id NULL) y los de otros pagos no se tocan.
    // deleteCheque limpia además los movimientos_cuenta del cheque (ingreso en cartera, etc.).
    const chequesDelPago = (await db.execute(drizzleSql`SELECT id FROM cheques WHERE payment_id = ${id}`)).rows as any[];
    for (const c of chequesDelPago) { await this.deleteCheque(c.id); }
    await db.delete(payments).where(eq(payments.id, id)); // cascade borra payment_lines + payment_order_links
  },

  async updatePayment(id: number, data: { date: string; amount: string; method: string; notes?: string | null }): Promise<Payment> {
    const [updated] = await db.update(payments)
      .set({ date: data.date, amount: data.amount, method: data.method as any, notes: data.notes ?? null })
      .where(eq(payments.id, id))
      .returning();
    return updated;
  },

  async deleteWithholding(id: number): Promise<void> {
    await db.delete(withholdings).where(eq(withholdings.id, id));
  },

  // fromDate: inclusive (>=), toDate: exclusive (<)
  async getCustomerPayments(customerId: number, fromDate?: string, toDate?: string): Promise<Payment[]> {
    const conds = [eq(payments.customerId, customerId)];
    if (fromDate) conds.push(gte(payments.date, fromDate));
    if (toDate) conds.push(lt(payments.date, toDate));
    return db.select().from(payments).where(and(...conds as any)).orderBy(desc(payments.date));
  },

  // Returns payments with comma-separated order folios from the junction table
  async getCustomerPaymentsWithFolio(
    customerId: number,
    fromDate?: string,
    toDate?: string,
  ): Promise<(Payment & { orderFolio: string | null })[]> {
    const rows = await db.execute(drizzleSql`
      SELECT p.*,
        (
          SELECT STRING_AGG(o2.folio, ', ' ORDER BY o2.folio)
          FROM payment_order_links pol
          JOIN orders o2 ON o2.id = pol.order_id
          WHERE pol.payment_id = p.id
        ) AS "orderFolio"
      FROM payments p
      WHERE p.customer_id = ${customerId}
        ${fromDate ? drizzleSql`AND p.date >= ${fromDate}` : drizzleSql``}
        ${toDate   ? drizzleSql`AND p.date < ${toDate}`   : drizzleSql``}
      ORDER BY p.date DESC
    `);
    return rows.rows as (Payment & { orderFolio: string | null })[];
  },

  async linkPaymentToOrders(paymentId: number, orderIds: number[], amounts?: Map<number, number>): Promise<void> {
    if (orderIds.length === 0) return;
    await db.insert(paymentOrderLinks)
      .values(orderIds.map((oid) => ({
        paymentId,
        orderId: oid,
        amountApplied: amounts?.has(oid) ? amounts.get(oid)!.toFixed(2) : null,
      })))
      .onConflictDoNothing();
  },

  // ─── Notas de débito / crédito en la CC (15/12/2026) ─────────────────────────────────────────
  // Comprobantes emitidos fuera del sistema (ARCA web) que suman (ND) o restan (NC) en la cuenta corriente
  // del cliente. Se cobran como un remito: el pago se vincula a la nota en payment_nota_links. El importe del
  // vínculo lleva el signo visto desde el pago: ND → +x (plata que fue a la nota); NC → −x (crédito usado, que
  // reduce lo que hace falta cobrar). No entran en el FIFO: solo se cubren por vínculo explícito, y lo
  // vinculado a notas se descuenta del pago antes de repartirlo entre remitos (ver getPendingOrdersForCustomer
  // y comisiones.cobranzasDeGrupos).
  async getNotasCC(customerId: number): Promise<NotaCC[]> {
    const rows = (await db.execute(drizzleSql`
      SELECT n.id, n.customer_id AS "customerId", c.name AS "customerName", n.tipo, n.fecha, n.numero, n.concepto, n.total::numeric AS total,
        COALESCE((SELECT SUM(l.amount_applied::numeric) FROM payment_nota_links l WHERE l.nota_id = n.id), 0) AS aplicado
      FROM cc_notas n JOIN customers c ON c.id = n.customer_id
      WHERE n.customer_id = ${customerId} OR c.parent_customer_id = ${customerId}
      ORDER BY n.fecha, n.id`)).rows as any[];
    return rows.map((r) => {
      const signo = r.tipo === "NC" ? -1 : 1;
      const total = Number(r.total), aplicado = Number(r.aplicado);
      return { id: Number(r.id), customerId: Number(r.customerId), customerName: String(r.customerName), tipo: r.tipo === "NC" ? "NC" : "ND",
        fecha: String(r.fecha), numero: String(r.numero), concepto: r.concepto ?? null, total, aplicado,
        pendiente: Math.round((signo * total - aplicado) * 100) / 100 };
    });
  },

  async createNotaCC(data: { customerId: number; tipo: "ND" | "NC"; fecha: string; numero: string; concepto?: string | null; total: number }, userId: number | null): Promise<number> {
    const r = (await db.execute(drizzleSql`
      INSERT INTO cc_notas (customer_id, tipo, fecha, numero, concepto, total, created_by)
      VALUES (${data.customerId}, ${data.tipo}, ${data.fecha}, ${data.numero}, ${data.concepto ?? null}, ${data.total.toFixed(2)}, ${userId})
      RETURNING id`)).rows[0] as any;
    return Number(r.id);
  },

  async deleteNotaCC(id: number): Promise<void> {
    const n = (await db.execute(drizzleSql`SELECT count(*)::int AS n FROM payment_nota_links WHERE nota_id = ${id}`)).rows[0] as any;
    if (Number(n?.n ?? 0) > 0) throw new Error("La nota tiene cobros vinculados: borrá primero esos cobros.");
    await db.execute(drizzleSql`DELETE FROM cc_notas WHERE id = ${id}`);
  },

  async linkPaymentToNotas(paymentId: number, links: { notaId: number; amount: number }[]): Promise<void> {
    for (const l of links) {
      if (!(Math.abs(l.amount) >= 0.01)) continue;
      await db.execute(drizzleSql`
        INSERT INTO payment_nota_links (payment_id, nota_id, amount_applied) VALUES (${paymentId}, ${l.notaId}, ${l.amount.toFixed(2)})
        ON CONFLICT (payment_id, nota_id) DO NOTHING`);
    }
  },

  /** ND − NC por customer_id (sin consolidar sedes) en [from, to). Entra en "facturación" de los saldos. */
  async notasNetoPorCliente(from?: string, to?: string): Promise<Map<number, number>> {
    const rows = (await db.execute(drizzleSql`
      SELECT customer_id AS "customerId", SUM(CASE WHEN tipo = 'NC' THEN -total::numeric ELSE total::numeric END) AS neto
      FROM cc_notas
      WHERE (${from ?? null}::text IS NULL OR fecha >= ${from ?? null}) AND (${to ?? null}::text IS NULL OR fecha < ${to ?? null})
      GROUP BY customer_id`)).rows as any[];
    return new Map(rows.map((r) => [Number(r.customerId), Number(r.neto ?? 0)]));
  },

  async getPendingOrdersForCustomer(customerId: number): Promise<{ id: number; folio: string; remitoNum: number | null; total: string; paidAmount: string; orderDate: string; invoiceNumber: string | null; customerId: number }[]> {
    // Incluir sucursales si este cliente es un padre
    const childRows = await db.execute(drizzleSql`
      SELECT id FROM customers WHERE parent_customer_id = ${customerId} AND active = true
    `);
    const childIds = (childRows.rows as any[]).map((r) => Number(r.id));
    const allIds = [customerId, ...childIds];
    const idArr = allIds.join(",");

    // Nuevo algoritmo: respeta vínculos explícitos (payment_order_links).
    // Los pagos con link explícito se aplican a sus remitos vinculados.
    // Los pagos sin link se aplican FIFO (más viejo primero) sobre los restantes.
    // El saldo inicial (opening_balance) reduce el pool FIFO.
    const [openingRow, paymentsLinksRows, ordersRows] = await Promise.all([
      db.execute(drizzleSql.raw(`
        SELECT COALESCE(SUM(opening_balance::numeric), 0) AS total_opening
        FROM customers WHERE id = ANY(ARRAY[${idArr}]::int[])
      `)),
      // Cada pago con los IDs de remitos a los que está vinculado (en orden de fecha)
      // y el amount_applied exacto por link (cuando está disponible)
      db.execute(drizzleSql.raw(`
        SELECT
          p.id,
          p.amount::numeric - COALESCE((SELECT SUM(pnl.amount_applied::numeric) FROM payment_nota_links pnl WHERE pnl.payment_id = p.id), 0) AS amount,
          STRING_AGG(CAST(pol.order_id AS text), ',' ORDER BY o.order_date, o.id)
            FILTER (WHERE pol.order_id IS NOT NULL) AS linked_ids,
          STRING_AGG(COALESCE(pol.amount_applied::text, 'N'), ',' ORDER BY o.order_date, o.id)
            FILTER (WHERE pol.order_id IS NOT NULL) AS amounts_applied
        FROM payments p
        LEFT JOIN payment_order_links pol ON pol.payment_id = p.id
        LEFT JOIN orders o ON o.id = pol.order_id
        WHERE p.customer_id = ANY(ARRAY[${idArr}]::int[])
        GROUP BY p.id, p.amount, p.date
        ORDER BY p.date, p.id
      `)),
      db.execute(drizzleSql.raw(`
        SELECT
          o.id,
          o.folio,
          o.remito_num,
          o.order_date,
          o.invoice_number,
          o.customer_id AS "customerId",
          CASE WHEN COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since))) THEN
            COALESCE(ROUND(SUM(CASE
              WHEN oi.price_per_unit::numeric = 0 THEN 0
              ELSE oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            END)), 0)
          ELSE
            COALESCE(ROUND(SUM(CASE
              WHEN oi.price_per_unit::numeric = 0 THEN 0
              ELSE oi.quantity::numeric * oi.price_per_unit::numeric
            END)), 0)
          END AS billing_total
        FROM orders o
        JOIN customers c ON c.id = o.customer_id
        JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.customer_id = ANY(ARRAY[${idArr}]::int[])
          AND o.status = 'approved'
        GROUP BY o.id, o.folio, o.remito_num, o.order_date, o.invoice_number, c.has_iva, c.iva_since
        ORDER BY o.order_date ASC, o.id ASC
      `)),
      // SIN LIMIT: el saldo se calcula aplicando pagos del pedido más viejo al más nuevo sobre
      // TODOS los aprobados. Con 'LIMIT 500', un cliente con más de 500 pedidos (BLACK POT:
      // 544 al 2026-10-08) perdía los más nuevos, que entonces no figuraban como pendientes
      // y la cuenta corriente los mostraba como 'Pagados' sin ningún pago.
    ]);

    const totalOpening = Math.round(parseFloat((openingRow.rows[0] as any).total_opening ?? "0"));

    // Mapa: orderId → total de facturación
    const orderTotalMap = new Map<number, number>();
    for (const r of ordersRows.rows as any[]) {
      orderTotalMap.set(Number(r.id), Math.round(parseFloat(r.billing_total ?? "0")));
    }

    // Crédito acumulado por remito (de pagos con link explícito)
    const creditByOrder = new Map<number, number>();
    // Pool para pagos sin vínculo (se aplican FIFO); arranca negativo por el saldo inicial
    let unlinkedPool = -totalOpening;

    for (const p of paymentsLinksRows.rows as any[]) {
      const amount = Math.round(parseFloat(p.amount ?? "0"));
      const linkedIdsStr: string | null = p.linked_ids;
      const amountsAppliedStr: string | null = p.amounts_applied;

      if (linkedIdsStr) {
        const linkedIds = linkedIdsStr.split(",").map(Number).filter((n) => !isNaN(n) && n > 0);
        const rawAmounts = amountsAppliedStr ? amountsAppliedStr.split(",") : [];
        const allKnown = rawAmounts.length === linkedIds.length && rawAmounts.every((s) => s !== "N");

        if (allKnown) {
          // Pago con montos exactos por remito: usar valores almacenados
          let totalApplied = 0;
          for (let i = 0; i < linkedIds.length; i++) {
            const orderId = linkedIds[i];
            const exactAmount = Math.round(parseFloat(rawAmounts[i]));
            if (!isNaN(exactAmount) && exactAmount > 0) {
              creditByOrder.set(orderId, (creditByOrder.get(orderId) ?? 0) + exactAmount);
              totalApplied += exactAmount;
            }
          }
          // Sobrante (si pago excedió los remitos vinculados) va al pool FIFO
          unlinkedPool += Math.max(0, amount - totalApplied);
        } else {
          // Fallback (datos históricos sin amount_applied): distribuir secuencialmente
          let remaining = amount;
          for (const orderId of linkedIds) {
            if (remaining <= 0) break;
            const orderTotal = orderTotalMap.get(orderId) ?? 0;
            const alreadyCovered = creditByOrder.get(orderId) ?? 0;
            const toApply = Math.min(remaining, Math.max(0, orderTotal - alreadyCovered));
            if (toApply > 0) {
              creditByOrder.set(orderId, alreadyCovered + toApply);
              remaining -= toApply;
            }
          }
          unlinkedPool += remaining;
        }
      } else {
        // Pago sin vínculo: va al pool FIFO
        unlinkedPool += amount;
      }
    }

    // Aplicar pool FIFO a remitos con crédito insuficiente (más viejo primero)
    for (const r of ordersRows.rows as any[]) {
      if (unlinkedPool <= 0) break;
      const orderId = Number(r.id);
      const orderTotal = orderTotalMap.get(orderId) ?? 0;
      const alreadyCovered = creditByOrder.get(orderId) ?? 0;
      const toApply = Math.min(unlinkedPool, Math.max(0, orderTotal - alreadyCovered));
      if (toApply > 0) {
        creditByOrder.set(orderId, alreadyCovered + toApply);
        unlinkedPool -= toApply;
      }
    }

    // Construir resultado: remitos donde el crédito no alcanza el total (+1 tolerancia de redondeo)
    const result: { id: number; folio: string; remitoNum: number | null; total: string; paidAmount: string; orderDate: string; invoiceNumber: string | null }[] = [];
    for (const r of ordersRows.rows as any[]) {
      const orderId = Number(r.id);
      const orderTotal = orderTotalMap.get(orderId) ?? 0;
      const covered = Math.round(creditByOrder.get(orderId) ?? 0);
      if (covered >= orderTotal - 1) continue; // totalmente cubierto
      result.push({
        id: orderId,
        folio: String(r.folio),
        remitoNum: r.remito_num != null ? Number(r.remito_num) : null,
        total: orderTotal.toFixed(2),
        paidAmount: Math.max(0, covered).toFixed(2),
        orderDate: r.order_date instanceof Date ? r.order_date.toISOString() : String(r.order_date),
        invoiceNumber: r.invoice_number ?? null,
        customerId: Number(r.customerId),
      });
    }

    return result;
  },

  // Auto-aplicar pago a pedidos pendientes del más viejo al más nuevo.
  // Acepta snapshot previo para calcular montos exactos sin interferencia del nuevo pago.
  async autoApplyPaymentToOrders(
    paymentId: number,
    customerId: number,
    paymentAmount: number,
    pendingSnapshot?: { id: number; total: string; paidAmount: string }[],
  ): Promise<void> {
    const pending = pendingSnapshot ?? await this.getPendingOrdersForCustomer(customerId);
    if (pending.length === 0) return;

    let remaining = paymentAmount;
    const toLink: number[] = [];
    const amounts = new Map<number, number>();

    for (const order of pending) {
      if (remaining <= 0) break;
      const orderRemaining = Math.max(0, parseFloat(order.total) - parseFloat(order.paidAmount));
      const toApply = Math.min(remaining, orderRemaining);
      if (toApply > 0) {
        toLink.push(order.id);
        amounts.set(order.id, toApply);
        remaining -= toApply;
      }
    }

    if (toLink.length > 0) {
      await this.linkPaymentToOrders(paymentId, toLink, amounts);
    }
  },

  async updateOrderInvoiceNumber(id: number, invoiceNumber: string | null): Promise<void> {
    await db.execute(drizzleSql`UPDATE orders SET invoice_number = ${invoiceNumber} WHERE id = ${id}`);
  },

  async updateOrderRemitoNum(id: number, remitoNum: number | null): Promise<void> {
    await db.execute(drizzleSql`UPDATE orders SET remito_num = ${remitoNum} WHERE id = ${id}`);
  },

  // IVA por pedido: true = con IVA, false = sin IVA, null = según el cliente. Solo pedidos no cancelados.
  // Cambia la facturación del pedido en la cuenta corriente (y por eso lo que figura pendiente de cobro).
  async updateOrderIvaOverride(id: number, ivaOverride: boolean | null): Promise<void> {
    const r = await db.execute(drizzleSql`UPDATE orders SET iva_override = ${ivaOverride} WHERE id = ${id} AND status <> 'cancelled' RETURNING id`);
    if (!r.rows.length) throw new Error("Pedido no encontrado o cancelado");
  },

  // fromDate: inclusive (>=), toDate: exclusive (<)
  async getCustomerWithholdings(customerId: number, fromDate?: string, toDate?: string): Promise<Withholding[]> {
    const conds = [eq(withholdings.customerId, customerId)];
    if (fromDate) conds.push(gte(withholdings.date, fromDate));
    if (toDate) conds.push(lt(withholdings.date, toDate));
    return db.select().from(withholdings).where(and(...conds as any)).orderBy(desc(withholdings.date));
  },

  // Fetch all approved order items with product name & customer info
  async _getApprovedItems(beforeDate?: string, fromDate?: string, toDate?: string): Promise<RawOrderItem[]> {
    // Build where conditions on orders
    let dateFilter = drizzleSql`o.status = 'approved'`;
    if (fromDate && toDate) {
      dateFilter = drizzleSql`o.status = 'approved' AND o.order_date >= ${fromDate}::date AND o.order_date < ${toDate}::date`;
    } else if (beforeDate) {
      dateFilter = drizzleSql`o.status = 'approved' AND o.order_date < ${beforeDate}::date`;
    }

    const rows = await db.execute(drizzleSql`
      SELECT
        o.id AS "orderId",
        o.customer_id AS "customerId",
        o.order_date::text AS "orderDate",
        oi.quantity::text AS "quantity",
        oi.price_per_unit::text AS "pricePerUnit",
        oi.cost_per_unit::text AS "costPerUnit",
        oi.override_cost_per_unit::text AS "overrideCostPerUnit",
        oi.unit::text AS "unit",
        COALESCE(p.name, oi.raw_product_name, '') AS "productName",
        COALESCE(p.category, '') AS "productCategory",
        p.iva_rate::text AS "ivaRate",
        o.iva_override AS "ivaOverride"
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE ${dateFilter}
    `);
    return rows.rows as RawOrderItem[];
  },

  async getCustomerChildren(parentId: number): Promise<Customer[]> {
    return db.select().from(customers)
      .where(and(eq(customers.parentCustomerId, parentId), eq(customers.active, true)));
  },

  async getCCSummary(startDate: string, endDate: string) {
    // Extract month/year from startDate for metadata
    const [yearStr, monthStr] = startDate.split("-");
    const month = parseInt(monthStr);
    const year = parseInt(yearStr);

    // Period length in days
    const periodDays = Math.max(1, Math.round(
      (new Date(endDate).getTime() - new Date(startDate).getTime()) / (1000 * 60 * 60 * 24)
    ));
    const monthDays = new Date(year, month, 0).getDate(); // calendar days, for weekly breakdown
    const daysInMonth = periodDays; // used for averages

    // Get all customers
    const allCustomers = await db.select().from(customers).where(eq(customers.active, true)).orderBy(asc(customers.name));
    const customerMap = new Map(allCustomers.map((c) => [c.id, c]));

    // Build childToParent redirect map (child id → parent id)
    const childToParent = new Map<number, number>();
    for (const c of allCustomers) {
      if (c.parentCustomerId != null) childToParent.set(c.id, c.parentCustomerId);
    }
    const effectiveId = (id: number) => childToParent.get(id) ?? id;

    // Get approved order items in period and before period
    const [itemsInPeriod, itemsBefore] = await Promise.all([
      this._getApprovedItems(undefined, startDate, endDate),
      this._getApprovedItems(startDate),
    ]);

    // Get payments & withholdings in period
    const [paymentsInPeriod, paymentsBefore, withholdingsInPeriod, withholdingsBefore] = await Promise.all([
      db.execute(drizzleSql`SELECT customer_id AS "customerId", SUM(amount)::text AS total FROM payments WHERE date >= ${startDate} AND date < ${endDate} AND method != 'RETENCION' GROUP BY customer_id`),
      db.execute(drizzleSql`SELECT customer_id AS "customerId", SUM(amount)::text AS total FROM payments WHERE date < ${startDate} AND method != 'RETENCION' GROUP BY customer_id`),
      db.execute(drizzleSql`SELECT customer_id AS "customerId", SUM(amount)::text AS total FROM payments WHERE date >= ${startDate} AND date < ${endDate} AND method = 'RETENCION' GROUP BY customer_id`),
      db.execute(drizzleSql`SELECT customer_id AS "customerId", SUM(amount)::text AS total FROM payments WHERE date < ${startDate} AND method = 'RETENCION' GROUP BY customer_id`),
    ]);

    const toMap = (rows: any[]): Map<number, number> => {
      const m = new Map<number, number>();
      for (const r of rows) m.set(Number(r.customerId), parseFloat(r.total ?? "0"));
      return m;
    };

    const paymentsInMap = toMap(paymentsInPeriod.rows as any[]);
    const paymentsBeforeMap = toMap(paymentsBefore.rows as any[]);
    const withholdingsInMap = toMap(withholdingsInPeriod.rows as any[]);
    const withholdingsBeforeMap = toMap(withholdingsBefore.rows as any[]);

    // Roll up child payments/withholdings into parent totals
    const rollUpMap = (m: Map<number, number>) => {
      for (const [childId, parentId] of childToParent) {
        const val = m.get(childId) ?? 0;
        if (val !== 0) { m.set(parentId, (m.get(parentId) ?? 0) + val); m.delete(childId); }
      }
    };
    rollUpMap(paymentsInMap);
    rollUpMap(paymentsBeforeMap);
    rollUpMap(withholdingsInMap);
    rollUpMap(withholdingsBeforeMap);
    // 15/12: notas de débito/crédito (ND suma, NC resta) entran en la facturación de cada cliente
    const [notasInMap, notasBeforeMap] = await Promise.all([this.notasNetoPorCliente(startDate, endDate), this.notasNetoPorCliente(undefined, startDate)]);
    rollUpMap(notasInMap);
    rollUpMap(notasBeforeMap);

    // Compute billing per customer, rolling children up to parent
    const billingInMap = new Map<number, number>();
    const billingBeforeMap = new Map<number, number>();

    for (const item of itemsInPeriod) {
      const c = customerMap.get(item.customerId);
      if (!c) continue;
      const b = itemBilling(item, hasIvaOn(c, item.orderDate, item.ivaOverride));
      const eid = effectiveId(item.customerId);
      billingInMap.set(eid, (billingInMap.get(eid) ?? 0) + b);
    }
    for (const item of itemsBefore) {
      const c = customerMap.get(item.customerId);
      if (!c) continue;
      const b = itemBilling(item, hasIvaOn(c, item.orderDate, item.ivaOverride));
      const eid = effectiveId(item.customerId);
      billingBeforeMap.set(eid, (billingBeforeMap.get(eid) ?? 0) + b);
    }

    // Build customer rows — only parents and independents (children rolled up)
    const rows = allCustomers.filter((c) => c.parentCustomerId == null).map((c) => {
      const facturacionBefore = (billingBeforeMap.get(c.id) ?? 0) + (notasBeforeMap.get(c.id) ?? 0);
      const cobranzaBefore = paymentsBeforeMap.get(c.id) ?? 0;
      const retencionBefore = withholdingsBeforeMap.get(c.id) ?? 0;
      // Sum opening balance of this customer + all its children
      const openingBalance = parseFloat(c.openingBalance ?? "0") +
        allCustomers.filter((ch) => ch.parentCustomerId === c.id)
          .reduce((s, ch) => s + parseFloat(ch.openingBalance ?? "0"), 0);
      const saldoMesAnterior = openingBalance + facturacionBefore - cobranzaBefore - retencionBefore;

      const facturacion = (billingInMap.get(c.id) ?? 0) + (notasInMap.get(c.id) ?? 0);
      const cobranza = paymentsInMap.get(c.id) ?? 0;
      const retenciones = withholdingsInMap.get(c.id) ?? 0;
      const saldo = saldoMesAnterior + facturacion - cobranza - retenciones;

      const hasEverOrdered = (billingBeforeMap.get(c.id) ?? 0) !== 0 || (billingInMap.get(c.id) ?? 0) !== 0;
      const hasEverPaid = (paymentsBeforeMap.get(c.id) ?? 0) !== 0 || (paymentsInMap.get(c.id) ?? 0) !== 0;
      return {
        customerId: c.id,
        customerName: c.name,
        hasIva: c.hasIva,
        saldoMesAnterior: Math.round(saldoMesAnterior),
        facturacion: Math.round(facturacion),
        cobranza: Math.round(cobranza),
        retenciones: Math.round(retenciones),
        saldo: Math.round(saldo),
        fiado: Math.max(Math.round(saldo), 0),
        hasEverOrdered,
        hasEverPaid,
      };
    }).filter((r) =>
      // Mostrar si tiene movimiento en el período, saldo no cero,
      // o si alguna vez tuvo pedidos/pagos (aunque hoy esté en $0)
      r.saldoMesAnterior !== 0 || r.facturacion !== 0 || r.cobranza !== 0 || r.retenciones !== 0 || r.saldo !== 0
      || r.hasEverOrdered || r.hasEverPaid
    );

    // Compute % del fiado
    const totalFiado = rows.reduce((s, r) => s + r.fiado, 0);
    const rowsWithPct = rows
      .map((r) => ({ ...r, pctFiado: totalFiado > 0 ? (r.fiado / totalFiado) * 100 : 0 }))
      .sort((a, b) => b.saldo - a.saldo);

    // Totals row
    const totals = {
      saldoMesAnterior: rows.reduce((s, r) => s + r.saldoMesAnterior, 0),
      facturacion: rows.reduce((s, r) => s + r.facturacion, 0),
      cobranza: rows.reduce((s, r) => s + r.cobranza, 0),
      retenciones: rows.reduce((s, r) => s + r.retenciones, 0),
      saldo: rows.reduce((s, r) => s + r.saldo, 0),
      fiado: totalFiado,
    };

    // Weekly breakdown — only for full-month ranges (periodDays >= 28)
    const isFullMonth = periodDays >= 28;
    const weekTotals = isFullMonth ? [
      { label: "1° Semana", start: 1, end: 7 },
      { label: "2° Semana", start: 8, end: 14 },
      { label: "3° Semana", start: 15, end: 21 },
      { label: "4° Semana", start: 22, end: monthDays },
    ].map((w) => {
      const wStart = `${year}-${String(month).padStart(2, "0")}-${String(w.start).padStart(2, "0")}`;
      const wEndDay = Math.min(w.end + 1, monthDays + 1);
      const wEnd = `${year}-${String(month).padStart(2, "0")}-${String(wEndDay).padStart(2, "0")}`;

      let total = 0;
      for (const item of itemsInPeriod) {
        const d = item.orderDate.substring(0, 10); // YYYY-MM-DD
        if (d >= wStart && d < wEnd) {
          const c = customerMap.get(item.customerId);
          total += itemBilling(item, hasIvaOn(c, item.orderDate, item.ivaOverride));
        }
      }
      return { ...w, total: Math.round(total) };
    }) : [];

    // Venta del mes = sum of facturacion all customers in period
    const ventaMes = rows.reduce((s, r) => s + r.facturacion, 0);

    // Bultos
    let bultosMes = 0;
    for (const item of itemsInPeriod) {
      if (isBulto(item.unit)) bultosMes += parseFloat(item.quantity);
    }

    // Ganancia bruta (revenue with IVA minus cost)
    let gananciaMes = 0;
    for (const item of itemsInPeriod) {
      const c = customerMap.get(item.customerId);
      gananciaMes += itemProfit(item, hasIvaOn(c, item.orderDate, item.ivaOverride));
    }
    gananciaMes = Math.round(gananciaMes);

    // Promedios
    let promedioDia = Math.round(ventaMes / daysInMonth);
    let promedioGanancia = Math.round(gananciaMes / daysInMonth);
    let semanas = weekTotals;

    // Override gananciaMes/promedios/semanas for historical months (Jan/Feb/Mar 2026)
    const histStats = getHistoricalMonthStats(month, year);
    if (histStats) {
      gananciaMes = Math.round(histStats.ganancia_bruta);
      promedioDia = Math.round(histStats.promedioDia);
      promedioGanancia = Math.round(histStats.promedioGanancia);
      semanas = histStats.semanas.map((s) => ({ ...s, total: Math.round(s.total) }));
    }

    const margenPct = ventaMes > 0 ? (gananciaMes / ventaMes) * 100 : 0;

    return {
      month,
      year,
      daysInMonth,
      customers: rowsWithPct,
      totals,
      semanas,
      ventaMes,
      bultosMes: Math.round(bultosMes),
      gananciaMes,
      promedioDia,
      promedioGanancia,
      margenPct,
    };
  },

  async getCCCustomerDetail(customerId: number, startDate: string, endDate: string) {
    const [yearStr, monthStr] = startDate.split("-");
    const month = parseInt(monthStr);
    const year = parseInt(yearStr);

    const c = await this.getCustomer(customerId);
    if (!c) return null;

    // ── Child detection: redirect to parent ──────────────────────────────────────
    if (c.parentCustomerId != null) {
      const parent = await this.getCustomer(c.parentCustomerId);
      return { isChild: true, parentId: c.parentCustomerId, parentName: parent?.name ?? "" };
    }

    // ── Parent detection: collect all subsidiary IDs ──────────────────────────────
    const children = await this.getCustomerChildren(customerId);
    const allIds = [customerId, ...children.map((ch) => ch.id)];
    const isParent = children.length > 0;
    const allCustomersMap = new Map<number, Customer>([
      [customerId, c],
      ...children.map((ch) => [ch.id, ch] as [number, Customer]),
    ]);

    const [itemsInPeriod, itemsBefore] = await Promise.all([
      this._getApprovedItems(undefined, startDate, endDate),
      this._getApprovedItems(startDate),
    ]);

    const myItemsInPeriod = itemsInPeriod.filter((i) => allIds.includes(i.customerId));
    const myItemsBefore = itemsBefore.filter((i) => allIds.includes(i.customerId));

    const facturacionSoloPedidos = Math.round(myItemsInPeriod.reduce((s, i) => {
      const cust = allCustomersMap.get(i.customerId);
      return s + itemBilling(i, hasIvaOn(cust ?? c, i.orderDate, i.ivaOverride));
    }, 0));
    const facturacionBeforeSoloPedidos = Math.round(myItemsBefore.reduce((s, i) => {
      const cust = allCustomersMap.get(i.customerId);
      return s + itemBilling(i, hasIvaOn(cust ?? c, i.orderDate, i.ivaOverride));
    }, 0));
    // 15/12: notas de débito/crédito del grupo (ND suma, NC resta) entran en la facturación
    const [notasInMap, notasBeforeMap] = await Promise.all([this.notasNetoPorCliente(startDate, endDate), this.notasNetoPorCliente(undefined, startDate)]);
    const notasIn = Math.round(allIds.reduce((s, id) => s + (notasInMap.get(id) ?? 0), 0));
    const notasBefore = Math.round(allIds.reduce((s, id) => s + (notasBeforeMap.get(id) ?? 0), 0));
    const facturacionBefore = facturacionBeforeSoloPedidos + notasBefore;
    const facturacion = facturacionSoloPedidos + notasIn;

    // Multi-ID raw SQL queries (allIds are validated integers from DB)
    const idArr = allIds.join(",");
    const [paymentsIn, paymentsBef, withholdingsIn, withholdingsBef, ordersInPeriod] = await Promise.all([
      db.execute(drizzleSql.raw(`
        SELECT p.*, (
          SELECT STRING_AGG(o2.folio, ', ' ORDER BY o2.folio)
          FROM payment_order_links pol
          JOIN orders o2 ON o2.id = pol.order_id
          WHERE pol.payment_id = p.id
        ) AS "orderFolio"
        FROM payments p
        WHERE p.customer_id = ANY(ARRAY[${idArr}]::int[])
          AND p.date >= '${startDate}' AND p.date < '${endDate}'
          AND p.method != 'RETENCION'
        ORDER BY p.date DESC
      `)),
      db.execute(drizzleSql.raw(`
        SELECT * FROM payments
        WHERE customer_id = ANY(ARRAY[${idArr}]::int[])
          AND date < '${startDate}'
          AND method != 'RETENCION'
      `)),
      db.execute(drizzleSql.raw(`
        SELECT * FROM payments
        WHERE customer_id = ANY(ARRAY[${idArr}]::int[])
          AND date >= '${startDate}' AND date < '${endDate}'
          AND method = 'RETENCION'
      `)),
      db.execute(drizzleSql.raw(`
        SELECT * FROM payments
        WHERE customer_id = ANY(ARRAY[${idArr}]::int[])
          AND date < '${startDate}'
          AND method = 'RETENCION'
      `)),
      db.execute(drizzleSql.raw(`
        SELECT o.id, o.folio, o.order_date::text AS "orderDate", o.total::text AS total,
               o.invoice_number AS "invoiceNumber", o.customer_id AS "customerId",
               o.remito_num AS "remitoNum"
        FROM orders o
        WHERE o.customer_id = ANY(ARRAY[${idArr}]::int[])
          AND o.status = 'approved'
          AND o.order_date >= '${startDate}'::date
          AND o.order_date < '${endDate}'::date
        ORDER BY o.order_date DESC
      `)),
    ]);

    // Adjuntar las líneas de cada pago compuesto (payment_lines) → desglose de métodos en la CC
    const payIds = (paymentsIn.rows as any[]).map((p) => Number(p.id)).filter((n) => !isNaN(n));
    if (payIds.length > 0) {
      const linesRows = (await db.execute(drizzleSql.raw(`
        SELECT payment_id, method, amount::numeric AS amount
        FROM payment_lines
        WHERE payment_id = ANY(ARRAY[${payIds.join(",")}]::int[])
        ORDER BY id
      `))).rows as any[];
      const linesByPay = new Map<number, { method: string; amount: number }[]>();
      for (const l of linesRows) {
        const pid = Number(l.payment_id);
        if (!linesByPay.has(pid)) linesByPay.set(pid, []);
        linesByPay.get(pid)!.push({ method: String(l.method), amount: Math.round(Number(l.amount)) });
      }
      for (const p of paymentsIn.rows as any[]) {
        (p as any).lines = linesByPay.get(Number(p.id)) ?? [];
      }

      // Detalle para el desplegable del cobro: facturas/remitos pagados (con monto aplicado)
      // + cheques (número + fecha de cobro). Solo lectura.
      const appliedRows = (await db.execute(drizzleSql.raw(`
        SELECT pol.payment_id, o.folio, o.remito_num AS "remitoNum",
               o.invoice_number AS "invoiceNumber", pol.amount_applied::numeric AS "amountApplied"
        FROM payment_order_links pol
        JOIN orders o ON o.id = pol.order_id
        WHERE pol.payment_id = ANY(ARRAY[${payIds.join(",")}]::int[])
        ORDER BY o.remito_num, o.folio
      `))).rows as any[];
      const appliedByPay = new Map<number, any[]>();
      for (const a of appliedRows) {
        const pid = Number(a.payment_id);
        if (!appliedByPay.has(pid)) appliedByPay.set(pid, []);
        appliedByPay.get(pid)!.push({
          folio: a.folio, remitoNum: a.remitoNum, invoiceNumber: a.invoiceNumber,
          amountApplied: a.amountApplied != null ? Math.round(Number(a.amountApplied)) : null,
        });
      }
      // Notas de débito/crédito vinculadas al cobro (ND: plata que fue a la nota; NC: crédito usado, negativo)
      const notaRows = (await db.execute(drizzleSql.raw(`
        SELECT l.payment_id, n.tipo, n.numero, l.amount_applied::numeric AS "amountApplied"
        FROM payment_nota_links l JOIN cc_notas n ON n.id = l.nota_id
        WHERE l.payment_id = ANY(ARRAY[${payIds.join(",")}]::int[])
        ORDER BY n.fecha, n.id
      `))).rows as any[];
      for (const a of notaRows) {
        const pid = Number(a.payment_id);
        if (!appliedByPay.has(pid)) appliedByPay.set(pid, []);
        appliedByPay.get(pid)!.push({
          folio: `${a.tipo === "NC" ? "Nota de crédito" : "Nota de débito"} ${a.numero}`, remitoNum: null, invoiceNumber: null,
          amountApplied: a.amountApplied != null ? Math.round(Number(a.amountApplied)) : null,
        });
      }
      // Cheques del pago: por vínculo directo (cheques.payment_id) o vía línea (payment_lines.cheque_id)
      const chequeRows = (await db.execute(drizzleSql.raw(`
        SELECT ch.id, ch.numero, ch.fecha_cobro::text AS "fechaCobro", ch.monto::numeric AS monto,
               COALESCE(ch.payment_id, pl.payment_id) AS "paymentId"
        FROM cheques ch
        LEFT JOIN payment_lines pl ON pl.cheque_id = ch.id
        WHERE ch.payment_id = ANY(ARRAY[${payIds.join(",")}]::int[])
           OR pl.payment_id = ANY(ARRAY[${payIds.join(",")}]::int[])
      `))).rows as any[];
      const chequesByPay = new Map<number, any[]>();
      const seenCheque = new Set<string>();
      for (const ch of chequeRows) {
        const pid = Number(ch.paymentId);
        const key = `${pid}:${ch.id}`;
        if (seenCheque.has(key)) continue;
        seenCheque.add(key);
        if (!chequesByPay.has(pid)) chequesByPay.set(pid, []);
        chequesByPay.get(pid)!.push({
          numero: ch.numero ?? null, fechaCobro: ch.fechaCobro,
          monto: ch.monto != null ? Math.round(Number(ch.monto)) : null,
        });
      }
      for (const p of paymentsIn.rows as any[]) {
        (p as any).appliedOrders = appliedByPay.get(Number(p.id)) ?? [];
        (p as any).chequeDetails = chequesByPay.get(Number(p.id)) ?? [];
      }
    }

    // Opening balance: sum across all IDs
    const openingBalance = allIds.reduce((s, id) => {
      const cust = allCustomersMap.get(id);
      return s + parseFloat(cust?.openingBalance ?? "0");
    }, 0);
    const cobranzaBefore = (paymentsBef.rows as any[]).reduce((s, p) => s + parseFloat(p.amount ?? "0"), 0);
    const retencionBefore = (withholdingsBef.rows as any[]).reduce((s, w) => s + parseFloat(w.amount ?? "0"), 0);
    const saldoMesAnterior = Math.round(openingBalance + facturacionBefore - cobranzaBefore - retencionBefore);

    const cobranza = Math.round((paymentsIn.rows as any[]).reduce((s, p) => s + parseFloat(p.amount ?? "0"), 0));
    const retenciones = Math.round((withholdingsIn.rows as any[]).reduce((s, w) => s + parseFloat(w.amount ?? "0"), 0));
    const saldo = saldoMesAnterior + facturacion - cobranza - retenciones;

    // Compute billing per order (IVA-adjusted)
    const orderBillingMap = new Map<number, number>();
    for (const item of myItemsInPeriod) {
      const cust = allCustomersMap.get(item.customerId);
      orderBillingMap.set(item.orderId, (orderBillingMap.get(item.orderId) ?? 0) + itemBilling(item, hasIvaOn(cust ?? c, item.orderDate, item.ivaOverride)));
    }

    // isPaid via running balance (consistente con getPendingOrdersForCustomer)
    const pendingOrders = await this.getPendingOrdersForCustomer(customerId);
    const pendingOrderIds = new Set(pendingOrders.map((o) => o.id));
    const pendingCreditByOrder = new Map(pendingOrders.map((o) => [o.id, parseFloat(o.paidAmount ?? "0")]));

    const ordersWithBilling = (ordersInPeriod.rows as any[]).map((o) => {
      const billingTotal = Math.round(orderBillingMap.get(o.id) ?? parseFloat(o.total ?? "0"));
      const isPaid = !pendingOrderIds.has(o.id);
      const paidAmount = isPaid ? billingTotal : Math.round(pendingCreditByOrder.get(o.id) ?? 0);
      return {
        id: o.id,
        folio: o.folio,
        remitoNum: o.remitoNum ?? null,
        orderDate: o.orderDate,
        total: billingTotal,
        invoiceNumber: o.invoiceNumber ?? null,
        customerId: o.customerId ?? null,
        paidAmount,
        isPaid,
      };
    });

    // Per-subsidiary breakdown (only for parent customers)
    const subsidiaries = isParent ? allIds.map((cid) => {
      const cust = allCustomersMap.get(cid)!;
      const cidItemsIn = myItemsInPeriod.filter((i) => i.customerId === cid);
      const cidItemsBef = myItemsBefore.filter((i) => i.customerId === cid);
      const cidFact = Math.round(cidItemsIn.reduce((s, i) => s + itemBilling(i, hasIvaOn(cust, i.orderDate, i.ivaOverride)), 0));
      const cidFactBef = Math.round(cidItemsBef.reduce((s, i) => s + itemBilling(i, hasIvaOn(cust, i.orderDate, i.ivaOverride)), 0));
      const cidPayIn = (paymentsIn.rows as any[]).filter((p) => Number(p.customer_id) === cid).reduce((s, p) => s + parseFloat(p.amount ?? "0"), 0);
      const cidPayBef = (paymentsBef.rows as any[]).filter((p) => Number(p.customer_id) === cid).reduce((s, p) => s + parseFloat(p.amount ?? "0"), 0);
      const cidWitIn = (withholdingsIn.rows as any[]).filter((w) => Number(w.customer_id) === cid).reduce((s, w) => s + parseFloat(w.amount ?? "0"), 0);
      const cidWitBef = (withholdingsBef.rows as any[]).filter((w) => Number(w.customer_id) === cid).reduce((s, w) => s + parseFloat(w.amount ?? "0"), 0);
      const cidOpenBal = parseFloat(cust.openingBalance ?? "0");
      const cidNotasIn = Math.round(notasInMap.get(cid) ?? 0), cidNotasBef = Math.round(notasBeforeMap.get(cid) ?? 0);
      const cidSaldoBef = Math.round(cidOpenBal + cidFactBef + cidNotasBef - cidPayBef - cidWitBef);
      const cidSaldo = cidSaldoBef + cidFact + cidNotasIn - Math.round(cidPayIn) - Math.round(cidWitIn);
      return {
        customerId: cid,
        customerName: cust.name,
        facturacion: cidFact + cidNotasIn,
        cobranza: Math.round(cidPayIn),
        saldo: cidSaldo,
      };
    }) : [];

    return {
      customer: c,
      month,
      year,
      saldoMesAnterior,
      facturacion,
      cobranza,
      retenciones,
      saldo,
      orders: ordersWithBilling,
      payments: paymentsIn.rows,
      withholdings: withholdingsIn.rows,
      isParent,
      subsidiaries,
    };
  },

  // Returns the most recently used unit per product (from order_items history)
  async getProductUnitHistory(): Promise<{ productId: number; unit: string }[]> {
    const rows = await db.execute(drizzleSql`
      SELECT DISTINCT ON (product_id) product_id AS "productId", unit
      FROM order_items
      WHERE product_id IS NOT NULL
      ORDER BY product_id, id DESC
    `);
    return (rows.rows as any[]).map((r) => ({
      productId: Number(r.productId),
      unit: r.unit as string,
    }));
  },

  // ─── A-04 IA en Carga Pedido: contexto para /api/orders/interpret ────────────

  /**
   * Catálogo activo con sus unidades vendibles (ordenado por nombre, determinístico).
   * Unidades = product_units activas ∪ unidades realmente vendidas en los últimos 180 días:
   * desde la consolidación de stock en una sola unidad base, los envases (BOLSA, CAJON…) quedaron
   * is_active=false en product_units pero se siguen vendiendo (PAPA LAVADA en BOLSA: 488 líneas en 180 días).
   */
  async getActiveCatalogWithUnits(): Promise<{ id: number; name: string; category: string | null; units: string[] }[]> {
    const rows = await db.execute(drizzleSql`
      WITH u AS (
        SELECT product_id, unit FROM product_units WHERE is_active
        UNION
        SELECT oi.product_id, oi.unit FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        WHERE oi.product_id IS NOT NULL AND o.status <> 'cancelled'
          AND o.order_date >= now() - interval '180 days'
      )
      SELECT p.id, p.name, p.category,
             COALESCE(array_agg(u.unit ORDER BY u.unit) FILTER (WHERE u.unit IS NOT NULL), '{}') AS units
      FROM products p
      LEFT JOIN u ON u.product_id = p.id
      WHERE p.active
      GROUP BY p.id, p.name, p.category
      ORDER BY p.name, p.id
    `);
    return (rows.rows as any[]).map((r) => ({
      id: Number(r.id), name: r.name as string, category: (r.category as string) ?? null,
      units: (r.units as string[]) ?? [],
    }));
  },

  /** Unidad más usada por producto en todos los pedidos de los últimos `days` días (respaldo global). */
  async getGlobalMostUsedUnits(days = 180): Promise<{ productId: number; unit: string }[]> {
    const rows = await db.execute(drizzleSql`
      SELECT DISTINCT ON (oi.product_id) oi.product_id AS "productId", oi.unit
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.product_id IS NOT NULL
        AND o.status <> 'cancelled'
        AND o.order_date >= now() - make_interval(days => ${days}::int)
      GROUP BY oi.product_id, oi.unit
      ORDER BY oi.product_id, count(*) DESC, oi.unit
    `);
    return (rows.rows as any[]).map((r) => ({ productId: Number(r.productId), unit: r.unit as string }));
  },

  /**
   * Historial de compra de UN cliente (y sus sedes, si es padre): producto + unidad, veces y última fecha.
   * `before` ('YYYY-MM-DD') corta el historial (order_date < before): lo usa la prueba offline para no
   * "ver" el pedido que se está tratando de adivinar. En producción no se pasa.
   */
  async getCustomerProductHistory(customerId: number, opts: { days?: number; before?: string } = {}):
    Promise<{ productId: number; unit: string; times: number; lastDate: string; lastDates: string[]; lastQuantity: number | null }[]> {
    const days = opts.days ?? 180;
    const before = opts.before && /^\d{4}-\d{2}-\d{2}$/.test(opts.before) ? opts.before : null;
    // lastDates: las 5 fechas más recientes en que compró ese producto+unidad (para la regla de variantes:
    // "la que más se repite en los últimos 5 pedidos con ese producto; empate → la más reciente").
    // lastQuantity: cantidad de la última vez (para "como siempre" / "un poco"). 25/11: sin contar renglones que el bot
    // dejó en duda y nadie corrigió (duda_bot): "una ramita" cargada como 1 kg no debe enseñar que una ramita es 1 kg.
    const rows = await db.execute(drizzleSql`
      SELECT oi.product_id AS "productId", oi.unit, count(*)::int AS times,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS "lastDate",
             (array_agg(DISTINCT to_char(o.order_date, 'YYYY-MM-DD') ORDER BY to_char(o.order_date, 'YYYY-MM-DD') DESC))[1:5] AS "lastDates",
             (array_agg(oi.quantity::float ORDER BY o.order_date DESC, oi.id DESC) FILTER (WHERE oi.duda_bot IS NOT TRUE))[1] AS "lastQuantity"
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      WHERE oi.product_id IS NOT NULL
        AND (o.customer_id = ${customerId} OR o.customer_id IN (SELECT id FROM customers WHERE parent_customer_id = ${customerId}))
        AND o.status <> 'cancelled'
        AND o.order_date >= ${before ? drizzleSql`${before}::date` : drizzleSql`now()`} - make_interval(days => ${days}::int)
        ${before ? drizzleSql`AND o.order_date < ${before}::date` : drizzleSql``}
      GROUP BY oi.product_id, oi.unit
      ORDER BY count(*) DESC, max(o.order_date) DESC
    `);
    return (rows.rows as any[]).map((r) => ({
      productId: Number(r.productId), unit: r.unit as string, times: Number(r.times), lastDate: r.lastDate as string,
      lastDates: (r.lastDates as string[]) ?? [], lastQuantity: r.lastQuantity == null ? null : Number(r.lastQuantity),
    }));
  },

  // ─── A-12: reglas del equipo para el bot ───────────────────────────────────────
  async getBotRules(customerId?: number | null): Promise<{ id: number; scope: string; customerId: number | null; rule: string; source: string }[]> {
    const rows = await db.select().from(botRules).where(eq(botRules.active, true)).orderBy(asc(botRules.id));
    return rows.filter((r) => r.scope === "general" || (customerId != null && r.customerId === customerId))
      .map((r) => ({ id: r.id, scope: r.scope, customerId: r.customerId ?? null, rule: r.rule, source: r.source }));
  },
  async addBotRule(data: { scope: "general" | "cliente"; customerId?: number | null; rule: string; source?: string }): Promise<{ id: number } | null> {
    const rule = data.rule.replace(/\s+/g, " ").trim().slice(0, 500);
    if (!rule) return null;
    const [row] = await db.insert(botRules).values({ scope: data.scope, customerId: data.scope === "cliente" ? data.customerId ?? null : null, rule, source: data.source ?? "manual" }).returning({ id: botRules.id });
    return row;
  },
  async deleteBotRule(id: number): Promise<void> {
    await db.update(botRules).set({ active: false }).where(eq(botRules.id, id));
  },

  // ─── A-01: bandeja de entrada del agente ───────────────────────────────────────
  async upsertWaInbox(data: { wamid: string | null; phone: string; profileName?: string | null; type?: string | null; text?: string | null; receivedAt?: Date | null; kind?: string | null; customerId?: number | null; orderId?: number | null; acciones?: unknown }): Promise<void> {
    const values = { wamid: data.wamid, phone: data.phone, profileName: data.profileName ?? null, type: data.type ?? null, text: data.text ?? null, receivedAt: data.receivedAt ?? null, kind: data.kind ?? null, customerId: data.customerId ?? null, orderId: data.orderId ?? null, acciones: data.acciones ?? null };
    if (data.wamid) {
      await db.insert(waInbox).values(values).onConflictDoUpdate({ target: waInbox.wamid, set: { kind: values.kind, customerId: values.customerId, orderId: values.orderId, acciones: values.acciones } });
    } else await db.insert(waInbox).values(values);
  },

  /**
   * Reserva un envío al cliente (candado anti-repetición, 14/10: "nunca más de un mensaje"). Atómico: la clave es única,
   * así dos procesos no pueden reservar la misma. Además, nunca dos envíos al mismo teléfono con menos de 2 minutos.
   */
  async reserveClientSend(data: { clave: string; phone: string; orderId?: number | null; kind?: string | null }): Promise<{ ok: boolean; motivo: string | null }> {
    // (21/10) Se quitó la regla "nunca dos mensajes en 2 minutos": bloqueaba la respuesta legítima al segundo mensaje de una charla.
    // La clave única alcanza para que un mismo aviso nunca salga dos veces.
    const ins = await db.execute(drizzleSql`
      INSERT INTO wa_client_sends (clave, phone, order_id, kind) VALUES (${data.clave}, ${data.phone}, ${data.orderId ?? null}, ${data.kind ?? null})
      ON CONFLICT (clave) DO NOTHING RETURNING id`);
    if ((ins.rows as any[]).length) return { ok: true, motivo: null };
    return { ok: false, motivo: `ya se envió antes (${data.clave})` };
  },

  /** Última confirmación ("pedido recibido" / "producto agregado") que el bot le mandó a este teléfono por este pedido. Candado anti-repetición. */
  async getLastClientConfirmation(phone: string, orderId: number): Promise<{ at: string; kind: string } | null> {
    const r = await db.execute(drizzleSql`
      SELECT created_at AS at, acciones::text AS acc FROM wa_inbox
      WHERE phone = ${phone} AND order_id = ${orderId} AND acciones::text LIKE '%respondido:%'
      ORDER BY created_at DESC LIMIT 1`);
    const row = (r.rows as any[])[0];
    if (!row) return null;
    return { at: new Date(row.at).toISOString(), kind: String(row.acc).includes("producto agregado") ? "agregado" : "pedido" };
  },

  /** Borradores abiertos de un cliente (fecha ≥ hoy, hora Argentina) con sus renglones: contexto para el clasificador del bot (21/10). */
  async getOpenDraftsForBot(customerId: number, hoyISO: string): Promise<{ id: number; folio: string; remitoNum: number | null; date: string; createdAt: Date; items: { name: string | null; quantity: number; unit: string }[] }[]> {
    const os = await db.execute(drizzleSql`
      SELECT id, folio, remito_num AS "remitoNum", to_char(order_date, 'YYYY-MM-DD') AS date, created_at AS "createdAt"
      FROM orders WHERE customer_id = ${customerId} AND status = 'draft' AND order_date::date >= ${hoyISO}::date ORDER BY order_date, id`);
    const out = [];
    for (const o of os.rows as any[]) {
      const its = await db.execute(drizzleSql`SELECT COALESCE(p.name, oi.raw_product_name) AS name, oi.quantity::float AS quantity, oi.unit FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ${o.id} ORDER BY oi.id`);
      out.push({ id: Number(o.id), folio: o.folio, remitoNum: o.remitoNum == null ? null : Number(o.remitoNum), date: o.date, createdAt: o.createdAt, items: (its.rows as any[]).map((r) => ({ name: r.name ?? null, quantity: Number(r.quantity), unit: r.unit })) });
    }
    return out;
  },
  /** Conversación reciente de un teléfono: lo que mandó el cliente (wa_inbox) y lo que le respondió el bot (wa_outbound con texto),
   *  en orden cronológico. Para que el bot entienda el contexto ("Y el cabutia" después de "¿cuánto está la calabaza?"). */
  async getRecentInboxForPhone(phone: string, horas = 6): Promise<{ id: number; dir: "in" | "out"; receivedAt: Date | null; kind: string | null; orderId: number | null; text: string | null }[]> {
    const inn = await db.execute(drizzleSql`
      SELECT id, received_at AS "receivedAt", kind, order_id AS "orderId", text FROM wa_inbox
      WHERE phone = ${phone} AND created_at > NOW() - (${horas} || ' hours')::interval ORDER BY received_at DESC NULLS LAST, id DESC LIMIT 12`);
    const out = await db.execute(drizzleSql`
      SELECT id, COALESCE(sent_at, created_at) AS "receivedAt", kind, ref_id AS "orderId", text FROM wa_outbound
      WHERE phone = ${phone} AND status = 'sent' AND text IS NOT NULL AND created_at > NOW() - (${horas} || ' hours')::interval ORDER BY created_at DESC LIMIT 12`);
    const all = [
      ...(inn.rows as any[]).map((r) => ({ id: Number(r.id), dir: "in" as const, receivedAt: r.receivedAt, kind: r.kind ?? null, orderId: r.orderId == null ? null : Number(r.orderId), text: r.text ?? null })),
      ...(out.rows as any[]).map((r) => ({ id: Number(r.id), dir: "out" as const, receivedAt: r.receivedAt, kind: r.kind ?? null, orderId: r.orderId ? Number(r.orderId) : null, text: r.text ?? null })),
    ];
    all.sort((a, b) => (a.receivedAt ? new Date(a.receivedAt).getTime() : 0) - (b.receivedAt ? new Date(b.receivedAt).getTime() : 0));
    return all.slice(-16);
  },
  /** Precios que ve el bot para contestar consultas: últimos precios cobrados a este cliente (y su grupo) por producto y unidad, y la Lista de Precios. */
  async getPricesForBot(customerId: number): Promise<{ ultimos: { productId: number; name: string; unit: string; price: number; date: string }[]; lista: { name: string; category: string; cajon: number; kg: number }[] }> {
    const peerIds = await this._getGroupPeerIds(customerId);
    const ids = drizzleSql.join([customerId, ...peerIds].map((id) => drizzleSql`${id}`), drizzleSql`, `);
    const u = await db.execute(drizzleSql`
      SELECT DISTINCT ON (oi.product_id, oi.unit) oi.product_id AS "productId", p.name, oi.unit, oi.price_per_unit::float AS price, to_char(o.order_date, 'YYYY-MM-DD') AS date
      FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN products p ON p.id = oi.product_id
      WHERE o.customer_id IN (${ids}) AND o.status = 'approved' AND oi.price_per_unit IS NOT NULL AND oi.price_per_unit > 0 AND o.order_date > NOW() - INTERVAL '120 days'
      ORDER BY oi.product_id, oi.unit, o.order_date DESC, oi.id DESC`);
    const l = await db.execute(drizzleSql`SELECT product_name AS name, category, price_per_cajon::float AS cajon, price_per_kg::float AS kg FROM price_list_items WHERE active ORDER BY category, sort_order, id`);
    return { ultimos: (u.rows as any[]).map((r) => ({ productId: Number(r.productId), name: r.name, unit: r.unit, price: Number(r.price), date: r.date })), lista: (l.rows as any[]).map((r) => ({ name: r.name, category: r.category, cajon: Number(r.cajon), kg: Number(r.kg) })) };
  },

  /** Renglones del borrador del día de un cliente (para que el bot pueda quitar/cambiar por mensaje). */
  async getDraftItemsForBot(orderId: number): Promise<{ orderId: number; status: string; items: { id: number; productId: number | null; name: string | null; unit: string; quantity: number; parseStatus: string | null }[] } | null> {
    const [o] = await db.select({ id: orders.id, status: orders.status }).from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!o) return null;
    const rows = await db.execute(drizzleSql`SELECT oi.id, oi.product_id AS "productId", p.name, oi.unit, oi.quantity::float AS quantity, oi.parse_status AS "parseStatus" FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ${orderId} ORDER BY oi.id`);
    return { orderId: o.id, status: o.status, items: (rows.rows as any[]).map((r) => ({ id: Number(r.id), productId: r.productId == null ? null : Number(r.productId), name: r.name ?? null, unit: r.unit, quantity: Number(r.quantity), parseStatus: r.parseStatus ?? null })) };
  },

  /** Cambiar la fecha de entrega de un borrador (el equipo confirmó "es para hoy"). */
  async botSetOrderDate(orderId: number, date: string): Promise<{ ok: boolean; note: string }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, note: "fecha inválida" };
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!o) return { ok: false, note: "El pedido no existe" };
    if (o.status !== "draft") return { ok: false, note: `El pedido ${o.folio} ya está ${o.status}` };
    // Misma hora interna que usa /intake (new Date('YYYY-MM-DD') = medianoche UTC) para que se vea bien en Pedidos
    await db.update(orders).set({ orderDate: new Date(date) }).where(eq(orders.id, orderId));
    return { ok: true, note: `fecha ${date}` };
  },

  /** 25/11: el equipo respondió "mañana/no" a "¿lo hacemos hoy?": el borrador del bot se cancela (no toca stock ni CC). */
  async botCancelOrder(orderId: number, motivo: string): Promise<{ ok: boolean; note: string }> {
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!o) return { ok: false, note: "El pedido no existe" };
    if (o.status !== "draft") return { ok: false, note: `El pedido ${o.folio} ya está ${o.status}` };
    const nota = `• Cancelado por el bot: ${motivo}`;
    await db.update(orders).set({ status: "cancelled", notes: [o.notes?.trim() || "", nota].filter(Boolean).join("\n") }).where(eq(orders.id, orderId));
    return { ok: true, note: `pedido ${o.folio} cancelado` };
  },

  /** "Pasar pedido" (Joaquín, 19/10): mover la fecha de entrega de un pedido en borrador o aprobado (no facturado). */
  async updateOrderDate(orderId: number, date: string): Promise<{ ok: boolean; note: string }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, note: "Fecha inválida" };
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!o) return { ok: false, note: "El pedido no existe" };
    if (o.invoiceNumber) return { ok: false, note: `El pedido ${o.folio} ya está facturado (${o.invoiceNumber}): no se puede cambiar la fecha` };
    if (o.status === "cancelled") return { ok: false, note: "El pedido está cancelado" };
    await db.update(orders).set({ orderDate: new Date(date) }).where(eq(orders.id, orderId));
    return { ok: true, note: `Pedido ${o.folio} pasado al ${date.split("-").reverse().join("/")}` };
  },

  /** Quitar o cambiar un renglón por pedido del cliente (solo borradores). */
  async botEditItem(orderId: number, itemId: number, action: "remove" | "set", patch: { quantity?: number; unit?: string } = {}): Promise<{ ok: boolean; note: string }> {
    const [o] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!o) return { ok: false, note: "El pedido no existe" };
    if (o.status !== "draft") return { ok: false, note: `El pedido ${o.folio} ya está ${o.status === "approved" ? "aprobado" : o.status}` };
    const [it] = await db.select().from(orderItems).where(and(eq(orderItems.id, itemId), eq(orderItems.orderId, orderId))).limit(1);
    if (!it) return { ok: false, note: "El renglón no está en el pedido" };
    if (action === "remove") { await this.deleteOrderItem(orderId, itemId); return { ok: true, note: "renglón eliminado" }; }
    const p: { quantity?: string; unit?: string } = {};
    if (patch.quantity != null) p.quantity = String(patch.quantity);
    if (patch.unit) p.unit = patch.unit;
    await this.updateOrderItem(orderId, itemId, p, o.customerId);
    await db.update(orderItems).set({ parseStatus: "ok" }).where(eq(orderItems.id, itemId));
    return { ok: true, note: `renglón actualizado ${JSON.stringify(p)}` };
  },

  // ─── A-12: alias por cliente ("Álvarez" = BONAFIDE (GORRITI)) ────────────────
  async getAliasesFor(customerIds: number[]): Promise<Map<number, string[]>> {
    const m = new Map<number, string[]>();
    if (!customerIds.length) return m;
    const rows = await db.select().from(customerAliases).where(inArray(customerAliases.customerId, customerIds)).orderBy(asc(customerAliases.id));
    for (const r of rows) { if (!m.has(r.customerId)) m.set(r.customerId, []); m.get(r.customerId)!.push(r.alias); }
    return m;
  },

  async addCustomerAlias(customerId: number, alias: string, source = "manual"): Promise<{ id: number; alias: string } | null> {
    const a = alias.replace(/\s+/g, " ").trim().slice(0, 80);
    if (!a) return null;
    const [row] = await db.insert(customerAliases).values({ customerId, alias: a, source })
      .onConflictDoNothing({ target: [customerAliases.customerId, customerAliases.alias] }).returning();
    return row ? { id: row.id, alias: row.alias } : null;
  },

  async deleteCustomerAlias(id: number): Promise<void> {
    await db.delete(customerAliases).where(eq(customerAliases.id, id));
  },

  // ─── A-12/A-05: memoria por cliente ("un poco de perejil" = 1 ATADO) ─────────
  async getCustomerMemory(customerId: number): Promise<{ productId: number; hint: string; quantity: number; unit: string }[]> {
    const rows = await db.select().from(customerProductMemory).where(eq(customerProductMemory.customerId, customerId)).orderBy(desc(customerProductMemory.updatedAt));
    return rows.map((r) => ({ productId: r.productId, hint: r.hint, quantity: Number(r.quantity), unit: r.unit, source: r.source ?? undefined }));
  },

  async upsertCustomerMemory(data: { customerId: number; productId: number; hint: string; quantity: number; unit: string; source?: string }): Promise<void> {
    const hint = data.hint.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!hint) return;
    await db.insert(customerProductMemory)
      .values({ customerId: data.customerId, productId: data.productId, hint, quantity: String(data.quantity), unit: data.unit, source: data.source ?? "respuesta" })
      .onConflictDoUpdate({ target: [customerProductMemory.customerId, customerProductMemory.productId, customerProductMemory.hint], set: { quantity: String(data.quantity), unit: data.unit, source: data.source ?? "respuesta", updatedAt: new Date() } });
  },

  /** Última línea (cantidad y unidad) que el cliente pidió de un producto: para "como siempre". */
  async getLastLineForCustomer(customerId: number, productId: number): Promise<{ quantity: number; unit: string; date: string } | null> {
    const rows = await db.execute(drizzleSql`
      SELECT oi.quantity::float AS quantity, oi.unit, to_char(o.order_date, 'YYYY-MM-DD') AS date
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.customer_id = ${customerId} AND oi.product_id = ${productId} AND o.status <> 'cancelled' AND oi.parse_status IS DISTINCT FROM 'duda' AND oi.duda_bot IS NOT TRUE
      ORDER BY o.order_date DESC, oi.id DESC LIMIT 1`);
    const r = (rows.rows as any[])[0];
    return r ? { quantity: Number(r.quantity), unit: r.unit, date: r.date } : null;
  },

  /** A-12: dejar en la nota del pedido lo que el cliente respondió y no se pudo aplicar. */
  async appendOrderNote(orderId: number, note: string): Promise<void> {
    await db.execute(drizzleSql`UPDATE orders SET notes = NULLIF(TRIM(coalesce(notes, '') || E'\n' || ${note}), '') WHERE id = ${orderId}`);
  },

  async createIntakeLog(data: {
    userId: number | null; customerId: number; source: string; rawText: string | null; hadImage: boolean;
    model: string; inputTokens: number | null; outputTokens: number | null; proposal: unknown; externalId?: string | null;
    cacheReadTokens?: number | null; cacheWriteTokens?: number | null;
  }): Promise<number> {
    const [row] = await db.insert(orderIntakeLogs).values(data).returning({ id: orderIntakeLogs.id });
    return row.id;
  },

  /** A-01: idempotencia ante reintentos del webhook (mismo wamid → misma propuesta). */
  async getIntakeLog(id: number): Promise<OrderIntakeLog | undefined> {
    const [row] = await db.select().from(orderIntakeLogs).where(eq(orderIntakeLogs.id, id)).limit(1);
    return row;
  },

  async getIntakeLogByExternalId(externalId: string): Promise<OrderIntakeLog | undefined> {
    const [row] = await db.select().from(orderIntakeLogs).where(eq(orderIntakeLogs.externalId, externalId)).limit(1);
    return row;
  },

  // ─── A-01: teléfonos de pedido (customer_contacts) ───────────────────────────
  async getCustomerContacts(customerId: number): Promise<CustomerContact[]> {
    return db.select().from(customerContacts).where(eq(customerContacts.customerId, customerId)).orderBy(asc(customerContacts.id));
  },

  async createCustomerContact(data: { customerId: number; phone: string; name?: string | null; origin?: string }): Promise<CustomerContact> {
    const [row] = await db.insert(customerContacts)
      .values({ customerId: data.customerId, phone: data.phone, name: data.name ?? null, origin: data.origin ?? "manual" })
      .onConflictDoUpdate({ target: [customerContacts.customerId, customerContacts.phone], set: { name: data.name ?? null } })
      .returning();
    return row;
  },

  // ─── A-13: configuración general (interruptores) ───
  async getSetting<T = unknown>(key: string): Promise<T | undefined> {
    const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key)).limit(1);
    return row ? (row.value as T) : undefined;
  },
  async getSettings(): Promise<Record<string, unknown>> {
    const rows = await db.select().from(appSettings);
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  },
  async setSetting(key: string, value: unknown): Promise<void> {
    await db.insert(appSettings).values({ key, value: value as any, updatedAt: new Date() })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: value as any, updatedAt: new Date() } });
  },

  // ─── A-13: plantillas de mensajes ───
  async ensureMessageTemplate(t: { key: string; label: string; text: string; hasDocument: boolean }): Promise<void> {
    await db.insert(messageTemplates).values({ key: t.key, label: t.label, text: t.text, hasDocument: t.hasDocument }).onConflictDoNothing();
  },
  async listMessageTemplates(): Promise<MessageTemplateRow[]> {
    return db.select().from(messageTemplates).orderBy(asc(messageTemplates.key));
  },
  async getMessageTemplate(key: string): Promise<MessageTemplateRow | undefined> {
    const [row] = await db.select().from(messageTemplates).where(eq(messageTemplates.key, key)).limit(1);
    return row;
  },
  async updateMessageTemplate(key: string, data: Partial<{ text: string; version: number; approvedName: string | null; pendingName: string | null; pendingStatus: string | null; pendingReason: string | null }>): Promise<void> {
    await db.update(messageTemplates).set({ ...data, updatedAt: new Date() }).where(eq(messageTemplates.key, key));
  },

  // ─── A-15: costos ───
  async addAiUsage(d: { source: string; model?: string | null; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; customerId?: number | null; phone?: string | null }): Promise<void> {
    await db.insert(aiUsage).values({ source: d.source, model: d.model ?? null, inputTokens: d.inputTokens, outputTokens: d.outputTokens, cacheReadTokens: d.cacheReadTokens ?? 0, cacheWriteTokens: d.cacheWriteTokens ?? 0, customerId: d.customerId ?? null, phone: d.phone ?? null });
  },
  async listCostRates(): Promise<{ key: string; label: string; value: string; unit: string; validFrom: string | null; updatedAt: Date }[]> {
    return db.select().from(costRates).orderBy(asc(costRates.key)) as any;
  },
  async setCostRate(key: string, value: number, validFrom: string | null): Promise<void> {
    await db.update(costRates).set({ value: String(value), validFrom, updatedAt: new Date() }).where(eq(costRates.key, key));
  },
  async costRatesMap(): Promise<Record<string, number>> {
    const rows = await this.listCostRates();
    return Object.fromEntries(rows.map((r: any) => [r.key, parseFloat(String(r.value)) || 0]));
  },
  /** Datos crudos de un período (UTC) para la pantalla de costos. */
  async costRawData(fromUTC: Date, toUTC: Date) {
    const intake = (await db.execute(drizzleSql`
      SELECT customer_id AS "customerId", source, count(*)::int AS n, count(order_id)::int AS "conPedido",
             COALESCE(SUM(input_tokens),0)::bigint AS "in", COALESCE(SUM(output_tokens),0)::bigint AS "out",
             COALESCE(SUM(cache_read_tokens),0)::bigint AS "cr", COALESCE(SUM(cache_write_tokens),0)::bigint AS "cw",
             COALESCE(SUM(CASE WHEN cache_read_tokens IS NULL THEN 1 ELSE 0 END),0)::int AS "sinCache"
      FROM order_intake_logs WHERE created_at >= ${fromUTC} AND created_at < ${toUTC} GROUP BY 1, 2`)).rows as any[];
    const ai = (await db.execute(drizzleSql`
      SELECT customer_id AS "customerId", phone, source, count(*)::int AS n,
             COALESCE(SUM(input_tokens),0)::bigint AS "in", COALESCE(SUM(output_tokens),0)::bigint AS "out",
             COALESCE(SUM(cache_read_tokens),0)::bigint AS "cr", COALESCE(SUM(cache_write_tokens),0)::bigint AS "cw"
      FROM ai_usage WHERE created_at >= ${fromUTC} AND created_at < ${toUTC} GROUP BY 1, 2, 3`)).rows as any[];
    const wa = (await db.execute(drizzleSql`
      SELECT customer_id AS "customerId", phone, kind, COALESCE(pricing_category, CASE WHEN template_name IS NOT NULL THEN 'utility' ELSE 'service' END) AS categoria,
             count(*)::int AS n, COALESCE(SUM(price_usd),0)::float AS "precio", COALESCE(SUM(CASE WHEN price_usd IS NULL THEN 1 ELSE 0 END),0)::int AS "sinPrecio"
      FROM wa_outbound WHERE status = 'sent' AND created_at >= ${fromUTC} AND created_at < ${toUTC} GROUP BY 1, 2, 3, 4`)).rows as any[];
    const pedidos = (await db.execute(drizzleSql`
      SELECT count(*)::int AS n FROM orders WHERE created_at >= ${fromUTC} AND created_at < ${toUTC} AND source IN ('whatsapp','intake') AND status <> 'cancelled'`)).rows[0] as any;
    const contactos = (await db.execute(drizzleSql`SELECT phone, customer_id AS "customerId" FROM customer_contacts`)).rows as any[];
    const nombres = (await db.execute(drizzleSql`SELECT id, name FROM customers`)).rows as any[];
    return { intake, ai, wa, pedidos: Number(pedidos?.n ?? 0), contactos, nombres };
  },

  // ─── A-13: envíos salientes (wa_outbound) ───
  async createWaOutbound(d: { kind: string; refId: number; customerId: number | null; phone: string; templateName?: string | null; fileName?: string | null; status?: string; error?: string | null; ycloudId?: string | null; priceUsd?: string | null; pricingCategory?: string | null; sentAt?: Date | null; text?: string | null }): Promise<{ id: number }> {
    const [row] = await db.insert(waOutbound).values({ kind: d.kind, refId: d.refId, customerId: d.customerId, phone: d.phone, templateName: d.templateName ?? null, fileName: d.fileName ?? null, status: d.status ?? "pending", error: d.error ?? null, ycloudId: d.ycloudId ?? null, priceUsd: d.priceUsd ?? null, pricingCategory: d.pricingCategory ?? null, sentAt: d.sentAt ?? null, text: d.text ?? null }).returning({ id: waOutbound.id });
    return row;
  },
  async updateWaOutbound(id: number, d: { status?: string; ycloudId?: string | null; sentAt?: Date | null; error?: string | null; priceUsd?: string | null; pricingCategory?: string | null }): Promise<void> {
    await db.update(waOutbound).set(d).where(eq(waOutbound.id, id));
  },
  /** Estado de entrega informado por Meta (webhook whatsapp.message.updated vía el bot). */
  async setWaOutboundDelivery(ycloudId: string, status: string, error: string | null): Promise<number> {
    const r = await db.update(waOutbound).set({ deliveryStatus: status, deliveryError: error }).where(eq(waOutbound.ycloudId, ycloudId)).returning({ id: waOutbound.id });
    return r.length;
  },
  async waEstadoEntregas(): Promise<{ ultimoFallo: { at: Date; phone: string; error: string | null } | null; fallos24h: number; entregados24h: number; enviados24h: number }> {
    const r = (await db.execute(drizzleSql`
      SELECT count(*) FILTER (WHERE delivery_status = 'failed')::int AS fallos,
             count(*) FILTER (WHERE delivery_status IN ('delivered','read'))::int AS entregados,
             count(*)::int AS enviados
      FROM wa_outbound WHERE status = 'sent' AND created_at > NOW() - INTERVAL '24 hours'`)).rows[0] as any;
    const f = (await db.execute(drizzleSql`SELECT created_at AS at, phone, delivery_error AS error FROM wa_outbound WHERE delivery_status = 'failed' ORDER BY id DESC LIMIT 1`)).rows[0] as any;
    return { ultimoFallo: f ? { at: f.at, phone: f.phone, error: f.error ?? null } : null, fallos24h: Number(r?.fallos ?? 0), entregados24h: Number(r?.entregados ?? 0), enviados24h: Number(r?.enviados ?? 0) };
  },
  async waOutboundYaEnviado(kind: string, refId: number, phone: string): Promise<boolean> {
    const [row] = await db.select({ id: waOutbound.id }).from(waOutbound).where(and(eq(waOutbound.kind, kind), eq(waOutbound.refId, refId), eq(waOutbound.phone, phone), eq(waOutbound.status, "sent"))).limit(1);
    return !!row;
  },
  /** Último envío por (ref, teléfono) para una lista de refs: para la columna de estado en la lista de Facturas. */
  async listWaOutboundForRefs(kind: string, refIds: number[]): Promise<Record<number, { phone: string; status: string; error: string | null; sentAt: Date | null }[]>> {
    if (!refIds.length) return {};
    const rows = await db.select().from(waOutbound).where(and(eq(waOutbound.kind, kind), inArray(waOutbound.refId, refIds))).orderBy(asc(waOutbound.id));
    const out: Record<number, Map<string, { phone: string; status: string; error: string | null; sentAt: Date | null }>> = {};
    for (const r of rows) { (out[r.refId] ??= new Map()).set(r.phone, { phone: r.phone, status: r.status, error: r.error, sentAt: r.sentAt }); }
    return Object.fromEntries(Object.entries(out).map(([k, m]) => [k, Array.from(m.values())]));
  },
  async listWaOutbound(kind: string, refId: number): Promise<WaOutboundRow[]> {
    return db.select().from(waOutbound).where(and(eq(waOutbound.kind, kind), eq(waOutbound.refId, refId))).orderBy(desc(waOutbound.id));
  },

  // ─── A-13: facturación automática ───
  /** Pedidos aprobados, sin factura, con fecha ≤ hoy (hora Argentina), con su cliente. Excluye históricos importados. */
  async getApprovedUninvoicedOrders(hastaISO: string): Promise<(Order & { customer: Customer })[]> {
    const rows = await db.select({ o: orders, c: customers }).from(orders).innerJoin(customers, eq(customers.id, orders.customerId))
      .where(and(eq(orders.status, "approved"), drizzleSql`${orders.invoiceNumber} IS NULL`, drizzleSql`${orders.orderDate}::date <= ${hastaISO}::date`, drizzleSql`COALESCE(${orders.notes}, '') NOT LIKE '%Facturación histórica importada%'`))
      .orderBy(asc(orders.orderDate), asc(orders.id));
    return rows.map((r) => ({ ...r.o, customer: r.c }));
  },
  async getCustomersByBillingMode(mode: string): Promise<Customer[]> {
    return db.select().from(customers).where(and(eq(customers.active, true), drizzleSql`${customers.billingMode} = ${mode}`));
  },
  /** Facturas emitidas a un cliente facturado entre dos fechas (inclusive, hora Argentina), para el envío semanal. */
  async getInvoicesForBilling(billingCustomerId: number, desdeISO: string, hastaISO: string): Promise<Invoice[]> {
    const rows = await db.execute(drizzleSql`
      SELECT id, order_id AS "orderId", customer_id AS "customerId", invoice_type AS "invoiceType", invoice_number AS "invoiceNumber", point_of_sale AS "pointOfSale",
             cae, cae_expiry AS "caeExpiry", total, iva_amount AS "ivaAmount", description, created_at AS "createdAt"
      FROM invoices WHERE customer_id = ${billingCustomerId}
        AND (created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Argentina/Buenos_Aires')::date BETWEEN ${desdeISO}::date AND ${hastaISO}::date
      ORDER BY id`);
    return rows.rows as Invoice[];
  },
  /** Pedidos (del facturado y sus sedes) aprobados entre dos fechas, para el Excel semanal. */
  async getOrderIdsForBilling(billingCustomerId: number, desdeISO: string, hastaISO: string): Promise<number[]> {
    const rows = await db.execute(drizzleSql`
      SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id
      WHERE o.status = 'approved' AND o.order_date::date BETWEEN ${desdeISO}::date AND ${hastaISO}::date
        AND (c.id = ${billingCustomerId} OR c.parent_customer_id = ${billingCustomerId})
      ORDER BY c.name, o.order_date, o.id`);
    return (rows.rows as any[]).map((r) => Number(r.id));
  },
  async getCreditNoteById(id: number): Promise<CreditNote | null> {
    const rows = await db.execute(drizzleSql`
      SELECT id, invoice_id AS "invoiceId", customer_id AS "customerId", credit_note_type AS "creditNoteType", credit_note_number AS "creditNoteNumber",
             point_of_sale AS "pointOfSale", cae, cae_expiry AS "caeExpiry", total, iva_amount AS "ivaAmount", condicion_iva_receptor_id AS "condicionIvaReceptorId",
             description, created_at AS "createdAt" FROM credit_notes WHERE id = ${id}`);
    return (rows.rows[0] as CreditNote) ?? null;
  },
  async enqueueInvoice(d: { billingCustomerId: number; orderIds: number[]; mode: string; reason: "primera_vez" | "error"; error?: string | null }): Promise<void> {
    // No duplicar: si ya hay un ítem pendiente para el mismo facturado con los mismos pedidos, se actualiza el error
    const pend = await db.select().from(invoiceQueue).where(and(eq(invoiceQueue.billingCustomerId, d.billingCustomerId), eq(invoiceQueue.status, "pending")));
    const same = pend.find((q) => JSON.stringify([...(q.orderIds as number[])].sort()) === JSON.stringify([...d.orderIds].sort()));
    if (same) { await db.update(invoiceQueue).set({ error: d.error ?? same.error, reason: d.reason }).where(eq(invoiceQueue.id, same.id)); return; }
    const idsSql = drizzleSql.join(d.orderIds.map((id) => drizzleSql`${id}`), drizzleSql`, `);
    const tot = await db.execute(drizzleSql`SELECT COALESCE(SUM(total), 0) AS t FROM orders WHERE id IN (${idsSql})`);
    await db.insert(invoiceQueue).values({ billingCustomerId: d.billingCustomerId, orderIds: d.orderIds, mode: d.mode, reason: d.reason, error: d.error ?? null, total: String((tot.rows[0] as any)?.t ?? 0) });
  },
  async listInvoiceQueue(): Promise<(InvoiceQueueRow & { billingCustomerName: string; orders: { id: number; folio: string; remitoNum: number | null; customerName: string; orderDate: string; total: string }[] })[]> {
    const rows = await db.select({ q: invoiceQueue, name: customers.name }).from(invoiceQueue).innerJoin(customers, eq(customers.id, invoiceQueue.billingCustomerId)).where(eq(invoiceQueue.status, "pending")).orderBy(asc(invoiceQueue.id));
    const out = [];
    for (const r of rows) {
      const ids = (r.q.orderIds as number[]) ?? [];
      const os = ids.length ? await db.execute(drizzleSql`SELECT o.id, o.folio, o.remito_num AS "remitoNum", c.name AS "customerName", to_char(o.order_date, 'YYYY-MM-DD') AS "orderDate", o.total FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id IN (${drizzleSql.join(ids.map((id) => drizzleSql`${id}`), drizzleSql`, `)}) ORDER BY o.order_date, o.id`) : { rows: [] };
      out.push({ ...r.q, billingCustomerName: r.name, orders: (os.rows as any[]).map((o) => ({ id: Number(o.id), folio: o.folio, remitoNum: o.remitoNum == null ? null : Number(o.remitoNum), customerName: o.customerName, orderDate: o.orderDate, total: String(o.total) })) });
    }
    return out;
  },
  async getInvoiceQueueItem(id: number): Promise<InvoiceQueueRow | undefined> {
    const [row] = await db.select().from(invoiceQueue).where(eq(invoiceQueue.id, id)).limit(1);
    return row;
  },
  async resolveInvoiceQueue(id: number, status: "done" | "dismissed", invoiceId?: number): Promise<void> {
    await db.update(invoiceQueue).set({ status, invoiceId: invoiceId ?? null, resolvedAt: new Date() }).where(eq(invoiceQueue.id, id));
  },

  async updateCustomerContact(id: number, data: { phone?: string; name?: string | null; sendRemito?: boolean; sendFactura?: boolean }): Promise<CustomerContact | undefined> {
    const [row] = await db.update(customerContacts).set(data).where(eq(customerContacts.id, id)).returning();
    return row;
  },

  async deleteCustomerContact(id: number): Promise<void> {
    await db.delete(customerContacts).where(eq(customerContacts.id, id));
  },

  /**
   * Identificación por teléfono (A-01): primero customer_contacts; customers.phone solo como pista.
   * Devuelve los clientes activos del teléfono (expandiendo padres a sus sedes activas) para que el
   * agente/la IA elija entre candidatos según el texto.
   */
  async findCustomersByPhone(phone: string): Promise<{
    contacts: { contactId: number; customerId: number; customerName: string; contactName: string | null }[];
    candidates: { id: number; name: string; parentCustomerId: number | null; via: "contacto" | "sede" | "pista"; botActivo: boolean; aliases: string[] }[];
  }> {
    const rows = await db.execute(drizzleSql`
      SELECT cc.id AS "contactId", cc.customer_id AS "customerId", c.name AS "customerName", cc.name AS "contactName", c.parent_customer_id AS "parentId"
      FROM customer_contacts cc JOIN customers c ON c.id = cc.customer_id
      WHERE cc.phone = ${phone} AND c.active ORDER BY cc.id`);
    const contacts = (rows.rows as any[]).map((r) => ({
      contactId: Number(r.contactId), customerId: Number(r.customerId), customerName: r.customerName as string, contactName: (r.contactName as string) ?? null,
    }));
    const candidates: { id: number; name: string; parentCustomerId: number | null; via: "contacto" | "sede" | "pista"; botActivo: boolean; aliases: string[] }[] = [];
    const seen = new Set<number>();
    const push = (c: { id: number; name: string; parentCustomerId: number | null; botActivo: boolean }, via: "contacto" | "sede" | "pista") => {
      if (seen.has(c.id)) return; seen.add(c.id); candidates.push({ ...c, via, aliases: [] });
    };
    const sel = { id: customers.id, name: customers.name, parentCustomerId: customers.parentCustomerId, botActivo: customers.botActivo };
    const ids = contacts.map((c) => c.customerId);
    if (ids.length) {
      const custs = await db.select(sel).from(customers).where(and(inArray(customers.id, ids), eq(customers.active, true)));
      for (const c of custs) push(c, "contacto");
      const sedes = await db.select(sel).from(customers).where(and(inArray(customers.parentCustomerId, ids), eq(customers.active, true))).orderBy(asc(customers.name));
      for (const s of sedes) push(s, "sede");
      // Hermanas (19/10): el teléfono de una sede puede mandar el pedido de otra sede del mismo padre ("St Catherine" desde el teléfono de Master)
      const padres = Array.from(new Set(custs.map((c) => c.parentCustomerId).filter((x): x is number => x != null)));
      if (padres.length) {
        const hermanas = await db.select(sel).from(customers).where(and(inArray(customers.parentCustomerId, padres), eq(customers.active, true))).orderBy(asc(customers.name));
        for (const h of hermanas) push(h, "sede");
      }
    }
    // Pista: customers.phone (administración) con el mismo número normalizado. Se compara por los últimos 10 dígitos.
    const tail = phone.replace(/\D/g, "").slice(-10);
    if (tail.length === 10) {
      const hints = await db.execute(drizzleSql`
        SELECT id, name, parent_customer_id AS "parentCustomerId", bot_activo AS "botActivo" FROM customers
        WHERE active AND phone IS NOT NULL AND right(regexp_replace(phone, '\\D', '', 'g'), 10) = ${tail} ORDER BY name`);
      for (const h of hints.rows as any[]) push({ id: Number(h.id), name: h.name, parentCustomerId: h.parentCustomerId == null ? null : Number(h.parentCustomerId), botActivo: !!h.botActivo }, "pista");
    }
    const aliases = await this.getAliasesFor(candidates.map((c) => c.id));
    for (const c of candidates) c.aliases = aliases.get(c.id) ?? [];
    return { contacts, candidates };
  },

  // ─── A-01: Números por asignar (wa_pending_numbers) ──────────────────────────
  async createWaPending(data: {
    phone: string; profileName?: string | null; messageText?: string | null; wamid?: string | null;
    receivedAt?: Date | null; suggestions?: unknown; reason?: string | null;
  }): Promise<WaPendingNumber> {
    const [row] = await db.insert(waPendingNumbers).values({
      phone: data.phone, profileName: data.profileName ?? null, messageText: data.messageText ?? null,
      wamid: data.wamid ?? null, receivedAt: data.receivedAt ?? null, suggestions: data.suggestions ?? null, reason: data.reason ?? null,
    }).onConflictDoNothing({ target: waPendingNumbers.wamid }).returning();
    if (row) return row;
    // Mismo mensaje reprocesado (asignación) que vuelve a quedar sin resolver: lo reabrimos como pendiente con el motivo nuevo
    const [existing] = await db.update(waPendingNumbers)
      .set({ status: "pending", reason: data.reason ?? null, suggestions: data.suggestions ?? null, assignedCustomerIds: null })
      .where(eq(waPendingNumbers.wamid, data.wamid!)).returning();
    return existing;
  },

  async listWaPending(status?: string): Promise<WaPendingNumber[]> {
    const q = db.select().from(waPendingNumbers);
    const rows = status ? await q.where(eq(waPendingNumbers.status, status)) : await q;
    return rows.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
  },

  /** Asigna el teléfono a uno o varios clientes: crea los contactos y deja el mensaje para reprocesar. */
  async assignWaPending(id: number, customerIds: number[], contactName: string | null): Promise<WaPendingNumber | undefined> {
    const [row] = await db.select().from(waPendingNumbers).where(eq(waPendingNumbers.id, id)).limit(1);
    if (!row) return undefined;
    for (const cid of customerIds) {
      await this.createCustomerContact({ customerId: cid, phone: row.phone, name: contactName ?? row.profileName ?? null, origin: "whatsapp" });
    }
    const [updated] = await db.update(waPendingNumbers)
      .set({ status: "assigned", assignedCustomerIds: customerIds, contactName })
      .where(eq(waPendingNumbers.id, id)).returning();
    return updated;
  },

  async setWaPendingStatus(id: number, status: "ignored" | "processed" | "pending"): Promise<void> {
    await db.update(waPendingNumbers).set({ status }).where(eq(waPendingNumbers.id, id));
  },

  // ─── 23/11: Números por asignar AGRUPADOS por teléfono (la pantalla nueva). El bot sigue usando las filas por
  // mensaje (GET ?status=assigned, POST /:id/processed, POST /api/wa-pending): nada de eso cambia. ───────────────
  /** Una fila por teléfono con sus mensajes. pending → status 'pending'; assigned → 'assigned' + 'processed'; ignored → 'ignored'. */
  async listWaPendingNumeros(tab: "pending" | "assigned" | "ignored") {
    const statuses = tab === "assigned" ? ["assigned", "processed"] : [tab];
    const rows = await db.select().from(waPendingNumbers).where(inArray(waPendingNumbers.status, statuses));
    const porTel = new Map<string, WaPendingNumber[]>();
    for (const r of rows) { const a = porTel.get(r.phone) ?? []; a.push(r); porTel.set(r.phone, a); }
    const fecha = (r: WaPendingNumber) => (r.receivedAt ?? r.createdAt)?.getTime() ?? 0;
    const out = Array.from(porTel.entries()).map(([phone, msgs]) => {
      msgs.sort((a, b) => fecha(a) - fecha(b) || a.id - b.id);
      const ultimo = msgs[msgs.length - 1];
      const perfil = [...msgs].reverse().find((m) => m.profileName)?.profileName ?? null;
      // Sugerencia por número: el cliente más repetido entre las sugerencias de la IA de todos sus mensajes
      // (desempate: el más reciente). Se conserva el motivo que dio la IA la última vez que lo propuso.
      const votos = new Map<number, { name: string; reason?: string; n: number; last: number }>();
      for (const m of msgs) for (const s of ((m.suggestions as any[]) ?? [])) {
        const v = votos.get(s.customerId) ?? { name: s.name as string, reason: undefined as string | undefined, n: 0, last: 0 };
        v.n += 1; if (fecha(m) >= v.last) { v.last = fecha(m); v.reason = s.reason; v.name = s.name; }
        votos.set(s.customerId, v);
      }
      const sugerencias = Array.from(votos.entries()).sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last).slice(0, 3)
        .map(([customerId, v]) => ({ customerId, name: v.name, reason: v.reason, veces: v.n }));
      const asignados = new Set<number>();
      for (const m of msgs) for (const id of ((m.assignedCustomerIds as number[]) ?? [])) asignados.add(Number(id));
      return {
        phone, profileName: perfil, cantidad: msgs.length,
        primero: msgs[0].receivedAt ?? msgs[0].createdAt, ultimo: ultimo.receivedAt ?? ultimo.createdAt,
        ultimoTexto: ultimo.messageText, sugerencias, contactName: [...msgs].reverse().find((m) => m.contactName)?.contactName ?? null,
        assignedCustomerIds: Array.from(asignados), reasons: Array.from(new Set(msgs.map((m) => m.reason).filter(Boolean))),
        mensajes: msgs.map((m) => ({ id: m.id, texto: m.messageText, fecha: m.receivedAt ?? m.createdAt, status: m.status, reason: m.reason, profileName: m.profileName })),
      };
    });
    return out.sort((a, b) => (b.ultimo?.getTime() ?? 0) - (a.ultimo?.getTime() ?? 0));
  },

  /** Cantidad de teléfonos con mensajes pendientes (contador del menú). */
  async countWaPendingNumeros(): Promise<number> {
    const r = await db.execute(drizzleSql`SELECT COUNT(DISTINCT phone)::int AS n FROM wa_pending_numbers WHERE status = 'pending'`);
    return Number((r.rows[0] as any)?.n ?? 0);
  },

  /**
   * Asigna un TELÉFONO a uno o varios clientes: crea los contactos, prende "Bot activo" en esos clientes si no lo
   * tenían, deja como 'assigned' (el bot los reprocesa → borradores pendientes de aprobación) SOLO los mensajes
   * elegidos y manda el resto de los pendientes del número a 'ignored'.
   */
  async assignWaPendingNumero(phone: string, customerIds: number[], contactName: string | null, messageIds: number[]) {
    const pend = await db.select().from(waPendingNumbers).where(and(eq(waPendingNumbers.phone, phone), eq(waPendingNumbers.status, "pending")));
    if (!pend.length) return { asignados: 0, ignorados: 0 };
    const perfil = [...pend].reverse().find((m) => m.profileName)?.profileName ?? null;
    for (const cid of customerIds) {
      await this.createCustomerContact({ customerId: cid, phone, name: contactName ?? perfil, origin: "whatsapp" });
    }
    await db.update(customers).set({ botActivo: true }).where(and(inArray(customers.id, customerIds), eq(customers.botActivo, false)));
    const elegidos = pend.filter((m) => messageIds.includes(m.id)).map((m) => m.id);
    const resto = pend.filter((m) => !messageIds.includes(m.id)).map((m) => m.id);
    if (elegidos.length) await db.update(waPendingNumbers).set({ status: "assigned", assignedCustomerIds: customerIds, contactName }).where(inArray(waPendingNumbers.id, elegidos));
    if (resto.length) await db.update(waPendingNumbers).set({ status: "ignored", assignedCustomerIds: customerIds, contactName }).where(inArray(waPendingNumbers.id, resto));
    return { asignados: elegidos.length, ignorados: resto.length };
  },

  /** Ignora todos los mensajes pendientes del teléfono. Si vuelve a escribir, el mensaje nuevo entra como pendiente. */
  async ignoreWaPendingNumero(phone: string): Promise<number> {
    const r = await db.update(waPendingNumbers).set({ status: "ignored" }).where(and(eq(waPendingNumbers.phone, phone), eq(waPendingNumbers.status, "pending"))).returning({ id: waPendingNumbers.id });
    return r.length;
  },

  /**
   * Auto-asignación: si un número pendiente por "desconocido" ahora figura en customer_contacts (lo cargaron desde
   * Bot por cliente o desde la ficha del cliente), pasa a "assigned" con todos los clientes que tienen ese teléfono,
   * y el bot lo reprocesa en su próximo ciclo. Se esperan 2 minutos desde la última carga del teléfono por si se está
   * cargando el mismo número para una segunda sede. Los "repetido" no se tocan: el número ya era conocido y el texto no alcanzó para elegir.
   */
  async autoAssignWaPending(): Promise<number> {
    const r = await db.execute(drizzleSql`
      UPDATE wa_pending_numbers p
      SET status = 'assigned',
          assigned_customer_ids = (SELECT jsonb_agg(DISTINCT cc.customer_id) FROM customer_contacts cc WHERE cc.phone = p.phone)
      WHERE p.status = 'pending' AND (p.reason IS NULL OR p.reason = 'desconocido')
        AND EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.phone = p.phone)
        AND NOT EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.phone = p.phone AND cc.created_at > now() - interval '2 minutes')
    `);
    return Number((r as any).rowCount ?? 0);
  },

  // ─── A-12: preguntas abiertas del bot (al cliente o al equipo) ────────────────
  async createWaQuestion(data: { orderId: number; customerId: number; kind: "cliente" | "equipo"; toPhones: string[]; questionText: string; items: unknown; expiresAt: Date; sentId?: string | null }): Promise<WaQuestion> {
    const [row] = await db.insert(waQuestions).values({ ...data, sentId: data.sentId ?? null }).returning();
    return row;
  },

  /** La pregunta abierta más reciente dirigida a un teléfono (cliente o equipo); o una respondida hace < 15 min (corrección). */
  async getOpenWaQuestionByPhone(phone: string): Promise<WaQuestion | undefined> {
    const rows = await db.execute(drizzleSql`
      SELECT * FROM wa_questions
      WHERE to_phones @> ${JSON.stringify([phone])}::jsonb
        AND ((status = 'open' AND expires_at > now()) OR (status = 'answered' AND answered_at > now() - interval '15 minutes'))
      ORDER BY (status = 'open') DESC, created_at DESC LIMIT 1`);
    const r = (rows.rows as any[])[0];
    if (!r) return undefined;
    const [row] = await db.select().from(waQuestions).where(eq(waQuestions.id, Number(r.id))).limit(1);
    return row;
  },

  /** Todas las preguntas abiertas (o respondidas hace < 15 min) dirigidas a un teléfono, la más nueva primero.
   *  El equipo suele tener varias abiertas a la vez y responde nombrando al cliente: el agente elige cuál. */
  async getOpenWaQuestionsByPhone(phone: string): Promise<WaQuestion[]> {
    const rows = await db.execute(drizzleSql`
      SELECT id FROM wa_questions
      WHERE to_phones @> ${JSON.stringify([phone])}::jsonb
        AND ((status = 'open' AND expires_at > now()) OR (status = 'answered' AND answered_at > now() - interval '15 minutes'))
      ORDER BY (status = 'open') DESC, created_at DESC LIMIT 20`);
    const ids = (rows.rows as any[]).map((r) => Number(r.id));
    if (!ids.length) return [];
    const all = await db.select().from(waQuestions).where(inArray(waQuestions.id, ids));
    return ids.map((id) => all.find((q) => q.id === id)!).filter(Boolean);
  },

  async getWaQuestion(id: number): Promise<WaQuestion | undefined> {
    const [row] = await db.select().from(waQuestions).where(eq(waQuestions.id, id)).limit(1);
    return row;
  },

  /** Vence las preguntas abiertas cuyo plazo pasó (las dudas quedan para el equipo, como siempre). */
  async expireDueWaQuestions(): Promise<number> {
    const r = await db.execute(drizzleSql`UPDATE wa_questions SET status = 'expired' WHERE status = 'open' AND expires_at <= now() RETURNING id`);
    return r.rows.length;
  },

  async setWaQuestionStatus(id: number, status: "unclear" | "cancelled" | "expired", answerText?: string | null, answeredBy?: string | null): Promise<void> {
    await db.update(waQuestions).set({ status, answerText: answerText ?? null, answeredBy: answeredBy ?? null, answeredAt: new Date() }).where(eq(waQuestions.id, id));
  },

  /**
   * Aplica la respuesta a los renglones del borrador. Reglas (decididas el 12/10):
   * - Solo si el pedido sigue en borrador (draft). Aprobado → no se toca nada.
   * - Solo renglones que siguen como los dejó el bot (producto/unidad/cantidad iguales a la propuesta y
   *   parse_status = 'duda'); si alguien los editó a mano, no se tocan.
   * - changes: [{ itemId, productId?, unit?, quantity?, remove?: true }] y adds: [{ productId, unit, quantity, rawProductName }]
   *   (para dudas "sin cantidad" cuyo renglón no se había cargado).
   */
  async answerWaQuestion(id: number, opts: {
    answerText: string; answeredBy: string;
    changes: { itemId: number; productId?: number | null; unit?: string; quantity?: number; remove?: boolean }[];
    adds: { productId: number; unit: string; quantity: number; rawProductName?: string }[];
    /** Texto para la nota del pedido (lo que respondió y no se pudo aplicar) */
    note?: string | null;
    /** Memoria por cliente a guardar ("un poco de perejil" = 1 ATADO) */
    memorize?: { productId: number; hint: string; quantity: number; unit: string; source?: string }[];
    /** Reglas que el equipo enseñó en la respuesta */
    rules?: { scope: "general" | "cliente"; rule: string }[];
  }): Promise<{ applied: boolean; note: string; detalle: string[] }> {
    const q = await this.getWaQuestion(id);
    if (!q) throw new Error("Pregunta no encontrada");
    // Reapertura: el cliente se corrige poco después de responder ("Dale!" y a los 2 min "no, 3 atados").
    // Se admite hasta 15 min después de la respuesta anterior; en ese caso los renglones ya no están en
    // duda, así que se tocan si siguen en el pedido (nadie los editó a mano en esos minutos).
    const reabierta = q.status === "answered" && !!q.answeredAt && Date.now() - new Date(q.answeredAt).getTime() < 15 * 60_000;
    if (q.status !== "open" && !reabierta) return { applied: false, note: `La pregunta ya estaba ${q.status}`, detalle: [] };
    const [order] = await db.select().from(orders).where(eq(orders.id, q.orderId)).limit(1);
    const detalle: string[] = [];
    let applied = false;
    let note = "";
    if (!order) note = "El pedido ya no existe";
    else if (order.status !== "draft") note = `El pedido ${order.folio} ya está ${order.status === "approved" ? "aprobado" : order.status}: no se tocó`;
    else {
      const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
      const byId = new Map(items.map((i) => [i.id, i]));
      const propuestas = new Map<number, { productId: number | null; unit: string; quantity: number }>();
      for (const it of (q.items as any[]) ?? []) {
        if (it.itemId && it.propuesta) propuestas.set(Number(it.itemId), { productId: it.propuesta.productId ?? null, unit: it.propuesta.unit, quantity: Number(it.propuesta.quantity) });
        for (const d of it.duplicados ?? []) if (d.itemId) propuestas.set(Number(d.itemId), { productId: d.productId ?? null, unit: d.unit, quantity: Number(d.quantity) });
      }
      const intacto = (itemId: number) => {
        const it = byId.get(itemId); const p = propuestas.get(itemId);
        if (!it || !p) return false;
        if (reabierta) return true; // ya se aplicó una respuesta: se corrige sobre lo aplicado
        return it.parseStatus === "duda" && (it.productId ?? null) === (p.productId ?? null) && it.unit === p.unit && Math.abs(Number(it.quantity) - p.quantity) < 0.0005;
      };
      if (reabierta) detalle.push("corrección sobre una respuesta anterior");
      for (const ch of opts.changes) {
        if (!intacto(ch.itemId)) { detalle.push(`renglón ${ch.itemId}: ya fue editado a mano o no está en duda, no se tocó`); continue; }
        if (ch.remove) { await this.deleteOrderItem(order.id, ch.itemId); detalle.push(`renglón ${ch.itemId}: eliminado`); applied = true; continue; }
        const patch: { quantity?: string; unit?: string; productId?: number | null } = {};
        if (ch.quantity != null) patch.quantity = String(ch.quantity);
        if (ch.unit) patch.unit = ch.unit;
        if (ch.productId !== undefined) patch.productId = ch.productId;
        await this.updateOrderItem(order.id, ch.itemId, patch, order.customerId);
        await db.update(orderItems).set({ parseStatus: "ok" }).where(eq(orderItems.id, ch.itemId));
        detalle.push(`renglón ${ch.itemId}: ${JSON.stringify(patch)} → ok`);
        applied = true;
      }
      for (const a of opts.adds) {
        const r = await this.addOrderItem(order.id, { productId: a.productId, unit: a.unit, quantity: String(a.quantity) });
        await db.update(orderItems).set({ parseStatus: "ok", rawProductName: a.rawProductName ?? null }).where(eq(orderItems.id, r.item.id));
        detalle.push(`agregado ${a.productId} ${a.quantity} ${a.unit}`);
        applied = true;
      }
      note = applied ? "Aplicado" : "No había nada aplicable";
      if (opts.note?.trim()) { await this.appendOrderNote(order.id, opts.note.trim()); detalle.push("nota agregada al pedido"); }
    }
    for (const m of opts.memorize ?? []) {
      try { await this.upsertCustomerMemory({ customerId: q.customerId, ...m }); detalle.push(`memoria: "${m.hint}" = ${m.quantity} ${m.unit}`); } catch (e) { console.error("memoria:", e); }
    }
    for (const r of opts.rules ?? []) {
      try { await this.addBotRule({ scope: r.scope, customerId: q.customerId, rule: r.rule, source: "respuesta" }); detalle.push(`regla ${r.scope}: "${r.rule}"`); } catch (e) { console.error("regla:", e); }
    }
    await db.update(waQuestions).set({ status: "answered", answerText: opts.answerText, answeredBy: opts.answeredBy, answeredAt: new Date(), applied, appliedNote: note }).where(eq(waQuestions.id, id));
    return { applied, note, detalle };
  },

  /** A-01: al sumar líneas del bot a un borrador manual, dejar constancia del origen si no tenía. */
  async setOrderSourceIfNull(orderId: number, source: string): Promise<void> {
    await db.execute(drizzleSql`UPDATE orders SET source = ${source} WHERE id = ${orderId} AND source IS NULL`);
  },

  /**
   * A-01 · "Bot por cliente": un renglón por cliente con lo que leyó el bot (order_intake_logs.source =
   * 'whatsapp') contra lo que quedó cargado. Comparación por mensaje: si el bot creó el pedido (log.final),
   * contra las líneas actuales de ese pedido; si no (sombra), contra el pedido cargado a mano del mismo
   * cliente y fecha de entrega decidida (proposal.meta.deliveryDate; sin fecha, el primer pedido hasta 3 días
   * después del mensaje). "Renglón con error" = renglón propuesto que no coincide exacto (producto, unidad y
   * cantidad) con una línea del pedido. % acierto = (comparables − errores) / comparables.
   */
  async getBotPorCliente(opts: { dias?: number; diasResumen?: number } = {}): Promise<{
    resumen: { dias: number; pedidos: number; renglones: number; pct: number | null };
    clientes: {
      customerId: number; cliente: string; botActivo: boolean; pedidos: number; renglones: number; comparables: number; errores: number; dudas: number;
      pct: number | null; ultimoPedido: string | null;
      detalle: { fecha: string; folio: string | null; raw: string; bot: string; erp: string; duda: boolean }[];
      contactos: { id: number; phone: string; name: string | null }[];
      aliases: { id: number; alias: string }[];
    }[];
  }> {
    const tz = "America/Argentina/Buenos_Aires";
    const dias = opts.dias ?? 60;
    const diasResumen = opts.diasResumen ?? 7;
    const logs = (await db.execute(drizzleSql`
      SELECT l.id, l.customer_id AS "customerId", c.name AS cliente, c.bot_activo AS "botActivo", l.proposal, l.final, l.order_id AS "orderId",
             to_char(l.created_at AT TIME ZONE 'UTC' AT TIME ZONE ${tz}, 'YYYY-MM-DD HH24:MI') AS momento,
             (l.created_at AT TIME ZONE 'UTC' AT TIME ZONE ${tz})::date AS dia, l.created_at AS "createdAt"
      FROM order_intake_logs l JOIN customers c ON c.id = l.customer_id
      WHERE l.source = 'whatsapp' AND l.created_at >= now() - make_interval(days => ${dias}::int)
      ORDER BY l.created_at`)).rows as any[];
    const key = (pid: number, unit: string, qty: number) => `${pid}|${unit}|${Math.round(qty * 1000) / 1000}`;
    const fmt = (name: string | null, qty: number | null, unit: string | null) => `${name ?? "∅"} ${qty ?? "?"} ${unit ?? "?"}`;
    type Det = { fecha: string; folio: string | null; raw: string; bot: string; erp: string; duda: boolean };
    const porCliente = new Map<number, { customerId: number; cliente: string; botActivo: boolean; pedidos: number; renglones: number; comparables: number; errores: number; dudas: number; pct: number | null; ultimoPedido: string | null; detalle: Det[] }>();
    const resumen = { dias: diasResumen, pedidos: 0, renglones: 0, comparables: 0, errores: 0 };
    const limite = new Date(Date.now() - diasResumen * 86400_000);
    for (const l of logs) {
      const prop = (l.proposal ?? {}) as any;
      const lines: any[] = Array.isArray(prop.lines) ? prop.lines : [];
      if (!porCliente.has(l.customerId)) porCliente.set(l.customerId, { customerId: Number(l.customerId), cliente: l.cliente, botActivo: !!l.botActivo, pedidos: 0, renglones: 0, comparables: 0, errores: 0, dudas: 0, pct: null, ultimoPedido: null, detalle: [] });
      const k = porCliente.get(l.customerId)!;
      k.pedidos++; k.renglones += lines.length; k.dudas += lines.filter((x) => x.status === "duda").length; k.ultimoPedido = l.momento;
      const enResumen = new Date(l.createdAt) >= limite;
      if (enResumen) { resumen.pedidos++; resumen.renglones += lines.length; }
      // Pedido contra el que se compara
      let orderId: number | null = null; let folio: string | null = null;
      if (l.orderId) {
        orderId = Number(l.orderId);
        const [o] = (await db.execute(drizzleSql`SELECT folio FROM orders WHERE id = ${orderId}`)).rows as any[]; folio = o?.folio ?? null;
      } else {
        const fecha: string | null = prop.meta?.deliveryDate ?? null;
        const ord = fecha
          ? (await db.execute(drizzleSql`SELECT id, folio FROM orders WHERE customer_id = ${l.customerId} AND status <> 'cancelled' AND order_date::date = ${fecha}::date ORDER BY id LIMIT 1`)).rows as any[]
          : (await db.execute(drizzleSql`SELECT id, folio FROM orders WHERE customer_id = ${l.customerId} AND status <> 'cancelled' AND order_date::date >= ${l.dia}::date AND order_date::date <= ${l.dia}::date + 3 ORDER BY order_date, id LIMIT 1`)).rows as any[];
        if (ord[0]) { orderId = Number(ord[0].id); folio = ord[0].folio; }
      }
      if (!orderId) continue; // sin pedido para comparar: no suma ni a comparables ni a errores
      const items = (await db.execute(drizzleSql`SELECT oi.product_id AS "productId", p.name, oi.unit, oi.quantity::float AS qty FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = ${orderId}`)).rows as any[];
      const erpKeys = new Map<string, { name: string | null; qty: number; unit: string; productId: number | null }>();
      for (const it of items) if (it.productId != null) erpKeys.set(key(Number(it.productId), it.unit, Number(it.qty)), { name: it.name, qty: Number(it.qty), unit: it.unit, productId: Number(it.productId) });
      const usados = new Set<string>();
      for (const x of lines) {
        k.comparables++; if (enResumen) resumen.comparables++;
        const kk = x.productId != null && x.unit && x.quantity != null ? key(x.productId, x.unit, x.quantity) : null;
        if (kk && erpKeys.has(kk) && !usados.has(kk)) { usados.add(kk); continue; }
        k.errores++; if (enResumen) resumen.errores++;
        const e = items.find((it) => it.productId != null && Number(it.productId) === x.productId);
        k.detalle.push({ fecha: l.momento, folio, raw: x.rawLine, bot: fmt(x.productName, x.quantity, x.unit), erp: e ? fmt(e.name, Number(e.qty), e.unit) : "— (no está en el pedido)", duda: x.status === "duda" });
      }
    }
    // Clientes con Bot activo aunque todavía no tengan pedidos leídos
    const activos = (await db.execute(drizzleSql`SELECT id, name FROM customers WHERE active AND bot_activo ORDER BY name`)).rows as any[];
    for (const a of activos) if (!porCliente.has(Number(a.id))) porCliente.set(Number(a.id), { customerId: Number(a.id), cliente: a.name, botActivo: true, pedidos: 0, renglones: 0, comparables: 0, errores: 0, dudas: 0, pct: null, ultimoPedido: null, detalle: [] });
    // Teléfonos de pedido de cada cliente de la lista
    const ids = Array.from(porCliente.keys());
    const contactos = ids.length ? (await db.select().from(customerContacts).where(inArray(customerContacts.customerId, ids)).orderBy(asc(customerContacts.id))) : [];
    const aliasRows = ids.length ? (await db.select().from(customerAliases).where(inArray(customerAliases.customerId, ids)).orderBy(asc(customerAliases.id))) : [];
    // La lista muestra SOLO los clientes elegidos (Bot activo). Los que están en sombra suman al resumen
    // pero no aparecen hasta que se los agrega desde el desplegable (pedido de Joaquín, 12/10).
    const clientes = Array.from(porCliente.values()).filter((k) => k.botActivo).map((k) => ({
      ...k,
      pct: k.comparables ? Math.round(1000 * (k.comparables - k.errores) / k.comparables) / 10 : null,
      detalle: k.detalle.reverse(),
      contactos: contactos.filter((c) => c.customerId === k.customerId).map((c) => ({ id: c.id, phone: c.phone, name: c.name })),
      aliases: aliasRows.filter((a) => a.customerId === k.customerId).map((a) => ({ id: a.id, alias: a.alias })),
    })).sort((a, b) => Number(b.botActivo) - Number(a.botActivo) || (b.ultimoPedido ?? "").localeCompare(a.ultimoPedido ?? "") || a.cliente.localeCompare(b.cliente));
    return { resumen: { dias: diasResumen, pedidos: resumen.pedidos, renglones: resumen.renglones, pct: resumen.comparables ? Math.round(1000 * (resumen.comparables - resumen.errores) / resumen.comparables) / 10 : null }, clientes };
  },

  /** A-01: pedidos de una fecha con líneas en duda (para el aviso y el recordatorio de las 23:00). */
  async getOrdersWithDudas(date: string): Promise<{ id: number; folio: string; customerName: string; orderDate: string; source: string | null; dudaCount: number; status: string }[]> {
    const rows = await db.execute(drizzleSql`
      SELECT o.id, o.folio, c.name AS "customerName", to_char(o.order_date, 'YYYY-MM-DD') AS "orderDate", o.source, o.status,
             count(oi.id) FILTER (WHERE oi.parse_status = 'duda')::int AS "dudaCount"
      FROM orders o JOIN customers c ON c.id = o.customer_id
      LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.order_date::date = ${date}::date AND o.status <> 'cancelled'
      GROUP BY o.id, c.name HAVING count(oi.id) FILTER (WHERE oi.parse_status = 'duda') > 0
      ORDER BY c.name`);
    return (rows.rows as any[]).map((r) => ({
      id: Number(r.id), folio: r.folio, customerName: r.customerName, orderDate: r.orderDate, source: r.source ?? null, dudaCount: Number(r.dudaCount), status: r.status,
    }));
  },

  /** Al "Crear Pedido": completa order_id y las líneas finales. Solo si el log es de ese cliente. */
  async finalizeIntakeLog(logId: number, customerId: number, orderId: number, final: unknown): Promise<void> {
    await db.update(orderIntakeLogs)
      .set({ orderId, final })
      .where(and(eq(orderIntakeLogs.id, logId), eq(orderIntakeLogs.customerId, customerId)));
  },

  // ─── Suppliers CRUD ───────────────────────────────────────────────────────────

  async getSuppliers(): Promise<Supplier[]> {
    return db.select().from(suppliers).where(eq(suppliers.active, true)).orderBy(asc(suppliers.name));
  },

  async getSupplier(id: number): Promise<Supplier | undefined> {
    const [s] = await db.select().from(suppliers).where(eq(suppliers.id, id)).limit(1);
    return s;
  },

  async createSupplier(data: InsertSupplier): Promise<Supplier> {
    const [s] = await db.insert(suppliers).values(data).returning();
    return s;
  },

  async updateSupplier(id: number, data: Partial<InsertSupplier>): Promise<Supplier> {
    const [s] = await db.update(suppliers).set(data).where(eq(suppliers.id, id)).returning();
    return s;
  },

  async deactivateSupplier(id: number): Promise<void> {
    await db.update(suppliers).set({ active: false }).where(eq(suppliers.id, id));
  },

  // ─── AP Payments ──────────────────────────────────────────────────────────────

  async getSupplierPaymentById(id: number): Promise<SupplierPayment | undefined> {
    const [p] = await db.select().from(supplierPayments).where(eq(supplierPayments.id, id)).limit(1);
    return p;
  },

  async createSupplierPayment(data: InsertSupplierPayment, userId?: number): Promise<SupplierPayment> {
    const [p] = await db.insert(supplierPayments).values({ ...data, createdBy: userId ?? null }).returning();
    return p;
  },

  async deleteSupplierPayment(id: number): Promise<void> {
    // Proveedor del pago (para recomputar is_paid tras borrar; el cascade ya limpia las imputaciones)
    const supRow = (await db.execute(drizzleSql`SELECT supplier_id AS "supplierId" FROM supplier_payments WHERE id = ${id}`)).rows[0] as any;
    const supplierId = supRow ? Number(supRow.supplierId) : null;
    // Limpiar cheques/obligaciones vinculados a este pago (sin esto quedaban huérfanos
    // y aparecían como cheques duplicados al borrar y recrear un pago con cheque).
    const linked: any = await db.execute(drizzleSql`
      SELECT id, tipo, estado, obligacion_id FROM cheques WHERE supplier_payment_id = ${id}
    `);
    for (const ch of (linked.rows ?? [])) {
      if (ch.estado === "cobrado") continue; // ya cobrado: no deshacer
      if (ch.tipo === "emitido") {
        // Cheque propio: borrar cheque + su obligación si sigue pendiente
        await db.execute(drizzleSql`DELETE FROM cheques WHERE id = ${ch.id}`);
        if (ch.obligacion_id) {
          await db.execute(drizzleSql`DELETE FROM obligaciones WHERE id = ${ch.obligacion_id} AND estado = 'pendiente'`);
        }
      } else if (ch.tipo === "recibido" && ch.estado === "endosado") {
        // Cheque de cartera endosado: revertir a en_cartera y limpiar su movimiento
        await db.execute(drizzleSql`UPDATE cheques SET estado = 'en_cartera', supplier_payment_id = NULL WHERE id = ${ch.id}`);
        await this.deleteMovimientoCuentaByOrigen("cheque_endosado", String(ch.id));
      }
    }
    await db.delete(supplierPayments).where(eq(supplierPayments.id, id)); // cascade borra las imputaciones
    // Revertir imputaciones: lo que cubría este pago vuelve a pendiente/parcial según el resto
    if (supplierId) await this._recomputeSupplierPaidFlags(supplierId);
  },

  // ─── Imputación de pagos a compras (lado proveedor, espejo de getPendingOrdersForCustomer) ────
  // Netea Σpagos contra las compras del proveedor: respeta imputaciones explícitas
  // (supplier_payment_purchase_links) y el legacy supplier_payments.purchase_id; los pagos sin
  // imputar van a un pool que se aplica FIFO (compra más vieja primero). Devuelve cada compra con
  // cuánto tiene cubierto y su estado. NO cambia Σpagos ni Σcompras → el saldo del proveedor es
  // invariante; esta función SOLO reparte la cobertura entre las compras.
  async _supplierPurchaseStates(
    supplierId: number,
    opts?: { excludePaymentId?: number },
  ): Promise<{ id: number; folio: string; purchaseDate: string; total: number; covered: number; status: "pagada" | "parcial" | "pendiente" }[]> {
    const exclude = opts?.excludePaymentId ?? 0;
    const [purchasesRows, paymentsRows] = await Promise.all([
      db.execute(drizzleSql`
        SELECT id, folio, purchase_date AS "purchaseDate", total::numeric AS total
        FROM purchases
        WHERE supplier_id = ${supplierId}
        ORDER BY purchase_date ASC, id ASC
      `),
      db.execute(drizzleSql`
        SELECT
          sp.id,
          sp.amount::numeric AS amount,
          sp.purchase_id AS "legacyPurchaseId",
          STRING_AGG(CAST(sppl.purchase_id AS text), ',' ORDER BY pu.purchase_date, pu.id)
            FILTER (WHERE sppl.purchase_id IS NOT NULL) AS linked_ids,
          STRING_AGG(COALESCE(sppl.amount_applied::text, 'N'), ',' ORDER BY pu.purchase_date, pu.id)
            FILTER (WHERE sppl.purchase_id IS NOT NULL) AS amounts_applied
        FROM supplier_payments sp
        LEFT JOIN supplier_payment_purchase_links sppl ON sppl.supplier_payment_id = sp.id
        LEFT JOIN purchases pu ON pu.id = sppl.purchase_id
        WHERE sp.supplier_id = ${supplierId} AND sp.id <> ${exclude}
        GROUP BY sp.id, sp.amount, sp.purchase_id, sp.date
        ORDER BY sp.date, sp.id
      `),
    ]);

    const purchasesList = (purchasesRows.rows as any[]).map((r) => ({
      id: Number(r.id),
      folio: String(r.folio),
      purchaseDate: r.purchaseDate instanceof Date ? r.purchaseDate.toISOString() : String(r.purchaseDate),
      total: Math.round(parseFloat(r.total ?? "0")),
    }));
    const totalById = new Map(purchasesList.map((p) => [p.id, p.total]));
    const credit = new Map<number, number>();
    let pool = 0;

    for (const p of paymentsRows.rows as any[]) {
      const amount = Math.round(parseFloat(p.amount ?? "0"));
      const linkedStr: string | null = p.linked_ids;
      const amountsStr: string | null = p.amounts_applied;
      const legacyId = p.legacyPurchaseId != null ? Number(p.legacyPurchaseId) : null;

      if (linkedStr) {
        // Pago con imputación explícita: usar amount_applied exacto cuando esté disponible
        const ids = linkedStr.split(",").map(Number).filter((n) => !isNaN(n) && n > 0);
        const raw = amountsStr ? amountsStr.split(",") : [];
        const allKnown = raw.length === ids.length && raw.every((s) => s !== "N");
        let applied = 0;
        if (allKnown) {
          for (let i = 0; i < ids.length; i++) {
            const a = Math.round(parseFloat(raw[i]));
            if (!isNaN(a) && a > 0) { credit.set(ids[i], (credit.get(ids[i]) ?? 0) + a); applied += a; }
          }
        } else {
          let rem = amount;
          for (const id of ids) {
            if (rem <= 0) break;
            const room = Math.max(0, (totalById.get(id) ?? 0) - (credit.get(id) ?? 0));
            const a = Math.min(rem, room);
            if (a > 0) { credit.set(id, (credit.get(id) ?? 0) + a); rem -= a; applied += a; }
          }
        }
        pool += Math.max(0, amount - applied); // sobrante → FIFO
      } else if (legacyId && totalById.has(legacyId)) {
        // Legacy: pago atado a una compra (puesta al día CC / auto-pago de compra contado)
        const room = Math.max(0, (totalById.get(legacyId) ?? 0) - (credit.get(legacyId) ?? 0));
        const a = Math.min(amount, room);
        if (a > 0) credit.set(legacyId, (credit.get(legacyId) ?? 0) + a);
        pool += Math.max(0, amount - a);
      } else {
        pool += amount; // pago flotante (sin imputar) → FIFO
      }
    }

    // Pool FIFO: cubrir compras más viejas primero
    for (const p of purchasesList) {
      if (pool <= 0) break;
      const room = Math.max(0, p.total - (credit.get(p.id) ?? 0));
      const a = Math.min(pool, room);
      if (a > 0) { credit.set(p.id, (credit.get(p.id) ?? 0) + a); pool -= a; }
    }

    return purchasesList.map((p) => {
      const covered = Math.round(credit.get(p.id) ?? 0);
      const status: "pagada" | "parcial" | "pendiente" =
        covered >= p.total - 1 ? "pagada" : covered > 0 ? "parcial" : "pendiente";
      return { ...p, covered, status };
    });
  },

  // Compras no saldadas del proveedor (incluye parciales), con cuánto llevan pagado. Sin filtro de
  // período (trae todas, como getPendingOrdersForCustomer) — el frontend las parte en dos secciones.
  // excludePaymentId: ignora la cobertura de ESE pago (para re-imputar un pago existente a mano —
  // muestra las compras como si ese pago no estuviera aplicado).
  async getPendingPurchasesForSupplier(supplierId: number, excludePaymentId?: number): Promise<{ id: number; folio: string; total: string; purchaseDate: string; paidAmount: string; status: string }[]> {
    const states = await this._supplierPurchaseStates(supplierId, excludePaymentId ? { excludePaymentId } : undefined);
    return states
      .filter((s) => s.status !== "pagada")
      .map((s) => ({
        id: s.id,
        folio: s.folio,
        total: s.total.toFixed(2),
        purchaseDate: s.purchaseDate,
        paidAmount: s.covered.toFixed(2),
        status: s.status,
      }));
  },

  // Imputar un pago a compras del proveedor. Si se pasan purchaseIds, reparte el monto SOLO sobre
  // esas (más vieja primero, parcial la última). Si no, FIFO sobre todas las pendientes (autoApply).
  // Escribe supplier_payment_purchase_links (parciales reales) y sincroniza el flag is_paid.
  // Idempotente: borra las imputaciones previas de ESTE pago antes de recalcular.
  async applySupplierPaymentToPurchases(
    supplierPaymentId: number,
    supplierId: number,
    amount: number,
    purchaseIds?: number[],
  ): Promise<void> {
    await db.delete(supplierPaymentPurchaseLinks).where(eq(supplierPaymentPurchaseLinks.supplierPaymentId, supplierPaymentId));

    // Cobertura por el RESTO de los pagos (excluyendo éste): repartimos sobre lo que queda libre
    const states = await this._supplierPurchaseStates(supplierId, { excludePaymentId: supplierPaymentId });
    const byId = new Map(states.map((s) => [s.id, s]));

    // Orden de imputación: si hay selección, esas compras ordenadas por fecha; si no, todas (FIFO)
    const targets = (purchaseIds && purchaseIds.length > 0)
      ? purchaseIds.map((id) => byId.get(id)).filter((s): s is NonNullable<typeof s> => !!s)
          .sort((a, b) => (a.purchaseDate < b.purchaseDate ? -1 : a.purchaseDate > b.purchaseDate ? 1 : a.id - b.id))
      : states; // ya viene ordenado por fecha asc

    let remaining = Math.round(amount);
    const links: { supplierPaymentId: number; purchaseId: number; amountApplied: string }[] = [];
    for (const s of targets) {
      if (remaining <= 0) break;
      const room = Math.max(0, s.total - s.covered);
      const toApply = Math.min(remaining, room);
      if (toApply > 0) {
        links.push({ supplierPaymentId, purchaseId: s.id, amountApplied: toApply.toFixed(2) });
        remaining -= toApply;
      }
    }
    if (links.length > 0) await db.insert(supplierPaymentPurchaseLinks).values(links);
    await this._recomputeSupplierPaidFlags(supplierId);
  },

  // Quitar la imputación de un pago: borra sus supplier_payment_purchase_links → el pago queda
  // sin imputar a compras concretas (las compras que cubría vuelven a pendiente). NO borra el pago
  // (sigue bajando el saldo). Reversible: se puede re-imputar con applySupplierPaymentToPurchases.
  async clearSupplierPaymentImputation(supplierPaymentId: number): Promise<void> {
    const pay = await this.getSupplierPaymentById(supplierPaymentId);
    if (!pay) throw new Error("Pago no encontrado");
    await db.delete(supplierPaymentPurchaseLinks).where(eq(supplierPaymentPurchaseLinks.supplierPaymentId, supplierPaymentId));
    await this._recomputeSupplierPaidFlags(pay.supplierId);
  },

  // Sincroniza el flag físico purchases.is_paid con el netting (pagada = cubierta completa).
  // Mantiene correcto cualquier lugar que lea is_paid directamente.
  async _recomputeSupplierPaidFlags(supplierId: number): Promise<void> {
    const states = await this._supplierPurchaseStates(supplierId);
    const paidIds = states.filter((s) => s.status === "pagada").map((s) => s.id);
    const unpaidIds = states.filter((s) => s.status !== "pagada").map((s) => s.id);
    if (paidIds.length > 0) await db.update(purchases).set({ isPaid: true }).where(inArray(purchases.id, paidIds));
    if (unpaidIds.length > 0) await db.update(purchases).set({ isPaid: false }).where(inArray(purchases.id, unpaidIds));
  },

  // ─── AP CC Summary (resumen mensual por proveedor) ────────────────────────────

  async getAPCCSummary(fromDate: string, toDate: string) {
    const rows = await db.execute(drizzleSql`
      WITH period_purchases AS (
        SELECT supplier_id, SUM(total::numeric) AS facturacion
        FROM purchases
        WHERE supplier_id IS NOT NULL
          AND purchase_date >= ${fromDate}::timestamp
          AND purchase_date < ${toDate}::timestamp
        GROUP BY supplier_id
      ),
      prev_purchases AS (
        SELECT supplier_id, SUM(total::numeric) AS prev_total
        FROM purchases
        WHERE supplier_id IS NOT NULL AND purchase_date < ${fromDate}::timestamp
        GROUP BY supplier_id
      ),
      period_payments AS (
        SELECT supplier_id, SUM(amount::numeric) AS cobranza
        FROM supplier_payments
        WHERE date >= ${fromDate} AND date < ${toDate}
        GROUP BY supplier_id
      ),
      prev_payments AS (
        SELECT supplier_id, SUM(amount::numeric) AS prev_paid
        FROM supplier_payments
        WHERE date < ${fromDate}
        GROUP BY supplier_id
      )
      SELECT
        s.id AS "supplierId",
        s.name AS "supplierName",
        COALESCE(prev_purchases.prev_total, 0) - COALESCE(prev_payments.prev_paid, 0) AS "saldoMesAnterior",
        COALESCE(period_purchases.facturacion, 0) AS facturacion,
        COALESCE(period_payments.cobranza, 0) AS cobranza,
        (COALESCE(prev_purchases.prev_total, 0) - COALESCE(prev_payments.prev_paid, 0))
          + COALESCE(period_purchases.facturacion, 0)
          - COALESCE(period_payments.cobranza, 0) AS saldo
      FROM suppliers s
      LEFT JOIN period_purchases ON period_purchases.supplier_id = s.id
      LEFT JOIN prev_purchases ON prev_purchases.supplier_id = s.id
      LEFT JOIN period_payments ON period_payments.supplier_id = s.id
      LEFT JOIN prev_payments ON prev_payments.supplier_id = s.id
      WHERE s.active = true
        AND (
          period_purchases.facturacion IS NOT NULL
          OR prev_purchases.prev_total IS NOT NULL
          OR period_payments.cobranza IS NOT NULL
        )
      ORDER BY s.name
    `);

    const supplierRows = (rows.rows as any[]).map((r) => ({
      supplierId: Number(r.supplierId),
      supplierName: String(r.supplierName),
      saldoMesAnterior: Math.round(parseFloat(r.saldoMesAnterior ?? "0")),
      facturacion: Math.round(parseFloat(r.facturacion ?? "0")),
      cobranza: Math.round(parseFloat(r.cobranza ?? "0")),
      saldo: Math.round(parseFloat(r.saldo ?? "0")),
    }));

    // % de deuda: proporción del saldo de cada proveedor sobre el total adeudado (saldos positivos)
    const totalDeuda = supplierRows.reduce((s, r) => s + (r.saldo > 0 ? r.saldo : 0), 0);
    const suppliersWithPct = supplierRows
      .map((r) => ({
        ...r,
        pct: totalDeuda > 0 && r.saldo > 0 ? (r.saldo / totalDeuda) * 100 : 0,
      }))
      .sort((a, b) => b.saldo - a.saldo); // mayor saldo a menor, igual que la CC de clientes

    const totals = supplierRows.reduce(
      (acc, r) => ({
        saldoMesAnterior: acc.saldoMesAnterior + r.saldoMesAnterior,
        facturacion: acc.facturacion + r.facturacion,
        cobranza: acc.cobranza + r.cobranza,
        saldo: acc.saldo + r.saldo,
      }),
      { saldoMesAnterior: 0, facturacion: 0, cobranza: 0, saldo: 0 }
    );

    return { fromDate, toDate, suppliers: suppliersWithPct, totals };
  },

  // ─── AP CC Detail (detalle mensual de un proveedor) ───────────────────────────

  async getAPCCSupplierDetail(supplierId: number, month: number, year: number) {
    const fromDate = `${year}-${String(month).padStart(2, "0")}-01`;
    const toDate = month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, "0")}-01`;

    const [supplier, purchasesPrevRows, purchasesInRows, paymentsRows, chequesRows] = await Promise.all([
      db.select().from(suppliers).where(eq(suppliers.id, supplierId)).limit(1),
      // Compras anteriores al período
      db.execute(drizzleSql`
        SELECT COALESCE(SUM(total::numeric), 0) AS prev_total
        FROM purchases WHERE supplier_id = ${supplierId} AND purchase_date < ${fromDate}::timestamp
      `),
      // Compras del período
      db.execute(drizzleSql`
        SELECT id, folio, total::text AS total, purchase_date::text AS "purchaseDate",
               payment_method AS "paymentMethod", is_paid AS "isPaid",
               COALESCE(total_empty_cost, 0)::text AS "totalEmptyCost"
        FROM purchases
        WHERE supplier_id = ${supplierId}
          AND purchase_date >= ${fromDate}::timestamp
          AND purchase_date < ${toDate}::timestamp
        ORDER BY purchase_date DESC
      `),
      // Pagos del período y anteriores
      db.execute(drizzleSql`
        SELECT id, supplier_id AS "supplierId", date, amount::text AS amount, method, notes,
               purchase_id AS "purchaseId", created_at AS "createdAt"
        FROM supplier_payments
        WHERE supplier_id = ${supplierId}
        ORDER BY date DESC
      `),
      // Cheques emitidos a este proveedor (para el detalle + plazo)
      db.execute(drizzleSql`
        SELECT id, numero, monto::float AS monto, fecha_cobro AS "fechaCobro",
               created_at AS "createdAt", estado, notas
        FROM cheques
        WHERE supplier_id = ${supplierId} AND tipo = 'emitido'
        ORDER BY created_at DESC
      `),
    ]);

    const sup = supplier[0];
    if (!sup) throw new Error("Supplier not found");

    const prevPurchasesTotal = parseFloat((purchasesPrevRows.rows[0] as any)?.prev_total ?? "0");

    const allPayments = paymentsRows.rows as any[];
    const prevPaymentsTotal = allPayments
      .filter((p) => (p.date as string) < fromDate)
      .reduce((s, p) => s + parseFloat(p.amount ?? "0"), 0);
    const paymentsInPeriod = allPayments.filter((p) => (p.date as string) >= fromDate && (p.date as string) < toDate);

    const saldoMesAnterior = Math.round(prevPurchasesTotal - prevPaymentsTotal);

    // Netting: estado (pagada/parcial/pendiente) y monto pagado por compra
    const purchaseStates = await this._supplierPurchaseStates(supplierId);
    const stateById = new Map(purchaseStates.map((s) => [s.id, s]));

    const purchasesInPeriod = (purchasesInRows.rows as any[]).map((p) => {
      const total = Math.round(parseFloat(p.total ?? "0"));
      const stt = stateById.get(Number(p.id));
      const status = stt ? stt.status : (Boolean(p.isPaid) ? "pagada" : "pendiente");
      const paidAmount = stt ? stt.covered : (Boolean(p.isPaid) ? total : 0);
      return {
        id: Number(p.id),
        folio: String(p.folio),
        purchaseDate: String(p.purchaseDate),
        total,
        paymentMethod: String(p.paymentMethod ?? "cuenta_corriente"),
        isPaid: status === "pagada",
        status,        // "pagada" | "parcial" | "pendiente"
        paidAmount,    // cuánto lleva imputado (para parciales)
        totalEmptyCost: Math.round(parseFloat(p.totalEmptyCost ?? "0")),
      };
    });

    const facturacion = purchasesInPeriod.reduce((s, p) => s + p.total, 0);
    const cobranza = paymentsInPeriod.reduce((s, p) => s + Math.round(parseFloat(p.amount ?? "0")), 0);
    const saldo = saldoMesAnterior + facturacion - cobranza;

    // Cheques emitidos a este proveedor: plazo = fecha_cobro − fecha de emisión (created_at)
    const toDay = (v: any) => new Date(v).toISOString().slice(0, 10);
    const diffDays = (a: string, b: string) =>
      Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
    const emitidos = (chequesRows.rows as any[]).map((c) => {
      const fechaEmision = toDay(c.createdAt);
      // Fuente de verdad = columna cheques.numero (misma que Caja). Fallback: parsear notas
      // (cheques viejos que guardaban el Nº solo en las notas) para no perder el dato.
      const numCol = typeof c.numero === "string" ? c.numero.trim() : (c.numero ?? null);
      const numMatch = typeof c.notas === "string" ? c.notas.match(/N[º°o]\s*([^\s,;]+)/i) : null;
      return {
        id: Number(c.id),
        numero: numCol || (numMatch ? numMatch[1] : null),
        monto: Number(c.monto),
        fechaEmision,
        fechaCobro: String(c.fechaCobro),
        emisionMs: new Date(c.createdAt).getTime(),
        plazoDias: diffDays(fechaEmision, String(c.fechaCobro)),
        estado: String(c.estado),
      };
    });
    const plazoPromedioChequesDias = emitidos.length > 0
      ? Math.round(emitidos.reduce((s, c) => s + c.plazoDias, 0) / emitidos.length)
      : null;
    // Lista para la tabla de la CC, ordenada por fecha de cobro
    const cheques = emitidos
      .map(({ emisionMs, ...c }) => c)
      .sort((a, b) => (a.fechaCobro < b.fechaCobro ? -1 : a.fechaCobro > b.fechaCobro ? 1 : 0));

    // Estado de imputación por pago: links explícitos (supplier_payment_purchase_links) o el legacy
    // supplier_payments.purchase_id. Para que el usuario vea de un vistazo qué pago está asociado a compras.
    const imputRows = (await db.execute(drizzleSql`
      SELECT sp.id AS "paymentId",
        COUNT(l.id)::int AS "nLinks",
        COALESCE(SUM(l.amount_applied::numeric), 0)::float AS "montoImputado",
        STRING_AGG(p.folio, ', ' ORDER BY p.purchase_date) AS "folios",
        sp.purchase_id AS "legacyPurchaseId",
        (SELECT folio FROM purchases WHERE id = sp.purchase_id) AS "legacyFolio",
        (SELECT total::float FROM purchases WHERE id = sp.purchase_id) AS "legacyTotal"
      FROM supplier_payments sp
      LEFT JOIN supplier_payment_purchase_links l ON l.supplier_payment_id = sp.id
      LEFT JOIN purchases p ON p.id = l.purchase_id
      WHERE sp.supplier_id = ${supplierId}
      GROUP BY sp.id, sp.purchase_id
    `)).rows as any[];
    const imputById = new Map<number, { count: number; folios: string; monto: number }>();
    for (const r of imputRows) {
      const nLinks = Number(r.nLinks ?? 0);
      if (nLinks > 0) {
        imputById.set(Number(r.paymentId), { count: nLinks, folios: r.folios ?? "", monto: Math.round(Number(r.montoImputado ?? 0)) });
      } else if (r.legacyPurchaseId != null && r.legacyFolio) {
        imputById.set(Number(r.paymentId), { count: 1, folios: String(r.legacyFolio), monto: Math.round(Number(r.legacyTotal ?? 0)) });
      } else {
        imputById.set(Number(r.paymentId), { count: 0, folios: "", monto: 0 });
      }
    }

    // Vincular cada pago con método CHEQUE a su cheque emitido (mismo monto, emisión más cercana al pago)
    const usedCheque = new Set<number>();
    const payments = paymentsInPeriod.map((p) => {
      const imputacion = imputById.get(Number(p.id)) ?? { count: 0, folios: "", monto: 0 };
      const base = { ...p, amount: parseFloat(p.amount ?? "0"), imputacion };
      if (String(p.method ?? "").toUpperCase() !== "CHEQUE") return base;
      const payMs = new Date(p.createdAt ?? p.date).getTime();
      let bestIdx = -1, bestDelta = Infinity;
      emitidos.forEach((c, i) => {
        if (usedCheque.has(i) || Math.abs(c.monto - base.amount) > 0.5) return;
        const delta = Math.abs(c.emisionMs - payMs);
        if (delta < bestDelta) { bestDelta = delta; bestIdx = i; }
      });
      if (bestIdx < 0) return base;
      usedCheque.add(bestIdx);
      return { ...base, chequeFechaCobro: emitidos[bestIdx].fechaCobro, chequePlazoDias: emitidos[bestIdx].plazoDias };
    });

    return {
      supplier: { id: sup.id, name: sup.name, phone: sup.phone, email: sup.email, cuit: sup.cuit, ccType: sup.ccType },
      month,
      year,
      saldoMesAnterior,
      facturacion,
      cobranza,
      saldo,
      plazoPromedioChequesDias,
      cheques,
      purchases: purchasesInPeriod,
      payments,
    };
  },

  // ─── Vacíos vs Vales (historial completo por proveedor) ──────────────────────
  async getSupplierEmptiesDetail(supplierId: number) {
    const [emptiesRows, valesRows] = await Promise.all([
      db.execute(drizzleSql`
        SELECT pi.id, pi.purchase_id, pi.empty_cost::text AS empty_cost,
               pi.purchase_qty::text AS purchase_qty, pi.quantity::text AS quantity,
               pi.purchase_unit,
               p.folio, p.purchase_date::text AS purchase_date,
               pr.name AS product_name
        FROM purchase_items pi
        JOIN purchases p ON p.id = pi.purchase_id
        JOIN products pr ON pr.id = pi.product_id
        WHERE p.supplier_id = ${supplierId}
          AND pi.empty_cost > 0
        ORDER BY p.purchase_date DESC
      `),
      db.execute(drizzleSql`
        SELECT id, date, amount::text AS amount, notes
        FROM supplier_payments
        WHERE supplier_id = ${supplierId} AND method = 'VALE'
        ORDER BY date DESC
      `),
    ]);

    const empties = (emptiesRows.rows as any[]).map((r) => {
      const emptyCostPerUnit = parseFloat(r.empty_cost ?? "0");
      const qty = r.purchase_qty ? parseFloat(r.purchase_qty) : parseFloat(r.quantity ?? "0");
      return {
        purchaseId: Number(r.purchase_id),
        folio: String(r.folio),
        purchaseDate: String(r.purchase_date),
        productName: String(r.product_name),
        qty,
        emptyCostPerUnit,
        total: emptyCostPerUnit * qty,
      };
    });

    const vales = (valesRows.rows as any[]).map((r) => ({
      id: Number(r.id),
      date: String(r.date),
      amount: parseFloat(r.amount ?? "0"),
      notes: r.notes,
    }));

    const totalEmptyQty = empties.reduce((s, e) => s + e.qty, 0);
    const totalEmptyAmount = empties.reduce((s, e) => s + e.total, 0);
    const totalValesAmount = vales.reduce((s, v) => s + v.amount, 0);
    const avgEmptyCost = totalEmptyQty > 0 ? totalEmptyAmount / totalEmptyQty : 0;
    const totalValesQty = avgEmptyCost > 0 ? totalValesAmount / avgEmptyCost : 0;

    return {
      empties,
      vales,
      totalEmptyQty,
      totalEmptyAmount,
      totalValesQty,
      totalValesAmount,
      avgEmptyCost,
      saldoVacios: totalEmptyQty - totalValesQty,
    };
  },

  // ─── Dashboard Stats ─────────────────────────────────────────────────────────
  async getDashboardStats(from: string, to: string) {
    // 1) Ventas + ganancia bruta en el período (approved orders, IVA diferenciado por producto)
    const salesRow = await db.execute(drizzleSql`
      SELECT
        COALESCE(SUM(
          CASE
            WHEN oi.price_per_unit::numeric = 0 THEN 0
            WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            ELSE oi.quantity::numeric * oi.price_per_unit::numeric
          END
        ), 0) AS ventas,
        COALESCE(SUM(
          CASE
            WHEN oi.price_per_unit::numeric = 0 THEN 0
            WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            ELSE oi.quantity::numeric * oi.price_per_unit::numeric
          END
          - oi.quantity::numeric * COALESCE(oi.override_cost_per_unit, oi.cost_per_unit)::numeric
        ), 0) AS ganancia_bruta
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE o.status = 'approved'
        AND o.order_date >= ${from}::timestamp
        AND o.order_date < ${to}::timestamp
        AND (o.notes IS NULL OR o.notes NOT LIKE '%Facturación histórica importada%')
    `);

    // 2) Días trabajados (días con al menos 1 pedido aprobado no-histórico)
    const diasRow = await db.execute(drizzleSql`
      SELECT COUNT(DISTINCT order_date)::int AS dias_trabajados
      FROM orders
      WHERE status = 'approved'
        AND order_date >= ${from}::timestamp
        AND order_date < ${to}::timestamp
        AND (notes IS NULL OR notes NOT LIKE '%Facturación histórica importada%')
    `);

    // 3) Totales merma/rinde del período
    // Rinde = movimientos "Rinde" (manual 'Rinde' + 'Rinde — Pedido…' del rinde de pedido:
    //   producto que salió vendido sin stock, valuado al último costo).
    // Merma = movimientos "Merma" (ajuste de stock a la baja, mercadería que faltaba).
    // Se usa prefijo (ILIKE 'Rinde%' / 'Merma%') para NO contar la VENTA del rinde
    // ("Stock insuficiente (rinde)…", que es la salida ya incluida en la ganancia bruta),
    // ni reversiones ("Reversión…" / "REVERTIDO"), ni correcciones/ajustes de peso.
    const mermaRow = await db.execute(drizzleSql`
      SELECT
        COALESCE(SUM(CASE WHEN sm.notes ILIKE 'Merma%' THEN sm.quantity::numeric * COALESCE(sm.unit_cost::numeric, 0) ELSE 0 END), 0) AS merma,
        COALESCE(SUM(CASE WHEN sm.notes ILIKE 'Rinde%' THEN sm.quantity::numeric * COALESCE(sm.unit_cost::numeric, 0) ELSE 0 END), 0) AS rinde
      FROM stock_movements sm
      WHERE sm.created_at >= ${from}::timestamp
        AND sm.created_at < ${to}::timestamp
        AND (sm.notes ILIKE 'Merma%' OR sm.notes ILIKE 'Rinde%')
    `);

    // 5a) Vacíos recibidos en el período
    const vaciosRecibidosRow = await db.execute(drizzleSql`
      SELECT
        COALESCE(SUM(COALESCE(pi.purchase_qty, pi.quantity)::numeric), 0) AS qty,
        COALESCE(SUM(pi.empty_cost::numeric * COALESCE(pi.purchase_qty, pi.quantity)::numeric), 0) AS pesos
      FROM purchase_items pi
      JOIN purchases p ON p.id = pi.purchase_id
      WHERE pi.empty_cost::numeric > 0
        AND p.purchase_date::date >= ${from}::date AND p.purchase_date::date < ${to}::date
    `);

    // 5b) Vacíos entregados (vales VALE) en el período
    const vaciosEntregadosRow = await db.execute(drizzleSql`
      SELECT COALESCE(SUM(sp.amount::numeric), 0) AS pesos
      FROM supplier_payments sp
      WHERE sp.method = 'VALE'
        AND sp.date::date >= ${from}::date AND sp.date::date < ${to}::date
    `);

    // 5c) Histórico all-time para calcular en poder
    const vaciosHistRow = await db.execute(drizzleSql`
      SELECT
        COALESCE(SUM(COALESCE(pi.purchase_qty, pi.quantity)::numeric), 0) AS hist_qty,
        COALESCE(SUM(pi.empty_cost::numeric * COALESCE(pi.purchase_qty, pi.quantity)::numeric), 0) AS hist_pesos,
        COALESCE((SELECT SUM(sp.amount::numeric) FROM supplier_payments sp WHERE sp.method = 'VALE'), 0) AS hist_vales_pesos
      FROM purchase_items pi WHERE pi.empty_cost::numeric > 0
    `);

    // 6) Deuda a proveedores (all-time) = Σcompras − Σpagos sobre proveedores activos.
    // Debe coincidir EXACTO con el total del módulo Proveedores (getAPCCSummary.totals.saldo):
    // ahí el saldo de cada proveedor es Σcompras − Σpagos (todos, sin filtrar por is_paid/método).
    // El cálculo anterior excluía compras pagadas por efectivo/transf (pero dejaba sus pagos) y los
    // pagos VALE → subestimaba la deuda. Sumamos cada lado por separado (evita join cartesiano).
    const deudaRow = await db.execute(drizzleSql`
      SELECT
        COALESCE((SELECT SUM(p.total::numeric)  FROM purchases p         JOIN suppliers s ON s.id = p.supplier_id  WHERE s.active = true), 0)
      - COALESCE((SELECT SUM(sp.amount::numeric) FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id WHERE s.active = true), 0)
        AS deuda
    `);

    // 7) Deuda de clientes (all-time AR balance)
    // Incluye: opening_balance + facturación con IVA - cobranza - retenciones
    // Rollup: hijos acumulados en padre mediante COALESCE(parent_customer_id, id)
    const deudaClientesRow = await db.execute(drizzleSql`
      WITH ventas_por_padre AS (
        SELECT
          COALESCE(c.parent_customer_id, c.id) AS parent_id,
          SUM(
            CASE
              WHEN oi.price_per_unit::numeric = 0 THEN 0
              WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
              ELSE oi.quantity::numeric * oi.price_per_unit::numeric
            END
          ) AS facturacion
        FROM orders o
        JOIN customers c ON c.id = o.customer_id
        JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.status = 'approved'
        GROUP BY COALESCE(c.parent_customer_id, c.id)
      ),
      pagos_por_padre AS (
        SELECT
          COALESCE(c.parent_customer_id, c.id) AS parent_id,
          SUM(CASE WHEN py.method != 'RETENCION' THEN py.amount::numeric ELSE 0 END) AS cobranza,
          SUM(CASE WHEN py.method  = 'RETENCION' THEN py.amount::numeric ELSE 0 END) AS retenciones
        FROM payments py
        JOIN customers c ON c.id = py.customer_id
        GROUP BY COALESCE(c.parent_customer_id, c.id)
      ),
      opening_por_padre AS (
        SELECT
          COALESCE(parent_customer_id, id) AS parent_id,
          SUM(opening_balance::numeric) AS total_opening
        FROM customers
        WHERE active = true
        GROUP BY COALESCE(parent_customer_id, id)
      ),
      notas_por_padre AS (
        SELECT COALESCE(c.parent_customer_id, c.id) AS parent_id,
          SUM(CASE WHEN n.tipo = 'NC' THEN -n.total::numeric ELSE n.total::numeric END) AS neto
        FROM cc_notas n JOIN customers c ON c.id = n.customer_id
        GROUP BY COALESCE(c.parent_customer_id, c.id)
      ),
      saldos AS (
        SELECT GREATEST(0,
          COALESCE(ob.total_opening, 0)
          + COALESCE(v.facturacion,  0)
          + COALESCE(nn.neto,        0)
          - COALESCE(py.cobranza,    0)
          - COALESCE(py.retenciones, 0)
        ) AS saldo_positivo
        FROM customers c
        LEFT JOIN ventas_por_padre  v  ON v.parent_id  = c.id
        LEFT JOIN pagos_por_padre   py ON py.parent_id = c.id
        LEFT JOIN opening_por_padre ob ON ob.parent_id = c.id
        LEFT JOIN notas_por_padre   nn ON nn.parent_id = c.id
        WHERE c.active = true AND c.parent_customer_id IS NULL
      )
      SELECT COALESCE(SUM(saldo_positivo), 0) AS deuda_clientes
      FROM saldos
    `);

    // 8) Stock valorizado actual (real-time, no date filter)
    const stockValRow = await db.execute(drizzleSql`
      SELECT COALESCE(SUM(pu.stock_qty::numeric * pu.avg_cost::numeric), 0) AS stock_valorizado
      FROM product_units pu
      WHERE pu.stock_qty::numeric > 0 AND pu.is_active = true
    `);

    // 9) Comisiones por vendedor (período). 16/11: habilitadas por cobranzas del período + saldadas por facturación.
    const comisionesRows = {
      rows: (await Promise.all((await comisiones.getVendedores()).map(async (v) => ({
        vendedor: v, comision_total: (await comisiones.comisionesEnRango(v, from.slice(0, 10), to.slice(0, 10))).total,
      })))).filter((r) => r.comision_total > 0).sort((a, b) => b.comision_total - a.comision_total),
    };

    const s = (salesRow.rows[0] as any) ?? {};
    const dt = (diasRow.rows[0] as any) ?? {};
    const m = (mermaRow.rows[0] as any) ?? {};
    const vr = (vaciosRecibidosRow.rows[0] as any) ?? {};
    const ve = (vaciosEntregadosRow.rows[0] as any) ?? {};
    const vh = (vaciosHistRow.rows[0] as any) ?? {};
    const d = (deudaRow.rows[0] as any) ?? {};
    const dc = (deudaClientesRow.rows[0] as any) ?? {};
    const sv = (stockValRow.rows[0] as any) ?? {};

    let ventas = parseFloat(s.ventas ?? "0");
    let ganancia_bruta = parseFloat(s.ganancia_bruta ?? "0");
    const mermaTotal = parseFloat(m.merma ?? "0");
    const rindeTotal = parseFloat(m.rinde ?? "0");
    let ganancia_real = ganancia_bruta + rindeTotal - mermaTotal;

    // Días en el período
    const fromMs = new Date(from).getTime();
    const toMs = new Date(to).getTime();
    const diasPeriodo = Math.max(1, Math.ceil((toMs - fromMs) / 86400000));

    const histQty = parseFloat(vh.hist_qty ?? "0");
    const histPesos = parseFloat(vh.hist_pesos ?? "0");
    const histValesPesos = parseFloat(vh.hist_vales_pesos ?? "0");
    const avgCost = histQty > 0 ? histPesos / histQty : 0;
    const histEntregadosQty = avgCost > 0 ? Math.round(histValesPesos / avgCost) : 0;
    const enPoderQty = Math.max(0, histQty - histEntregadosQty);
    const enPoderPesos = Math.max(0, histPesos - histValesPesos);

    let diasTrabajados = Math.max(1, parseInt(dt.dias_trabajados ?? "0") || 1);

    // Override ventas/ganancia for historical months (Jan/Feb/Mar 2026)
    const histMonth = isHistoricalMonth(from, to);
    if (histMonth) {
      const hs = getHistoricalMonthStats(histMonth.month, histMonth.year);
      if (hs) {
        ventas = hs.ventas;
        ganancia_bruta = hs.ganancia_bruta;
        ganancia_real = hs.ganancia_bruta; // no merma/rinde data for historical months
        diasTrabajados = hs.diasTrabajados;
      }
    }

    // Cheques en circulación (no suman entre sí ni con deudas — cada uno es su propio concepto)
    const chequesRow = await db.execute(drizzleSql`
      SELECT
        COALESCE(SUM(CASE WHEN tipo = 'emitido'  AND estado = 'en_cartera' THEN monto::numeric ELSE 0 END), 0) AS cheques_emitidos,
        COALESCE(SUM(CASE WHEN tipo = 'recibido' AND estado = 'en_cartera' THEN monto::numeric ELSE 0 END), 0) AS cheques_en_cartera
      FROM cheques
    `);
    const chq = (chequesRow.rows[0] as any) ?? {};

    // ── Ventas y bultos por semana (lunes-domingo, calendario real) ─────────────
    const ventasSemanaRow = await db.execute(drizzleSql`
      SELECT to_char(date_trunc('week', o.order_date::date), 'YYYY-MM-DD') AS wk,
        COALESCE(SUM(
          CASE
            WHEN oi.price_per_unit::numeric = 0 THEN 0
            WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            ELSE oi.quantity::numeric * oi.price_per_unit::numeric
          END
        ), 0) AS ventas
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE o.status = 'approved'
        AND o.order_date >= ${from}::timestamp AND o.order_date < ${to}::timestamp
        AND (o.notes IS NULL OR o.notes NOT LIKE '%Facturación histórica importada%')
      GROUP BY date_trunc('week', o.order_date::date)
    `);
    // Bultos = lo que se cargó en compras como CAJON o BOLSA (cantidad de envases)
    const bultosSemanaRow = await db.execute(drizzleSql`
      SELECT to_char(date_trunc('week', p.purchase_date::date), 'YYYY-MM-DD') AS wk,
        COALESCE(SUM(
          CASE WHEN pi.purchase_unit IN ('CAJON','BOLSA') THEN pi.purchase_qty::numeric
               WHEN pi.unit IN ('CAJON','BOLSA') THEN pi.quantity::numeric
               ELSE 0 END
        ), 0) AS bultos
      FROM purchases p
      JOIN purchase_items pi ON pi.purchase_id = p.id
      WHERE p.purchase_date >= ${from}::timestamp AND p.purchase_date < ${to}::timestamp
      GROUP BY date_trunc('week', p.purchase_date::date)
    `);
    const ventasByWeek = new Map<string, number>();
    for (const r of ventasSemanaRow.rows as any[]) ventasByWeek.set(String(r.wk), parseFloat(r.ventas ?? "0"));
    const bultosByWeek = new Map<string, number>();
    for (const r of bultosSemanaRow.rows as any[]) bultosByWeek.set(String(r.wk), parseFloat(r.bultos ?? "0"));

    // Enumerar las semanas calendario (lunes) que solapan [from, to)
    const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const fmtDM = (d: Date) => `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}`;
    const fromD = new Date(from + "T00:00:00");
    const toD = new Date(to + "T00:00:00");
    const semanas: { label: string; ventas: number; bultos: number }[] = [];
    let bultosTotal = 0;
    let wkStart = new Date(fromD);
    wkStart.setDate(wkStart.getDate() - ((wkStart.getDay() + 6) % 7)); // lunes de la semana de 'from'
    wkStart.setHours(0, 0, 0, 0);
    let guard = 0;
    while (wkStart < toD && guard++ < 80) {
      const wkEnd = new Date(wkStart); wkEnd.setDate(wkStart.getDate() + 7);
      const segStart = wkStart < fromD ? fromD : wkStart;
      const segEnd = wkEnd > toD ? toD : wkEnd;
      if (segStart < segEnd) {
        const key = ymd(wkStart);
        const v = ventasByWeek.get(key) ?? 0;
        const b = bultosByWeek.get(key) ?? 0;
        bultosTotal += b;
        const lastDay = new Date(segEnd.getTime() - 86400000);
        semanas.push({ label: `${fmtDM(segStart)}–${fmtDM(lastDay)}`, ventas: Math.round(v), bultos: Math.round(b) });
      }
      wkStart = wkEnd;
    }

    // ── Ganancia Neta: ganancia_real − egresos operativos categorizados ──────────
    // Egresos = caja_movements egresos con afecta_egresos=true (MISMA lógica que el
    // gráfico de egresos B6: flag de bank_categories + fallback por texto). Período
    // [from, to). fecha_cobertura = última fecha con egresos cargados (MP/Galicia).
    const egRows = (await db.execute(drizzleSql`
      SELECT category, amount::float AS amount, date
      FROM caja_movements
      WHERE type = 'egreso' AND date >= ${from} AND date < ${to}
    `)).rows as any[];
    const bankCatsRows = (await db.execute(drizzleSql`SELECT lower(name) AS name, afecta_egresos FROM bank_categories`)).rows as any[];
    const afectaMap = new Map<string, boolean>(bankCatsRows.map(r => [r.name, r.afecta_egresos]));
    const excludeText = (cat: string) => {
      const l = (cat ?? "").toLowerCase();
      return l.includes("proveedor") || l.includes("mercader") || l.includes("banco propio")
        || l.includes("retiro") || l.includes("cheque rechazado");
    };
    const cuentaEnGrafico = (cat: string) => {
      const flag = afectaMap.get((cat ?? "").toLowerCase());
      return flag === undefined ? !excludeText(cat) : flag !== false;  // true = suma al gráfico/neta
    };
    let egresosOperativos = 0, cantidadMovimientosEgresos = 0, fechaCoberturaEgresos: string | null = null;
    for (const r of egRows) {
      if (r.date && (fechaCoberturaEgresos === null || r.date > fechaCoberturaEgresos)) fechaCoberturaEgresos = r.date;
      if (cuentaEnGrafico(r.category)) { egresosOperativos += r.amount; cantidadMovimientosEgresos++; }
    }
    egresosOperativos = Math.round(egresosOperativos);
    const ganancia_neta = ganancia_real - egresosOperativos;

    return {
      ventas,
      ganancia_bruta,
      mermaTotal,
      rindeTotal,
      ganancia_real,
      ganancia_neta,
      egresosOperativos,
      cantidadMovimientosEgresos,
      fechaCoberturaEgresos,
      diasPeriodo,
      diasTrabajados,
      semanas,
      bultosTotal: Math.round(bultosTotal),
      chequesEmitidos: parseFloat(chq.cheques_emitidos ?? "0"),
      chequesEnCartera: parseFloat(chq.cheques_en_cartera ?? "0"),
      vaciosRecibidosPeriodo: { qty: parseFloat(vr.qty ?? "0"), pesos: parseFloat(vr.pesos ?? "0") },
      vaciosEntregadosPeriodo: { pesos: parseFloat(ve.pesos ?? "0"), qty: avgCost > 0 ? Math.round(parseFloat(ve.pesos ?? "0") / avgCost) : 0 },
      vaciosEnPoder: { qty: enPoderQty, pesos: enPoderPesos },
      deudaProveedores: Math.max(0, parseFloat(d.deuda ?? "0")),
      deudaClientes: parseFloat(dc.deuda_clientes ?? "0"),
      stockValorizado: parseFloat(sv.stock_valorizado ?? "0"),
      comisiones: (comisionesRows.rows as any[]).map((r) => ({
        vendedor: String(r.vendedor),
        total: parseFloat(r.comision_total ?? "0"),
      })),
    };
  },

  // ─── Evolución mensual (ventas + margen bruto % por mes, ventana de 12) ────────
  // Serie para los gráficos del dashboard. UNA query con GROUP BY mes, replicando
  // EXACTO el criterio de ventas/ganancia de getDashboardStats (mismo CASE de IVA por
  // producto, mismo costo override, mismos filtros: approved + sin facturación
  // histórica importada). Los meses históricos (ene/feb/mar 2026) se mergean con el
  // mismo override hardcodeado que usa getDashboardStats → coinciden con lo que el
  // dashboard muestra para esos meses. Margen = ganancia_bruta / ventas × 100.
  async getMonthlyTrend(): Promise<{ ym: string; ventas: number; margen: number }[]> {
    const rows = await db.execute(drizzleSql`
      SELECT
        to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS ym,
        COALESCE(SUM(
          CASE
            WHEN oi.price_per_unit::numeric = 0 THEN 0
            WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            ELSE oi.quantity::numeric * oi.price_per_unit::numeric
          END
        ), 0) AS ventas,
        COALESCE(SUM(
          CASE
            WHEN oi.price_per_unit::numeric = 0 THEN 0
            WHEN COALESCE(o.iva_override, COALESCE(o.iva_override, (c.has_iva AND (c.iva_since IS NULL OR o.order_date::date >= c.iva_since)))) THEN oi.quantity::numeric * oi.price_per_unit::numeric * (1 + COALESCE(p.iva_rate, 0.105))
            ELSE oi.quantity::numeric * oi.price_per_unit::numeric
          END
          - oi.quantity::numeric * COALESCE(oi.override_cost_per_unit, oi.cost_per_unit)::numeric
        ), 0) AS ganancia_bruta
      FROM orders o
      JOIN customers c ON c.id = o.customer_id
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN products p ON p.id = oi.product_id
      WHERE o.status = 'approved'
        AND (o.notes IS NULL OR o.notes NOT LIKE '%Facturación histórica importada%')
      GROUP BY 1
    `);

    const map = new Map<string, { ventas: number; ganancia: number }>();
    for (const r of rows.rows as any[]) {
      map.set(String(r.ym), { ventas: parseFloat(r.ventas ?? "0"), ganancia: parseFloat(r.ganancia_bruta ?? "0") });
    }
    // Override de meses históricos (mismo dato que getDashboardStats)
    for (const h of listHistoricalMonths()) {
      map.set(h.ym, { ventas: h.ventas, ganancia: h.ganancia_bruta });
    }

    return [...map.entries()]
      .filter(([, v]) => v.ventas > 0)                 // solo meses con ventas reales
      .sort(([a], [b]) => a.localeCompare(b))          // cronológico (más viejo → nuevo)
      .slice(-12)                                      // ventana móvil: últimos 12
      .map(([ym, v]) => ({
        ym,
        ventas: v.ventas,
        margen: v.ventas > 0 ? +((v.ganancia / v.ventas) * 100).toFixed(2) : 0,
      }));
  },

  // ─── Commissions Detail ───────────────────────────────────────────────────
  async getSalespersons(): Promise<string[]> {
    return comisiones.getVendedores();
  },

  // 16/11: detalle del mes = cobranzas que habilitaron comisión + pedidos saldados (por facturación). Ver server/comisiones.ts.
  async getCommissionDetail(salesperson: string, month: number, year: number) {
    return comisiones.detalleMes(salesperson, year, month);
  },

  // ─── Lista de Precios ──────────────────────────────────────────────────────
  async getPriceList(): Promise<PriceListItem[]> {
    return db.select().from(priceListItems)
      .where(eq(priceListItems.active, true))
      .orderBy(asc(priceListItems.category), asc(priceListItems.sortOrder), asc(priceListItems.productName));
  },

  async logPriceListChange(d: { itemId: number | null; productName: string | null; action: "create" | "update" | "delete"; before?: unknown; after?: unknown; userId?: number | null }): Promise<void> {
    try { await db.insert(priceListHistory).values({ itemId: d.itemId, productName: d.productName, action: d.action, before: (d.before ?? null) as any, after: (d.after ?? null) as any, userId: d.userId ?? null }); } catch (e: any) { console.error("[lista de precios] historial:", e.message); }
  },
  async createPriceListItem(data: InsertPriceListItem, userId?: number | null): Promise<PriceListItem> {
    const [item] = await db.insert(priceListItems).values(data).returning();
    await this.logPriceListChange({ itemId: item.id, productName: item.productName, action: "create", after: item, userId });
    return item;
  },

  async updatePriceListItem(id: number, data: Partial<InsertPriceListItem>, userId?: number | null): Promise<PriceListItem> {
    const [before] = await db.select().from(priceListItems).where(eq(priceListItems.id, id)).limit(1);
    const [item] = await db.update(priceListItems).set(data).where(eq(priceListItems.id, id)).returning();
    await this.logPriceListChange({ itemId: id, productName: item?.productName ?? before?.productName ?? null, action: "update", before, after: item, userId });
    return item;
  },

  async deletePriceListItem(id: number, userId?: number | null): Promise<void> {
    const [before] = await db.select().from(priceListItems).where(eq(priceListItems.id, id)).limit(1);
    if (before) await this.logPriceListChange({ itemId: id, productName: before.productName, action: "delete", before, userId });
    await db.update(priceListItems).set({ active: false }).where(eq(priceListItems.id, id));
  },

  async reorderPriceListItems(ids: number[]): Promise<void> {
    for (let i = 0; i < ids.length; i++) {
      await db.update(priceListItems).set({ sortOrder: i }).where(eq(priceListItems.id, ids[i]));
    }
  },

  // ─── Facturas Electrónicas ────────────────────────────────────────────────────
  async createInvoice(data: InsertInvoice): Promise<Invoice> {
    // Use explicit raw SQL to avoid RETURNING * including condicion_iva_receptor_id
    // if the migration hasn't run yet.
    const { condicionIvaReceptorId, detailMode, ...rest } = data as any;
    const rows = await db.execute(drizzleSql`
      INSERT INTO invoices (order_id, customer_id, invoice_type, invoice_number, point_of_sale, cae, cae_expiry, total, iva_amount, description)
      VALUES (${rest.orderId}, ${rest.customerId}, ${rest.invoiceType}, ${rest.invoiceNumber}, ${rest.pointOfSale ?? 4},
              ${rest.cae}, ${rest.caeExpiry}, ${rest.total}, ${rest.ivaAmount}, ${rest.description ?? null})
      RETURNING id, order_id AS "orderId", customer_id AS "customerId",
                invoice_type AS "invoiceType", invoice_number AS "invoiceNumber",
                point_of_sale AS "pointOfSale", cae, cae_expiry AS "caeExpiry",
                total, iva_amount AS "ivaAmount", description, created_at AS "createdAt"
    `);
    const inv = (rows.rows[0] as any) as Invoice;
    if (condicionIvaReceptorId != null) {
      try {
        await db.execute(drizzleSql`UPDATE invoices SET condicion_iva_receptor_id = ${condicionIvaReceptorId} WHERE id = ${inv.id}`);
      } catch { /* column not yet created by migration */ }
    }
    if (detailMode != null) {
      try {
        await db.execute(drizzleSql`UPDATE invoices SET detail_mode = ${detailMode} WHERE id = ${inv.id}`);
        (inv as any).detailMode = detailMode;
      } catch { /* column not yet created by migration */ }
    }
    // A-13: desglose por alícuota (para notas de crédito exactas)
    if (rest.neto105 != null) {
      try { await db.execute(drizzleSql`UPDATE invoices SET neto_105 = ${rest.neto105}, iva_105 = ${rest.iva105 ?? 0}, neto_21 = ${rest.neto21 ?? 0}, iva_21 = ${rest.iva21 ?? 0} WHERE id = ${inv.id}`); Object.assign(inv, { neto105: rest.neto105, iva105: rest.iva105, neto21: rest.neto21, iva21: rest.iva21 }); } catch {}
    }
    return inv;
  },

  async getInvoices(filters?: { customerId?: number; orderId?: number; from?: string; to?: string }): Promise<(Invoice & { customerName: string; customerPhone: string | null; orderRemitoNum: string | null; creditNoteId: number | null; creditNoteNumber: string | null; creditNoteCae: string | null; creditNoteCaeExpiry: string | null; creditNoteCreatedAt: string | null })[]> {
    // Base query — no credit_notes join so it always succeeds even if table is missing
    let q = drizzleSql`
      SELECT
        i.id, i.order_id AS "orderId", i.customer_id AS "customerId",
        i.invoice_type AS "invoiceType", i.invoice_number AS "invoiceNumber",
        i.point_of_sale AS "pointOfSale", i.cae, i.cae_expiry AS "caeExpiry",
        i.total, i.iva_amount AS "ivaAmount", i.description,
        i.detail_mode AS "detailMode",
        i.created_at AS "createdAt",
        c.name AS "customerName", c.phone AS "customerPhone",
        o.remito_num AS "orderRemitoNum"
      FROM invoices i
      JOIN customers c ON c.id = i.customer_id
      JOIN orders o ON o.id = i.order_id
      WHERE 1=1
    `;
    if (filters?.customerId) q = drizzleSql`${q} AND i.customer_id = ${filters.customerId}`;
    if (filters?.orderId)    q = drizzleSql`${q} AND i.order_id = ${filters.orderId}`;
    if (filters?.from) q = drizzleSql`${q} AND i.created_at >= ${filters.from}::date`;
    if (filters?.to) q = drizzleSql`${q} AND i.created_at < (${filters.to}::date + interval '1 day')`;
    q = drizzleSql`${q} ORDER BY i.created_at DESC`;
    const invoiceRows = (await db.execute(q)).rows as any[];

    // Enrich with credit note data — optional, falls back gracefully if table missing
    const emptyCn = { creditNoteId: null, creditNoteNumber: null, creditNoteCae: null, creditNoteCaeExpiry: null, creditNoteCreatedAt: null };
    try {
      const cnRows = (await db.execute(drizzleSql`
        SELECT invoice_id AS "invoiceId", id AS "creditNoteId",
               credit_note_number AS "creditNoteNumber",
               cae AS "creditNoteCae", cae_expiry AS "creditNoteCaeExpiry",
               created_at AS "creditNoteCreatedAt"
        FROM credit_notes
      `)).rows as any[];
      const cnMap = new Map(cnRows.map((r: any) => [r.invoiceId, r]));
      return invoiceRows.map((r: any) => ({ ...r, ...(cnMap.get(r.id) ?? emptyCn) }));
    } catch {
      return invoiceRows.map((r: any) => ({ ...r, ...emptyCn }));
    }
  },

  // ─── A-13: varios pedidos por factura ───
  async linkInvoiceOrders(invoiceId: number, orderIds: number[]): Promise<void> {
    if (!orderIds.length) return;
    await db.insert(invoiceOrders).values(orderIds.map((orderId) => ({ invoiceId, orderId })));
  },
  async getInvoiceOrderIds(invoiceId: number): Promise<number[]> {
    const rows = await db.select({ orderId: invoiceOrders.orderId }).from(invoiceOrders).where(eq(invoiceOrders.invoiceId, invoiceId)).orderBy(asc(invoiceOrders.id));
    return rows.map((r) => r.orderId);
  },
  async getCreditNotesByInvoiceId(invoiceId: number): Promise<CreditNote[]> {
    try {
      const rows = await db.execute(drizzleSql`
        SELECT id, invoice_id AS "invoiceId", customer_id AS "customerId", credit_note_type AS "creditNoteType", credit_note_number AS "creditNoteNumber",
               point_of_sale AS "pointOfSale", cae, cae_expiry AS "caeExpiry", total, iva_amount AS "ivaAmount", condicion_iva_receptor_id AS "condicionIvaReceptorId",
               description, created_at AS "createdAt", neto_105 AS "neto105", iva_105 AS "iva105", neto_21 AS "neto21", iva_21 AS "iva21" FROM credit_notes WHERE invoice_id = ${invoiceId} ORDER BY id`);
      return rows.rows as CreditNote[];
    } catch { return []; }
  },

  async getInvoiceById(id: number): Promise<{ invoice: Invoice; customer: Customer; order: Order & { items: (OrderItem & { product: Product | null })[] }; orders: (Order & { customer: Customer; items: (OrderItem & { product: Product | null })[] })[] } | null> {
    // Raw SQL to avoid Drizzle including condicion_iva_receptor_id if not yet created
    const invRows = await db.execute(drizzleSql`
      SELECT id, order_id AS "orderId", customer_id AS "customerId",
             invoice_type AS "invoiceType", invoice_number AS "invoiceNumber",
             point_of_sale AS "pointOfSale", cae, cae_expiry AS "caeExpiry",
             total, iva_amount AS "ivaAmount", description, created_at AS "createdAt"
      FROM invoices WHERE id = ${id}
    `);
    const inv = (invRows.rows[0] as any) as (Invoice & { condicionIvaReceptorId?: number | null }) | undefined;
    if (!inv) return null;
    // Try to read condicion (column may not exist yet)
    try {
      const cRows = await db.execute(drizzleSql`SELECT condicion_iva_receptor_id AS "condicionIvaReceptorId" FROM invoices WHERE id = ${id}`);
      inv.condicionIvaReceptorId = (cRows.rows[0] as any)?.condicionIvaReceptorId ?? null;
    } catch { inv.condicionIvaReceptorId = null; }
    try {
      const bRows = await db.execute(drizzleSql`SELECT neto_105 AS "neto105", iva_105 AS "iva105", neto_21 AS "neto21", iva_21 AS "iva21" FROM invoices WHERE id = ${id}`);
      Object.assign(inv as any, bRows.rows[0] ?? {});
    } catch { /* columnas nuevas */ }
    // Modo de presentación persistido al emitir (columna puede no existir aún)
    try {
      const dRows = await db.execute(drizzleSql`SELECT detail_mode AS "detailMode" FROM invoices WHERE id = ${id}`);
      (inv as any).detailMode = (dRows.rows[0] as any)?.detailMode ?? null;
    } catch { (inv as any).detailMode = null; }

    const [customer] = await db.select().from(customers).where(eq(customers.id, inv.customerId));
    // A-13: todos los pedidos de la factura (invoice_orders); el primero es invoices.order_id
    let ids = await this.getInvoiceOrderIds(id);
    if (!ids.includes(inv.orderId)) ids = [inv.orderId, ...ids];
    const full: (Order & { customer: Customer; items: (OrderItem & { product: Product | null })[] })[] = [];
    for (const oid of ids) {
      const [o] = await db.select().from(orders).where(eq(orders.id, oid));
      if (!o) continue;
      const [oc] = await db.select().from(customers).where(eq(customers.id, o.customerId));
      const rawItems = await db.select().from(orderItems).where(eq(orderItems.orderId, o.id));
      const items = await Promise.all(rawItems.map(async (item) => {
        const product = item.productId ? ((await db.select().from(products).where(eq(products.id, item.productId)).limit(1))[0] ?? null) : null;
        return { ...item, product: product as Product | null };
      }));
      full.push({ ...o, customer: oc, items });
    }
    const first = full[0];
    // `order` = el primero con TODOS los renglones (para el PDF y la NC); `orders` = detalle por pedido
    const order = { ...first, items: full.flatMap((o) => o.items) } as Order & { items: (OrderItem & { product: Product | null })[] };
    return { invoice: inv, customer, order, orders: full };
  },

  async createCreditNote(data: InsertCreditNote): Promise<CreditNote> {
    const rows = await db.execute(drizzleSql`
      INSERT INTO credit_notes
        (invoice_id, customer_id, credit_note_type, credit_note_number, point_of_sale,
         cae, cae_expiry, total, iva_amount, condicion_iva_receptor_id, description, neto_105, iva_105, neto_21, iva_21)
      VALUES
        (${data.invoiceId}, ${data.customerId}, ${data.creditNoteType}, ${data.creditNoteNumber},
         ${data.pointOfSale ?? 4}, ${data.cae}, ${data.caeExpiry}, ${data.total}, ${data.ivaAmount},
         ${data.condicionIvaReceptorId ?? null}, ${data.description ?? null},
         ${(data as any).neto105 ?? null}, ${(data as any).iva105 ?? null}, ${(data as any).neto21 ?? null}, ${(data as any).iva21 ?? null})
      RETURNING id, invoice_id AS "invoiceId", customer_id AS "customerId",
                credit_note_type AS "creditNoteType", credit_note_number AS "creditNoteNumber",
                point_of_sale AS "pointOfSale", cae, cae_expiry AS "caeExpiry",
                total, iva_amount AS "ivaAmount", condicion_iva_receptor_id AS "condicionIvaReceptorId",
                description, created_at AS "createdAt"
    `);
    return rows.rows[0] as CreditNote;
  },

  async getCreditNoteByInvoiceId(invoiceId: number): Promise<CreditNote | null> {
    try {
      const rows = await db.execute(drizzleSql`
        SELECT id, invoice_id AS "invoiceId", customer_id AS "customerId",
               credit_note_type AS "creditNoteType", credit_note_number AS "creditNoteNumber",
               point_of_sale AS "pointOfSale", cae, cae_expiry AS "caeExpiry",
               total, iva_amount AS "ivaAmount", condicion_iva_receptor_id AS "condicionIvaReceptorId",
               description, created_at AS "createdAt"
        FROM credit_notes WHERE invoice_id = ${invoiceId}
      `);
      return (rows.rows[0] as CreditNote) ?? null;
    } catch {
      return null;
    }
  },

  // ─── Caja ───────────────────────────────────────────────────────────────────
  async getCajaSummary(from: string, to: string): Promise<{
    totalIngresos: number;
    totalEgresos: number;
    saldo: number;
    payments: { id: number; date: string; amount: string; method: string; notes: string | null; customerName: string }[];
    supplierPayments: { id: number; date: string; amount: string; method: string; notes: string | null; supplierName: string }[];
    manualMovements: CajaMovement[];
  }> {
    const pmts = await db
      .select({
        id: payments.id,
        date: payments.date,
        amount: payments.amount,
        method: payments.method,
        notes: payments.notes,
        customerName: customers.name,
      })
      .from(payments)
      .innerJoin(customers, eq(payments.customerId, customers.id))
      .where(and(drizzleSql`${payments.date} >= ${from}`, drizzleSql`${payments.date} <= ${to}`))
      .orderBy(desc(payments.date));

    const spmts = await db
      .select({
        id: supplierPayments.id,
        date: supplierPayments.date,
        amount: supplierPayments.amount,
        method: supplierPayments.method,
        notes: supplierPayments.notes,
        supplierName: suppliers.name,
      })
      .from(supplierPayments)
      .innerJoin(suppliers, eq(supplierPayments.supplierId, suppliers.id))
      .where(and(drizzleSql`${supplierPayments.date} >= ${from}`, drizzleSql`${supplierPayments.date} <= ${to}`))
      .orderBy(desc(supplierPayments.date));

    const manualMovements = await db
      .select()
      .from(cajaMovements)
      .where(and(drizzleSql`${cajaMovements.date} >= ${from}`, drizzleSql`${cajaMovements.date} <= ${to}`))
      .orderBy(desc(cajaMovements.date));

    const sumPayments = pmts.reduce((acc, p) => acc + parseFloat(p.amount ?? "0"), 0);
    const sumManualIn = manualMovements.filter(m => m.type === "ingreso").reduce((acc, m) => acc + parseFloat(m.amount ?? "0"), 0);
    const sumSupplier = spmts.reduce((acc, p) => acc + parseFloat(p.amount ?? "0"), 0);
    const sumManualOut = manualMovements.filter(m => m.type === "egreso").reduce((acc, m) => acc + parseFloat(m.amount ?? "0"), 0);

    const totalIngresos = sumPayments + sumManualIn;
    const totalEgresos = sumSupplier + sumManualOut;

    return {
      totalIngresos,
      totalEgresos,
      saldo: totalIngresos - totalEgresos,
      payments: pmts.map(p => ({ ...p, amount: p.amount ?? "0" })),
      supplierPayments: spmts.map(p => ({ ...p, amount: p.amount ?? "0" })),
      manualMovements,
    };
  },

  async getCajaBalance(): Promise<{ efectivo: number; transferencia: number; cheque: number; otro: number }> {
    const normalizeMethod = (m: string | null): "efectivo" | "transferencia" | "cheque" | "otro" => {
      const k = (m || "").toLowerCase();
      if (k === "efectivo") return "efectivo";
      if (k === "transferencia" || k === "banco" || k === "transferencia bancaria") return "transferencia";
      if (k === "cheque") return "cheque";
      return "otro";
    };

    const bal = { efectivo: 0, transferencia: 0, cheque: 0, otro: 0 };

    const pmtRows = await db.select({ amount: payments.amount, method: payments.method }).from(payments);
    for (const p of pmtRows) {
      const k = normalizeMethod(p.method);
      bal[k] += parseFloat(p.amount ?? "0");
    }

    const spRows = await db.select({ amount: supplierPayments.amount, method: supplierPayments.method }).from(supplierPayments);
    for (const p of spRows) {
      const k = normalizeMethod(p.method);
      bal[k] -= parseFloat(p.amount ?? "0");
    }

    const manRows = await db
      .select({ amount: cajaMovements.amount, method: cajaMovements.method, type: cajaMovements.type })
      .from(cajaMovements)
      .where(drizzleSql`${cajaMovements.method} IS NOT NULL`);
    for (const m of manRows) {
      const k = normalizeMethod(m.method);
      const amt = parseFloat(m.amount ?? "0");
      if (m.type === "ingreso") bal[k] += amt;
      else bal[k] -= amt;
    }

    return bal;
  },

  async getCajaTrend(months = 6): Promise<Array<{ month: string; label: string; ingresos: number; egresos: number }>> {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const startD = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);
    const endD = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const fromStr = `${startD.getFullYear()}-${pad(startD.getMonth() + 1)}-01`;
    const toStr = `${endD.getFullYear()}-${pad(endD.getMonth() + 1)}-${pad(endD.getDate())}`;

    const [pmtRows, orderRows, manInRows, supplierRows, manOutRows] = await Promise.all([
      db.select({
        month: drizzleSql<string>`to_char(${payments.date}::date, 'YYYY-MM')`,
        total: drizzleSql<string>`sum(${payments.amount}::numeric)`,
      }).from(payments)
        .where(and(drizzleSql`${payments.date} >= ${fromStr}`, drizzleSql`${payments.date} <= ${toStr}`))
        .groupBy(drizzleSql`to_char(${payments.date}::date, 'YYYY-MM')`),

      db.select({
        month: drizzleSql<string>`to_char(${orders.approvedAt}::date, 'YYYY-MM')`,
        total: drizzleSql<string>`sum(${orders.total}::numeric)`,
      }).from(orders)
        .where(and(eq(orders.status, "approved"),
          drizzleSql`${orders.approvedAt}::date >= ${fromStr}::date`,
          drizzleSql`${orders.approvedAt}::date <= ${toStr}::date`))
        .groupBy(drizzleSql`to_char(${orders.approvedAt}::date, 'YYYY-MM')`),

      db.select({
        month: drizzleSql<string>`to_char(${cajaMovements.date}::date, 'YYYY-MM')`,
        total: drizzleSql<string>`sum(${cajaMovements.amount}::numeric)`,
      }).from(cajaMovements)
        .where(and(eq(cajaMovements.type, "ingreso"),
          drizzleSql`${cajaMovements.date} >= ${fromStr}`, drizzleSql`${cajaMovements.date} <= ${toStr}`))
        .groupBy(drizzleSql`to_char(${cajaMovements.date}::date, 'YYYY-MM')`),

      db.select({
        month: drizzleSql<string>`to_char(${supplierPayments.date}::date, 'YYYY-MM')`,
        total: drizzleSql<string>`sum(${supplierPayments.amount}::numeric)`,
      }).from(supplierPayments)
        .where(and(drizzleSql`${supplierPayments.date} >= ${fromStr}`, drizzleSql`${supplierPayments.date} <= ${toStr}`))
        .groupBy(drizzleSql`to_char(${supplierPayments.date}::date, 'YYYY-MM')`),

      db.select({
        month: drizzleSql<string>`to_char(${cajaMovements.date}::date, 'YYYY-MM')`,
        total: drizzleSql<string>`sum(${cajaMovements.amount}::numeric)`,
      }).from(cajaMovements)
        .where(and(eq(cajaMovements.type, "egreso"),
          drizzleSql`${cajaMovements.date} >= ${fromStr}`, drizzleSql`${cajaMovements.date} <= ${toStr}`))
        .groupBy(drizzleSql`to_char(${cajaMovements.date}::date, 'YYYY-MM')`),
    ]);

    const get = (rows: { month: string; total: string }[], key: string) =>
      parseFloat(rows.find(r => r.month === key)?.total ?? "0");

    const MONTHS_ES = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
    const result = [];
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
      const label = `${MONTHS_ES[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`;
      const ingresos = get(pmtRows, key) + get(orderRows, key) + get(manInRows, key);
      const egresos = get(supplierRows, key) + get(manOutRows, key);
      result.push({ month: key, label, ingresos, egresos });
    }
    return result;
  },

  async createCajaMovement(data: InsertCajaMovement, userId: number): Promise<CajaMovement> {
    const [m] = await db.insert(cajaMovements).values({ ...data, createdBy: userId }).returning();
    return m;
  },

  async deleteCajaMovement(id: number): Promise<void> {
    await db.delete(cajaMovements).where(eq(cajaMovements.id, id));
  },

  async syncBankMovementToCaja(data: {
    sourceId: string;
    date: string;
    type: "ingreso" | "egreso";
    description: string;
    amount: string;
    category: string;
    method: string;
  }): Promise<void> {
    await db.delete(cajaMovements).where(drizzleSql`${cajaMovements.sourceId} = ${data.sourceId}`);
    await db.insert(cajaMovements).values({
      sourceId: data.sourceId,
      date: data.date,
      type: data.type,
      description: data.description,
      amount: data.amount,
      category: data.category,
      method: data.method,
    });
  },

  async deleteBankMovementFromCaja(sourceId: string): Promise<void> {
    await db.delete(cajaMovements).where(drizzleSql`${cajaMovements.sourceId} = ${sourceId}`);
    await db.delete(cajaMovements).where(drizzleSql`${cajaMovements.sourceId} = ${sourceId + ":fee"}`);
    await this.deleteRetiroByMovimientoRef(sourceId);
  },

  // Sincroniza el movimiento PRINCIPAL de MP categorizado a caja con el monto TRANSFERIDO (gross).
  // La comisión se maneja por separado en syncMpFee (para cubrir TODOS los movimientos, no solo este).
  // Retiro: el monto del retiro es el transferido (gross). Si no se pasa socioId, se conserva el del retiro previo.
  async reconcileMpCajaMovement(data: {
    sourceId: string; date: string; type: "ingreso" | "egreso";
    description: string; gross: number; category: string; socioId?: number | null;
  }): Promise<void> {
    let socioId = data.socioId ?? null;
    if (socioId == null) {
      const prev = await db.execute(drizzleSql`SELECT socio_id FROM retiros WHERE movimiento_ref = ${data.sourceId} LIMIT 1`);
      socioId = (prev.rows[0] as any)?.socio_id ?? null;
    }
    await db.delete(cajaMovements).where(drizzleSql`${cajaMovements.sourceId} = ${data.sourceId}`);
    await this.deleteRetiroByMovimientoRef(data.sourceId);

    await db.insert(cajaMovements).values({
      sourceId: data.sourceId, date: data.date, type: data.type,
      description: data.description, amount: data.gross.toFixed(2), category: data.category, method: "TRANSFERENCIA",
    });
    if (data.category === "Retiro" && socioId != null) {
      await this.createRetiro({
        socioId, monto: data.gross, fecha: data.date, origen: "movimiento",
        movimientoRef: data.sourceId, notas: data.description,
      });
    }
  },

  // Comisión de MP como egreso en categoría "Comisiones" (sourceId mp:<id>:fee).
  // Se aplica a TODO movimiento con comisión (cobros, pagos, retiros, etc.), esté categorizado o no,
  // así el total de "Comisiones" en egresos coincide con el total de comisiones del período en Bancos.
  async syncMpFee(data: { sourceId: string; fee: number; date: string; description: string }): Promise<void> {
    const feeSrc = `${data.sourceId}:fee`;
    await db.delete(cajaMovements).where(drizzleSql`${cajaMovements.sourceId} = ${feeSrc}`);
    if (data.fee > 0.005) {
      await db.insert(cajaMovements).values({
        sourceId: feeSrc, date: data.date, type: "egreso",
        description: `Comisión MP — ${data.description}`, amount: data.fee.toFixed(2),
        category: "Comisiones", method: "TRANSFERENCIA",
      });
    }
  },

  // Monto actual del caja_movement principal por sourceId (para detectar los que aún no separan comisión)
  async getCajaAmountsBySourceIds(sourceIds: string[]): Promise<Map<string, number>> {
    if (sourceIds.length === 0) return new Map();
    const rows = await db.select({ sourceId: cajaMovements.sourceId, amount: cajaMovements.amount })
      .from(cajaMovements)
      .where(inArray(cajaMovements.sourceId, sourceIds));
    return new Map(rows.map(r => [String(r.sourceId), parseFloat(String(r.amount ?? "0"))]));
  },

  // Backfill: inserta entradas de banco que ya tenían categoría pero aún no están en caja_movements
  async backfillBankMovementsToCaja(movements: Array<{
    sourceId: string;
    date: string;
    type: "ingreso" | "egreso";
    description: string;
    amount: string;
    category: string;
    method: string;
  }>): Promise<number> {
    if (movements.length === 0) return 0;
    const sourceIds = movements.map(m => m.sourceId);
    const existing = await db
      .select({ sid: cajaMovements.sourceId })
      .from(cajaMovements)
      .where(inArray(cajaMovements.sourceId, sourceIds));
    const existingSet = new Set(existing.map(r => r.sid));
    const toSync = movements.filter(m => !existingSet.has(m.sourceId));
    for (const m of toSync) {
      await db.insert(cajaMovements).values({
        sourceId: m.sourceId,
        date: m.date,
        type: m.type,
        description: m.description,
        amount: m.amount,
        category: m.category,
        method: m.method,
      });
    }
    return toSync.length;
  },

  // ─── Bank Categories ─────────────────────────────────────────────────────────
  async getBankCategories(): Promise<BankCategory[]> {
    return db.select().from(bankCategories).orderBy(asc(bankCategories.id));
  },

  async createBankCategory(name: string, afectaEgresos: boolean = true): Promise<BankCategory> {
    const [cat] = await db.insert(bankCategories).values({ name, afectaEgresos }).returning();
    return cat;
  },

  async updateBankCategory(id: number, name: string): Promise<BankCategory> {
    const [cat] = await db.update(bankCategories).set({ name }).where(eq(bankCategories.id, id)).returning();
    return cat;
  },

  // ─── Lector Galicia (paso 6): importar extracto → galicia_movements + caja_movements ──
  // Parsea, clasifica por reglas, deduplica y reconcilia a caja_movements. Idempotente
  // (ON CONFLICT DO NOTHING en galicia, upsert por source_id en caja). Con dryRun=true
  // corre todo en una transacción que hace ROLLBACK (verificación sin persistir).
  async importGaliciaExtracto(buffer: Buffer, opts?: { dryRun?: boolean }): Promise<{
    totalParseados: number; insertadosGalicia: number; duplicados: number;
    reconciliadosCaja: number; sinCategoria: number; retirosEfectivo: number;
    cobrosPendientes: number; yaContabilizados: number;
    porCategoria: { category: string; n: number; total: number }[];
    cruceCheques: any;   // resultado del cruce ECHEQ↔cheque emitido (auto al cargar)
  }> {
    const { parseGaliciaExtracto, classifyGaliciaMovement, tratamientoCobro, GALICIA_NEW_CATEGORIES, galiciaClave } =
      await import("./galicia-parser");
    const { createHash } = await import("crypto");
    const movs = parseGaliciaExtracto(buffer);

    const run = async (exec: any) => {
      // Reglas de clasificación
      const rulesRows = (await exec.execute(drizzleSql`SELECT match_concepto, match_leyenda, category_name, prioridad FROM galicia_rules`)).rows as any[];
      const rules = rulesRows.map(r => ({ matchConcepto: r.match_concepto, matchLeyenda: r.match_leyenda, categoryName: r.category_name, prioridad: r.prioridad }));

      // Asegurar categorías nuevas en bank_categories (no pisa las existentes)
      const existing = (await exec.execute(drizzleSql`SELECT lower(name) AS name FROM bank_categories`)).rows.map((r: any) => r.name);
      for (const c of GALICIA_NEW_CATEGORIES) {
        if (!existing.includes(c.toLowerCase())) {
          await exec.execute(drizzleSql`INSERT INTO bank_categories (name) VALUES (${c})`);
        }
      }
      // Cuenta Efectivo (única que lleva saldo): los "Retiro de efectivo" suman a su saldo
      const efeRow = (await exec.execute(drizzleSql`SELECT id FROM cuentas_financieras WHERE tipo = 'efectivo' LIMIT 1`)).rows[0] as any;
      const efectivoId: number | null = efeRow?.id ?? null;
      // Socios (para auto-asignar retiros por la leyenda del extracto)
      const socios = (await exec.execute(drizzleSql`SELECT id, nombre FROM socios WHERE activo = true`)).rows as { id: number; nombre: string }[];

      let insertadosGalicia = 0, duplicados = 0, reconciliadosCaja = 0, sinCategoria = 0, cobrosPendientes = 0, yaContabilizados = 0, retirosEfectivo = 0;
      const porCat: Record<string, { n: number; total: number }> = {};

      // Lo que ya está cargado en las fechas del archivo (30/10): cada CSV trae días para atrás, así que se cuenta
      // cuántas veces está cada movimiento (galiciaClave, sin saldo) y solo se agrega lo que falta.
      const fechasArchivo = movs.map((m) => m.fecha).sort();
      const yaCargado = new Map<string, number>();   // clave → cuántas quedan por "consumir" con el archivo
      const totalClave = new Map<string, number>();  // clave → cuántas hay en total (para numerar las nuevas)
      if (fechasArchivo.length > 0) {
        const existentes = (await exec.execute(drizzleSql`
          SELECT fecha, debito, credito, comprobante, descripcion, concepto FROM galicia_movements
          WHERE fecha >= ${fechasArchivo[0]} AND fecha <= ${fechasArchivo[fechasArchivo.length - 1]}`)).rows as any[];
        for (const r of existentes) {
          const k = galiciaClave(r);
          yaCargado.set(k, (yaCargado.get(k) ?? 0) + 1);
          totalClave.set(k, (totalClave.get(k) ?? 0) + 1);
        }
      }

      for (const m of movs) {
        const clave = galiciaClave(m);
        const pendientes = yaCargado.get(clave) ?? 0;
        if (pendientes > 0) { yaCargado.set(clave, pendientes - 1); duplicados++; continue; } // ya estaba cargado
        const orden = (totalClave.get(clave) ?? 0) + 1;
        totalClave.set(clave, orden);
        m.id = `galicia:${m.fecha}:${m.comprobante && m.comprobante !== "-" ? m.comprobante : "-"}:${m.monto.toFixed(2)}:${m.direccion === "egreso" ? "E" : "I"}:${createHash("sha1").update(clave).digest("hex").slice(0, 8)}:${orden}`;

        // Salida de plata a la cuenta de un socio (leyenda con su nombre y apellido) = Retiro, sea cual sea el concepto
        const socioRetiro = m.direccion === "egreso" ? matchSocioByLeyenda(m.leyendas, socios) : null;
        const category = socioRetiro != null ? "Retiro" : classifyGaliciaMovement(m, rules);
        const { yaContabilizado, asignacionCc } = tratamientoCobro(category);
        if (!category) sinCategoria++;
        if (asignacionCc === "pendiente") cobrosPendientes++;
        if (yaContabilizado) yaContabilizados++;
        const k = category ?? "(sin categoría)";
        porCat[k] = porCat[k] ?? { n: 0, total: 0 };
        porCat[k].n++; porCat[k].total += m.monto;

        // 1) staging galicia_movements (dedup por id)
        const ins = await exec.execute(drizzleSql`
          INSERT INTO galicia_movements (id, fecha, descripcion, debito, credito, grupo_concepto, concepto, comprobante, leyendas, saldo, tipo_movimiento, category, categoria_auto, ya_contabilizado, asignacion_cc)
          VALUES (${m.id}, ${m.fecha}, ${m.descripcion}, ${m.debito}, ${m.credito}, ${m.grupoConcepto}, ${m.concepto}, ${m.comprobante}, ${m.leyendas}, ${m.saldo}, ${m.tipoMovimiento}, ${category}, ${category != null}, ${yaContabilizado}, ${asignacionCc})
          ON CONFLICT (id) DO NOTHING
        `);
        const inserted = (ins as any).rowCount ?? 0;
        if (inserted > 0) insertadosGalicia++; else { duplicados++; continue; } // segunda barrera: id ya existía

        // 2) reconciliar a caja_movements SOLO si tiene categoría (igual que MP)
        if (category) {
          const sourceId = `galicia:${m.id}`;
          await exec.execute(drizzleSql`DELETE FROM caja_movements WHERE source_id = ${sourceId}`);
          await exec.execute(drizzleSql`
            INSERT INTO caja_movements (source_id, date, type, description, amount, category, method)
            VALUES (${sourceId}, ${m.fecha}, ${m.direccion}, ${m.descripcion || m.concepto}, ${m.monto.toFixed(2)}, ${category}, 'TRANSFERENCIA')
          `);
          reconciliadosCaja++;

          // 3) "Retiro de efectivo" (extracción de cajero) = transferencia interna Galicia→Efectivo.
          //    Suma al saldo de la cuenta Efectivo (movimiento_cuenta ingreso, dedup por origen_id).
          //    NOTA: solo afecta el saldo si su fecha > saldo_base_fecha de Efectivo (si es anterior,
          //    ya está absorbido en el saldo_base; el filtro lo excluye → no doble cuenta).
          if (category === "Retiro de efectivo" && efectivoId != null) {
            await exec.execute(drizzleSql`DELETE FROM movimientos_cuenta WHERE origen_tipo = 'galicia_efectivo' AND origen_id = ${sourceId}`);
            await exec.execute(drizzleSql`
              INSERT INTO movimientos_cuenta (cuenta_id, fecha, signo, monto, concepto, origen_tipo, origen_id)
              VALUES (${efectivoId}, ${m.fecha}::timestamp, 'ingreso', ${m.monto.toFixed(2)}, ${"Extracción Galicia → Efectivo"}, 'galicia_efectivo', ${sourceId})
            `);
            retirosEfectivo++;
          }

          // 4) AUTOMÁTICO: "Retiro" con leyenda que nombra a un socio → crea su fila en retiros
          //    (suma en la card del socio). Si la leyenda no nombra socio → no asigna (queda sin socio).
          //    Idempotente: solo corre en movimientos nuevos (los duplicados hacen continue arriba) +
          //    ON CONFLICT (movimiento_ref) DO NOTHING como segunda barrera.
          if (category === "Retiro") {
            const socioId = socioRetiro ?? matchSocioByLeyenda(m.leyendas, socios);
            if (socioId != null) {
              await exec.execute(drizzleSql`
                INSERT INTO retiros (socio_id, monto, fecha, origen, movimiento_ref, notas)
                VALUES (${socioId}, ${m.monto.toFixed(2)}, ${m.fecha}, 'movimiento', ${sourceId}, ${m.leyendas || m.descripcion || null})
                ON CONFLICT (movimiento_ref) WHERE movimiento_ref IS NOT NULL DO NOTHING
              `);
            }
          }
        }
      }

      // Cruce de cheques AUTOMÁTICO: tras reconciliar los movimientos, ejecutar el mismo cruce
      // que el endpoint manual, en el MISMO exec (así participa del rollback en dryRun).
      // Idempotente: los cheques ya cobrados no se re-tocan → no baja cheques emitidos dos veces.
      const cruceCheques = await this._reconcileChequesEmitidosTx(exec);
      // Cruce de RECIBIDOS depositados (crédito "G.DE CHEQUE") → marca cobrado los que acreditaron.
      const cruceChequesRecibidos = await this._reconcileChequesRecibidosTx(exec);

      const porCategoria = Object.entries(porCat).map(([category, v]) => ({ category, n: v.n, total: Math.round(v.total) }))
        .sort((a, b) => b.total - a.total);
      return { totalParseados: movs.length, insertadosGalicia, duplicados, reconciliadosCaja, sinCategoria, cobrosPendientes, yaContabilizados, retirosEfectivo, porCategoria, cruceCheques, cruceChequesRecibidos };
    };

    if (opts?.dryRun) {
      // Ejecuta en transacción y fuerza rollback (no persiste) — para verificación
      let result: any = null;
      try {
        await db.transaction(async (tx) => { result = await run(tx); throw new Error("__DRYRUN_ROLLBACK__"); });
      } catch (e: any) { if (e.message !== "__DRYRUN_ROLLBACK__") throw e; }
      return result;
    }
    return run(db);
  },

  // ─── Lector Galicia: movimientos para la vista de Banco (B1, solo lectura) ─────
  // Devuelve cada movimiento de galicia_movements en la MISMA forma que un MpMovement
  // (la vista de /bancos los renderiza con el mismo componente). categoryId se resuelve
  // desde el nombre de category vía bank_categories para que el CategoryPicker lo muestre.
  async getGaliciaMovementsForView(from?: string, to?: string): Promise<any[]> {
    const conds: string[] = [];
    if (from) conds.push(`g.fecha >= '${from.replace(/'/g, "")}'`);
    if (to)   conds.push(`g.fecha <= '${to.replace(/'/g, "")}'`);
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = (await db.execute(drizzleSql`
      SELECT g.id, g.fecha, g.descripcion, g.debito::float AS debito, g.credito::float AS credito,
             g.concepto, g.comprobante, g.leyendas, g.tipo_movimiento, g.category,
             g.categoria_auto, g.ya_contabilizado, g.asignacion_cc,
             bc.id AS category_id
      FROM galicia_movements g
      LEFT JOIN bank_categories bc ON lower(bc.name) = lower(g.category)
      ${drizzleSql.raw(where)}
      ORDER BY g.fecha DESC, g.id DESC
    `)).rows as any[];

    // Sugerencia de cliente por CUIT (solo cobros pendientes de asignar). El CUIT está
    // en la leyenda (11 dígitos) y matchea customers.cuit (único, no heurístico).
    const cuitDe = (leyenda: string | null): string | null => {
      const m = String(leyenda ?? "").match(/\b(\d{11})\b/);
      return m ? m[1] : null;
    };
    const pendientes = rows.filter(r => r.asignacion_cc === "pendiente");
    const cuitToCustomer = new Map<string, { id: number; name: string }>();
    if (pendientes.length > 0) {
      const custs = (await db.execute(drizzleSql`
        SELECT id, name, regexp_replace(cuit, '[^0-9]', '', 'g') AS cuit_norm
        FROM customers WHERE cuit IS NOT NULL AND cuit <> ''`)).rows as any[];
      for (const c of custs) if (c.cuit_norm) cuitToCustomer.set(String(c.cuit_norm), { id: c.id, name: c.name });
    }

    // Proveedor: egresos "Pago a proveedor" pendientes de aplicar a CC.
    const pagosProvPend = rows.filter(r => r.category === "Pago a proveedor" && r.debito != null && r.asignacion_cc == null);
    let suppliers: { id: number; name: string }[] = [];
    const refsAplicados = new Set<string>();
    if (pagosProvPend.length > 0) {
      suppliers = (await db.execute(drizzleSql`SELECT id, name FROM suppliers`)).rows as any[];
      const sp = (await db.execute(drizzleSql`SELECT movement_ref FROM supplier_payments WHERE movement_ref IS NOT NULL`)).rows as any[];
      for (const x of sp) refsAplicados.add(String(x.movement_ref));
    }
    const matchSupplier = (leyenda: string | null) => {
      const L = String(leyenda ?? "").toUpperCase();
      if (!L) return null;
      for (const s of suppliers) {
        const tokens = String(s.name).toUpperCase().split(/[\s\-]+/).filter(t => t.length >= 4);
        if (tokens.some(t => L.includes(t))) return s;
      }
      return null;
    };

    return rows.map((r) => {
      const isOutgoing = r.debito != null;
      const gross = Math.abs(parseFloat(String(r.debito ?? r.credito ?? 0)));
      // Sugerencia de cliente (solo cobros pendientes)
      let suggestedCustomerId: number | null = null;
      let suggestedCustomerName: string | null = null;
      let suggestedCuit: string | null = null;
      if (r.asignacion_cc === "pendiente") {
        suggestedCuit = cuitDe(r.leyendas);
        const hit = suggestedCuit ? cuitToCustomer.get(suggestedCuit) : undefined;
        if (hit) { suggestedCustomerId = hit.id; suggestedCustomerName = hit.name; }
      }
      // Pago a proveedor pendiente de aplicar a CC (+ hint de proveedor por nombre)
      const esPagoProvPend = r.category === "Pago a proveedor" && isOutgoing && r.asignacion_cc == null;
      const yaAplicadoProv = refsAplicados.has(String(r.id));
      let suggestedSupplierId: number | null = null, suggestedSupplierName: string | null = null;
      if (esPagoProvPend && !yaAplicadoProv) { const sm = matchSupplier(r.leyendas); if (sm) { suggestedSupplierId = sm.id; suggestedSupplierName = sm.name; } }
      return {
        id: r.id,                                   // "galicia:..."
        date_created: `${r.fecha}T00:00:00-03:00`,  // sin hora real en el extracto
        type: r.tipo_movimiento ?? r.concepto ?? "transferencia",
        description: r.descripcion || r.concepto || "",
        status: "approved",
        isOutgoing,
        grossAmount: gross,
        feeAmount: 0,
        netAmount: gross,
        total: gross,
        displayName: r.descripcion || r.leyendas || r.concepto || null,
        categoryId: r.category_id ?? null,          // resuelto desde el nombre
        categoryName: r.category ?? null,           // nombre crudo (por si no está en el catálogo)
        // campos propios de Galicia (para badges/futuro)
        comprobante: r.comprobante ?? null,
        leyendas: r.leyendas ?? null,
        yaContabilizado: r.ya_contabilizado ?? false,
        asignacionCc: r.asignacion_cc ?? null,
        categoriaAuto: r.categoria_auto ?? true,
        // Asignación de cobros (paso 1): cliente sugerido por CUIT
        suggestedCustomerId,
        suggestedCustomerName,
        suggestedCuit,
        // Pago a proveedor: pendiente de aplicar a CC + proveedor sugerido por nombre
        esPagoProvPend: esPagoProvPend && !yaAplicadoProv,
        yaAplicadoProv,
        // Marcado "ya registrado" a mano (asignacion_cc='ya_registrado') → badge informativo
        yaRegistradoProv: r.category === "Pago a proveedor" && isOutgoing && r.asignacion_cc === "ya_registrado",
        suggestedSupplierId,
        suggestedSupplierName,
        source: "galicia",
      };
    });
  },

  // ─── Lector Galicia: corregir categoría de UN movimiento a mano (B4) ──────────
  // Actualiza galicia_movements.category + categoria_auto=false (corrección manual)
  // y re-reconcilia el caja_movement (source_id galicia:...). NO toca galicia_rules
  // (sin aprendizaje automático — decisión del usuario). Idempotente: el caja_movement
  // se rehace con DELETE+INSERT, así A→B→A nunca duplica (siempre 0/1 fila por source_id).
  async setGaliciaCategory(galiciaId: string, categoryName: string | null, opts?: { dryRun?: boolean; socioId?: number | null }): Promise<any> {
    const sourceId = `galicia:${galiciaId}`;

    // Aplica el cambio de categoría + re-reconciliación. Devuelve datos básicos.
    const apply = async (exec: any, name: string | null, socioIdArg?: number | null) => {
      const rows = (await exec.execute(drizzleSql`
        SELECT fecha, descripcion, concepto, leyendas, debito::float AS debito, credito::float AS credito, category
        FROM galicia_movements WHERE id = ${galiciaId}`)).rows as any[];
      if (rows.length === 0) throw new Error("Movimiento Galicia no encontrado");
      const m = rows[0];
      const isOutgoing = m.debito != null;
      const monto = Math.abs(parseFloat(String(m.debito ?? m.credito ?? 0)));
      const direccion = isOutgoing ? "egreso" : "ingreso";
      const desc = m.descripcion || m.concepto || "";

      // 1) categoría + marca de corrección manual
      await exec.execute(drizzleSql`UPDATE galicia_movements SET category = ${name}, categoria_auto = false WHERE id = ${galiciaId}`);

      // 2) re-reconciliar caja_movements (DELETE+INSERT → nunca duplica)
      await exec.execute(drizzleSql`DELETE FROM caja_movements WHERE source_id = ${sourceId}`);
      if (name != null) {
        await exec.execute(drizzleSql`
          INSERT INTO caja_movements (source_id, date, type, description, amount, category, method)
          VALUES (${sourceId}, ${m.fecha}, ${direccion}, ${desc}, ${monto.toFixed(2)}, ${name}, 'TRANSFERENCIA')`);
      }

      // 3) "Retiro de efectivo" → movimiento_cuenta en Efectivo (igual que el import; mantiene consistencia al cambiar A→Retiro o Retiro→A)
      await exec.execute(drizzleSql`DELETE FROM movimientos_cuenta WHERE origen_tipo = 'galicia_efectivo' AND origen_id = ${sourceId}`);
      if (name === "Retiro de efectivo") {
        const efe = (await exec.execute(drizzleSql`SELECT id FROM cuentas_financieras WHERE tipo = 'efectivo' LIMIT 1`)).rows[0] as any;
        if (efe?.id != null) {
          await exec.execute(drizzleSql`
            INSERT INTO movimientos_cuenta (cuenta_id, fecha, signo, monto, concepto, origen_tipo, origen_id)
            VALUES (${efe.id}, ${m.fecha}::timestamp, 'ingreso', ${monto.toFixed(2)}, ${"Extracción Galicia → Efectivo"}, 'galicia_efectivo', ${sourceId})`);
        }
      }

      // 4) MANUAL: "Retiro" del socio → fila en retiros (espejo de reconcileMpCajaMovement).
      //    Conserva el socio previo si no se pasa socioId (idempotente al re-categorizar).
      //    Si la categoría se va de "Retiro", la fila se borra (DELETE de abajo) y no se reinserta.
      let socio = socioIdArg ?? null;
      if (socio == null && name === "Retiro") {
        const prev = (await exec.execute(drizzleSql`SELECT socio_id FROM retiros WHERE movimiento_ref = ${sourceId} LIMIT 1`)).rows[0] as any;
        socio = prev?.socio_id ?? null;
      }
      await exec.execute(drizzleSql`DELETE FROM retiros WHERE movimiento_ref = ${sourceId}`);
      if (name === "Retiro" && socio != null) {
        await exec.execute(drizzleSql`
          INSERT INTO retiros (socio_id, monto, fecha, origen, movimiento_ref, notas)
          VALUES (${socio}, ${monto.toFixed(2)}, ${m.fecha}, 'movimiento', ${sourceId}, ${m.leyendas || desc || null})
          ON CONFLICT (movimiento_ref) WHERE movimiento_ref IS NOT NULL DO NOTHING`);
      }
      return { sourceId, category: name, type: direccion, amount: monto, socioId: socio, originalCategory: m.category };
    };

    // Snapshot para verificación (categoría + filas de caja + retiro del source + conteo de reglas)
    const snapshot = async (exec: any) => {
      const g = (await exec.execute(drizzleSql`SELECT category, categoria_auto FROM galicia_movements WHERE id = ${galiciaId}`)).rows[0];
      const caja = (await exec.execute(drizzleSql`SELECT id, category FROM caja_movements WHERE source_id = ${sourceId} ORDER BY id`)).rows;
      const ret = (await exec.execute(drizzleSql`SELECT id, socio_id, monto::float AS monto FROM retiros WHERE movimiento_ref = ${sourceId}`)).rows;
      const rules = (await exec.execute(drizzleSql`SELECT count(*)::int AS n FROM galicia_rules`)).rows[0];
      return { galiciaCategory: g?.category ?? null, categoriaAuto: g?.categoria_auto ?? null, cajaRows: caja, cajaCount: caja.length, retiroRows: ret, retiroCount: ret.length, rulesCount: rules?.n ?? 0 };
    };

    if (opts?.dryRun) {
      // Verificación sin persistir: captura before → aplica B → after → vuelve al original (round-trip) → rollback
      let evidence: any = null;
      try {
        await db.transaction(async (tx) => {
          const before = await snapshot(tx);
          await apply(tx, categoryName, opts.socioId);
          const after = await snapshot(tx);
          await apply(tx, before.galiciaCategory);   // round-trip a la categoría original
          const roundtrip = await snapshot(tx);
          evidence = { before, after, roundtrip };
          throw new Error("__DRYRUN_ROLLBACK__");
        });
      } catch (e: any) { if (e.message !== "__DRYRUN_ROLLBACK__") throw e; }
      return evidence;
    }

    return apply(db, categoryName, opts?.socioId);
  },

  // ─── Backfill retroactivo: socio a retiros de Galicia ya cargados ─────────────
  // Para movimientos category="Retiro" SIN fila en retiros, hace match leyenda→socio
  // y crea la fila (origen='movimiento', movimiento_ref='galicia:'+id). Sin match → skip.
  // Idempotente: el NOT EXISTS + ON CONFLICT evitan duplicar. dryRun → transacción + rollback.
  async backfillGaliciaRetiros(opts?: { dryRun?: boolean }): Promise<any> {
    const totalsPorSocio = async (exec: any) =>
      (await exec.execute(drizzleSql`SELECT socio_id, sum(monto::float)::float AS total, count(*)::int AS n FROM retiros GROUP BY socio_id ORDER BY socio_id`)).rows;

    const run = async (exec: any) => {
      const socios = (await exec.execute(drizzleSql`SELECT id, nombre FROM socios WHERE activo = true`)).rows as { id: number; nombre: string }[];
      const movs = (await exec.execute(drizzleSql`
        SELECT g.id, g.fecha, g.leyendas, g.descripcion, g.debito::float AS debito, g.credito::float AS credito
        FROM galicia_movements g
        WHERE g.category = 'Retiro'
          AND NOT EXISTS (SELECT 1 FROM retiros r WHERE r.movimiento_ref = 'galicia:' || g.id)
        ORDER BY g.fecha`)).rows as any[];

      const creados: any[] = [], sinSocio: any[] = [];
      for (const m of movs) {
        const sourceId = `galicia:${m.id}`;
        const monto = Math.abs(parseFloat(String(m.debito ?? m.credito ?? 0)));
        const socioId = matchSocioByLeyenda(m.leyendas, socios);
        if (socioId == null) { sinSocio.push({ sourceId, leyenda: m.leyendas, monto }); continue; }
        await exec.execute(drizzleSql`
          INSERT INTO retiros (socio_id, monto, fecha, origen, movimiento_ref, notas)
          VALUES (${socioId}, ${monto.toFixed(2)}, ${m.fecha}, 'movimiento', ${sourceId}, ${m.leyendas || m.descripcion || null})
          ON CONFLICT (movimiento_ref) WHERE movimiento_ref IS NOT NULL DO NOTHING`);
        creados.push({ sourceId, socioId, monto, fecha: m.fecha });
      }
      return { creados, sinSocio, totalesDespues: await totalsPorSocio(exec) };
    };

    const totalesAntes = await totalsPorSocio(db);
    if (opts?.dryRun) {
      let result: any = null;
      try { await db.transaction(async (tx) => { result = { totalesAntes, ...(await run(tx)) }; throw new Error("__DRYRUN_ROLLBACK__"); }); }
      catch (e: any) { if (e.message !== "__DRYRUN_ROLLBACK__") throw e; }
      return result;
    }
    return { totalesAntes, ...(await run(db)) };
  },

  // ─── Cruce ECHEQ (extracto Galicia) ↔ cheque emitido (Paso B) ─────────────────
  // Match estricto: número normalizado (campo formal cheques.numero O extracción del
  // texto de notas/concepto) Y monto exacto. Si número coincide pero monto NO → NO
  // concilia, lo marca como "dudoso" para revisar a mano. Por cada match en_cartera:
  // cheque → cobrado, obligación → pagada. tipo=proveedor → NO suma gasto. Idempotente:
  // los ya cobrados no se vuelven a tocar (solo se reportan como vínculo).
  // Núcleo del cruce ECHEQ↔cheque emitido — reutilizable con cualquier exec (db o tx).
  // Lo llaman: reconcileChequesEmitidos (endpoint manual) Y importGaliciaExtracto (auto al cargar).
  // Idempotente: solo concilia cheques en_cartera que matchean (número+monto); los ya cobrados
  // no se re-tocan → ejecutar tras cada carga no baja cheques emitidos dos veces.
  async _reconcileChequesEmitidosTx(exec: any): Promise<any> {
    const norm = (s: any): string | null => { const d = String(s ?? "").replace(/\D/g, "").replace(/^0+/, ""); return d || null; };
    const numDe = (c: any): { num: string | null; fuente: string } => {
      if (c.numero) { const n = norm(c.numero); if (n) return { num: n, fuente: "campo formal" }; }
      const m = String(c.notas ?? "").match(/N[ºo°]\s*0*([0-9]+)/i) || String(c.obl_concepto ?? "").match(/N[ºo°]\s*0*([0-9]+)/i);
      if (m) { const n = norm(m[1]); if (n) return { num: n, fuente: "texto (notas/concepto)" }; }
      return { num: null, fuente: "sin número" };
    };

    // Débitos de cheque emitido cobrado: cubre "ECHEQ 48 HS. NRO" (907365) y "ECHEQ GALICIA NRO" (907364).
    // Los RECHAZO CHEQUE / COM. no tienen "ECHEQ" → no entran. El match estricto (nº+monto) protege igual.
    const echeqs = (await exec.execute(drizzleSql`
      SELECT comprobante, debito::float AS monto FROM galicia_movements
      WHERE (concepto ILIKE '%ECHEQ%' OR descripcion ILIKE '%ECHEQ%') AND debito IS NOT NULL ORDER BY fecha`)).rows as any[];
    const cheques = (await exec.execute(drizzleSql`
      SELECT c.id, c.numero, c.monto::float AS monto, c.estado, c.contraparte, c.obligacion_id, c.notas,
             o.concepto AS obl_concepto, o.tipo AS obl_tipo, o.estado AS obl_estado
      FROM cheques c LEFT JOIN obligaciones o ON o.id = c.obligacion_id
      WHERE c.tipo = 'emitido'`)).rows as any[];

    const totalEmitidoAntes = cheques.filter(c => c.estado === "en_cartera").reduce((s, c) => s + c.monto, 0);

    const byNum: Record<string, any[]> = {};
    for (const c of cheques) { const { num, fuente } = numDe(c); c._num = num; c._fuente = fuente; if (num) (byNum[num] ??= []).push(c); }

    const used = new Set<number>();
    let conciliados = 0, yaCobrados = 0, baja = 0, sumanGasto = 0;
    const sinMatch: any[] = [], dudosos: any[] = [], detalle: any[] = [];

    for (const e of echeqs) {
      const n = norm(e.comprobante);
      const cands = (n ? (byNum[n] ?? []) : []).filter(c => !used.has(c.id));
      const exact = cands.find(c => Math.abs(c.monto - e.monto) < 0.5);
      if (!exact) {
        if (cands.length > 0) dudosos.push({ numero: n!, montoEcheq: e.monto, montoCheque: cands[0].monto, chequeId: cands[0].id });
        else sinMatch.push({ numero: n ?? String(e.comprobante), monto: e.monto });
        continue;
      }
      used.add(exact.id);
      if (exact.obl_tipo && exact.obl_tipo !== "proveedor") sumanGasto++;
      if (exact.estado === "en_cartera") {
        conciliados++; baja += exact.monto;
        await exec.execute(drizzleSql`UPDATE cheques SET estado = 'cobrado' WHERE id = ${exact.id}`);
        if (exact.obligacion_id != null) {
          await exec.execute(drizzleSql`UPDATE obligaciones SET estado = 'pagado', pagado_at = now() WHERE id = ${exact.obligacion_id} AND estado <> 'pagado'`);
        }
      } else { yaCobrados++; }
      detalle.push({ numero: n!, monto: e.monto, chequeId: exact.id, contraparte: String(exact.contraparte).trim(),
        estadoAntes: exact.estado, oblTipo: exact.obl_tipo ?? null, fuenteNumero: exact._fuente,
        accion: exact.estado === "en_cartera" ? "conciliar (cobrado + obligación pagada)" : "ya cobrado (solo vínculo)" });
    }

    return {
      echeqsExtracto: echeqs.length, matches: conciliados + yaCobrados, conciliados, yaCobrados,
      totalEmitidoAntes: Math.round(totalEmitidoAntes), totalEmitidoDespues: Math.round(totalEmitidoAntes - baja),
      baja: Math.round(baja), sumanGasto, sinMatch, dudosos, detalle,
    };
  },

  // ─── Cruce depósito de cheque (extracto Galicia, crédito "G.DE CHEQUE") ↔ cheque RECIBIDO ──────
  // Match ESTRICTO (para estar seguros que es el mismo cheque): número normalizado + monto exacto +
  // fecha del crédito dentro de una ventana razonable del cobro del cheque (−3d..+45d). Por cada
  // match en_cartera: cheque → cobrado (sale de cartera) + registra la fecha de acreditación en notas.
  // Idempotente (los ya cobrados no se re-tocan). Los rechazados NO se cruzan (no acreditaron).
  // NO toca ninguna CC de cliente (el pago del cliente ya se registró al recibir el cheque).
  async _reconcileChequesRecibidosTx(exec: any): Promise<any> {
    const norm = (s: any): string | null => { const d = String(s ?? "").replace(/\D/g, "").replace(/^0+/, ""); return d || null; };
    const dias = (a: string, b: string) => Math.abs((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000);

    // Créditos por acreditación de cheque depositado: "G.DE CHEQUE" (917195), "GESTION DE CHEQUE"
    // (917169) y "ACREDITAMIENTO CANJE GALICIA" (917118, cheques por canje). credito IS NOT NULL
    // descarta las comisiones/rechazos (que son débitos). El match estricto (nº+monto+fecha) protege.
    const creditos = (await exec.execute(drizzleSql`
      SELECT comprobante, credito::float AS monto, fecha::text AS fecha
      FROM galicia_movements
      WHERE (concepto ILIKE '%CHEQUE%' OR concepto ILIKE '%CANJE%' OR concepto ILIKE '%ECHEQ%'
             OR descripcion ILIKE '%CHEQUE%' OR descripcion ILIKE '%CANJE%' OR descripcion ILIKE '%ECHEQ%')
        AND credito IS NOT NULL
      ORDER BY fecha`)).rows as any[];
    const cheques = (await exec.execute(drizzleSql`
      SELECT id, numero, monto::float AS monto, estado, contraparte, fecha_cobro::text AS fecha_cobro
      FROM cheques WHERE tipo = 'recibido'`)).rows as any[];

    const totalRecibidoAntes = cheques.filter(c => c.estado === "en_cartera").reduce((s, c) => s + c.monto, 0);
    const byNum: Record<string, any[]> = {};
    for (const c of cheques) { const n = norm(c.numero); c._num = n; if (n) (byNum[n] ??= []).push(c); }

    const used = new Set<number>();
    let conciliados = 0, yaCobrados = 0, baja = 0;
    const sinMatch: any[] = [], dudosos: any[] = [], detalle: any[] = [];

    for (const cr of creditos) {
      const n = norm(cr.comprobante);
      const cands = (n ? (byNum[n] ?? []) : []).filter(c => !used.has(c.id));
      const exact = cands.find(c => Math.abs(c.monto - cr.monto) < 0.5 && dias(cr.fecha, c.fecha_cobro) <= 45);
      if (!exact) {
        const numMontoOk = cands.find(c => Math.abs(c.monto - cr.monto) < 0.5);
        if (numMontoOk) dudosos.push({ numero: n!, montoExtracto: cr.monto, fechaAcred: cr.fecha, cobroCheque: numMontoOk.fecha_cobro, chequeId: numMontoOk.id, motivo: "número+monto ok, fecha fuera de ventana" });
        else if (cands.length > 0) dudosos.push({ numero: n!, montoExtracto: cr.monto, montoCheque: cands[0].monto, chequeId: cands[0].id, motivo: "número ok, monto no coincide" });
        else sinMatch.push({ numero: n ?? String(cr.comprobante), monto: cr.monto, fecha: cr.fecha });
        continue;
      }
      used.add(exact.id);
      if (exact.estado === "en_cartera") {
        conciliados++; baja += exact.monto;
        await exec.execute(drizzleSql`
          UPDATE cheques SET estado = 'cobrado',
            notas = COALESCE(NULLIF(notas, ''), '') || ${` · Acreditado ${cr.fecha} (extracto Galicia)`}
          WHERE id = ${exact.id}`);
      } else { yaCobrados++; }
      detalle.push({ numero: n!, monto: cr.monto, chequeId: exact.id, contraparte: String(exact.contraparte).trim(),
        fechaAcred: cr.fecha, cobroCheque: exact.fecha_cobro, estadoAntes: exact.estado,
        accion: exact.estado === "en_cartera" ? "conciliar (cobrado)" : "ya cobrado (solo vínculo)" });
    }

    return {
      creditosExtracto: creditos.length, matches: conciliados + yaCobrados, conciliados, yaCobrados,
      totalRecibidoAntes: Math.round(totalRecibidoAntes), totalRecibidoDespues: Math.round(totalRecibidoAntes - baja),
      baja: Math.round(baja), sinMatch, dudosos, detalle,
    };
  },

  // Cruce manual de recibidos (dry-run o aplicar) — espejo de reconcileChequesEmitidos.
  async reconcileChequesRecibidos(opts?: { dryRun?: boolean }): Promise<any> {
    if (opts?.dryRun) {
      let result: any = null;
      try { await db.transaction(async (tx) => { result = await this._reconcileChequesRecibidosTx(tx); throw new Error("__DRYRUN_ROLLBACK__"); }); }
      catch (e: any) { if (e.message !== "__DRYRUN_ROLLBACK__") throw e; }
      return result;
    }
    return this._reconcileChequesRecibidosTx(db);
  },

  async reconcileChequesEmitidos(opts?: { dryRun?: boolean }): Promise<{
    echeqsExtracto: number; matches: number; conciliados: number; yaCobrados: number;
    totalEmitidoAntes: number; totalEmitidoDespues: number; baja: number; sumanGasto: number;
    sinMatch: { numero: string; monto: number }[];
    dudosos: { numero: string; montoEcheq: number; montoCheque: number; chequeId: number }[];
    detalle: { numero: string; monto: number; chequeId: number; contraparte: string;
      estadoAntes: string; oblTipo: string | null; accion: string; fuenteNumero: string }[];
  }> {
    if (opts?.dryRun) {
      let result: any = null;
      try { await db.transaction(async (tx) => { result = await this._reconcileChequesEmitidosTx(tx); throw new Error("__DRYRUN_ROLLBACK__"); }); }
      catch (e: any) { if (e.message !== "__DRYRUN_ROLLBACK__") throw e; }
      return result;
    }
    return this._reconcileChequesEmitidosTx(db);
  },

  // ─── MP Movement Overrides ────────────────────────────────────────────────────
  async getMpMovementOverridesMap(mpIds: string[]): Promise<Map<string, number | null>> {
    if (mpIds.length === 0) return new Map();
    const rows = await db.select().from(mpMovementOverrides)
      .where(inArray(mpMovementOverrides.mpMovementId, mpIds));
    return new Map(rows.map(r => [r.mpMovementId, r.categoryId ?? null]));
  },

  async setMpMovementCategory(mpMovementId: string, categoryId: number | null): Promise<void> {
    await db.execute(drizzleSql`
      INSERT INTO mp_movement_overrides (mp_movement_id, category_id)
      VALUES (${mpMovementId}, ${categoryId})
      ON CONFLICT (mp_movement_id) DO UPDATE SET category_id = ${categoryId}
    `);
  },

  // ─── Bank Contacts ────────────────────────────────────────────────────────────
  async getBankContacts(): Promise<BankContact[]> {
    return db.select().from(bankContacts).orderBy(asc(bankContacts.displayName));
  },

  async getBankContactsByIdentifiers(identifiers: string[]): Promise<Map<string, BankContact>> {
    if (identifiers.length === 0) return new Map();
    const all = await db.select().from(bankContacts);
    const lowerSet = new Set(identifiers.map(i => i.toLowerCase().trim()));
    const matching = all.filter(r => lowerSet.has(r.identifier.toLowerCase().trim()));
    return new Map(matching.map(r => [r.identifier.toLowerCase().trim(), r]));
  },

  async createBankContact(data: InsertBankContact): Promise<BankContact> {
    // Normalize identifier to lowercase so lookups always match regardless of casing
    const [row] = await db.insert(bankContacts).values({
      ...data,
      identifier: data.identifier.toLowerCase().trim(),
    }).returning();
    return row;
  },

  async updateBankContact(id: number, data: Partial<Pick<BankContact, "displayName" | "type" | "entityId">>): Promise<BankContact> {
    const [row] = await db.update(bankContacts).set(data).where(eq(bankContacts.id, id)).returning();
    return row;
  },

  async deleteBankContact(id: number): Promise<void> {
    await db.delete(bankContacts).where(eq(bankContacts.id, id));
  },

  // ─── MP XLSX Movements (reporte de liquidaciones) ─────────────────────────

  async upsertMpXlsxMovements(rows: {
    mpId: string; fecha: string; fechaTs?: string | null; descripcion: string;
    montoBruto: number; montoNetoDebitado: number;
    montoNetoAcreditado: number; comision: number; feeAmount?: number | null;
  }[]): Promise<void> {
    if (rows.length === 0) return;
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS mp_xlsx_movements (
        mp_id TEXT PRIMARY KEY,
        fecha TEXT,
        descripcion TEXT,
        monto_bruto NUMERIC(12,2),
        monto_neto_debitado NUMERIC(12,2),
        monto_neto_acreditado NUMERIC(12,2),
        comision NUMERIC(12,2),
        synced_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    try { await db.execute(drizzleSql`ALTER TABLE mp_xlsx_movements ADD COLUMN IF NOT EXISTS fecha_ts TEXT`); } catch (_) {}
    try { await db.execute(drizzleSql`ALTER TABLE mp_xlsx_movements ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(12,2)`); } catch (_) {}
    for (const r of rows) {
      await db.execute(drizzleSql`
        INSERT INTO mp_xlsx_movements (mp_id, fecha, fecha_ts, descripcion, monto_bruto, monto_neto_debitado, monto_neto_acreditado, comision, fee_amount, synced_at)
        VALUES (${r.mpId}, ${r.fecha}, ${r.fechaTs ?? null}, ${r.descripcion}, ${r.montoBruto}, ${r.montoNetoDebitado}, ${r.montoNetoAcreditado}, ${r.comision}, ${r.feeAmount ?? null}, NOW())
        ON CONFLICT (mp_id) DO UPDATE
          SET fecha                = EXCLUDED.fecha,
              fecha_ts             = EXCLUDED.fecha_ts,
              descripcion          = EXCLUDED.descripcion,
              monto_bruto          = EXCLUDED.monto_bruto,
              monto_neto_debitado  = EXCLUDED.monto_neto_debitado,
              monto_neto_acreditado = EXCLUDED.monto_neto_acreditado,
              comision             = EXCLUDED.comision,
              fee_amount           = EXCLUDED.fee_amount,
              synced_at            = NOW()
      `);
    }
  },

  async getMpXlsxMovements(from?: string, to?: string): Promise<any[]> {
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS mp_xlsx_movements (
        mp_id TEXT PRIMARY KEY,
        fecha TEXT,
        descripcion TEXT,
        monto_bruto NUMERIC(12,2),
        monto_neto_debitado NUMERIC(12,2),
        monto_neto_acreditado NUMERIC(12,2),
        comision NUMERIC(12,2),
        synced_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // Safe: from/to are always YYYY-MM-DD from our own route handler
    const safeFrom = from ? from.replace(/[^0-9\-]/g, "").slice(0, 10) : null;
    const safeTo   = to   ? to.replace(/[^0-9\-]/g, "").slice(0, 10)   : null;
    let where = "";
    if (safeFrom && safeTo) where = `WHERE fecha >= '${safeFrom}' AND fecha <= '${safeTo}'`;
    else if (safeFrom)      where = `WHERE fecha >= '${safeFrom}'`;
    else if (safeTo)        where = `WHERE fecha <= '${safeTo}'`;
    const rows = await db.execute(drizzleSql.raw(`
      SELECT mp_id, fecha, fecha_ts, descripcion,
             monto_bruto::float,
             monto_neto_debitado::float,
             monto_neto_acreditado::float,
             comision::float,
             fee_amount::float,
             synced_at
      FROM mp_xlsx_movements
      ${where}
      ORDER BY COALESCE(fecha_ts, fecha || 'T12:00:00') DESC
    `));
    return rows.rows as any[];
  },

  // ─── MP Movement Identifiers (settlement report) ──────────────────────────

  async upsertMpMovementIdentifiers(rows: { movementId: string; payerIdentifier: string; payerName?: string | null; rawExternalId?: string | null }[]): Promise<void> {
    if (rows.length === 0) return;
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS mp_movement_identifiers (
        movement_id TEXT PRIMARY KEY,
        payer_identifier TEXT NOT NULL,
        payer_name TEXT,
        raw_external_id TEXT,
        synced_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    for (const row of rows) {
      await db.execute(drizzleSql`
        INSERT INTO mp_movement_identifiers (movement_id, payer_identifier, payer_name, raw_external_id, synced_at)
        VALUES (${row.movementId}, ${row.payerIdentifier}, ${row.payerName ?? null}, ${row.rawExternalId ?? null}, NOW())
        ON CONFLICT (movement_id) DO UPDATE
          SET payer_identifier = EXCLUDED.payer_identifier,
              payer_name = EXCLUDED.payer_name,
              raw_external_id = EXCLUDED.raw_external_id,
              synced_at = NOW()
      `);
    }
  },

  async getMpMovementIdentifierMap(movementIds: string[]): Promise<Map<string, MpMovementIdentifier>> {
    if (movementIds.length === 0) return new Map();
    await db.execute(drizzleSql`
      CREATE TABLE IF NOT EXISTS mp_movement_identifiers (
        movement_id TEXT PRIMARY KEY,
        payer_identifier TEXT NOT NULL,
        payer_name TEXT,
        raw_external_id TEXT,
        synced_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    const escaped = movementIds.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
    const rows = await db.execute(drizzleSql.raw(`
      SELECT movement_id, payer_identifier, payer_name, raw_external_id
      FROM mp_movement_identifiers
      WHERE movement_id IN (${escaped})
    `));
    return new Map((rows.rows as any[]).map(r => [r.movement_id, { movementId: r.movement_id, payerIdentifier: r.payer_identifier, payerName: r.payer_name, rawExternalId: r.raw_external_id, syncedAt: r.synced_at }]));
  },

  // ─── Bank Payment Links ────────────────────────────────────────────────────

  async getBankPaymentLinksByMovements(movementIds: string[]): Promise<Map<string, Array<{ id: number; pedidoId: number | null; montoAplicado: string; paymentId: number | null; folio: string | null }>>> {
    if (movementIds.length === 0) return new Map();
    const escaped = movementIds.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
    const rows = await db.execute(drizzleSql.raw(`
      SELECT bpl.id, bpl.movement_id, bpl.pedido_id, bpl.monto_aplicado::text, o.folio, o.remito_num, o.invoice_number
      FROM bank_payment_links bpl
      LEFT JOIN orders o ON o.id = bpl.pedido_id
      WHERE bpl.movement_id IN (${escaped})
    `));
    const map = new Map<string, any[]>();
    for (const r of rows.rows as any[]) {
      const key = r.movement_id;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push({ id: r.id, pedidoId: r.pedido_id, montoAplicado: r.monto_aplicado, folio: r.folio, remitoNum: r.remito_num ?? null, invoiceNumber: r.invoice_number ?? null });
    }
    return map;
  },

  async applyBankMovementToOrders(data: {
    movementId: string;
    customerId: number;
    date: string;
    notes?: string;
    links: Array<{ pedidoId: number; montoAplicado: number }>;
    userId: number;
    galiciaId?: string;   // si viene, marca galicia_movements.asignacion_cc='asignado'
    loadCuit?: string;    // si el cliente no tiene CUIT, se lo carga (auto-match futuro)
  }): Promise<{ paymentId: number; bankLinks: any[]; cuitLoaded: boolean }> {
    const totalAmount = data.links.reduce((s, l) => s + l.montoAplicado, 0);
    const isGalicia = !!data.galiciaId;
    // Anti-duplicado (09/12/2026): el mismo movimiento no se aplica dos veces a un cliente (espejo de proveedores).
    if (await this.movimientoYaAplicadoCliente(data.movementId)) throw new Error("Este movimiento ya fue aplicado o vinculado a un cliente (no se duplica).");
    return await db.transaction(async (tx) => {
      // 1. Crear registro de pago en payments (actualiza CC automáticamente vía cálculo dinámico)
      const [payment] = await tx.insert(payments).values({
        customerId: data.customerId,
        date: data.date,
        amount: String(totalAmount.toFixed(2)),
        method: "TRANSFERENCIA" as any,
        notes: data.notes ?? `${isGalicia ? "Cobro Galicia" : "Pago MP"} — movimiento ${data.movementId}`,
        movementRef: data.movementId,
        createdBy: data.userId,
      }).returning();

      // 2. Vincular pago a pedidos en payment_order_links (FIFO explícito)
      await tx.insert(paymentOrderLinks).values(
        data.links.map(l => ({
          paymentId: payment.id,
          orderId: l.pedidoId,
          amountApplied: String(l.montoAplicado.toFixed(2)),
        }))
      );

      // 3. Registrar vínculos en bank_payment_links (para UI de bancos)
      const bankLinks = await tx.insert(bankPaymentLinks).values(
        data.links.map(l => ({
          movementId: data.movementId,
          pedidoId: l.pedidoId,
          montoAplicado: String(l.montoAplicado.toFixed(2)),
        }))
      ).returning();

      // 4. Galicia: marcar el cobro como asignado (deja de figurar pendiente)
      if (data.galiciaId) {
        await tx.execute(drizzleSql`UPDATE galicia_movements SET asignacion_cc = 'asignado' WHERE id = ${data.galiciaId}`);
      }

      // 5. Cargar CUIT al cliente si no tenía (para que la próxima matchee sola). Solo si está vacío.
      let cuitLoaded = false;
      if (data.loadCuit && /^\d{11}$/.test(data.loadCuit)) {
        const r = await tx.execute(drizzleSql`UPDATE customers SET cuit = ${data.loadCuit} WHERE id = ${data.customerId} AND (cuit IS NULL OR cuit = '')`);
        cuitLoaded = ((r as any).rowCount ?? 0) > 0;
      }

      return { paymentId: payment.id, bankLinks, cuitLoaded };
    });
  },

  // ─── Anti-duplicado de pagos (09/12/2026) ─────────────────────────────────
  // Pagos cargados a mano (sin movement_ref) del mismo tercero, mismo importe (±$1) y fecha a ±dias.
  // Para clientes incluye padre y sedes (la CC se unifica en el padre).
  async getCoincidenciasPago(p: { tipo: "cliente" | "proveedor"; entityId: number; amount: number; date: string; dias?: number }): Promise<any[]> {
    const dias = p.dias ?? 7;
    if (!(p.amount > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) return [];
    if (p.tipo === "cliente") {
      const rows = await db.execute(drizzleSql`
        SELECT p.id, p.date, p.amount::numeric AS amount, p.method, p.notes, c.name AS "entityName", u.name AS "userName",
               (SELECT string_agg('VA-' || o.remito_num::text, ', ' ORDER BY o.remito_num) FROM payment_order_links l JOIN orders o ON o.id = l.order_id WHERE l.payment_id = p.id) AS detalle
        FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN users u ON u.id = p.created_by
        WHERE p.movement_ref IS NULL AND p.method NOT IN ('RETENCION', 'DIFERENCIA')
          AND p.customer_id IN (SELECT id FROM customers WHERE id = ${p.entityId} OR parent_customer_id = ${p.entityId}
                                UNION SELECT parent_customer_id FROM customers WHERE id = ${p.entityId} AND parent_customer_id IS NOT NULL)
          AND abs(p.amount::numeric - ${p.amount}) < 1
          AND abs(p.date::date - ${p.date}::date) <= ${dias}
        ORDER BY abs(p.date::date - ${p.date}::date), p.id DESC LIMIT 5`);
      return rows.rows as any[];
    }
    const rows = await db.execute(drizzleSql`
      SELECT p.id, p.date, p.amount::numeric AS amount, p.method, p.notes, s.name AS "entityName", u.name AS "userName",
             (SELECT string_agg(pu.folio, ', ' ORDER BY pu.folio) FROM supplier_payment_purchase_links l JOIN purchases pu ON pu.id = l.purchase_id WHERE l.supplier_payment_id = p.id) AS detalle
      FROM supplier_payments p JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN users u ON u.id = p.created_by
      WHERE p.movement_ref IS NULL AND p.supplier_id = ${p.entityId}
        AND abs(p.amount::numeric - ${p.amount}) < 1
        AND abs(p.date::date - ${p.date}::date) <= ${dias}
      ORDER BY abs(p.date::date - ${p.date}::date), p.id DESC LIMIT 5`);
    return rows.rows as any[];
  },

  // ¿Este movimiento ya está aplicado (bank_payment_links) o vinculado (payments.movement_ref) a un cliente?
  async movimientoYaAplicadoCliente(movementId: string): Promise<boolean> {
    const r = await db.execute(drizzleSql`
      SELECT 1 FROM payments WHERE movement_ref = ${movementId}
      UNION ALL SELECT 1 FROM bank_payment_links WHERE movement_id = ${movementId} LIMIT 1`);
    return r.rows.length > 0;
  },

  // Vincular un movimiento de banco a un pago YA cargado a mano: no crea pago ni toca la CC; el
  // movimiento deja de figurar pendiente en Bancos y queda la trazabilidad (movement_ref).
  async vincularPagoMovimiento(p: { tipo: "cliente" | "proveedor"; paymentId: number; movementId: string; galiciaId?: string }): Promise<{ ok: true }> {
    const ya = p.tipo === "cliente"
      ? await this.movimientoYaAplicadoCliente(p.movementId)
      : ((await db.execute(drizzleSql`SELECT 1 FROM supplier_payments WHERE movement_ref = ${p.movementId} LIMIT 1`)).rows.length > 0);
    if (ya) throw new Error("Este movimiento ya está aplicado o vinculado a otro pago.");
    const upd = p.tipo === "cliente"
      ? await db.execute(drizzleSql`UPDATE payments SET movement_ref = ${p.movementId} WHERE id = ${p.paymentId} AND movement_ref IS NULL RETURNING id`)
      : await db.execute(drizzleSql`UPDATE supplier_payments SET movement_ref = ${p.movementId} WHERE id = ${p.paymentId} AND movement_ref IS NULL RETURNING id`);
    if (!upd.rows.length) throw new Error(`El pago #${p.paymentId} no existe o ya está vinculado a otro movimiento.`);
    if (p.galiciaId) await db.execute(drizzleSql`UPDATE galicia_movements SET asignacion_cc = 'asignado' WHERE id = ${p.galiciaId}`);
    return { ok: true };
  },

  // "Pago ya registrado" para cobros de clientes, MP o Galicia: NO toca la CC, deja de figurar pendiente.
  async marcarCobroYaRegistrado(movementId: string): Promise<{ ok: boolean }> {
    if (movementId.startsWith("galicia:")) {
      await db.execute(drizzleSql`UPDATE galicia_movements SET asignacion_cc = 'ya_registrado' WHERE id = ${movementId}`);
    } else {
      await db.execute(drizzleSql`INSERT INTO bank_cobro_registrado (movement_id) VALUES (${movementId}) ON CONFLICT (movement_id) DO NOTHING`);
    }
    return { ok: true };
  },
  async getLinkedCobroRefs(): Promise<Set<string>> {
    const rows = (await db.execute(drizzleSql`SELECT movement_ref FROM payments WHERE movement_ref IS NOT NULL`)).rows as any[];
    return new Set(rows.map(r => String(r.movement_ref)));
  },
  async getCobroRegistrados(): Promise<Set<string>> {
    try {
      const rows = (await db.execute(drizzleSql`SELECT movement_id FROM bank_cobro_registrado`)).rows as any[];
      return new Set(rows.map(r => String(r.movement_id)));
    } catch { return new Set(); }
  },

  // Marca un cobro de Galicia como "ya registrado" a mano → NO toca la CC, deja de figurar pendiente.
  async marcarCobroGaliciaYaRegistrado(galiciaId: string): Promise<{ ok: boolean }> {
    await db.execute(drizzleSql`UPDATE galicia_movements SET asignacion_cc = 'ya_registrado' WHERE id = ${galiciaId}`);
    return { ok: true };
  },

  // Saldo CC de un proveedor = Σ compras − Σ pagos (misma fórmula que el módulo AP).
  async getSupplierSaldo(supplierId: number): Promise<number> {
    const r = (await db.execute(drizzleSql`
      SELECT COALESCE((SELECT sum(total::numeric) FROM purchases WHERE supplier_id = ${supplierId}), 0)
           - COALESCE((SELECT sum(amount::numeric) FROM supplier_payments WHERE supplier_id = ${supplierId}), 0) AS saldo
    `)).rows[0] as any;
    return Math.round(parseFloat(String(r?.saldo ?? 0)));
  },

  // Aplicar un movimiento de banco a la CC de un proveedor (espejo de applyBankMovementToOrders).
  // Crea un supplier_payment (baja la CC) con movement_ref = id del movimiento (anti-duplicado +
  // revert). Si es de Galicia, marca asignacion_cc='asignado'. dryRun = preview saldo, sin escribir.
  async applyBankMovementToSupplier(data: {
    movementId: string; supplierId: number; amount: number; date: string;
    method?: string; notes?: string; galiciaId?: string; userId?: number; dryRun?: boolean;
    purchaseIds?: number[];
  }): Promise<any> {
    // Anti-duplicado: si ya hay un supplier_payment con este movement_ref, no re-aplicar.
    const yaAplicado = (await db.execute(drizzleSql`SELECT id FROM supplier_payments WHERE movement_ref = ${data.movementId} LIMIT 1`)).rows[0] as any;
    if (yaAplicado) throw new Error("Este movimiento ya fue aplicado a un proveedor (no se duplica).");

    const saldoAntes = await this.getSupplierSaldo(data.supplierId);
    const saldoDespues = saldoAntes - Math.round(data.amount);

    if (data.dryRun) {
      const sup = (await db.execute(drizzleSql`SELECT name FROM suppliers WHERE id = ${data.supplierId}`)).rows[0] as any;
      return { dryRun: true, supplierId: data.supplierId, supplierName: sup?.name ?? null, amount: Math.round(data.amount), saldoAntes, saldoDespues };
    }

    const [pay] = await db.insert(supplierPayments).values({
      supplierId: data.supplierId, date: data.date, amount: String(data.amount.toFixed(2)),
      method: (data.method ?? "TRANSFERENCIA") as any, notes: data.notes ?? `Pago banco — movimiento ${data.movementId}`,
      movementRef: data.movementId, createdBy: data.userId ?? null,
    } as any).returning();

    // Imputar a las compras elegidas (o FIFO sobre todas si no se eligió ninguna)
    await this.applySupplierPaymentToPurchases(pay.id, data.supplierId, data.amount, data.purchaseIds);

    if (data.galiciaId) {
      await db.execute(drizzleSql`UPDATE galicia_movements SET asignacion_cc = 'asignado' WHERE id = ${data.galiciaId}`);
    }
    return { supplierPaymentId: pay.id, saldoAntes, saldoDespues };
  },

  // Marcar un pago a proveedor como "ya registrado" (NO toca CC). Galicia → asignacion_cc;
  // MP/otros → tabla bank_prov_registrado (los movimientos MP no tienen fila propia).
  async marcarPagoProveedorYaRegistrado(movementId: string): Promise<{ ok: boolean }> {
    if (movementId.startsWith("galicia:")) {
      await db.execute(drizzleSql`UPDATE galicia_movements SET asignacion_cc = 'ya_registrado' WHERE id = ${movementId}`);
    } else {
      await db.execute(drizzleSql`INSERT INTO bank_prov_registrado (movement_id) VALUES (${movementId}) ON CONFLICT (movement_id) DO NOTHING`);
    }
    return { ok: true };
  },

  // Sets para el endpoint MP: refs ya aplicados a un proveedor + movimientos marcados "ya registrado".
  async getAppliedSupplierRefs(): Promise<Set<string>> {
    const rows = (await db.execute(drizzleSql`SELECT movement_ref FROM supplier_payments WHERE movement_ref IS NOT NULL`)).rows as any[];
    return new Set(rows.map(r => String(r.movement_ref)));
  },
  async getProvRegistrados(): Promise<Set<string>> {
    try {
      const rows = (await db.execute(drizzleSql`SELECT movement_id FROM bank_prov_registrado`)).rows as any[];
      return new Set(rows.map(r => String(r.movement_id)));
    } catch { return new Set(); }
  },

  // ─── Cuentas Financieras ──────────────────────────────────────────────────

  async getCuentasFinancieras(): Promise<any[]> {
    const rows = await db.execute(drizzleSql.raw(`
      SELECT
        cf.id, cf.nombre, cf.tipo,
        cf.saldo_base::float AS saldo_base,
        cf.saldo_base_fecha, cf.orden, cf.updated_at,
        COALESCE(SUM(CASE
          WHEN mc.signo = 'ingreso'
           AND (cf.saldo_base_fecha IS NULL OR mc.fecha > cf.saldo_base_fecha)
          THEN mc.monto::float ELSE 0 END), 0) AS ajuste_ingresos,
        COALESCE(SUM(CASE
          WHEN mc.signo = 'egreso'
           AND (cf.saldo_base_fecha IS NULL OR mc.fecha > cf.saldo_base_fecha)
          THEN mc.monto::float ELSE 0 END), 0) AS ajuste_egresos
      FROM cuentas_financieras cf
      LEFT JOIN movimientos_cuenta mc ON mc.cuenta_id = cf.id
      GROUP BY cf.id
      ORDER BY cf.orden
    `));
    return (rows.rows as any[]).map(r => ({
      ...r,
      ajuste: (r.ajuste_ingresos ?? 0) - (r.ajuste_egresos ?? 0),
    }));
  },

  async updateCuentaFinanciera(id: number, saldoBase: number): Promise<void> {
    await db.execute(drizzleSql`
      UPDATE cuentas_financieras
      SET saldo_base = ${saldoBase}, saldo_base_fecha = NOW(), updated_at = NOW()
      WHERE id = ${id}
    `);
  },

  async createMovimientoCuenta(data: {
    cuentaId: number; signo: string; monto: number; comision?: number;
    concepto: string; origenTipo: string; origenId?: string | null; fecha?: Date;
  }): Promise<void> {
    const fecha = data.fecha ?? new Date();
    await db.execute(drizzleSql`
      INSERT INTO movimientos_cuenta
        (cuenta_id, fecha, signo, monto, comision, concepto, origen_tipo, origen_id)
      VALUES
        (${data.cuentaId}, ${fecha.toISOString()}, ${data.signo}, ${data.monto},
         ${data.comision ?? 0}, ${data.concepto}, ${data.origenTipo}, ${data.origenId ?? null})
      ON CONFLICT (origen_tipo, origen_id) WHERE origen_id IS NOT NULL DO NOTHING
    `);
  },

  async deleteMovimientoCuentaByOrigen(origenTipo: string, origenId: string): Promise<void> {
    await db.execute(drizzleSql`
      DELETE FROM movimientos_cuenta WHERE origen_tipo = ${origenTipo} AND origen_id = ${origenId}
    `);
  },

  // ─── Socios ─────────────────────────────────────────────────────────────────
  async getSocios(): Promise<any[]> {
    const rows = await db.execute(drizzleSql`
      SELECT id, nombre, activo FROM socios ORDER BY id ASC
    `);
    return rows.rows as any[];
  },

  // ─── Retiros ─────────────────────────────────────────────────────────────────
  async getCajaRetiros(): Promise<any[]> {
    const rows = await db.execute(drizzleSql`
      SELECT r.id, r.socio_id, s.nombre AS socio_nombre, r.monto::float,
             r.fecha, r.origen, r.movimiento_ref, r.notas, r.created_at
      FROM retiros r
      JOIN socios s ON s.id = r.socio_id
      ORDER BY r.fecha DESC, r.id DESC
    `);
    return rows.rows as any[];
  },

  async createRetiro(data: {
    socioId: number; monto: number; fecha: string;
    origen: string; movimientoRef?: string | null; notas?: string | null;
  }): Promise<any> {
    const row = await db.execute(drizzleSql`
      INSERT INTO retiros (socio_id, monto, fecha, origen, movimiento_ref, notas)
      VALUES (${data.socioId}, ${data.monto}, ${data.fecha}, ${data.origen},
        ${data.movimientoRef ?? null}, ${data.notas ?? null})
      ON CONFLICT (movimiento_ref) WHERE movimiento_ref IS NOT NULL DO NOTHING
      RETURNING id, socio_id, monto::float, fecha, origen, movimiento_ref, notas, created_at
    `);
    return (row.rows as any[])[0];
  },

  async deleteRetiro(id: number): Promise<void> {
    await db.execute(drizzleSql`DELETE FROM retiros WHERE id = ${id}`);
  },

  async deleteRetiroByMovimientoRef(ref: string): Promise<void> {
    await db.execute(drizzleSql`DELETE FROM retiros WHERE movimiento_ref = ${ref}`);
  },

  // ─── Cheques ────────────────────────────────────────────────────────────────
  async getCheques(): Promise<any[]> {
    const rows = await db.execute(drizzleSql`
      SELECT id, tipo, numero, monto::float, fecha_cobro, estado, contraparte, supplier_id,
             cuenta_destino_id, comision::float, obligacion_id, notas, created_at
      FROM cheques ORDER BY fecha_cobro ASC, id ASC
    `);
    return rows.rows as any[];
  },

  async createCheque(data: {
    tipo: string; monto: number; fechaCobro: string; estado?: string;
    contraparte: string; supplierId?: number | null; cuentaDestinoId?: number | null;
    comision?: number; obligacionId?: number | null; notas?: string | null;
    supplierPaymentId?: number | null; numero?: string | null; paymentId?: number | null;
  }): Promise<any> {
    const row = await db.execute(drizzleSql`
      INSERT INTO cheques (tipo, numero, monto, fecha_cobro, estado, contraparte, supplier_id,
        cuenta_destino_id, comision, obligacion_id, notas, supplier_payment_id, payment_id)
      VALUES (${data.tipo}, ${data.numero ?? null}, ${data.monto}, ${data.fechaCobro},
        ${data.estado ?? "en_cartera"}, ${data.contraparte}, ${data.supplierId ?? null},
        ${data.cuentaDestinoId ?? null}, ${data.comision ?? 0},
        ${data.obligacionId ?? null}, ${data.notas ?? null}, ${data.supplierPaymentId ?? null}, ${data.paymentId ?? null})
      RETURNING id, tipo, numero, monto::float, fecha_cobro, estado, contraparte, supplier_id,
        cuenta_destino_id, comision::float, obligacion_id, notas, created_at
    `);
    return (row.rows as any[])[0];
  },

  async patchCheque(id: number, data: {
    estado?: string; cuentaDestinoId?: number | null; comision?: number; contraparte?: string;
    supplierPaymentId?: number | null; fechaCobro?: string; monto?: number; numero?: string | null;
  }): Promise<any> {
    const row = await db.execute(drizzleSql`
      UPDATE cheques SET
        estado = COALESCE(${data.estado ?? null}, estado),
        cuenta_destino_id = CASE WHEN ${data.cuentaDestinoId !== undefined} THEN ${data.cuentaDestinoId ?? null} ELSE cuenta_destino_id END,
        comision = CASE WHEN ${data.comision !== undefined} THEN ${data.comision ?? 0}::numeric ELSE comision END,
        contraparte = COALESCE(${data.contraparte ?? null}, contraparte),
        fecha_cobro = COALESCE(${data.fechaCobro ?? null}, fecha_cobro),
        monto = CASE WHEN ${data.monto !== undefined} THEN ${data.monto ?? 0}::numeric ELSE monto END,
        numero = CASE WHEN ${data.numero !== undefined} THEN ${data.numero ?? null} ELSE numero END,
        supplier_payment_id = CASE WHEN ${data.supplierPaymentId !== undefined} THEN ${data.supplierPaymentId ?? null} ELSE supplier_payment_id END
      WHERE id = ${id}
      RETURNING id, tipo, numero, monto::float, fecha_cobro, estado, contraparte,
        cuenta_destino_id, comision::float, obligacion_id, notas, created_at
    `);
    return (row.rows as any[])[0];
  },

  async deleteCheque(id: number): Promise<void> {
    // Limpiar movimientos de cuenta que referencien este cheque (ingreso en cartera, depósito, etc.)
    for (const origen of ["cheque_recibido", "cheque_deposito_destino", "cheque_depositado", "cheque_endosado"]) {
      await this.deleteMovimientoCuentaByOrigen(origen, String(id));
    }
    await db.execute(drizzleSql`DELETE FROM cheques WHERE id = ${id}`);
  },

  // ─── Obligaciones ───────────────────────────────────────────────────────────
  async getObligaciones(): Promise<any[]> {
    const rows = await db.execute(drizzleSql`
      SELECT id, concepto, tipo, monto::float, moneda, pago_parcial, fecha_vencimiento,
             estado, grupo_cuota, numero_cuota, total_cuotas,
             notas, pagado_at, cuenta_pago_id, created_at
      FROM obligaciones
      ORDER BY fecha_vencimiento ASC, id ASC
    `);
    return rows.rows as any[];
  },

  // Historial de pagos (parciales/total) de una obligación
  async getObligacionPagos(obligacionId: number): Promise<ObligacionPagoRow[]> {
    const rows = await db.execute(drizzleSql`
      SELECT id, obligacion_id, fecha, monto::float, moneda, cotizacion::float, monto_ars::float, cuenta_pago_id, created_at
      FROM obligacion_pagos WHERE obligacion_id = ${obligacionId}
      ORDER BY created_at ASC, id ASC
    `);
    return rows.rows as ObligacionPagoRow[];
  },

  // tx opcional → permite registrar el pago dentro de la misma transacción que el pago a la
  // obligación (ver payObligacion), para que no quede una obligación pagada sin su registro.
  async addObligacionPago(data: {
    obligacionId: number; fecha: string; monto: number; moneda: string;
    cotizacion?: number | null; montoArs: number; cuentaPagoId?: number | null;
  }, tx: any = db): Promise<ObligacionPagoRow> {
    const row = await tx.execute(drizzleSql`
      INSERT INTO obligacion_pagos (obligacion_id, fecha, monto, moneda, cotizacion, monto_ars, cuenta_pago_id)
      VALUES (${data.obligacionId}, ${data.fecha}, ${data.monto}, ${data.moneda},
        ${data.cotizacion ?? null}, ${data.montoArs}, ${data.cuentaPagoId ?? null})
      RETURNING id, obligacion_id, fecha, monto::float, moneda, cotizacion::float, monto_ars::float, cuenta_pago_id, created_at
    `);
    return (row.rows as ObligacionPagoRow[])[0];
  },

  // (c) Pagar una obligación de forma ATÓMICA: aplica el pago a la obligación Y registra el
  // pago en el historial en UNA sola transacción. Si el registro falla, se revierte todo →
  // es IMPOSIBLE que quede una obligación pagada sin su registro de pago.
  async payObligacion(
    id: number,
    patch: Parameters<typeof storage.patchObligacion>[1],
    pago: { fecha: string; monto: number; moneda: string; cotizacion?: number | null; montoArs: number; cuentaPagoId?: number | null },
  ): Promise<{ obligacion: any; pago: ObligacionPagoRow }> {
    return db.transaction(async (tx) => {
      const obligacion = await this.patchObligacion(id, patch, tx);
      const pagoRow = await this.addObligacionPago({ obligacionId: id, ...pago }, tx);
      return { obligacion, pago: pagoRow };
    });
  },

  async createObligaciones(items: {
    concepto: string; tipo: string; monto: number; moneda?: string;
    fechaVencimiento: string; grupoCuota?: string | null;
    numeroCuota?: number | null; totalCuotas?: number | null; notas?: string | null;
  }[]): Promise<any[]> {
    const result: any[] = [];
    for (const item of items) {
      const row = await db.execute(drizzleSql`
        INSERT INTO obligaciones (concepto, tipo, monto, moneda, fecha_vencimiento,
          grupo_cuota, numero_cuota, total_cuotas, notas)
        VALUES (${item.concepto}, ${item.tipo}, ${item.monto}, ${item.moneda ?? "ARS"}, ${item.fechaVencimiento},
          ${item.grupoCuota ?? null}, ${item.numeroCuota ?? null},
          ${item.totalCuotas ?? null}, ${item.notas ?? null})
        RETURNING id, concepto, tipo, monto::float, moneda, fecha_vencimiento,
          estado, grupo_cuota, numero_cuota, total_cuotas, notas, created_at
      `);
      result.push((row.rows as any[])[0]);
    }
    return result;
  },

  async patchObligacion(id: number, data: {
    estado?: string; cuentaPagoId?: number | null; pagadoAt?: string | null;
    monto?: string; moneda?: string; concepto?: string; tipo?: string;
    fechaVencimiento?: string; notas?: string | null; pagoParcial?: boolean;
  }, tx: any = db): Promise<any> {
    const row = await tx.execute(drizzleSql`
      UPDATE obligaciones
      SET estado = COALESCE(${data.estado ?? null}, estado),
          cuenta_pago_id = CASE WHEN ${data.cuentaPagoId !== undefined} THEN ${data.cuentaPagoId ?? null} ELSE cuenta_pago_id END,
          pagado_at = CASE WHEN ${data.pagadoAt !== undefined} THEN ${data.pagadoAt ?? null}::timestamp ELSE pagado_at END,
          monto = CASE WHEN ${data.monto !== undefined} THEN ${data.monto ?? null}::numeric ELSE monto END,
          moneda = COALESCE(${data.moneda ?? null}, moneda),
          pago_parcial = CASE WHEN ${data.pagoParcial !== undefined} THEN ${data.pagoParcial ?? false} ELSE pago_parcial END,
          concepto = COALESCE(${data.concepto ?? null}, concepto),
          tipo = COALESCE(${data.tipo ?? null}, tipo),
          fecha_vencimiento = COALESCE(${data.fechaVencimiento ?? null}, fecha_vencimiento),
          notas = CASE WHEN ${data.notas !== undefined} THEN ${data.notas ?? null} ELSE notas END
      WHERE id = ${id}
      RETURNING id, concepto, tipo, monto::float, moneda, pago_parcial, fecha_vencimiento,
        estado, grupo_cuota, numero_cuota, total_cuotas, notas, pagado_at, cuenta_pago_id
    `);
    return (row.rows as any[])[0];
  },

  async updateObligacionesGrupo(grupoCuota: string, fromId: number, data: {
    concepto?: string; tipo?: string; monto?: string; moneda?: string; notas?: string | null;
  }): Promise<void> {
    // Updates all pending obligations in the same group that come after (by fecha_vencimiento >= that of fromId)
    // We use id >= fromId as a proxy for "same or future"
    await db.execute(drizzleSql`
      UPDATE obligaciones
      SET concepto = COALESCE(${data.concepto ?? null}, concepto),
          tipo     = COALESCE(${data.tipo ?? null}, tipo),
          monto    = CASE WHEN ${data.monto !== undefined} THEN ${data.monto ?? null}::numeric ELSE monto END,
          moneda   = COALESCE(${data.moneda ?? null}, moneda),
          notas    = CASE WHEN ${data.notas !== undefined} THEN ${data.notas ?? null} ELSE notas END
      WHERE grupo_cuota = ${grupoCuota}
        AND id >= ${fromId}
        AND estado = 'pendiente'
    `);
  },

  async deleteObligacion(id: number): Promise<void> {
    await db.execute(drizzleSql`DELETE FROM obligaciones WHERE id = ${id}`);
  },
};
