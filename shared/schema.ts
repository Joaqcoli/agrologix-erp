import { pgTable, text, varchar, numeric, integer, timestamp, pgEnum, boolean, serial, unique, date, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { sql } from "drizzle-orm";

export const roleEnum = pgEnum("role", ["admin", "operator", "vendedor", "galpon", "administrativo"]);
export const movementTypeEnum = pgEnum("movement_type", ["in", "out"]);
export const unitEnum = pgEnum("unit", ["KG", "UNIDAD", "CAJON", "BOLSA", "ATADO", "MAPLE", "BANDEJA"]);
export const orderStatusEnum = pgEnum("order_status", ["draft", "approved", "cancelled"]);

export const PRODUCT_CATEGORIES = ["Fruta", "Verdura", "Hortaliza Liviana", "Hortaliza Pesada", "Hongos/Hierbas", "Huevos"] as const;
export type ProductCategory = typeof PRODUCT_CATEGORIES[number];

export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: roleEnum("role").notNull().default("operator"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  rfc: text("rfc"),
  cuit: text("cuit"),
  email: text("email"),
  phone: text("phone"),
  address: text("address"),
  city: text("city"),
  // 18/11/2026 Recorridos: coordenadas (geocodificadas desde el navegador con Google al guardar la dirección),
  // dirección con la que se geocodificó (si cambia la dirección, hay que volver a ubicar) y horario de entrega.
  lat: numeric("lat", { precision: 10, scale: 7 }),
  lng: numeric("lng", { precision: 10, scale: 7 }),
  geoAddress: text("geo_address"),
  // Precisión de la ubicación: ROOFTOP (exacta) | RANGE_INTERPOLATED | GEOMETRIC_CENTER | MANUAL (pin movido a mano)
  geoPrecision: text("geo_precision"),
  deliveryFrom: text("delivery_from"), // HH:MM
  deliveryTo: text("delivery_to"),     // HH:MM
  notes: text("notes"),
  hasIva: boolean("has_iva").notNull().default(false),
  // Fecha desde la que aplica el IVA (NULL = siempre, incluye pedidos viejos). Ver shared/iva.ts hasIvaOn.
  ivaSince: date("iva_since"),
  ccType: text("cc_type").default("por_saldo"),
  bolsaFv: boolean("bolsa_fv").default(false),
  blackPot: boolean("black_pot").default(false),
  salespersonName: text("salesperson_name"),
  commissionPct: numeric("commission_pct", { precision: 5, scale: 2 }).default("0"), // obsoleto desde 16/11/2026: el % lo fija cada pedido (ver shared/comisiones.ts)
  // 16/11/2026: fecha de alta a efectos de comisión = primer pedido del cliente (no se recalcula). Ver shared/comisiones.ts.
  comisionAlta: date("comision_alta"),
  openingBalance: numeric("opening_balance", { precision: 12, scale: 2 }).notNull().default("0"),
  parentCustomerId: integer("parent_customer_id").references(() => customers.id),
  active: boolean("active").notNull().default(true),
  // A-01: "Bot activo": el agente de WhatsApp crea el borrador y responde para este cliente aunque el modo general sea SOMBRA
  botActivo: boolean("bot_activo").notNull().default(false),
  // A-13 (15/10): a quién se envía qué (teléfono de administración) y cómo se factura
  adminPhoneRemito: boolean("admin_phone_remito").notNull().default(false),
  adminPhoneFactura: boolean("admin_phone_factura").notNull().default(false),
  billingMode: text("billing_mode").notNull().default("ninguna"), // ninguna | diaria | semanal | mensual | diaria_envio_semanal
  billTo: text("bill_to").notNull().default("cliente"), // cliente | padre
  invoiceDetail: text("invoice_detail").notNull().default("agrupado"), // completo | agrupado
  pricesIncludeIva: boolean("prices_include_iva").notNull().default(false), // los precios del remito ya incluyen IVA → neto = precio/(1+alícuota)
  invoiceType: text("invoice_type"), // A | B (null = se decide por CUIT del facturado)
  condicionIva: integer("condicion_iva"), // 1 RI, 4 Exento, 5 CF, 6 Monotributo (null = según tipo)
  autoInvoiceApproved: boolean("auto_invoice_approved").notNull().default(false), // la primera factura automática la aprueba Joaquín
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const products = pgTable("products", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  sku: text("sku").unique(),                                        // now nullable — kept for compat but not shown
  description: text("description"),
  unit: unitEnum("unit").notNull().default("KG"),
  category: text("category").default("Verdura"),                    // NEW
  averageCost: numeric("average_cost", { precision: 12, scale: 4 }).notNull().default("0"),
  currentStock: numeric("current_stock", { precision: 12, scale: 4 }).notNull().default("0"),
  ivaRate: numeric("iva_rate", { precision: 5, scale: 4 }).notNull().default("0.105"), // tasa de IVA (0.1050 general | 0.2100 huevos). Dato fiscal explícito.
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const suppliers = pgTable("suppliers", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  address: text("address"),
  phone: text("phone"),
  email: text("email"),
  cuit: text("cuit"),
  notes: text("notes"),
  ccType: text("cc_type").default("por_saldo"),
  active: boolean("active").notNull().default(true),
  // Impuestos (17/12/2026): ¿nos factura? NULL = sin definir. Pasa a true solo al importar sus comprobantes de ARCA.
  haceFactura: boolean("hace_factura"),
  // Impuestos (18/12/2026): desde cuándo se sigue lo que falta que facture (YYYY-MM-DD). Se cambia en la fila del proveedor.
  facturarDesde: text("facturar_desde").notNull().default("2026-04-01"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const purchases = pgTable("purchases", {
  id: serial("id").primaryKey(),
  folio: text("folio").notNull().unique(),
  supplierName: text("supplier_name").notNull(),
  supplierId: integer("supplier_id").references(() => suppliers.id),
  purchaseDate: timestamp("purchase_date").notNull().default(sql`now()`),
  total: numeric("total", { precision: 12, scale: 2 }).notNull().default("0"),
  notes: text("notes"),
  paymentMethod: text("payment_method").default("cuenta_corriente"),
  isPaid: boolean("is_paid").notNull().default(false),
  totalEmptyCost: numeric("total_empty_cost", { precision: 12, scale: 2 }).default("0"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const supplierPayments = pgTable("supplier_payments", {
  id: serial("id").primaryKey(),
  supplierId: integer("supplier_id").notNull().references(() => suppliers.id),
  date: text("date").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  method: text("method").notNull().default("EFECTIVO"),
  notes: text("notes"),
  purchaseId: integer("purchase_id").references(() => purchases.id),
  movementRef: text("movement_ref"),  // id del movimiento de banco que originó el pago (galicia:.. / mp:..) — anti-duplicado + revert
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

// Imputación pago→compra (espejo de payment_order_links, lado proveedor).
// Permite que el usuario elija a qué compras imputar un pago, con parciales reales.
// onDelete cascade: borrar el pago revierte sus imputaciones automáticamente.
export const supplierPaymentPurchaseLinks = pgTable("supplier_payment_purchase_links", {
  id: serial("id").primaryKey(),
  supplierPaymentId: integer("supplier_payment_id").notNull().references(() => supplierPayments.id, { onDelete: "cascade" }),
  purchaseId: integer("purchase_id").notNull().references(() => purchases.id, { onDelete: "cascade" }),
  amountApplied: numeric("amount_applied"),
});

export const purchaseItems = pgTable("purchase_items", {
  id: serial("id").primaryKey(),
  purchaseId: integer("purchase_id").notNull().references(() => purchases.id, { onDelete: "cascade" }),
  productId: integer("product_id").notNull().references(() => products.id),
  quantity: numeric("quantity", { precision: 12, scale: 4 }).notNull(),
  unit: unitEnum("unit").notNull(),
  costPerUnit: numeric("cost_per_unit", { precision: 12, scale: 4 }).notNull(),
  subtotal: numeric("subtotal", { precision: 12, scale: 2 }).notNull(),
  // Original purchase unit context (before conversion to base unit)
  purchaseQty: numeric("purchase_qty", { precision: 12, scale: 4 }),
  purchaseUnit: unitEnum("purchase_unit"),
  weightPerPackage: numeric("weight_per_package", { precision: 12, scale: 4 }),
  emptyCost: numeric("empty_cost", { precision: 12, scale: 4 }).default("0"),
  costPerPurchaseUnit: numeric("cost_per_purchase_unit", { precision: 12, scale: 2 }),
});

export const stockMovements = pgTable("stock_movements", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull().references(() => products.id),
  movementType: movementTypeEnum("movement_type").notNull(),
  quantity: numeric("quantity", { precision: 12, scale: 4 }).notNull(),
  unitCost: numeric("unit_cost", { precision: 12, scale: 4 }),
  referenceId: integer("reference_id"),
  referenceType: text("reference_type"),
  notes: text("notes"),
  createdBy: integer("created_by").references(() => users.id), // quién generó el movimiento (ajustes); null = histórico/desconocido
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const productCostHistory = pgTable("product_cost_history", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull().references(() => products.id),
  averageCost: numeric("average_cost", { precision: 12, scale: 4 }).notNull(),
  previousCost: numeric("previous_cost", { precision: 12, scale: 4 }),
  purchaseId: integer("purchase_id").references(() => purchases.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

// ─── Orders ───────────────────────────────────────────────────────────────────

export const orders = pgTable("orders", {
  id: serial("id").primaryKey(),
  folio: text("folio").notNull().unique(),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  orderDate: timestamp("order_date").notNull().default(sql`now()`),
  status: orderStatusEnum("status").notNull().default("draft"),
  total: numeric("total", { precision: 12, scale: 2 }).notNull().default("0"),
  notes: text("notes"),
  lowMarginConfirmed: boolean("low_margin_confirmed").notNull().default(false),
  remitoId: integer("remito_id"),
  remitoNum: integer("remito_num"),
  createdBy: integer("created_by").references(() => users.id),
  approvedBy: integer("approved_by").references(() => users.id),
  approvedAt: timestamp("approved_at"),
  invoiceNumber: text("invoice_number"),
  // Puente galpón→admin: el galpón "confirma" el armado (no es el approve; el pedido sigue en borrador)
  galponConfirmed: boolean("galpon_confirmed").notNull().default(false),
  galponConfirmedAt: timestamp("galpon_confirmed_at"),
  galponConfirmedBy: integer("galpon_confirmed_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  // A-01: origen del pedido. null = carga manual clásica · 'intake' = /intake con IA · 'whatsapp' = bot
  source: text("source"),
  // A-13: notas del encargado del galpón y aviso de faltantes para el cliente (editable antes de aprobar; vacío = sin aviso)
  galponNotes: text("galpon_notes"),
  avisoFaltantes: text("aviso_faltantes"),
  // 16/11/2026 comisiones por cobranza: % fijado al crear el pedido (5 | 1; NULL = sin alta todavía) y marca
  // "saldada" (pedidos de Juan hasta el 31/10/2026, ya pagados por facturación: no generan comisión por cobranza).
  comisionPct: numeric("comision_pct", { precision: 5, scale: 2 }),
  comisionSaldada: boolean("comision_saldada").notNull().default(false),
  // 18/11/2026 Recorridos: camioneta, número de recorrido y orden de entrega asignados desde el mapa (null = sin asignar)
  camionetaId: integer("camioneta_id"),
  recorrido: integer("recorrido"),
  ordenEntrega: integer("orden_entrega"),
  // 26/11/2026 IVA por pedido: NULL = según el cliente (has_iva/iva_since) · true = este pedido con IVA ·
  // false = este pedido sin IVA. Para facturar remitos sueltos a clientes sin IVA (ej. Laguna). Ver shared/iva.ts.
  ivaOverride: boolean("iva_override"),
});

export const orderItems = pgTable("order_items", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  productId: integer("product_id").references(() => products.id),
  quantity: numeric("quantity", { precision: 12, scale: 4 }).notNull(),
  unit: text("unit").notNull().default("KG"),
  pricePerUnit: numeric("price_per_unit", { precision: 12, scale: 4 }),
  costPerUnit: numeric("cost_per_unit", { precision: 12, scale: 4 }).notNull().default("0"),
  overrideCostPerUnit: numeric("override_cost_per_unit", { precision: 12, scale: 4 }),
  margin: numeric("margin", { precision: 8, scale: 4 }),
  subtotal: numeric("subtotal", { precision: 12, scale: 2 }).notNull().default("0"),
  rawProductName: text("raw_product_name"),
  parseStatus: text("parse_status"),
  bolsaType: text("bolsa_type"), // null | 'bolsa' | 'bolsa_propia'
  isBonification: boolean("is_bonification").default(false),
  // Alias de nombre SOLO para remito y factura-PDF. NO reemplaza productId ni toca stock/costo.
  aliasNombre: text("alias_nombre"),
  // 25/11/2026: la línea nació como duda del bot y nadie le cambió cantidad/unidad/producto (aunque la hayan
  // "confirmado"). El galpón ve "pidió: <texto del cliente>" debajo de la línea y aplica su criterio.
  dudaBot: boolean("duda_bot").default(false),
  // 18/12/2026: costo manual "sin modificar stock" (mercadería comprada aparte para ese pedido). La línea no descuenta ni
  // devuelve stock y al aprobar no pregunta por rinde. Solo vale junto con override_cost_per_unit.
  costoSinStock: boolean("costo_sin_stock").notNull().default(false),
});

// ─── Log de interpretación IA en Carga Pedido (A-04) ────────────────────────────
// Una fila por "Analizar pedido" con IA: texto crudo, propuesta del modelo y tokens.
// Al "Crear Pedido" se completan order_id y final (las líneas que realmente se guardaron).
// Tabla creada en server/migrate.ts (CREATE TABLE IF NOT EXISTS order_intake_logs).
export const orderIntakeLogs = pgTable("order_intake_logs", {
  id: serial("id").primaryKey(),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  userId: integer("user_id").references(() => users.id),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  orderId: integer("order_id").references(() => orders.id, { onDelete: "set null" }), // el log sobrevive al pedido
  source: text("source").notNull().default("intake"), // 'intake' | 'whatsapp'
  rawText: text("raw_text"),
  hadImage: boolean("had_image").notNull().default(false),
  model: text("model"),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  // A-15: tokens de caché por separado (antes iban sumados en input_tokens)
  cacheReadTokens: integer("cache_read_tokens"),
  cacheWriteTokens: integer("cache_write_tokens"),
  proposal: jsonb("proposal"),
  final: jsonb("final"),
  // A-01: id del mensaje de WhatsApp (wamid) → idempotencia ante reintentos del webhook
  externalId: text("external_id"),
});
export type OrderIntakeLog = typeof orderIntakeLogs.$inferSelect;

// (A-01: customers.bot_activo se define en la tabla customers: "Bot activo" por cliente)

// ─── A-01: teléfonos de PEDIDO por cliente (muchos a muchos) ─────────────────────
// customers.phone es el teléfono de ADMINISTRACIÓN (cobranzas): no se usa para identificar pedidos.
// Un cliente puede tener varios encargados que piden; un mismo teléfono puede pedir para varios clientes.
export const customerContacts = pgTable("customer_contacts", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  phone: text("phone").notNull(), // normalizado: +549 + 10 dígitos
  name: text("name"), // "Juan - cocina"
  origin: text("origin").notNull().default("manual"), // 'manual' | 'whatsapp' (asignado desde Números por asignar) | 'historial'
  confirmed: boolean("confirmed").notNull().default(true),
  // A-13: a este teléfono se le manda el remito / la factura (sin check no se envía nada)
  sendRemito: boolean("send_remito").notNull().default(false),
  sendFactura: boolean("send_factura").notNull().default(false),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type CustomerContact = typeof customerContacts.$inferSelect;

// ─── A-13: configuración general, resguardo del pedido original, envíos salientes, facturación automática ───
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value"),
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
});
/** Líneas del pedido antes de la primera edición del galpón (para detectar faltantes). */
export const orderSnapshots = pgTable("order_snapshots", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().unique(),
  items: jsonb("items").notNull(), // [{productId, name, unit, quantity}]
  reason: text("reason").notNull().default("antes_galpon"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
/** Cada envío por WhatsApp que hace el ERP (remito, factura, nota de crédito, excel). */
export const waOutbound = pgTable("wa_outbound", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull(), // remito | factura | nota_credito | excel_blackpot
  refId: integer("ref_id").notNull(), // order id / invoice id / credit note id
  customerId: integer("customer_id"),
  phone: text("phone").notNull(),
  templateName: text("template_name"),
  fileName: text("file_name"),
  status: text("status").notNull().default("pending"), // pending | sent | error
  ycloudId: text("ycloud_id"),
  error: text("error"),
  // A-15: lo que cobró YCloud por el mensaje (viene en la respuesta del envío)
  priceUsd: numeric("price_usd", { precision: 10, scale: 5 }),
  pricingCategory: text("pricing_category"), // service | utility | marketing | authentication
  text: text("text"), // lo que se le dijo al cliente (para que el bot vea la conversación completa)
  // 26/10: estado real de entrega que informa Meta vía YCloud (delivered | read | failed) y el motivo si falló
  deliveryStatus: text("delivery_status"),
  deliveryError: text("delivery_error"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  sentAt: timestamp("sent_at"),
});
/** Varios pedidos por factura (invoices.order_id queda como el primero, por compatibilidad). */
export const invoiceOrders = pgTable("invoice_orders", {
  id: serial("id").primaryKey(),
  invoiceId: integer("invoice_id").notNull(),
  orderId: integer("order_id").notNull(),
});
/** "Facturas a emitir": primera factura automática de cada cliente (la aprueba Joaquín) y errores de ARCA a reintentar. */
export const invoiceQueue = pgTable("invoice_queue", {
  id: serial("id").primaryKey(),
  billingCustomerId: integer("billing_customer_id").notNull(),
  orderIds: jsonb("order_ids").notNull(), // number[]
  mode: text("mode").notNull(), // diaria | semanal | mensual | diaria_envio_semanal
  total: numeric("total", { precision: 12, scale: 2 }),
  reason: text("reason").notNull(), // primera_vez | error
  error: text("error"),
  status: text("status").notNull().default("pending"), // pending | done | dismissed
  invoiceId: integer("invoice_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  resolvedAt: timestamp("resolved_at"),
});
/** A-15: uso de Claude fuera de la interpretación de pedidos (clasificador y respuestas del bot). */
export const aiUsage = pgTable("ai_usage", {
  id: serial("id").primaryKey(),
  source: text("source").notNull(), // clasificar | sugerir_cliente | respuesta | elegir_pregunta | consulta
  model: text("model"),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
  cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
  customerId: integer("customer_id"),
  phone: text("phone"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
/** A-15: precios y tarifas editables (USD) con fecha de vigencia. */
export const costRates = pgTable("cost_rates", {
  key: text("key").primaryKey(),
  label: text("label").notNull(),
  value: numeric("value", { precision: 12, scale: 6 }).notNull(),
  unit: text("unit").notNull(), // USD/MTok | USD/mensaje | USD/mes | USD | mensajes
  validFrom: date("valid_from"),
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
});
/** Textos de los mensajes automáticos y su plantilla aprobada en Meta. */
export const messageTemplates = pgTable("message_templates", {
  key: text("key").primaryKey(), // remito | remito_faltantes | factura_diaria | factura_semanal | factura_mensual | factura_blackpot | excel_blackpot | nota_credito | pedido_recibido | aviso_dudas
  label: text("label").notNull(),
  text: text("text").notNull(), // texto con {saludo}, {faltantes}, {fecha}…
  hasDocument: boolean("has_document").notNull().default(true),
  approvedName: text("approved_name"), // plantilla aprobada en uso (null = sin plantilla: solo texto libre en 24 h)
  pendingName: text("pending_name"),
  pendingStatus: text("pending_status"), // PENDING | REJECTED | …
  pendingReason: text("pending_reason"),
  version: integer("version").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
});

// ─── A-01: "Números por asignar" (mensajes de WhatsApp de un teléfono desconocido) ─────────
export const waPendingNumbers = pgTable("wa_pending_numbers", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull(),
  profileName: text("profile_name"),
  messageText: text("message_text"),
  wamid: text("wamid").unique(),
  receivedAt: timestamp("received_at"),
  suggestions: jsonb("suggestions"), // [{customerId, name, reason}] hasta 3, propuestos por la IA
  status: text("status").notNull().default("pending"), // 'pending' | 'assigned' | 'ignored' | 'processed'
  assignedCustomerIds: jsonb("assigned_customer_ids"), // [customerId, ...]
  contactName: text("contact_name"),
  reason: text("reason"), // 'desconocido' | 'repetido' (teléfono con varios clientes y la IA no pudo elegir)
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type WaPendingNumber = typeof waPendingNumbers.$inferSelect;

// ─── A-12: preguntas abiertas del bot (al cliente o al equipo) sobre dudas de un borrador ─────
export const waQuestions = pgTable("wa_questions", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  kind: text("kind").notNull(), // 'cliente' | 'equipo'
  toPhones: jsonb("to_phones").notNull(), // [ "+549…" ]: a quién se le preguntó (el que responda primero vale)
  questionText: text("question_text").notNull(),
  // [{ n, itemId|null, rawLine, tipo: 'duplicado'|'cantidad'|'unidad'|'producto'|'variante'|'otra',
  //    propuesta: {productId, name, unit, quantity}, duplicados: [itemId...], opciones: [{n, productId, name, unit}] }]
  items: jsonb("items").notNull(),
  status: text("status").notNull().default("open"), // open | answered | unclear | expired | cancelled
  answerText: text("answer_text"),
  answeredBy: text("answered_by"),
  answeredAt: timestamp("answered_at"),
  applied: boolean("applied"),
  appliedNote: text("applied_note"),
  expiresAt: timestamp("expires_at").notNull(),
  sentId: text("sent_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type WaQuestion = typeof waQuestions.$inferSelect;

// ─── A-12/A-05: memoria por cliente de expresiones vagas ("un poco de perejil" = 1 ATADO) ─────────
// Se escribe cuando una duda de cantidad se resuelve (respuesta del cliente o del equipo). La lee /interpret.
export const customerProductMemory = pgTable("customer_product_memory", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  productId: integer("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  hint: text("hint").notNull(), // el renglón tal como lo escribió el cliente, normalizado ("un poco de perejil")
  quantity: numeric("quantity", { precision: 12, scale: 4 }).notNull(),
  unit: text("unit").notNull(),
  source: text("source").notNull().default("respuesta"), // 'respuesta' (cliente) | 'equipo' | 'manual'
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
});
export type CustomerProductMemory = typeof customerProductMemory.$inferSelect;

// ─── A-12: alias por cliente ("Álvarez" = BONAFIDE (GORRITI)) ─────────────────────────────
// Los usa el clasificador del bot para elegir la sede por el texto. Se cargan al asignar un caso en
// "Números por asignar" (el nombre que usó el cliente) o a mano desde "Bot por cliente".
export const customerAliases = pgTable("customer_aliases", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
  alias: text("alias").notNull(),
  source: text("source").notNull().default("manual"), // 'manual' | 'asignacion'
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type CustomerAlias = typeof customerAliases.$inferSelect;

// ─── A-01: bandeja de entrada — TODO mensaje de WhatsApp que recibió el agente y qué hizo con él ─────
// Para auditar ("no hay rastro de los 5 maples de huevo"). Una fila por mensaje (wamid único).
export const waInbox = pgTable("wa_inbox", {
  id: serial("id").primaryKey(),
  wamid: text("wamid").unique(),
  phone: text("phone").notNull(),
  profileName: text("profile_name"),
  type: text("type"), // text | image | audio | ...
  text: text("text"),
  receivedAt: timestamp("received_at"),
  kind: text("kind"), // pedido | agregado | modificacion | respuesta | otro | eco | ignorado | error
  customerId: integer("customer_id"),
  orderId: integer("order_id"),
  acciones: jsonb("acciones"), // lo que hizo el agente, paso a paso
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type WaInbox = typeof waInbox.$inferSelect;

// ─── A-12: reglas que el equipo le enseña al bot (generales o por cliente) ────────────────────
// Se cargan al responder una consulta del bot ("de ahora en más, 'piezas' es atado") o a mano desde
// "Bot por cliente". Las lee /interpret (bloque REGLAS DEL EQUIPO).
export const botRules = pgTable("bot_rules", {
  id: serial("id").primaryKey(),
  scope: text("scope").notNull().default("general"), // 'general' | 'cliente'
  customerId: integer("customer_id").references(() => customers.id, { onDelete: "cascade" }),
  rule: text("rule").notNull(),
  source: text("source").notNull().default("manual"), // 'manual' | 'respuesta'
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type BotRule = typeof botRules.$inferSelect;

// ─── Product Units (stock + cost per unit per product) ─────────────────────────
export const productUnits = pgTable("product_units", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  unit: text("unit").notNull(),         // base unit: KG, UNIDAD, ATADO, MAPLE, LITRO, etc.
  isActive: boolean("is_active").notNull().default(true),
  avgCost: numeric("avg_cost", { precision: 12, scale: 4 }).notNull().default("0"),
  stockQty: numeric("stock_qty", { precision: 12, scale: 4 }).notNull().default("0"),
  // Weight (base units per package) for CAJON/BOLSA products — e.g. 18 KG per cajón
  weightPerUnit: numeric("weight_per_unit", { precision: 10, scale: 4 }).default("0"),
  // Set when this row was created/updated by the base-unit purchase model
  baseUnit: text("base_unit"),
}, (t) => ({
  productUnitUnique: unique().on(t.productId, t.unit),
}));

// Stores the last sale price per customer+product (price history)
export const priceHistory = pgTable("price_history", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  productId: integer("product_id").notNull().references(() => products.id),
  pricePerUnit: numeric("price_per_unit", { precision: 12, scale: 4 }).notNull(),
  unit: text("unit"),
  orderId: integer("order_id").references(() => orders.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const remitos = pgTable("remitos", {
  id: serial("id").primaryKey(),
  folio: text("folio").notNull().unique(),
  orderId: integer("order_id").notNull().references(() => orders.id),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  issuedAt: timestamp("issued_at").notNull().default(sql`now()`),
});

// ─── Cuentas Corrientes ───────────────────────────────────────────────────────

// DIFERENCIA: ajuste chico (centavos/pocos pesos) para que el pago cierre contra las
// facturas — positivo si faltó plata (se perdona), negativo si sobró. No mueve caja.
export const PAYMENT_METHODS = ["EFECTIVO", "TRANSFERENCIA", "CHEQUE", "CUENTA_CORRIENTE", "OTRO", "RETENCION", "MIXTO", "DIFERENCIA"] as const;
export type PaymentMethod = typeof PAYMENT_METHODS[number];

export const payments = pgTable("payments", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  date: text("date").notNull(), // YYYY-MM-DD stored as text for simplicity
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  method: text("method").notNull().default("EFECTIVO"),
  notes: text("notes"),
  orderId: integer("order_id").references(() => orders.id),
  movementRef: text("movement_ref"),  // id del movimiento de banco que originó/vinculó el cobro (anti-duplicado) — 09/12/2026
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const paymentOrderLinks = pgTable("payment_order_links", {
  id: serial("id").primaryKey(),
  paymentId: integer("payment_id").notNull().references(() => payments.id, { onDelete: "cascade" }),
  orderId: integer("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
  amountApplied: numeric("amount_applied"),
});

// Líneas que componen un pago de cliente (un pago puede mezclar métodos: efectivo + transferencia +
// cheques). Para líneas CHEQUE, chequeId apunta al cheque creado en cartera. amount = monto de la línea.
// La suma de las líneas = payments.amount. onDelete cascade: borrar el pago borra sus líneas.
export const paymentLines = pgTable("payment_lines", {
  id: serial("id").primaryKey(),
  paymentId: integer("payment_id").notNull().references(() => payments.id, { onDelete: "cascade" }),
  method: text("method").notNull(),        // EFECTIVO | TRANSFERENCIA | CHEQUE | ...
  amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
  cuentaId: integer("cuenta_id").references(() => cuentasFinancieras.id), // mov. de cuenta (efectivo/transf)
  chequeId: integer("cheque_id"),          // cheque creado (líneas CHEQUE)
});

// ─── Comisiones: liquidaciones mensuales cerradas (16/11/2026) ────────────────
// Una cabecera por vendedor y período (YYYY-MM). Los items congelan qué cobranza (pago × pedido) habilitó
// cuánta comisión. Inmutables: si después se borra o cambia un pago ya liquidado, el cierre siguiente
// agrega un item de ajuste (ajuste = true, comisión negativa o positiva por la diferencia).
export const comisionLiquidaciones = pgTable("comision_liquidaciones", {
  id: serial("id").primaryKey(),
  vendedor: text("vendedor").notNull(),
  periodo: text("periodo").notNull(), // YYYY-MM
  total: numeric("total", { precision: 14, scale: 2 }).notNull().default("0"),
  cerradaAt: timestamp("cerrada_at").notNull().default(sql`now()`),
  cerradaBy: integer("cerrada_by"),
});
export type ComisionLiquidacion = typeof comisionLiquidaciones.$inferSelect;

// 18/11/2026 Recorridos: flota fija (nombre, patente, capacidad en bultos aprox.) con flag "disponible" (taller, sin chofer)
export const camionetas = pgTable("camionetas", {
  id: serial("id").primaryKey(),
  nombre: text("nombre").notNull(),
  patente: text("patente"),
  capacidad: integer("capacidad").notNull().default(100),
  disponible: boolean("disponible").notNull().default(true),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type Camioneta = typeof camionetas.$inferSelect;
// Hora de salida de cada recorrido (por día, camioneta y número de recorrido)
export const recorridoSalidas = pgTable("recorrido_salidas", {
  id: serial("id").primaryKey(),
  fecha: date("fecha").notNull(),
  camionetaId: integer("camioneta_id").notNull().references(() => camionetas.id, { onDelete: "cascade" }),
  recorrido: integer("recorrido").notNull(),
  salida: text("salida"), // HH:MM
});

export const comisionLiquidacionItems = pgTable("comision_liquidacion_items", {
  id: serial("id").primaryKey(),
  liquidacionId: integer("liquidacion_id").notNull().references(() => comisionLiquidaciones.id, { onDelete: "cascade" }),
  orderId: integer("order_id").notNull(),
  paymentId: integer("payment_id"),
  fechaCobro: text("fecha_cobro").notNull(), // YYYY-MM-DD
  cobrado: numeric("cobrado", { precision: 14, scale: 2 }).notNull(),
  pct: numeric("pct", { precision: 5, scale: 2 }).notNull(),
  comision: numeric("comision", { precision: 14, scale: 2 }).notNull(),
  ajuste: boolean("ajuste").notNull().default(false),
});
export type ComisionLiquidacionItem = typeof comisionLiquidacionItems.$inferSelect;

export const withholdings = pgTable("withholdings", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  date: text("date").notNull(), // YYYY-MM-DD
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  type: text("type").notNull().default("IIBB"),
  notes: text("notes"),
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

// ─── Schemas ──────────────────────────────────────────────────────────────────

export const insertUserSchema = createInsertSchema(users).omit({ id: true, createdAt: true, passwordHash: true }).extend({
  password: z.string().min(6),
});
export const insertCustomerSchema = createInsertSchema(customers).omit({ id: true, createdAt: true });
export const insertProductSchema = createInsertSchema(products)
  .omit({ id: true, createdAt: true, averageCost: true, currentStock: true, sku: true })
  .extend({
    category: z.enum(PRODUCT_CATEGORIES).default("Verdura"),
    ivaRate: z.union([z.string(), z.number()]).optional().transform((v) => v == null ? undefined : String(v)), // "0.105" | "0.21"
  });
export const insertPurchaseSchema = createInsertSchema(purchases).omit({ id: true, createdAt: true, createdBy: true, total: true }).extend({
  purchaseDate: z.union([z.string(), z.date()]),
  items: z.array(z.object({
    productId: z.number(),
    quantity: z.string(),
    unit: z.enum(["KG", "UNIDAD", "CAJON", "BOLSA", "ATADO", "MAPLE", "BANDEJA"]),
    costPerUnit: z.string(),
    purchaseQty: z.string().optional(),
    purchaseUnit: z.enum(["KG", "UNIDAD", "CAJON", "BOLSA", "ATADO", "MAPLE", "BANDEJA"]).optional(),
    weightPerPackage: z.string().optional(),
    emptyCost: z.string().optional(),
    costPerPurchaseUnit: z.string().optional(),
    rawLine: z.string().max(200).optional(), // 25/11 boleta: renglón tal cual lo leyó la IA (para aprender por proveedor)
  })).min(1, "Must have at least one item"),
  receiptLogId: z.number().int().optional(), // 25/11 boleta: log del análisis que precargó esta compra
});

// ─── 25/11/2026 · Compras desde la foto de la boleta (Claude) ─────────────────
// Un log por análisis (como order_intake_logs): proveedor elegido, propuesta, tokens y, al crear la compra, lo final.
export const purchaseReceiptLogs = pgTable("purchase_receipt_logs", {
  id: serial("id").primaryKey(),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  supplierId: integer("supplier_id").references(() => suppliers.id, { onDelete: "set null" }),
  purchaseId: integer("purchase_id").references(() => purchases.id, { onDelete: "set null" }),
  model: text("model"),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  cacheReadTokens: integer("cache_read_tokens"),
  cacheWriteTokens: integer("cache_write_tokens"),
  proposal: jsonb("proposal"),
  final: jsonb("final"),
});
// Memoria por proveedor: cómo escribe cada puesto un producto en su boleta → producto/envase del sistema.
export const supplierProductMemory = pgTable("supplier_product_memory", {
  id: serial("id").primaryKey(),
  supplierId: integer("supplier_id").notNull().references(() => suppliers.id, { onDelete: "cascade" }),
  hint: text("hint").notNull(), // clave del renglón (sin números ni unidades), ej. "red sol"
  productId: integer("product_id").notNull().references(() => products.id, { onDelete: "cascade" }),
  unit: text("unit").notNull(), // unidad de compra (CAJON, BOLSA, KG…)
  weightPerPackage: numeric("weight_per_package", { precision: 12, scale: 4 }),
  source: text("source"), // seed | compra
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
}, (t) => ({ uq: unique().on(t.supplierId, t.hint) }));
// Pistas para reconocer la boleta de cada proveedor (membrete, sello, puesto, estilo) cuando no coincide el nombre.
export const supplierReceiptHints = pgTable("supplier_receipt_hints", {
  id: serial("id").primaryKey(),
  supplierId: integer("supplier_id").notNull().references(() => suppliers.id, { onDelete: "cascade" }),
  hint: text("hint").notNull(),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
}, (t) => ({ uq: unique().on(t.supplierId, t.hint) }));
export type PurchaseReceiptLog = typeof purchaseReceiptLogs.$inferSelect;
export const insertOrderSchema = z.object({
  customerId: z.number(),
  orderDate: z.union([z.string(), z.date()]),
  notes: z.string().optional(),
  lowMarginConfirmed: z.boolean().default(false),
  items: z.array(z.object({
    productId: z.number(),
    quantity: z.string(),
    unit: z.enum(["KG", "UNIDAD", "CAJON", "BOLSA", "ATADO", "MAPLE", "BANDEJA"]),
    pricePerUnit: z.string(),
  })).min(1, "Must have at least one item"),
});

// ─── Types ────────────────────────────────────────────────────────────────────

export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type Customer = typeof customers.$inferSelect;
export type InsertCustomer = z.infer<typeof insertCustomerSchema>;
export type Product = typeof products.$inferSelect;
export type InsertProduct = z.infer<typeof insertProductSchema>;
export type Purchase = typeof purchases.$inferSelect;
export type PurchaseItem = typeof purchaseItems.$inferSelect;
export type InsertPurchase = z.infer<typeof insertPurchaseSchema>;
export type StockMovement = typeof stockMovements.$inferSelect;
export type ProductCostHistory = typeof productCostHistory.$inferSelect;
export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type InsertOrder = z.infer<typeof insertOrderSchema>;
export type ProductUnit = typeof productUnits.$inferSelect;
export type PriceHistory = typeof priceHistory.$inferSelect;
export type Remito = typeof remitos.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type PaymentOrderLink = typeof paymentOrderLinks.$inferSelect;
export type PaymentLine = typeof paymentLines.$inferSelect;
export type Withholding = typeof withholdings.$inferSelect;
export type Supplier = typeof suppliers.$inferSelect;
export type SupplierPayment = typeof supplierPayments.$inferSelect;
export type SupplierPaymentPurchaseLink = typeof supplierPaymentPurchaseLinks.$inferSelect;

export const insertSupplierSchema = createInsertSchema(suppliers).omit({ id: true, createdAt: true });
export const insertSupplierPaymentSchema = createInsertSchema(supplierPayments).omit({ id: true, createdAt: true, createdBy: true }).extend({
  amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
  purchaseId: z.number().int().optional().nullable(),
});
export type InsertSupplier = z.infer<typeof insertSupplierSchema>;
export type InsertSupplierPayment = z.infer<typeof insertSupplierPaymentSchema>;

export const insertPaymentSchema = createInsertSchema(payments).omit({ id: true, createdAt: true, createdBy: true }).extend({
  amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
  method: z.enum(PAYMENT_METHODS).default("EFECTIVO"),
  orderId: z.number().int().optional().nullable(),
});
export const insertWithholdingSchema = createInsertSchema(withholdings).omit({ id: true, createdAt: true, createdBy: true }).extend({
  amount: z.union([z.string(), z.number()]).transform((v) => String(v)),
});
export type InsertPayment = z.infer<typeof insertPaymentSchema>;
export type InsertWithholding = z.infer<typeof insertWithholdingSchema>;

// ─── Lista de Precios ────────────────────────────────────────────────────────
/** Historial de cambios de la Lista de Precios (19/10): antes no había y no se pudo volver atrás un día de cambios. */
export const priceListHistory = pgTable("price_list_history", {
  id: serial("id").primaryKey(),
  itemId: integer("item_id"),
  productName: text("product_name"),
  action: text("action").notNull(), // create | update | delete
  before: jsonb("before"),
  after: jsonb("after"),
  userId: integer("user_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export const priceListItems = pgTable("price_list_items", {
  id: serial("id").primaryKey(),
  category: text("category").notNull(),
  productName: text("product_name").notNull(),
  pricePerCajon: numeric("price_per_cajon", { precision: 12, scale: 2 }).notNull().default("0"),
  pricePerKg: numeric("price_per_kg", { precision: 12, scale: 2 }).notNull().default("0"),
  sortOrder: integer("sort_order").notNull().default(0),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});

export const insertPriceListItemSchema = createInsertSchema(priceListItems).omit({ id: true, createdAt: true });
export type PriceListItem = typeof priceListItems.$inferSelect;
export type InsertPriceListItem = z.infer<typeof insertPriceListItemSchema>;

// ─── Grupos de clientes con precios compartidos ───────────────────────────────
export const clientGroups = pgTable("client_groups", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const clientGroupMembers = pgTable("client_group_members", {
  id: serial("id").primaryKey(),
  groupId: integer("group_id").notNull().references(() => clientGroups.id, { onDelete: "cascade" }),
  customerId: integer("customer_id").notNull().references(() => customers.id, { onDelete: "cascade" }),
});

export type ClientGroup = typeof clientGroups.$inferSelect;
export type ClientGroupMember = typeof clientGroupMembers.$inferSelect;

// ─── Facturas electrónicas ARCA ───────────────────────────────────────────────
export const invoices = pgTable("invoices", {
  id: serial("id").primaryKey(),
  orderId: integer("order_id").references(() => orders.id).notNull(),
  customerId: integer("customer_id").references(() => customers.id).notNull(),
  invoiceType: text("invoice_type").notNull(),        // "A" | "B" | "C"
  invoiceNumber: text("invoice_number").notNull(),    // "A-0001-00000001"
  pointOfSale: integer("point_of_sale").notNull().default(1),
  cae: text("cae").notNull(),
  caeExpiry: text("cae_expiry").notNull(),            // "YYYYMMDD"
  total: numeric("total", { precision: 12, scale: 2 }).notNull(),
  ivaAmount: numeric("iva_amount", { precision: 12, scale: 2 }).notNull(),
  condicionIvaReceptorId: integer("condicion_iva_receptor_id"),
  description: text("description"),
  // Modo de presentación elegido al emitir: 'agrupado' | 'completo'.
  // El PDF SIEMPRE se genera con este modo — la factura es una sola.
  detailMode: text("detail_mode"),
  // A-13 (15/10): desglose por alícuota guardado al emitir, para notas de crédito exactas
  neto105: numeric("neto_105", { precision: 12, scale: 2 }),
  iva105: numeric("iva_105", { precision: 12, scale: 2 }),
  neto21: numeric("neto_21", { precision: 12, scale: 2 }),
  iva21: numeric("iva_21", { precision: 12, scale: 2 }),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type Invoice = typeof invoices.$inferSelect;
export type InsertInvoice = typeof invoices.$inferInsert;

// ─── Notas de Crédito ────────────────────────────────────────────────────────
export const creditNotes = pgTable("credit_notes", {
  id: serial("id").primaryKey(),
  invoiceId: integer("invoice_id").notNull().references(() => invoices.id),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  creditNoteType: text("credit_note_type").notNull(),      // "A" | "B" | "C"
  creditNoteNumber: text("credit_note_number").notNull(),  // "NC-A-0004-00000001"
  pointOfSale: integer("point_of_sale").notNull().default(4),
  cae: text("cae").notNull(),
  caeExpiry: text("cae_expiry").notNull(),
  total: numeric("total", { precision: 12, scale: 2 }).notNull(),
  ivaAmount: numeric("iva_amount", { precision: 12, scale: 2 }).notNull(),
  condicionIvaReceptorId: integer("condicion_iva_receptor_id"),
  description: text("description"),
  neto105: numeric("neto_105", { precision: 12, scale: 2 }),
  iva105: numeric("iva_105", { precision: 12, scale: 2 }),
  neto21: numeric("neto_21", { precision: 12, scale: 2 }),
  iva21: numeric("iva_21", { precision: 12, scale: 2 }),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type CreditNote = typeof creditNotes.$inferSelect;
export type InsertCreditNote = typeof creditNotes.$inferInsert;

// ─── Caja — movimientos manuales ─────────────────────────────────────────────
export const cajaMovements = pgTable("caja_movements", {
  id: serial("id").primaryKey(),
  date: text("date").notNull(),                          // YYYY-MM-DD
  type: text("type").notNull(),                          // "ingreso" | "egreso"
  description: text("description").notNull(),
  amount: numeric("amount", { precision: 12, scale: 2 }).notNull(),
  category: text("category"),
  method: text("method"),                                // "EFECTIVO" | "TRANSFERENCIA" | "CHEQUE" | etc.
  sourceId: text("source_id"),                           // "mp:{mpId}" para movimientos sincronizados desde Bancos
  createdBy: integer("created_by").references(() => users.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export const insertCajaMovementSchema = createInsertSchema(cajaMovements).omit({ id: true, createdAt: true, createdBy: true });
export type CajaMovement = typeof cajaMovements.$inferSelect;
export type InsertCajaMovement = typeof cajaMovements.$inferInsert;

// ─── Bancos — categorías y overrides MP ──────────────────────────────────────

export const bankCategories = pgTable("bank_categories", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  afectaEgresos: boolean("afecta_egresos").notNull().default(true), // si false, NO suma al gráfico de egresos (reemplaza EXCLUDE_FROM_PIE por texto)
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type BankCategory = typeof bankCategories.$inferSelect;

export const mpMovementOverrides = pgTable("mp_movement_overrides", {
  id: serial("id").primaryKey(),
  mpMovementId: text("mp_movement_id").notNull().unique(),
  categoryId: integer("category_id").references(() => bankCategories.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type MpMovementOverride = typeof mpMovementOverrides.$inferSelect;

// ─── Bank Contacts ────────────────────────────────────────────────────────────

export const bankContacts = pgTable("bank_contacts", {
  id: serial("id").primaryKey(),
  identifier: text("identifier").notNull().unique(),   // email, CBU, MP user ID
  displayName: text("display_name").notNull(),
  type: text("type").notNull(),                        // 'cliente'|'proveedor'|'banco'|'otro'
  entityId: integer("entity_id"),                      // FK a customers o suppliers según type
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type BankContact = typeof bankContacts.$inferSelect;
export type InsertBankContact = typeof bankContacts.$inferInsert;

// ─── MP Movement Identifiers (from settlement report sync) ────────────────────
export const mpMovementIdentifiers = pgTable("mp_movement_identifiers", {
  movementId: text("movement_id").primaryKey(),
  payerIdentifier: text("payer_identifier").notNull(),
  payerName: text("payer_name"),
  rawExternalId: text("raw_external_id"),
  syncedAt: timestamp("synced_at").notNull().default(sql`now()`),
});
export type MpMovementIdentifier = typeof mpMovementIdentifiers.$inferSelect;

export const mpXlsxMovements = pgTable("mp_xlsx_movements", {
  mpId: text("mp_id").primaryKey(),
  fecha: text("fecha"),
  descripcion: text("descripcion"),
  montoBruto: numeric("monto_bruto", { precision: 12, scale: 2 }),
  montoNetoDebitado: numeric("monto_neto_debitado", { precision: 12, scale: 2 }),
  montoNetoAcreditado: numeric("monto_neto_acreditado", { precision: 12, scale: 2 }),
  comision: numeric("comision", { precision: 12, scale: 2 }),
  syncedAt: timestamp("synced_at").notNull().default(sql`now()`),
});
export type MpXlsxMovement = typeof mpXlsxMovements.$inferSelect;

export const bankPaymentLinks = pgTable("bank_payment_links", {
  id: serial("id").primaryKey(),
  movementId: text("movement_id").notNull(),
  pedidoId: integer("pedido_id").references(() => orders.id, { onDelete: "set null" }),
  montoAplicado: numeric("monto_aplicado", { precision: 12, scale: 2 }).notNull(),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type BankPaymentLink = typeof bankPaymentLinks.$inferSelect;

// ─── Galicia: staging de movimientos del extracto (paso 2 lector Galicia) ─────
// Espejo de mp_xlsx_movements: guarda el crudo de cada movimiento del extracto
// (CSV/XLSX) para dedup, clasificación y re-categorización sin re-subir el archivo.
export const galiciaMovements = pgTable("galicia_movements", {
  id: text("id").primaryKey(),                                    // clave de dedup (fecha:comprobante:monto:saldo o hash)
  fecha: text("fecha").notNull(),                                 // YYYY-MM-DD
  descripcion: text("descripcion"),
  debito: numeric("debito", { precision: 14, scale: 2 }),         // salió plata (egreso); null si es crédito
  credito: numeric("credito", { precision: 14, scale: 2 }),       // entró plata (ingreso); null si es débito
  grupoConcepto: text("grupo_concepto"),
  concepto: text("concepto"),                                     // "907355 - DEBITO DEBIN"
  comprobante: text("comprobante"),                               // Número de Comprobante
  leyendas: text("leyendas"),                                     // Leyendas Adicionales 1-4 concatenadas
  saldo: numeric("saldo", { precision: 14, scale: 2 }),           // running balance de la línea
  tipoMovimiento: text("tipo_movimiento"),
  category: text("category"),                                     // categoría asignada (auto o manual) — texto, igual que caja_movements
  categoriaAuto: boolean("categoria_auto").notNull().default(true), // true=auto por regla, false=corregida a mano
  yaContabilizado: boolean("ya_contabilizado").notNull().default(false), // cheque acreditado ya registrado → NO suma a la ganancia
  asignacionCc: text("asignacion_cc"),                            // null | 'pendiente' (cobro de cliente a asignar a factura/CC)
  syncedAt: timestamp("synced_at").notNull().default(sql`now()`),
});
export type GaliciaMovement = typeof galiciaMovements.$inferSelect;
export type InsertGaliciaMovement = typeof galiciaMovements.$inferInsert;

// ─── Galicia: reglas de clasificación (paso 4) — concepto/leyenda → categoría ──
// Seed inicial + reglas "aprendidas" cuando el usuario corrige una categoría.
export const galiciaRules = pgTable("galicia_rules", {
  id: serial("id").primaryKey(),
  matchConcepto: text("match_concepto").notNull(),                // substring a buscar en concepto (uppercase)
  matchLeyenda: text("match_leyenda"),                            // substring opcional en leyendas (uppercase)
  categoryName: text("category_name").notNull(),                  // categoría a asignar (nombre, igual que caja_movements.category)
  prioridad: integer("prioridad").notNull().default(0),           // mayor = se evalúa primero (aprendidas > seed)
  origen: text("origen").notNull().default("seed"),               // seed | aprendida
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type GaliciaRule = typeof galiciaRules.$inferSelect;
export type InsertGaliciaRule = typeof galiciaRules.$inferInsert;

// ─── Cuentas Financieras ──────────────────────────────────────────────────────
export const cuentasFinancieras = pgTable("cuentas_financieras", {
  id: serial("id").primaryKey(),
  nombre: text("nombre").notNull(),
  tipo: text("tipo").notNull(), // mp | banco | efectivo | cheque
  saldoBase: numeric("saldo_base", { precision: 14, scale: 2 }).notNull().default("0"),
  saldoBaseFecha: timestamp("saldo_base_fecha"),
  orden: integer("orden").notNull().default(0),
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
});
export type CuentaFinanciera = typeof cuentasFinancieras.$inferSelect;

// ─── Movimientos de cuenta ────────────────────────────────────────────────────
export const movimientosCuenta = pgTable("movimientos_cuenta", {
  id: serial("id").primaryKey(),
  cuentaId: integer("cuenta_id").notNull().references(() => cuentasFinancieras.id),
  fecha: timestamp("fecha").notNull().default(sql`now()`),
  signo: text("signo").notNull(), // ingreso | egreso
  monto: numeric("monto", { precision: 14, scale: 2 }).notNull(),
  comision: numeric("comision", { precision: 14, scale: 2 }).notNull().default("0"),
  concepto: text("concepto").notNull(),
  origenTipo: text("origen_tipo").notNull(), // cobro | pago | manual | cheque | deposito | obligacion
  origenId: text("origen_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type MovimientoCuenta = typeof movimientosCuenta.$inferSelect;

// ─── Socios ───────────────────────────────────────────────────────────────────
export const socios = pgTable("socios", {
  id: serial("id").primaryKey(),
  nombre: text("nombre").notNull(),
  activo: boolean("activo").notNull().default(true),
});
export type Socio = typeof socios.$inferSelect;

// ─── Retiros ──────────────────────────────────────────────────────────────────
export const retiros = pgTable("retiros", {
  id: serial("id").primaryKey(),
  socioId: integer("socio_id").notNull().references(() => socios.id),
  monto: numeric("monto", { precision: 14, scale: 2 }).notNull(),
  fecha: text("fecha").notNull(), // YYYY-MM-DD
  origen: text("origen").notNull().default("manual"), // manual | movimiento
  movimientoRef: text("movimiento_ref"),              // id de caja_movement que lo originó
  notas: text("notas"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type Retiro = typeof retiros.$inferSelect;

// ─── Obligaciones (vencimientos) ──────────────────────────────────────────────
export const cheques = pgTable("cheques", {
  id: serial("id").primaryKey(),
  tipo: text("tipo").notNull(), // recibido | emitido
  numero: text("numero"), // número de cheque (talonario / comprobante ECHEQ) — clave para cruzar con extracto Galicia
  monto: numeric("monto", { precision: 14, scale: 2 }).notNull(),
  fechaCobro: text("fecha_cobro").notNull(), // YYYY-MM-DD
  estado: text("estado").notNull().default("en_cartera"), // en_cartera | depositado | endosado | cobrado
  contraparte: text("contraparte").notNull(), // nombre (compat); para emitidos a proveedor también se guarda supplierId
  supplierId: integer("supplier_id").references(() => suppliers.id), // null para cheques recibidos de clientes
  cuentaDestinoId: integer("cuenta_destino_id").references(() => cuentasFinancieras.id),
  comision: numeric("comision", { precision: 14, scale: 2 }).notNull().default("0"),
  obligacionId: integer("obligacion_id"),  // se referencia a obligaciones, sin FK circular
  paymentId: integer("payment_id"),        // vínculo cheque recibido → pago de cliente (varios cheques por pago); null en los viejos
  notas: text("notas"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type Cheque = typeof cheques.$inferSelect;

export const obligaciones = pgTable("obligaciones", {
  id: serial("id").primaryKey(),
  concepto: text("concepto").notNull(),
  tipo: text("tipo").notNull(), // proveedor|impuesto|cuota|servicio|sueldo|otro
  monto: numeric("monto", { precision: 14, scale: 2 }).notNull(),
  moneda: text("moneda").notNull().default("ARS"), // ARS | USD
  pagoParcial: integer("pago_parcial", { mode: "boolean" }).notNull().default(false),
  fechaVencimiento: text("fecha_vencimiento").notNull(), // ISO date string YYYY-MM-DD
  estado: text("estado").notNull().default("pendiente"), // pendiente|pagado
  grupoCuota: text("grupo_cuota"),
  numeroCuota: integer("numero_cuota"),
  totalCuotas: integer("total_cuotas"),
  notas: text("notas"),
  pagadoAt: timestamp("pagado_at"),
  cuentaPagoId: integer("cuenta_pago_id").references(() => cuentasFinancieras.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type Obligacion = typeof obligaciones.$inferSelect;

// Historial de pagos (parciales/total) de una obligación (M8: matchea la tabla ya existente)
export const obligacionPagos = pgTable("obligacion_pagos", {
  id: serial("id").primaryKey(),
  obligacionId: integer("obligacion_id").notNull().references(() => obligaciones.id, { onDelete: "cascade" }),
  fecha: text("fecha").notNull(), // YYYY-MM-DD
  monto: numeric("monto", { precision: 14, scale: 2 }).notNull(),
  moneda: text("moneda").notNull().default("ARS"), // ARS | USD
  cotizacion: numeric("cotizacion", { precision: 14, scale: 4 }),
  montoArs: numeric("monto_ars", { precision: 14, scale: 2 }).notNull(),
  cuentaPagoId: integer("cuenta_pago_id").references(() => cuentasFinancieras.id),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type ObligacionPago = typeof obligacionPagos.$inferSelect;
export type InsertObligacionPago = typeof obligacionPagos.$inferInsert;


// ─── Notas de débito / crédito de la CC (15/12/2026; tabla creada en migrate.ts) ──
// Comprobantes emitidos fuera del sistema. ND suma a la CC, NC resta.
export const ccNotas = pgTable("cc_notas", {
  id: serial("id").primaryKey(),
  customerId: integer("customer_id").notNull().references(() => customers.id),
  tipo: text("tipo").notNull(),                 // "ND" | "NC"
  fecha: text("fecha").notNull(),               // YYYY-MM-DD
  // 22/12/2026: mes en el que suma en la CC si no es el de su fecha (ej. ND del 26/11 por IVA de pedidos de octubre). NULL = fecha.
  fechaImputacion: text("fecha_imputacion"),
  numero: text("numero").notNull(),
  concepto: text("concepto"),
  total: numeric("total", { precision: 14, scale: 2 }).notNull(),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type CcNota = typeof ccNotas.$inferSelect;

// ─── Impuestos (17/12/2026) ─────────────────────────────────────────────────────
// Módulo de lectura: ninguna de estas tablas toca compras, CC ni pagos.

/** Un comprobante emitido o recibido (de ARCA, de un PDF o cargado a mano). Importes CON SIGNO: las NC restan. */
export const comprobantesFiscales = pgTable("comprobantes_fiscales", {
  id: serial("id").primaryKey(),
  direccion: text("direccion").notNull(),                 // "EMITIDO" | "RECIBIDO"
  fecha: text("fecha").notNull(),                         // YYYY-MM-DD
  tipo: integer("tipo").notNull(),                        // código ARCA (1 FC A, 3 NC A, 6 FC B, 11 FC C, 81 tique A…)
  puntoVenta: integer("punto_venta").notNull(),
  numero: integer("numero").notNull(),
  cae: text("cae"),
  tipoDoc: integer("tipo_doc"),                           // documento de la contraparte (80 CUIT, 99/0 consumidor final)
  cuitContraparte: text("cuit_contraparte").notNull().default(""),
  nombreContraparte: text("nombre_contraparte"),
  neto105: numeric("neto_105", { precision: 14, scale: 2 }).notNull().default("0"),
  iva105: numeric("iva_105", { precision: 14, scale: 2 }).notNull().default("0"),
  neto21: numeric("neto_21", { precision: 14, scale: 2 }).notNull().default("0"),
  iva21: numeric("iva_21", { precision: 14, scale: 2 }).notNull().default("0"),
  netoOtros: numeric("neto_otros", { precision: 14, scale: 2 }).notNull().default("0"),   // 0 %, 2,5 %, 5 %, 27 %
  ivaOtros: numeric("iva_otros", { precision: 14, scale: 2 }).notNull().default("0"),
  noGravado: numeric("no_gravado", { precision: 14, scale: 2 }).notNull().default("0"),
  exento: numeric("exento", { precision: 14, scale: 2 }).notNull().default("0"),
  otrosTributos: numeric("otros_tributos", { precision: 14, scale: 2 }).notNull().default("0"),
  totalIva: numeric("total_iva", { precision: 14, scale: 2 }).notNull().default("0"),
  total: numeric("total", { precision: 14, scale: 2 }).notNull().default("0"),
  categoria: text("categoria"),   // MERCADERIA | COMBUSTIBLE | OTRA | EXCLUIDA | VENTA | CONSUMIDOR_FINAL | NULL = por categorizar
  concepto: text("concepto"),
  supplierId: integer("supplier_id").references(() => suppliers.id),
  customerId: integer("customer_id").references(() => customers.id),
  invoiceId: integer("invoice_id"),
  creditNoteId: integer("credit_note_id"),
  origen: text("origen").notNull().default("ARCA"),       // ARCA | PDF | MANUAL
  enArca: boolean("en_arca").notNull().default(false),
  aviso: text("aviso"),                                   // p. ej. los importes de ARCA difieren de lo leído del PDF
  importacionId: integer("importacion_id"),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
}, (t) => ({ clave: unique("comprobantes_fiscales_clave").on(t.direccion, t.cuitContraparte, t.tipo, t.puntoVenta, t.numero) }));
export type ComprobanteFiscal = typeof comprobantesFiscales.$inferSelect;

/** Lo que el sistema aprende: CUIT + dirección → categoría, proveedor/cliente y concepto. */
export const reglasContraparte = pgTable("reglas_contraparte", {
  id: serial("id").primaryKey(),
  direccion: text("direccion").notNull(),
  cuit: text("cuit").notNull(),
  categoria: text("categoria").notNull(),
  supplierId: integer("supplier_id").references(() => suppliers.id),
  customerId: integer("customer_id").references(() => customers.id),
  concepto: text("concepto"),
  createdBy: integer("created_by"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
  updatedAt: timestamp("updated_at").notNull().default(sql`now()`),
}, (t) => ({ clave: unique("reglas_contraparte_clave").on(t.direccion, t.cuit) }));
export type ReglaContraparte = typeof reglasContraparte.$inferSelect;

/** Un registro por archivo de Mis Comprobantes subido. */
export const arcaImportaciones = pgTable("arca_importaciones", {
  id: serial("id").primaryKey(),
  direccion: text("direccion").notNull(),
  desde: text("desde"),
  hasta: text("hasta"),
  nombreArchivo: text("nombre_archivo"),
  filas: integer("filas").notNull().default(0),
  nuevas: integer("nuevas").notNull().default(0),
  actualizadas: integer("actualizadas").notNull().default(0),
  userId: integer("user_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type ArcaImportacion = typeof arcaImportaciones.$inferSelect;

/** PDF o foto de una factura recibida, un ticket o un certificado de retención (en Supabase Storage). */
export const impuestosArchivos = pgTable("impuestos_archivos", {
  id: serial("id").primaryKey(),
  tipo: text("tipo").notNull(),
  storagePath: text("storage_path").notNull(),
  mime: text("mime"),
  bytes: integer("bytes"),
  sha256: text("sha256").notNull().unique(),
  nombreOriginal: text("nombre_original"),
  comprobanteId: integer("comprobante_id").references(() => comprobantesFiscales.id, { onDelete: "set null" }),
  paymentId: integer("payment_id").references(() => payments.id, { onDelete: "set null" }),
  datosLeidos: jsonb("datos_leidos"),
  userId: integer("user_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type ImpuestoArchivo = typeof impuestosArchivos.$inferSelect;

/** Saldo sin facturar por proveedor: el inicial al 30/11/2026 (cargado a mano) y ajustes posteriores. */
export const proveedorSaldoAjuste = pgTable("proveedor_saldo_ajuste", {
  id: serial("id").primaryKey(),
  supplierId: integer("supplier_id").notNull().references(() => suppliers.id),
  fecha: text("fecha").notNull(),                       // YYYY-MM-DD: a qué fecha corresponde
  monto: numeric("monto", { precision: 14, scale: 2 }).notNull(),
  nota: text("nota").notNull(),
  userId: integer("user_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
});
export type ProveedorSaldoAjuste = typeof proveedorSaldoAjuste.$inferSelect;

// Impuestos Bloque B (17/12/2026): imputación factura recibida → compras (mismo patrón que
// supplier_payment_purchase_links). Solo las elegidas a mano; el resto se reparte en vivo,
// lo más viejo primero. No toca la CC del proveedor ni las compras.
export const facturaCompraLinks = pgTable("factura_compra_links", {
  id: serial("id").primaryKey(),
  comprobanteId: integer("comprobante_id").notNull().references(() => comprobantesFiscales.id, { onDelete: "cascade" }),
  purchaseId: integer("purchase_id").notNull().references(() => purchases.id, { onDelete: "cascade" }),
  amountApplied: numeric("amount_applied", { precision: 14, scale: 2 }).notNull(),
  userId: integer("user_id"),
  createdAt: timestamp("created_at").notNull().default(sql`now()`),
}, (t) => ({ uq: unique("factura_compra_links_uq").on(t.comprobanteId, t.purchaseId) }));
export type FacturaCompraLink = typeof facturaCompraLinks.$inferSelect;
