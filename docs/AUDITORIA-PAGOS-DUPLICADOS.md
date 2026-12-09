# Auditoría: pagos duplicados en cuentas corrientes (clientes y proveedores)

Fecha: 2026-12-09. Disparador: un cobro de cliente y un pago a proveedor aparecieron dos veces en la CC.
Solo lectura: no se modificó ningún dato. La lista concreta de casos (con nombres e importes) se entregó aparte,
fuera del repo.

## 1. Cómo entra un pago hoy (tres puertas que no se conocen entre sí)

| Puerta | Clientes | Proveedores |
|---|---|---|
| A. A mano desde la CC | `POST /api/payments` → fila en `payments` sin ninguna referencia al movimiento de banco | `POST /api/ap/payments` → `supplier_payments` con `movement_ref = NULL` |
| B. Desde Bancos (MP o Galicia) | `POST /api/bank-payment-links` → `applyBankMovementToOrders`: crea `payments` (nota "Pago MP — movimiento N") + `bank_payment_links` | `POST /api/bank/supplier-payment` → `applyBankMovementToSupplier`: crea `supplier_payments` con `movement_ref = id del movimiento` |
| C. Automática al cargar una compra | — | Compra con pago efectivo/transferencia → `supplier_payments` "Pago automático compra OC-…" (sin `movement_ref`) |

Lo que decide si un movimiento de banco "sigue pendiente" en la pantalla Bancos:
- Cobro MP de cliente: pendiente mientras no tenga fila en `bank_payment_links`. **No existe forma de marcarlo
  "ya registrado"**: la única manera de sacarlo de pendientes es aplicarlo, es decir, crear otro pago.
- Cobro Galicia de cliente: igual, pero sí tiene el botón "Pago ya registrado (no toca CC)" (`asignacion_cc`).
- Pago a proveedor (MP o Galicia): pendiente mientras no haya `supplier_payments.movement_ref` con ese id ni marca
  en `bank_prov_registrado` / `asignacion_cc`. Tiene botón "Pago ya registrado" y además rechaza aplicar dos veces el
  mismo movimiento (anti-duplicado por `movement_ref`). Para clientes ese anti-duplicado **no existe**.

Ninguna de las tres puertas avisa que ya hay un pago del mismo tercero por el mismo importe en fechas cercanas.

## 2. Causa raíz

El mismo dinero se puede registrar por la puerta A (o C) y después por la puerta B, porque:
1. El pago cargado a mano no queda vinculado al movimiento de banco, así que Bancos lo sigue mostrando como pendiente.
2. Quien asigna desde Bancos no ve que ese cobro/pago ya está en la CC.
3. En cobros MP de clientes ni siquiera puede marcarlo como registrado: tiene que aplicarlo o dejarlo pendiente para siempre.

Es un problema de flujo, no de un bug puntual: la secuencia "el socio lo carga a mano en la CC, la administrativa
lo asigna desde Bancos" produce el duplicado en forma sistemática.

## 3. Medición (base de producción, 09/12/2026)

Duplicados actuales (mismo tercero, mismo importe, uno a mano y otro desde banco, pocos días de diferencia):
- Clientes: 1 caso seguro (junio), 1 dudoso (noviembre). El caso de noviembre que motivó la consulta ya había sido
  borrado por Joaquín: se nota porque un remito quedó imputado primero por un cobro posterior y después por uno
  anterior (el cobro del medio desapareció).
- Proveedores: 1 seguro (el reportado: pago a mano y, 8 minutos después, el mismo movimiento aplicado desde Bancos),
  3 casi seguros (dos son compras con "pago automático" por transferencia y la misma transferencia aplicada desde
  Bancos el mismo día), 2 probables (extracción de efectivo en MP aplicada al proveedor + pago en efectivo a mano).

Exposición latente (todavía no duplicado, pero esperando que alguien lo aplique):
- Cobros MP de clientes sin asignar desde mayo: 358 movimientos (~$89 M). De esos, **90 coinciden exactamente** con un
  cobro ya cargado a mano (mismo importe, ±5 días, en general mismo nombre). Son cobros reales registrados por la
  puerta A que Bancos sigue mostrando como pendientes.
- Salidas MP sin asignar a proveedor: 1.884; **740 coinciden** con un pago a proveedor cargado a mano.
- Galicia: 46 cobros marcados "pendiente" de asignar (no se cruzaron por formato de fecha; misma lógica).
- 13 pagos a proveedor apuntan a movimientos MP "Extracción de efectivo" ($3,2 M): retirar efectivo de MP no es pagar a
  un proveedor; si además ese efectivo se registra como pago en caja, cuenta doble.

Hallazgo lateral (no relacionado): dos remitos de un cliente de junio tienen imputado más que su total.

## 4. Plan propuesto (Fase 1, esperando OK)

**A. Vincular en vez de volver a cargar (núcleo).**
- `payments.movement_ref` (igual que proveedores). Bancos lo setea al aplicar; se rechaza aplicar dos veces el mismo
  movimiento a un cliente (hoy no se rechaza).
- En el diálogo de asignar de Bancos (cliente y proveedor), el `dryRun` devuelve las **coincidencias**: pagos sin
  `movement_ref` del mismo tercero, mismo importe, ±7 días (incluye los "pago automático compra"). Se muestran arriba,
  en rojo, con un botón **"Es este pago: vincular (no toca la CC)"** que setea `movement_ref` en el pago existente (y
  `asignacion_cc` si es Galicia). El movimiento deja de figurar pendiente y queda la trazabilidad.
- Botón "Pago ya registrado" también para cobros MP de clientes (hoy solo Galicia), para el caso en que el pago
  existente no sea identificable (tabla `bank_cobro_registrado`, espejo de `bank_prov_registrado`).

**B. Aviso al cargar a mano** (CC de clientes y de proveedores): si ya hay un pago del mismo tercero por el mismo
importe en ±7 días, el servidor contesta con la coincidencia y la pantalla pide confirmación ("¿Cargar igual?").
Con confirmación se carga (`force`). Esto frena la doble carga del mismo lado (socio/administrativa).

**C. Limpieza de datos (con confirmación caso por caso de Joaquín).**
- Borrar los duplicados confirmados (se conserva el que tiene vínculo con el banco).
- Vincular en bloque los 90 cobros y 740 pagos pendientes que coinciden con un pago a mano (mismo importe, ±5 días y
  nombre coincidente): setear `movement_ref` en el pago existente. Los ambiguos quedan pendientes para resolver desde
  Bancos con el botón nuevo. Con esto la lista de pendientes de Bancos pasa a reflejar solo lo que falta registrar.

**D. Extracciones de efectivo de MP.** Decisión de negocio: o no se aplican a proveedores (van a caja y el pago sale de
caja) o se aplican pero no se carga el pago en efectivo a mano. Propuesta: en Bancos, al aplicar una "Extracción de
efectivo" a un proveedor, avisar explícitamente.

Lo que no cambia: cálculo de CC, imputaciones FIFO, cheques, retenciones.
