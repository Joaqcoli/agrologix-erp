# Auditoría — Instrucciones que modifican datos en el arranque (Fase 0, solo lectura, 2026-12-17)

> **Solo lectura. No se cambió código ni datos.** Cada UPDATE/INSERT se convirtió en un `SELECT` equivalente y se
> corrió contra producción dentro de `BEGIN READ ONLY … ROLLBACK` (sin `SET`). Los errores de tipo se confirmaron con
> `EXPLAIN` sin `ANALYZE`, que no ejecuta nada, también dentro de una transacción de solo lectura.
> Números de línea: `server/migrate.ts` en `main` al 17/12 (commit `1a26c11`).

---

## 0. Conclusiones

1. **Hoy ningún arreglo de datos cambia nada.** Todas las instrucciones de `runMigrations()` darían 0 filas cambiadas,
   salvo una: la **línea 910** crearía la categoría de Bancos "Comisiones" (sección 3.2). La línea 430 **reescribe
   1.016 compras en cada arranque, con el mismo valor**.
2. **La línea 846 falla en cada arranque** (`subtotal` es `numeric` y se le asigna `::text`) y aborta todo lo que
   sigue en `runMigrations()` (líneas 846 a 1089) y además `seedDatabase()`. Al menos hasta el 25/06 no fallaba: ese
   día la línea 921 creó la columna `afecta_egresos`, y esa línea está después de la 846. Hoy falla en todos los arranques que guarda Render (desde el 13/12).
   La causa más probable es que en la copia a la base de Oregón (29/10) la columna haya quedado `numeric`; no se puede
   confirmar (las herramientas de esa migración ya no están).
3. **Los dos recálculos de `orders.total` (líneas 857 y 1045)** alcanzan a 59 y 58 pedidos, pero **ninguno cambiaría**:
   el total ya es igual a la suma de sus líneas. **Ningún cliente con saldo abierto se vería afectado hoy.** Igual, la
   CC no usa `orders.total`: factura con `cantidad × precio` de cada línea (`getCCSummary`, deuda del Dashboard).
4. **Fuera de lo pedido, pero importante: `runNcMigrations()` también modifica datos en cada arranque** (corre
   aparte, con cada instrucción en un `try` que se traga el error). Hay **5 arreglos de costos rotos por el mismo
   problema de tipo** (`::text` → `numeric`), que hoy fallan en silencio. Si alguien les sacara el `::text`, **el paso 3
   recalcularía `avg_cost` de 181 productos con toda la historia** (en promedio un 43,5% de diferencia por producto;
   $461.834 de diferencia en el stock valorizado): justo lo que la regla de costos prohíbe ("no se resincronizan costos
   viejos"). Sección 5.
5. **Riesgos latentes de lo que sí corre en cada arranque** (hoy 0 filas, pero pisarían decisiones manuales futuras):
   reactivar unidades de stock desactivadas a mano (597), volver a meter en un grupo de precio a un cliente que se sacó
   (520-583), renombrar a PV 0004 cualquier factura o pedido con número `X-0001-` (817/829: hoy el PV 1 se usa fuera del
   sistema), restaurar la lista de precios de mayo si alguna vez se vacía (660) y reescribir `orders.total` (1504).
   Sección 6.

---

## 1. Cómo arranca hoy (`server/index.ts:107-123`)

```
try { runMigrations(); seedDatabase(); } catch → "Startup error"   ← falla en la línea 846; se saltea el resto y el seed
try { runNcMigrations(); } catch → "NC migration error"            ← corre siempre, aparte
```

- `runMigrations()` = líneas 5 a 1092. Todo lo anterior a la 846 corre en cada arranque.
- `seedDatabase()` (`server/seed.ts`) solo crea el admin si no existe. Hoy existe → no hace nada aunque corriera.
- `runNcMigrations()` = líneas 1096 al final. Corre en cada arranque, con cada bloque en su propio `try`.

---

## 2. `runMigrations()` — instrucciones que modifican datos

**Corre:** "sí" = corre en cada arranque (antes de la 846); "no" = se saltea (846 en adelante).
**Tipo:** *Idempotente* = crear tabla o columna, o seed que no pisa nada si ya existe. *Una vez* = arreglo o backfill
de datos pensado para correr una sola vez.

| Línea | Qué hace | Corre | Filas hoy | Tipo | Nota |
|---|---|---|---:|---|---|
| 242 | `INSERT product_units` desde `products.unit` (`ON CONFLICT DO NOTHING`) | sí | 0 | Una vez (backfill de mayo, con forma de seed) | Si un día se borra la fila de un producto, la vuelve a crear con el costo y stock de `products` |
| 272 | `products.category = 'Verdura'` donde es NULL | sí | 0 | Una vez | Inofensiva |
| 430 | `purchases.total = Σ subtotal + total_empty_cost` (si tiene vacíos) | sí | **1.016 reescritas, 0 cambian** | Una vez | Reescribe todas las compras con vacíos en cada deploy. Si alguna vez un total se corrige a mano, el deploy lo pisa |
| 453 | `products.unit` minúscula → MAYÚSCULA | sí | 0 | Una vez | |
| 458 | `purchase_items.unit` minúscula → MAYÚSCULA | sí | 0 | Una vez | |
| 463 | `purchase_items.purchase_unit` minúscula → MAYÚSCULA | sí | 0 | Una vez | |
| 468 | `order_items.unit` minúscula → MAYÚSCULA | sí | 0 | Una vez | |
| 515, 546, 557, 568, 579 | `INSERT client_groups` (8 grupos de precio) `ON CONFLICT DO NOTHING` | sí | 0 (existen los 8) | Seed idempotente | Si se borra un grupo, el deploy lo vuelve a crear |
| 520, 527, 533, 539, 550, 561, 572, 583 | `INSERT client_group_members` por nombre de cliente (`ON CONFLICT DO NOTHING`) | sí | 0 (los 29 candidatos ya están) | Seed, pero **pisa decisiones manuales** | Si se saca a un cliente de un grupo desde la pantalla, el próximo deploy lo vuelve a meter. "BLACK POT" toma **todo colegio activo que sea sede**: una sede nueva entra sola en el grupo en el próximo deploy |
| 597 | `product_units.is_active = true` si está inactiva con stock > 0 | sí | 0 | Una vez (bug de mayo) | **Deshace desactivaciones manuales** de unidades con stock |
| 605 | `product_units.base_unit = NULL` en CAJON/BOLSA/BANDEJA | sí | 0 | Una vez | |
| 613 | MAPLE de Huevos: `weight_per_unit = 12` si está vacío | sí | 0 | Una vez | |
| 626 | `weight_per_unit` de la última compra donde falta | sí | 0 | Una vez | |
| 660 | Seed de la lista de precios (precios de mayo) si no hay ítems activos | sí | 0 (hay ítems) | Seed condicionado | Si alguna vez se borran todos los ítems, vuelven los de mayo |
| 817 | `invoices.invoice_number` `X-0001-` → `X-0004-` | sí | 0 | Una vez (cambio de PV, mayo) | **Riesgo:** el PV 1 se sigue usando fuera del sistema (5 comprobantes en diciembre); si alguno se registra en `invoices`, el deploy le cambia el número |
| 824 | `invoices.point_of_sale` 1 → 4 | sí | 0 | Una vez | Mismo riesgo |
| 829 | `orders.invoice_number` `X-0001-` → `X-0004-` | sí | 0 | Una vez | Mismo riesgo, sobre el número que se muestra en el pedido |
| 838 | CAJON/BOLSA/BANDEJA con `base_unit` y stock ≤ 0 → `base_unit = NULL, is_active = false` | sí | 0 | Una vez | Nunca encuentra nada: la 605 ya dejó `base_unit` en NULL |
| **846** | Bolsa FV: `subtotal = precio × cantidad` donde quedó en 0 | **no (falla)** | 0 | Una vez | **Falla por tipo** (`::text` en columna `numeric`). Es la que corta todo |
| **857** | `orders.total = Σ subtotal` de pedidos con bolsa FV con precio > 0 (**incluye borradores**) | no | **59 alcanzados, 0 cambian** | Una vez | Sección 3.1 |
| 898 | Categorías de Bancos por defecto si la tabla está vacía | no | 0 | Seed condicionado | |
| **910** | `INSERT bank_categories 'Comisiones'` si no existe | no | **1** | Una vez | Sección 3.2: **crearía un duplicado** |
| 923 | `afecta_egresos = false` en 5 categorías, solo si la columna no existe | no | 0 (existe) | Idempotente (guardado) | |
| 1011 | Bolsa FV sin precio en pedido aprobado: precio de otra línea del mismo pedido | no | 0 | Una vez | Cambiaría el precio de la línea → **sí movería la CC**. Hoy 0 |
| 1037 | Ídem, con el último precio del producto y unidad en cualquier pedido | no | 0 | Una vez | Ídem |
| **1045** | `orders.total = Σ subtotal` de pedidos aprobados con bolsa FV | no | **58 alcanzados, 0 cambian** | Una vez | Sección 3.1 |
| 1061 | `invoices.condicion_iva_receptor_id = 1` (A) donde es NULL | no | 0 | Una vez | También está en `runNcMigrations` (1102), que sí corre |
| 1067 | Ídem `= 5` (B/C) | no | 0 | Una vez | Ídem (1108) |

Además, en el mismo tramo hay `ALTER`/`CREATE … IF NOT EXISTS` y `DROP COLUMN IF EXISTS` (655-656, en
`price_list_items`): son de esquema e idempotentes.

---

## 3. Detalle de los casos que pediste

### 3.1 Recálculo de `orders.total` (857 y 1045)

| | Pedidos alcanzados | Cambiarían | Suma de diferencias | Clientes con saldo abierto afectados | Borradores |
|---|---:|---:|---:|---:|---:|
| Línea 857 (bolsa FV con precio > 0, cualquier estado) | 59 | **0** | $0 | 0 | 0 de 1 alcanzado |
| Línea 1045 (aprobados con bolsa FV) | 58 | **0** | $0 | 0 | — |

- Saldo de clientes calculado igual que la deuda del Dashboard (saldo inicial + facturación con IVA + notas − pagos y
  retenciones, por cliente padre).
- Hoy las dos serían inofensivas, porque además `runNcMigrations` (línea 1504) ya iguala `orders.total` a la suma de
  líneas de **todos** los pedidos en cada arranque (hoy: 0 pedidos desfasados).
- **Si se reactivaran**, el riesgo no es hoy sino a futuro: se recalcularía el total de cualquier pedido con bolsa FV,
  borradores incluidos, en cada deploy.
- **La CC no usa `orders.total`**: suma `cantidad × precio` de las líneas. Por eso estos recálculos no mueven saldos;
  sí moverían el listado de pedidos, el Dashboard y los cruces de MP. Lo que sí movería la CC son las 1011/1037, porque
  cambian el **precio** de la línea (hoy 0 filas).

### 3.2 Línea 910: la categoría "Comisiones"
Se creó el 03/06 y después se renombró a mano a **"Comisiones MP"** (id 17). Como la instrucción busca el nombre exacto
"Comisiones", si la 846 dejara de fallar **crearía una categoría nueva "Comisiones" duplicada** en Bancos. Es el único
efecto real que tendría hoy reactivar todo el tramo.

### 3.3 Por qué falla la 846 y desde cuándo
- `EXPLAIN` lo confirma: `column "subtotal" is of type numeric but expression is of type text`. Postgres no
  convierte texto a número en una asignación. La columna hoy es `numeric(12,2)` (`order_items.subtotal`).
- **Al menos hasta el 25/06 funcionaba:** las categorías de Bancos por defecto (línea 898) se crearon el 26/05, "Comisiones" (910) el 03/06
  y la columna `afecta_egresos` (921) el 25/06. Todas están después de la 846, así que en esas fechas la 846 no fallaba.
- **Hoy falla** en los 8 arranques que guarda Render (13/12 al 17/12); uno, el del 16/12, falló antes por otro motivo
  (el incidente de la transacción de solo lectura).
- La explicación más probable es que en la base vieja `subtotal` era `text` y en la copia a Oregón (29/10) quedó
  `numeric`. No se puede confirmar: el proyecto viejo ya no está y las herramientas de esa migración tampoco.
- El commit `bcb05e8` (28/05) ya separó `runNcMigrations()` porque "runMigrations() can throw early (e.g. on bolsa FV
  UPDATE queries)": el problema de abortar todo por una instrucción es viejo.

---

## 4. Lo que corre en cada arranque y escribe aunque no cambie nada
- **430:** reescribe 1.016 compras con su mismo total (toma bloqueos de fila en `purchases` en cada deploy).
- **Paso 2 de `runNcMigrations` (1346):** reescribe 2 movimientos de stock con su mismo costo.
- El resto de lo que corre en cada arranque da 0 filas.

---

## 5. `runNcMigrations()` — instrucciones que modifican datos (corre siempre, aparte)

No estaba en el pedido, pero corre en cada arranque y entra en lo que vas a sacar después.

| Línea | Qué hace | Estado hoy | Filas hoy | Tipo |
|---|---|---|---:|---|
| 1102 / 1108 | `condicion_iva_receptor_id` 1 / 5 donde es NULL | corre | 0 / 0 | Una vez |
| 1183 | Seed de `cuentas_financieras` si está vacía | corre | 0 | Seed condicionado |
| 1203 | Seed de `socios` si está vacía | corre | 0 | Seed condicionado |
| 1321 | Seed de `galicia_rules` si está vacía | corre | 0 | Seed condicionado |
| 1333 | **Paso 1** costo CAJON: `purchase_items.cost_per_unit` por kg | **falla en silencio** (tipo) | (1 si se arreglara) | Una vez |
| 1346 | **Paso 2** `stock_movements.unit_cost` desde la compra | corre | 2 reescritas, 0 cambian | Una vez |
| 1361 | **Paso 3** recalcula `product_units.avg_cost` con **toda** la historia de compras | **falla en silencio** (tipo) | (**181 de 190 cambiarían**, un 43,5% en promedio; $461.834 de diferencia en stock valorizado) | Una vez, **peligrosa** |
| 1384 | **Paso 4** `products.average_cost` desde `product_units` | **falla en silencio** (tipo) | (depende del 3) | Una vez, peligrosa |
| 1406 | **Paso 5** costo de movimientos de rinde | **falla en silencio** (tipo) | (13 si se arreglara) | Una vez |
| 1432 | **Paso 6** costo de movimientos de rinde (por ratio) | **falla en silencio** (tipo) | (23 si se arreglara) | Una vez |
| 1455 | **Paso 7** costo de rinde por envase ÷ peso | corre | 0 | Una vez (dice ser idempotente) |
| 1503 | `orders.total = Σ subtotal` de **todos** los pedidos donde difiere | corre | 0 | Reparación + "invariante" (ver nota) |
| 1680 | Usuario "Bot pedidos" si no existe | corre | 0 (existe) | Seed idempotente |
| 1728 | `cost_rates` `ON CONFLICT DO NOTHING` | corre | 0 | Seed idempotente |
| 1745 | `invoice_orders` para facturas que no lo tienen | corre | 0 | Una vez (el sistema ya lo crea al facturar, `storage.ts:6748`) |
| 1747 | `app_settings` interruptores en OFF `ON CONFLICT DO NOTHING` | corre | 0 | Seed idempotente |
| 1754-1764 | Defaults de facturación por cliente | no corre (bandera `a13_defaults_aplicados` puesta) | 0 | Una vez, con bandera |
| 1778 | Vendedor `'JUAN'` → `'Juan'` | corre | 0 | Una vez |
| 1780 | `customers.comision_alta` donde falta | corre | 0 | Una vez (el sistema ya lo hace al aprobar: `comisiones.ts:fijarComisionPedido`) |
| 1784 | `orders.comision_pct` donde falta | corre | 0 | Una vez (ídem) |
| 1793 | Transición de comisiones de Juan | no corre (bandera puesta) | 0 | Una vez, con bandera |

**Nota sobre 1503:** el comentario dice que es una reparación y también una "invariante" (`orders.total` = suma de
líneas). Hoy da 0 pedidos desfasados. Si se saca del arranque, hay que confirmar que ningún flujo vuelva a dejar el
total desfasado (el caso original era la propagación de precios a borradores de pares). Propuesta: sacarla del arranque
y, si hace falta, dejar un control de solo lectura que avise.

---

## 6. Riesgos latentes de lo que sí corre en cada arranque

| Línea | Qué pasaría a futuro sin que nadie lo note |
|---|---|
| 597 | Un usuario desactiva una unidad de stock que todavía tiene stock → el próximo deploy la reactiva |
| 520-583 | Se saca a un cliente de un grupo de precio compartido → el próximo deploy lo vuelve a meter; una sede nueva con "COLEGIO" en el nombre entra sola en BLACK POT |
| 817 / 824 / 829 | Se registra un comprobante del PV 1 (hoy se emiten fuera del sistema) → el deploy le cambia el número a PV 4 |
| 660 | Se vacía la lista de precios → vuelven los precios de mayo |
| 242 | Se borra la fila de stock de un producto → vuelve con el costo y stock de `products` |
| 430 | Se corrige a mano el total de una compra con vacíos → el deploy lo recalcula |
| 1503 | Un pedido con total distinto de la suma de líneas a propósito (no hay ninguno hoy) → el deploy lo iguala |

---

## 7. Para el próximo paso (no hecho; lo pediste para después)

Lo que queda **en el arranque** (idempotente, de esquema o seed que no pisa nada):
- Todos los `CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER … ADD COLUMN IF NOT EXISTS`, `DROP COLUMN IF EXISTS`,
  `ALTER … SET DEFAULT / DROP NOT NULL`, `CREATE TYPE` / `ADD VALUE` en bloques `DO $$ … EXCEPTION`.
- Seeds que solo crean lo que falta y no pisan decisiones del usuario: 898 (categorías si la tabla está vacía), 923
  (guardado por la columna), 1183, 1203, 1321, 1680, 1728, 1747.

Lo que **sale del arranque** (arreglos o backfills de una sola vez; quedan en el historial de git): 242, 272, 430,
453-475, 520-583 (y probablemente 515-579), 597-637, 660, 817-857, 910, 1011-1067, 1102-1108, 1333-1490, 1503,
1745, 1754-1764, 1778-1795.

Para decidir con Joaquín:
- **Grupos de precio (515-583):** hoy son "configuración por código". Al sacarlos, los grupos y miembros quedan como
  están en la base y se administran solo desde la pantalla. Una sede nueva de colegio **ya no entraría sola** en BLACK POT.
- **1503 (`orders.total`):** ver la nota de la sección 5.

Verificación propuesta (la que pediste): snapshot antes y después del deploy de `Σ orders.total` y cantidad por estado,
saldo de CC de cada cliente padre (`getCCSummary`), saldo de cada proveedor, `Σ avg_cost × stock` y conteos de
`product_units`, `client_group_members` y `bank_categories`; más los logs de arranque sin "Startup error" ni "migration
failed".

---

## 8. Fase 1 aplicada (17/12/2026)

- Se sacaron del arranque todos los arreglos de una sola vez del §7, en las dos funciones: la 910; los 5 pasos de costos
  de `runNcMigrations`; 1503; 1745; los bloques con bandera de A-13 y de Juan; los UPDATE de comisiones. También el
  duplicado de notas de crédito en `runMigrations`, que ya corre primero en `runNcMigrations`.
- Lo que queda: esquema idempotente y seeds que solo crean si falta (categorías de Bancos si la tabla está vacía,
  `afecta_egresos` solo al crear la columna, cuentas financieras, socios, reglas Galicia, usuario Bot, `cost_rates` y
  `app_settings` con `ON CONFLICT DO NOTHING`). También queda la FK de `order_intake_logs`, que se recrea en cada arranque
  (es esquema; no cambia datos).
- Cada instrucción corre con `m(desc, sql)` o `step(desc, fn)`: si falla loguea `migration failed: <desc> — <error>`
  y sigue. Al final: `Migrations complete (N con error)`.
- Grupos de precio: sin semillas por nombre. Al crear una sede, `storage.createCustomer` la agrega a los grupos del padre
  y a los grupos que tienen a **todas** las sedes activas del padre. Con los datos de hoy: sede nueva de BLACK POT →
  BLACK POT; de LUSQTOFF → LUSQTOFF; de BARTOLOME MITRE → BARTOLOME MITRE; las demás, a ninguno. Igual comparten precio
  con su familia por `_getGroupPeerIds`.
- Dato corregido con OK de Joaquín: se sacaron de BLACK POT las 4 sedes de FOOD FOR STUDY. Había 15 miembros y quedaron 11.
