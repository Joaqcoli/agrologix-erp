# Auditoría — Módulo Impuestos (Fase 0, solo lectura, 2026-12-17)

> **Solo lectura. No se tocó código ni datos.** Todas las consultas a producción fueron `BEGIN READ ONLY … ROLLBACK`
> (sin `SET` de sesión). Los CSV de ARCA son los de `diseno-caja/arca-ejemplo/` (1 al 16/12/2026).
>
> **Datos sensibles:** este documento va al repo, así que no tiene CUITs, nombres de clientes ni nombres de proveedores
> con montos. El detalle fila por fila (CUITs, nombres, cada comprobante, compras por proveedor y por mes, propuesta de
> "hace factura" por proveedor) está en **`diseno-caja/AUDITORIA-IMPUESTOS-ANEXO.md`**, que no se commitea.
> A los clientes se los nombra por `customer_id`.

---

## 0. Conclusiones

1. **Retenciones.** La única fuente que cuenta en la CC es `payments` con `method='RETENCION'`, y así queda decidido para el
   módulo. La tabla `withholdings` no la lee nadie. Hay un **bug en la pantalla de la CC**: el botón "+ Retención" escribe
   en `withholdings`, y una retención real de Ganancias por **$30.910** (cliente 76) no está restando en el saldo
   (sección 11). Doble conteo en los saldos: **no hay**.
2. **Emitidos: el sistema coincide con ARCA.** Los **166** comprobantes del punto de venta 4 están todos en el sistema, con
   el mismo CAE, fecha y total. Los **5** del punto de venta 1 no están: son de un solo cliente y se emiten fuera del sistema.
   Los totales de ARCA dan exacto a los pedidos (171 comprobantes, IVA $5.378.938,02, total $53.500.360,64).
3. **Las notas de crédito no guardan el desglose de IVA por alícuota.** Las 39 tienen `neto_105` / `iva_105` /
   `neto_21` / `iva_21` en NULL. El IVA total (`iva_amount`) sí está bien. Por eso, si el módulo arma el débito fiscal
   desde el sistema, el IVA por alícuota de diciembre sale inflado en $46.840,50 (10,5%) y $21.210 (21%). Los totales
   coinciden. Es un arreglo de una línea; se aplica en la Fase 1.
4. **Recibidos.** Solo **12 de 85** proveedores tienen CUIT cargado. De los 16 comprobantes recibidos, 6 matchean por CUIT
   (4 proveedores) y concentran **todo** el IVA 10,5% ($2.392.086,88). Los otros 10 son 7 gastos (peajes, combustible,
   telefonía), 2 facturas C de un emisor que no está como proveedor ($7.028.476) y 1 factura A de un servicio ($217.800).
5. **Compras.** No hay compras con total 0 ni "Puesta al día" (el legacy "puesta al día" vive en `supplier_payments`, no
   en `purchases`). Hay 2 compras sin `supplier_id` ($210.000). `purchases.total` = ítems + vacíos, en las 1.831 compras.
   Los huevos (21%) se compran casi todos a un solo proveedor, pero **sus facturas de diciembre vienen 100% al 10,5%**:
   calcular "IVA que falta" con nuestra tasa por producto lo sobreestimaría.
6. **Infraestructura.** PDFs en **Supabase Storage** (bucket privado), no en `bytea`. Unir PDFs con **`pdf-lib` en el
   servidor**, con el mismo patrón de worker de `pdf-server.ts`. Foto a escaneo **en el navegador**. Lectura con Claude
   a **~US$0,01–0,02 por comprobante**.
7. **Acceso.** El usuario de administración (id 13) es `administrativo`. Con la configuración actual, `/api/impuestos/*` queda abierto para admin y
   administrativo y cerrado para vendedor, galpón y el bot, sin tocar la lista de roles.

---

## 1. Retenciones hoy

### 1.1 Quién lee qué

| Lugar | Fuente | Cómo |
|---|---|---|
| `getCCSummary` (`storage.ts:4368-4373`) | `payments` RETENCION | Retenciones del período y anteriores, sumadas aparte de la cobranza (`method != 'RETENCION'`) |
| Detalle de CC (`storage.ts:4596-4626`, total en 4732) | `payments` RETENCION | La lista que devuelve como `withholdings` **son filas de `payments`**, no de la tabla `withholdings` |
| Deuda de clientes del Dashboard (`getDashboardStats`, `storage.ts:6343-6350`) | `payments` RETENCION | `pagos_por_padre`: cobranza y retenciones por separado, ambas restan |
| Comisiones (`server/comisiones.ts:72-80`, 117) | `payments` (todas) | La retención cubre el remito pero no comisiona (`COBRANZA_SIN_COMISION`) |
| Bancos, aplicar cobro (`client/src/pages/bancos/index.tsx:1105`) | escribe `payments` RETENCION | Mismo camino que el modal de cobro |
| Caja (`client/src/pages/caja/index.tsx:964`) | `payments` RETENCION | La excluye del flujo de caja |
| CC vendedor (`client/src/pages/vendedor/cc-detail.tsx:306`) | `payments` RETENCION (vía detalle) | Solo muestra |
| **Tabla `withholdings`** | — | **No la lee ningún saldo, reporte ni pantalla.** Solo se escribe y se borra (sección 11.3) |

**Doble conteo:** no hay en ningún saldo, porque `withholdings` no se suma en ningún lado. Hay **datos duplicados**
(la misma retención cargada en las dos fuentes, 2 casos), pero no pesan en los saldos porque una de las dos fuentes no se
lee.

### 1.2 Números — `payments` RETENCION (fuente única del módulo)

65 retenciones, **$9.698.040,50**, del 31/01 al 14/12/2026. El impuesto sale de `notes`:

| Mes | IIBB | GANANCIAS | Sin especificar | Total |
|---|---:|---:|---:|---:|
| 2026-01 | — | — | 3 · $874.936,14 | $874.936,14 |
| 2026-02 | — | — | 2 · $287.491,24 | $287.491,24 |
| 2026-03 | — | — | 2 · $1.497.355,27 | $1.497.355,27 |
| 2026-04 | 2 · $8.914,88 | — | 2 · $1.176.394,00 | $1.185.308,88 |
| 2026-05 | 3 · $898.319,00 | 3 · $24.743,53 | — | $923.062,53 |
| 2026-06 | 8 · $838.782,32 | — | — | $838.782,32 |
| 2026-07 | 9 · $770.334,92 | — | — | $770.334,92 |
| 2026-08 | 6 · $782.237,72 | — | — | $782.237,72 |
| 2026-09 | 8 · $902.283,80 | — | — | $902.283,80 |
| 2026-10 | 8 · $638.779,91 | — | — | $638.779,91 |
| 2026-11 | 6 · $817.260,55 | — | — | $817.260,55 |
| 2026-12 (al 14) | 2 · $162.035,00 | 1 · $18.172,22 | — | $180.207,22 |
| **Total** | **52 · $5.818.948,10** | **4 · $42.915,75** | **9 · $3.836.176,65** | **$9.698.040,50** |

- **IVA, SIRTAC y OTRO: 0 cargadas** en 2026, aunque el modal las ofrece.
- **"Sin especificar"** = las 9 de enero a abril con nota "Retención": son la importación del 03/05, agrupadas por mes y
  sin impuesto. Como se decidió, el módulo las muestra como "sin especificar".
- Clasificación propuesta: `upper(trim(notes))` que **empiece** con IIBB / GANANCIAS / IVA / SIRTAC / OTRO; si no,
  "sin especificar". Así funciona también con el formato "TIPO — observación" que propone la sección 11.

### 1.3 Números — tabla `withholdings` (no se usa en el módulo)

4 filas, $75.516,44 (IIBB: 1 de abril, $8.262; GANANCIAS: 3 de diciembre, $67.254,44 contando la duplicada).
El detalle está en la sección 11.

### 1.4 Recomendación
Fuente única: `payments` con `method='RETENCION'`, impuesto desde `notes`. No cambia ningún cálculo de CC. `DIFERENCIA`
(mismo mecanismo, también baja la CC) **no** es impuesto: queda afuera del módulo.

---

## 2. Emitidos: ARCA contra el sistema (1–16/12)

### 2.1 El CSV (verificado)

| | Pedido | Calculado |
|---|---:|---:|
| Comprobantes | 171 (166 PV 4 + 5 PV 1) | 171 (166 + 5) ✔ |
| Neto 10,5% | $45.014.864,80 | $45.014.864,80 ✔ |
| IVA 10,5% | $4.726.560,86 | $4.726.560,86 ✔ |
| Neto 21% | $3.106.557,84 | $3.106.557,84 ✔ |
| IVA 21% | $652.377,16 | $652.377,16 ✔ |
| Total IVA | $5.378.938,02 | $5.378.938,02 ✔ |
| Total | $53.500.360,64 | $53.500.360,64 ✔ |

Tipos: 158 Factura A (cód. 1: 154 de PV 4 y 4 de PV 1), 9 Factura B (cód. 6, PV 4), 4 NC A (cód. 3: 3 de PV 4 y 1 de PV 1).
Las NC (3, 8, 13) se restan. Sin otros tributos, no gravado ni exento.

### 2.2 Fila por fila (detalle en el anexo A)

| Resultado | Cantidad |
|---|---:|
| En `invoices` (A-0004 / B-0004), mismo CAE, fecha y total | 163 |
| En `credit_notes` (NC-A-0004), mismo CAE, fecha y total | 3 |
| **No están en el sistema** (PV 1, todos del mismo cliente: 4 FC A + 1 NC A) | 5 |
| Del sistema en ese rango que no están en ARCA | 0 |

- Los 5 del PV 1 se emiten fuera del sistema (web de ARCA). Tampoco están en `cc_notas`: las 3 notas que hay ahí son de
  noviembre (2 ND y 1 NC, de otro cliente, también PV 1). **El módulo necesita el CSV para ver el PV 1**: con el sistema
  solo, el débito fiscal de diciembre quedaría corto en $45.838,80 de IVA ($482.398,80 de total: 4 facturas menos 1 NC).
- Las 9 Facturas B mostraron una "diferencia" de CUIT, pero es esperable: ARCA las tiene a consumidor final
  (doc. 0) y el cliente del sistema tiene CUIT. Ver el punto 12.4.

### 2.3 Totales del sistema contra ARCA (PV 4, 1–16/12)
Fecha del sistema = `created_at` en hora Argentina (coincide con la fecha de emisión en las 166).

| | Sistema (`invoices` − `credit_notes`) | ARCA PV 4 | Diferencia |
|---|---:|---:|---:|
| Total | $53.017.961,84 | $53.017.961,84 | 0 |
| IVA total (`iva_amount`) | $5.333.099,18 | $5.333.099,22 | $0,04 (redondeo) |
| IVA 10,5% (`iva_105`) | $4.727.562,56 | $4.680.722,06 | **+$46.840,50** |
| IVA 21% (`iva_21`) | $673.587,16 | $652.377,16 | **+$21.210,00** |
| Neto 10,5% | $45.024.404,80 | $44.578.304,80 | +$446.100,00 |
| Neto 21% | $3.207.557,84 | $3.106.557,84 | +$101.000,00 |

La diferencia por alícuota es exactamente lo de las 3 NC de diciembre: `credit_notes` no guarda el desglose (sección 12.1).
Las 163 facturas sí tienen desglose. Las 921 facturas anteriores al 15/10 no lo tienen (el desglose se agregó en A-13).

### 2.4 CUIT receptor contra `customers.cuit`
- 25 CUIT distintos (24 con CUIT, más "0" de las Facturas B a consumidor final). **24 de 24 matchean** un cliente.
- Ninguno matchea por una sede (`parent_customer_id`): todos van directo a un cliente padre o independiente.
- **1 CUIT corresponde a 3 clientes** (dos locales de una misma firma que no están armados como sedes, más un tercer
  cliente con el mismo CUIT). Al importar no se puede elegir el cliente solo por CUIT: hay que mirar la factura del
  sistema (match por número) o dejarlo como "varios".
- En la base: 111 clientes activos, **solo 40 con CUIT** (los que facturan A).

---

## 3. Recibidos: ARCA contra proveedores (1–16/12)

### 3.1 El CSV (verificado)

| | Pedido | Calculado |
|---|---:|---:|
| Comprobantes | 16 | 16 ✔ |
| IVA 10,5% | $2.392.086,88 | $2.392.086,88 ✔ |
| IVA 21% | $83.216,24 | $83.216,24 ✔ |
| Total IVA | $2.475.303,12 | $2.475.303,12 ✔ |
| Total | $32.705.163,15 | $32.705.163,15 ✔ |
| Otros tributos | $13.902,33 | $13.902,33 ✔ |
| Facturas C sin IVA | 2 · $7.028.476 | 2 · $7.028.476 ✔ |

Tipos: 13 Factura A (cód. 1), 2 Factura C (cód. 11), 1 Tique Factura A (cód. 81). Sin NC.

### 3.2 Match por CUIT (detalle en el anexo B)
- **Proveedores con CUIT cargado: 12 de 85** (todos activos).
- **Matchean: 6 comprobantes de 4 proveedores** (fruta, verdura y huevos). Suman **todo** el IVA 10,5% del mes.
- **No matchean: 10 comprobantes**:
  - 7 gastos (telefonía/internet, 4 peajes, 2 combustible): IVA 21% $45.416,24 entre los 7, más $13.902,33 de otros tributos.
  - 1 Factura A de un servicio a nombre de una persona: $217.800, IVA 21% $37.800. **No es mercadería.**
  - 2 Facturas C ($4.372.988 + $2.655.488) de una persona que no está como proveedor. No hay compras ni pagos a
    proveedores por esos montos desde el 15/11. **Hay que preguntar quién es** (quizás un proveedor cargado con otro
    nombre). Al ser C, no suma IVA.
- La sugerencia por nombre no encontró ningún candidato para los 10. Hay que cargar los CUIT a mano.

**Para el módulo:** el CSV de recibidos trae compras de mercadería **y gastos**. La pestaña "Facturas recibidas" tiene
que separar "de proveedores" (match por CUIT) y "otros / gastos" (sin match), y dejar asignar a un proveedor la segunda.

---

## 4. Compras

### 4.1 Totales por mes (todas las compras; por proveedor, en el anexo C)

| Mes | Compras | Total (`purchases.total`) | de eso, vacíos |
|---|---:|---:|---:|
| 2026-03 | 26 | $3.175.855,00 | $339.000 |
| 2026-04 | 68 | $16.036.420,87 | $1.443.000 |
| 2026-05 | 209 | $60.551.978,85 | $4.488.005 |
| 2026-06 | 192 | $55.604.398,89 | $3.899.000 |
| 2026-07 | 168 | $37.156.560,63 | $2.787.000 |
| 2026-08 | 257 | $64.755.137,67 | $4.015.500 |
| 2026-09 | 273 | $83.147.802,81 | $5.030.000 |
| 2026-10 | 268 | $110.697.029,83 | $6.405.000 |
| 2026-11 | 237 | $89.125.900,12 | $6.602.000 |
| 2026-12 (al 17/12) | 133 | $30.219.560,05 | $2.693.000 |

La primera compra es del 20/03/2026; no hay nada anterior.

**1–16/12 contra lo facturado en ARCA, los 4 proveedores que matchean (anónimos):**

| Proveedor | Comprado 1–16/12 | Facturado en ARCA 1–16/12 |
|---|---:|---:|
| P1 (el más grande; vende huevos) | $8.280.000 | $19.030.000 (2 FC) |
| P2 | $532.000 | $5.000.501 (1 FC) |
| P3 | $100.000 | $893.366 (2 FC) |
| P4 | $175.000 | $250.000 (1 FC) |

**Lo facturado en el mes no tiene que ver con lo comprado en el mes:** los proveedores facturan compras de meses
anteriores en bloque. "Falta este mes" y "Meses anteriores" (como en la maqueta) tienen que ser un **saldo
acumulado por proveedor** (comprado acumulado − facturado acumulado), no una comparación mes contra mes. Y hace falta
un punto de partida: o se carga el historial de ARCA de 2026, o se arranca desde un mes elegido con saldo 0.

### 4.2 Compras raras
| Caso | Cantidad | Monto |
|---|---:|---:|
| Total 0 | 0 | — |
| Sin `supplier_id` | 2 | $210.000 (una de mayo y una de septiembre, con el nombre de proveedor escrito a mano) |
| "Puesta al día" | 0 en `purchases` | El legacy "puesta al día" son 795 `supplier_payments` con `purchase_id` ($114,7M): **son pagos**, no compras, y no afectan el comprado |
| Sin ítems | 0 | — |
| `total` ≠ ítems + vacíos | 0 de 1.831 | — |

### 4.3 IVA 21% en compras
- Hay 8 productos con `iva_rate = 0,21`. En las compras aparecen los huevos y, en septiembre y octubre, carbón y leña.
- En 2026 se compraron **$34.496.512 en ítems al 21%**, casi el 98% a un solo proveedor (P1). De diciembre: $2.262.000.
- **Pero las 2 facturas de diciembre de P1 vienen 100% al 10,5%** (IVA 21% = 0), aunque en diciembre le compramos
  $2.162.000 de huevos. O ese proveedor factura los huevos al 10,5%, o los factura aparte más adelante. **Para el
  contador.**
- **Recomendación para "IVA que suma / que falta":** estimarlo con la mezcla real de las facturas de cada proveedor
  (IVA facturado ÷ total facturado de los últimos meses) y, si todavía no hay facturas, usar 10,5% por defecto. No usar
  `products.iva_rate` de la compra: con P1 daría de más.
- **Vacíos:** `purchases.total` los incluye ($2.693.000 en diciembre). No se sabe si el proveedor los factura (y a qué
  tasa). Propuesta: "comprado" para el módulo = `total` (con vacíos), como pide el prompt, y dejarlo anotado.

---

## 5. Modelo de datos de la Fase 1 contra las convenciones del repo

### 5.1 Convenciones que aplican
- Toda tabla nueva se crea en `migrate.ts` con `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE … ADD COLUMN IF NOT EXISTS`
  **y** se tipa en `shared/schema.ts` con `pgTable` y los tipos `$inferSelect` / `$inferInsert` (lección M8).
- Fechas de negocio como `text` `YYYY-MM-DD` (como `payments.date`, `cc_notas.fecha`), nunca `timestamp` ni `new Date('YYYY-MM-DD')`.
- Montos `NUMERIC(14,2)` (como `cc_notas`), unidades y textos de tipo en MAYÚSCULAS.

### 5.2 Choques encontrados hoy
1. **Drift M8 de nuevo:** 5 tablas de `migrate.ts` no están en `schema.ts`: `cc_notas` y `payment_nota_links` (del
   15/12), `bank_cobro_registrado`, `bank_prov_registrado` y `wa_client_sends`. El módulo lee `cc_notas` (sección 2),
   así que **conviene tiparla como primer paso de la Fase 1** (solo se declara la tabla, sin migración).
2. **Las migraciones son "todo o nada" al arrancar:** `runMigrations()` es una sola función secuencial
   (`server/index.ts:108-114`). Si un statement falla, se saltean todos los siguientes y el server arranca igual. Pasó en
   el deploy del 16/12 ("cannot execute CREATE TYPE in a read-only transaction"), sin consecuencias porque ese deploy no
   traía cambios de base. **Propuesta:** las tablas del módulo, en una función propia `runImpuestosMigrations()`
   con su propio try/catch (como `runNcMigrations`), y cada statement en su propio `try`.

### 5.3 Modelo propuesto (para validar en la Fase 1)

| Tabla / columna | Para qué | Claves |
|---|---|---|
| `suppliers.hace_factura` `boolean NULL` | El switch "Hace factura". NULL = sin definir | Valor inicial: sección 10 |
| `arca_importaciones` | Un registro por archivo subido: `direccion` ('EMITIDOS'/'RECIBIDOS'), `desde`, `hasta`, `nombre_archivo`, `filas`, `nuevas`, `actualizadas`, `user_id`, `created_at` | — |
| `arca_comprobantes` | Una fila por comprobante del CSV: `direccion`, `fecha` text, `tipo` int, `punto_venta`, `numero`, `cae`, `cuit_contraparte`, `nombre_contraparte`, `neto_105`, `iva_105`, `neto_21`, `iva_21`, `neto_otros`, `iva_otros`, `no_gravado`, `exento`, `otros_tributos`, `total_iva`, `total` (**con signo**: NC negativas), `supplier_id` / `customer_id` NULL, `invoice_id` / `credit_note_id` NULL (match con el sistema), `importacion_id` | `UNIQUE (direccion, cuit_contraparte, tipo, punto_venta, numero)` → volver a subir el mismo CSV actualiza, no duplica (`ON CONFLICT DO UPDATE`) |
| `impuestos_archivos` | PDF / foto de una factura recibida, un ticket o un certificado de retención: `tipo`, `storage_path`, `mime`, `bytes`, `sha256` (**UNIQUE**, evita subir dos veces lo mismo), `nombre_original`, `comprobante_id` → `arca_comprobantes` NULL, `payment_id` → `payments` NULL `ON DELETE SET NULL` (certificado de una retención), `datos_leidos` jsonb (lo que leyó Claude), `user_id`, `created_at` | — |

- **Regla madre:** ninguna de estas tablas tiene FK que obligue a tocar `purchases`, CC ni pagos. El vínculo con una
  retención es un `payment_id` opcional en el archivo; borrar el pago no borra el certificado.
- Las facturas **emitidas** no necesitan PDF guardado: el servidor ya las genera al vuelo (`pdf-server.ts`).
- `arca_comprobantes` con signo y por alícuota permite sumar la posición de IVA con un `SUM` directo, sin depender del
  desglose faltante de `credit_notes` (12.1).

---

## 6. Dónde guardar los PDFs

**Volumen:** ~100 archivos/mes de 200 KB a 1 MB → **20 a 100 MB por mes, 0,25 a 1,2 GB por año**. Hoy la base pesa **71 MB**.

| | Supabase Storage (bucket privado) | `bytea` en Postgres |
|---|---|---|
| Tamaño de la base | No cambia | Pasa de 71 MB a ~0,3–1,3 GB en un año (×4 a ×18) |
| Backup | **No** entra en el backup diario de la base: hace falta uno propio (por ejemplo, un ZIP mensual a Drive que arme el módulo, o un script) | Entra solo en el backup de la base |
| Rendimiento | Descarga directa; no pasa por el pooler | Cada archivo pasa por el pooler (6543); infla dumps y restores |
| Costo | Entra en la cuota del plan (Free 1 GB, Pro 100 GB incluidos); el excedente cuesta centavos de dólar por GB por mes | Ocupa la cuota de la base (Free 500 MB: **se pasaría en meses**) |
| Implementación | Variables nuevas en el Secret File (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`); el servidor sube y baja; el navegador nunca ve la clave | Sin dependencias nuevas |

**Recomendación: Supabase Storage**, bucket privado `impuestos`, ruta `AAAA/MM/<sha256>.pdf`, acceso solo desde el
servidor, con la base guardando los metadatos (`impuestos_archivos`). Más un **backup mensual propio**: un botón
"Descargar todo el mes" (sección 7) sirve también de respaldo, y se puede automatizar después.
*Confirmar en el panel de Supabase el plan contratado y la cuota de Storage* (no se pudo ver desde la base).

---

## 7. Unir PDFs ("todo el mes en un PDF")

- **Librería: `pdf-lib`** (MIT, JavaScript puro, sin binarios nativos, funciona en Node y en el navegador). Copia
  páginas de PDFs existentes (`copyPages`) y también incrusta JPG/PNG (para fotos). `jspdf` genera, pero no une.
- **Dónde: en el servidor.** Los archivos ya están en Storage del lado del servidor; bajarlos al navegador (hasta
  100 MB) para unirlos sería lento en el celular. El servidor ya genera PDFs en un `worker_thread` (`pdf-server.ts` +
  `pdf-worker.cjs`): se agrega un trabajo `unir` al mismo worker para no frenar el resto del ERP.
- **Memoria:** de a un archivo por vez (bajar → copiar páginas → soltar), el pico queda en el tamaño del PDF final,
  que se manda como stream. Si un mes supera ~150 MB, se parte en varios PDFs.
- **Portada:** primera página generada con `jspdf` (resumen de IVA del mes), y después las facturas ordenadas por fecha.

---

## 8. Foto a "escaneo" y lectura con Claude

### 8.1 Foto a PDF que parezca escaneado
**En el navegador**, antes de subir (pesa menos y el servidor no procesa imágenes):
1. **Detectar el documento:** `jscanify` (usa OpenCV.js; se carga solo cuando se abre la cámara, ~8 MB la primera vez y
   después queda en caché). Si no encuentra los bordes, se ponen las 4 esquinas en los bordes de la foto.
2. **Ajuste manual:** 4 esquinas arrastrables sobre la foto (si la detección falla, se corrige a mano en 2 segundos).
3. **Enderezar:** corrección de perspectiva con esas 4 esquinas.
4. **Blanco y negro con contraste:** escala de grises + umbral adaptativo suave (no binario puro, para no borrar sellos
   ni números finos), a ~150 dpi.
5. **PDF:** una página A4 con la imagen en JPEG (~150–300 KB), armada con `pdf-lib`.

**Plan B** (si el procesado falla o el usuario lo prefiere): "Usar la foto tal cual", es decir, la foto original reducida
dentro del PDF. Siempre hay salida.

### 8.2 Leer los datos con Claude
- Mismo patrón que `interpret-purchase.ts`: `messages.parse` con un esquema zod, el modelo propone y el servidor valida,
  y el uso se registra en `ai_usage` con un `source` nuevo (por ejemplo `factura_recibida`).
- Qué se lee: CUIT del emisor, tipo, punto de venta, número, fecha, CAE, neto e IVA por alícuota, otros tributos y total.
- **Validación sin IA:** con CUIT + PV + número se busca el comprobante en `arca_comprobantes`. Si está, **mandan los
  montos de ARCA** y la IA solo sirvió para identificarlo. Si no está (todavía no se subió el CSV), queda "pendiente de
  confirmar contra ARCA".
- **Costo por comprobante:** una sola llamada (no hace falta elegir proveedor entre 80 como en las boletas) con
  ~2.500–4.000 tokens de entrada y ~400 de salida → **US$0,01–0,02** con las tarifas cargadas en `cost_rates`
  (US$2/MTok entrada, US$10/MTok salida). Referencia real: la boleta de compra, que hace 2 llamadas, promedia
  9.617 tokens de entrada + 1.331 de salida → ~US$0,033 (90 boletas en los últimos 30 días).
  **100 comprobantes por mes ≈ US$1–2 por mes.**

---

## 9. Acceso

- **Usuario de administración (id 13): rol `administrativo`, activo.** Usuarios activos: 1 admin, 1 administrativo, 2 vendedores,
  1 galpón, 1 operator (el bot).
- `isApiAllowedForRole` (`routes.ts:163`): admin y administrativo **no tienen lista blanca**, así que entran a todo.
  Al administrativo, `ROLE_API_DENY` le niega partes del Dashboard, `/api/commissions/` y `/api/caja/retiros`:
  nada de impuestos. **No hay que tocar la lista para que entre.** Vendedor, galpón y operator tienen lista blanca y
  **default-deny**: `/api/impuestos/*` les da 403 sin tocar nada.
- En el menú (`app-sidebar.tsx`) hay que mostrar "Impuestos" solo a admin y administrativo (vendedor y galpón tienen su
  propio layout y no ven este menú). Redirigir a `/orders` si otro rol entra por URL.

---

## 10. Valor inicial de "hace factura"

Regla: **Sí** si el proveedor tiene facturas en los CSV o en el historial; si no, queda para marcar a mano.
- **El historial no aporta nada:** ninguna nota de compra de 2026 menciona "factura", "FC A" ni "CAE" (son boletas
  leídas por la IA). Hoy la única evidencia son los CSV.
- **Resultado sobre los 85 proveedores activos** (lista completa en el anexo D):
  - **Sí: 4** (los que tienen facturas en el CSV de recibidos).
  - **A marcar, probablemente sí: 8** (tienen CUIT cargado, pero no facturaron entre el 1 y el 16/12). Entre ellos están
    el 2.º y el 4.º proveedor por monto comprado en 2026.
  - **A marcar: 73** (sin CUIT y sin facturas).
- **Mejora:** si se sube el CSV de recibidos de todo 2026 (ARCA lo permite por rango), la regla resuelve mucho más
  y de forma objetiva. **Recomendado antes de arrancar.**

---

## 11. Bug retenciones en la CC

### 11.1 Qué pasa
En el detalle de la CC de un cliente (`client/src/pages/cuentas-corrientes/detail.tsx`):
- **"+ Retención"** (barra de botones, línea 2023) y **"Agregar"** del cuadro Retenciones (línea 2456) abren
  `WithholdingModal` (línea 1151), que hace `POST /api/withholdings` (línea 1168) → **tabla `withholdings`**, que no resta
  en ningún saldo ni aparece en ninguna pantalla. El usuario ve "Retención registrada" y el saldo no cambia.
- El **cuadro Retenciones** lista `data.withholdings`, que en realidad son **pagos RETENCION** (`getCCDetail`).
- **El tachito** de ese cuadro (línea 2484) llama a `deleteWithholdingMutation` → `DELETE /api/withholdings/:id` con el
  **id del pago**. En `withholdings` no hay fila con ese id (los pagos RETENCION tienen id ≥ 494; `withholdings` llega a 4):
  no borra nada, pero el toast dice "Retención eliminada" y la retención sigue en la lista y en el saldo. Si
  `withholdings` llegara a tener ids tan altos, borraría **otra** fila.
- El camino que sí anda es el del **modal de cobro** (línea 821-829): `POST /api/payments` con `method:'RETENCION'`,
  `notes: <impuesto>` y `orderIds`. Bancos usa el mismo (`bancos/index.tsx:1105`).

### 11.2 Casos encontrados (sin tocar datos)

| `withholdings.id` | Cliente | Fecha / monto / tipo | Cargada | ¿Resta en la CC? |
|---|---|---|---|---|
| 1 | 63 | 17/04 · $8.262,00 · IIBB | 18/05 (Admin Sistema) | **Sí, por otro lado:** pago RETENCION 600, $8.261,00 del 18/04, cargado 26 minutos después (es la misma) |
| 2 | 132 | 11/12 · $18.172,22 · GANANCIAS | 15/12 13:14 (usuario 13) | **Sí, por otro lado:** pago RETENCION 1362, cargado el 15/12 a las 13:18 |
| 3 | 132 | 11/12 · $18.172,22 · GANANCIAS | 15/12 13:16 (usuario 13) | Duplicado de la fila 2 (mismo pago 1362) |
| 4 | **76** | **15/12 · $30.910,00 · GANANCIAS** | 16/12 14:12 (usuario 13) | **No.** El cliente 76 no tiene ninguna retención de Ganancias como pago (el 16/12, 15 minutos después, cargó una de IIBB por $161.390 del 11/12 por el modal de cobro) |

**Impacto:** el saldo del cliente 76 está **$30.910 más alto** de lo que debería, si esa retención es real. **Joaquín la
confirma con administración; no se carga ni se toca desde acá.** Los otros tres casos no tienen impacto en saldos.

### 11.3 Otros lugares que leen o escriben `withholdings`

| Lugar | Qué hace |
|---|---|
| `server/routes.ts:2153` `POST /api/withholdings` → `storage.createWithholding` (`storage.ts:3950`) | Escribe (solo lo llama `WithholdingModal`) |
| `server/routes.ts:2164` `DELETE /api/withholdings/:id` → `storage.deleteWithholding` (`storage.ts:3984`) | Borra (solo lo llama el tachito, con el id equivocado) |
| `storage.getCustomerWithholdings` (`storage.ts:4294`) | Lee, pero **nadie lo llama** (código muerto) |
| `server/migrate.ts:295`, `shared/schema.ts:591` / 701 / 719 | Definición de la tabla y del esquema de inserción |

No hay otros lectores: ni saldos, ni reportes, ni el bot, ni exportaciones.

### 11.4 Arreglo propuesto (primer paso, antes del Bloque A)
1. **"+ Retención" y "Agregar"** siguen abriendo el mismo modal (fecha, monto, impuesto), pero el `mutationFn` pasa a
   `POST /api/payments` con `{ customerId, date, amount, method: "RETENCION", notes, orderIds: [] }`, o sea el mismo
   endpoint y el mismo cuerpo que el modal de cobro. `notes` = el impuesto (`IIBB`, `GANANCIAS`, `IVA`, `SIRTAC`,
   `OTRO`); si se escribió una observación, `"<IMPUESTO> — <observación>"`, para que el impuesto siga primero.
   Sin `orderIds`, el servidor lo aplica a los remitos más viejos (`autoApplyPaymentToOrders`), igual que una
   retención del modal de cobro sin remitos elegidos. No crea movimientos de cuenta (no hay `cuentaId`) ni dispara el
   control anti-duplicado (que excluye RETENCION). **No hay ningún efecto nuevo.**
2. **El tachito** del cuadro Retenciones llama a `DELETE /api/payments/:id` con el id del pago (`deletePaymentMutation`, línea 1503, la
   misma que ya usa el tachito de pagos; invalida además pendientes y notas), con confirmación antes de borrar. Ese endpoint borra los vínculos a remitos por cascada
   y no hay movimientos de cuenta que limpiar para una retención.
3. **`/api/withholdings` deja de usarse desde la pantalla.** Los endpoints quedan (sin llamadores); la tabla y sus 4 filas,
   **sin borrar**.
4. Invalidar las mismas queries que hoy (`/api/ar/cc`, `/api/ar/cc/customer`, `/api/ar/cc/summary`).
5. **Verificación en producción** (usuario de verificación + cliente de prueba): snapshot del saldo del cliente → cargar
   una retención de prueba con "+ Retención" → el saldo baja **exactamente** ese monto y aparece en el cuadro con su
   impuesto → borrarla con el tachito → el saldo vuelve **al centavo** al snapshot y la fila desaparece. Y `withholdings`
   sigue con 4 filas.

---

## 12. Otros hallazgos (no bloquean)

1. **NC sin desglose por alícuota.** `POST` de nota de crédito manual (`routes.ts:3199`) calcula `neto105` / `iva105` /
   `neto21` / `iva21` (líneas 3150-3165) para mandarlos a ARCA, pero **no se los pasa a `createCreditNote`**. La NC
   automática por diferencia (`invoicing.ts:209`) sí los pasa (hoy no hay ninguna de ese tipo). Arreglo: agregar los 4
   campos en esa llamada. Para las 39 NC existentes, el desglose se puede recuperar del CSV de ARCA (por número) o
   recalcular desde la factura original. Va en la Fase 1, porque el módulo lo necesita.
2. **Drift de esquema** (5 tablas sin tipar, sección 5.2).
3. **Migraciones "todo o nada"** al arrancar (sección 5.2).
4. **Facturas B a consumidor final a clientes que tienen CUIT de empresa** (9 en diciembre, a 3 clientes). Puede estar
   bien (exentos o monotributistas), pero conviene que el contador lo confirme: ARCA tiene topes para facturar B sin
   identificar al receptor.
5. **Un CUIT compartido por 3 clientes** (sección 2.4): no son sedes en el sistema. Si son la misma razón social, armar
   las sedes ayudaría a la CC y al módulo.
6. **Huevos al 10,5%** en las facturas del proveedor principal (sección 4.3): para el contador.

## 13. Preguntas para Joaquín antes de la Fase 1
1. ¿Quién es el emisor de las 2 facturas C del 03/12 ($7.028.476 en total)? ¿Es un proveedor cargado con otro nombre?
2. ¿El módulo arranca con saldo 0 por proveedor desde diciembre, o subimos los CSV de ARCA de todo 2026 para calcular
   lo que falta facturar de meses anteriores (recomendado)?
3. Los gastos (peajes, combustible, telefonía) también suman IVA crédito. ¿Entran en la posición de IVA del módulo como
   "otros" o solo se cuentan los proveedores de mercadería?
4. ¿Plan de Supabase (Free o Pro)? Define la cuota de Storage.
