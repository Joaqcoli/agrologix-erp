# AgroLogix — ESTADO

> Archivo vivo. Claude Code lo actualiza al cerrar cada tarea (y lo commitea con el cambio).
> Para retomar en un chat nuevo: pegá este archivo como primer mensaje.
> Última actualización: 2026-12-18 (costo manual en pedidos "sin modificar stock").

## Último trabajo (sep–oct 2026)
  17-dic **Validación de fechas en cobros y pagos a proveedores** (`errorFechaPago` en `server/routes.ts`).
  `POST /api/payments`, `PATCH /api/payments/:id` y `POST /api/ap/payments` rechazan con 400 cualquier fecha que no sea
  AAAA-MM-DD, un día que no existe o un año fuera de 2020 a (año actual + 1). Los pagos a proveedores no tienen edición.
  Diagnóstico previo (solo lectura): 0 cobros y 0 pagos a proveedores con formato malo; 2 cobros con año imposible.
  **Datos corregidos (decisión de Joaquín, con dry-run en una transacción deshecha y después `PATCH /api/payments/:id`
  con el usuario de verificación; mismos monto, método, notas e imputaciones):**
  pago 623 de 2028-04-30 a 2026-04-30: no figuraba en la CC mensual porque la fecha era de 2028, pero sí descontaba en
  los remitos pendientes y en la deuda del Dashboard (no filtran por fecha). Ahora el saldo de diciembre de ese cliente
  bajó exactamente $298.420 y coincide con sus pendientes ($3.801.490, el remito histórico de marzo sigue pagado); la
  deuda de clientes del Dashboard no cambió. Pago 1270 de 0172-09-26 a 2026-08-04 (día de la transferencia que pagó el
  resto de ese remito): saldo $0 de agosto a diciembre, antes y después. Snapshot general antes/después: idéntico.
  También: borrados de Storage y de `impuestos_archivos` los 2 certificados de prueba del Bloque C (filas 1 y 2).
  Commit 06f6f6a. **Verificado en producción** (usuario de verificación, desactivado; cliente PRUEBA): "17/12/2026",
  "2026-02-31", "2019-12-31", "2028-01-01", con hora y vacía → 400 en el alta de cobro; "2028-04-30" → 400 en pago a
  proveedor (no se creó nada); "2026-12-17" → 200; editarlo a "0172-09-26" → 400 y a "2026-12-16" → 200; borrado. Pagos y
  pagos a proveedores 849 / 1141 antes y después; snapshot idéntico.
  22-dic **Notas de débito/crédito: mes en que suman en la CC** (`cc_notas.fecha_imputacion`, NULL = su fecha). La nota conserva
  su fecha legal pero la facturación de la CC la cuenta en el mes de imputación (`notasNetoPorCliente`); el detalle de la CC aclara
  "suma en octubre". Dato: la ND del 26/11 por el IVA no facturado de los pedidos de octubre quedó imputada al 31/10 (pedido de
  Joaquín). Efecto (probado antes en transacción deshecha): facturación de octubre $156.930.720 → $160.006.672, noviembre baja lo
  mismo; saldo a fin de noviembre y saldo de hoy idénticos cliente por cliente; solo cambia el saldo a fin de octubre de ese cliente.
  La ND de noviembre ya estaba en su mes. Las notas nuevas se cargan como siempre (sin campo de imputación en pantalla).
  21-dic **Datos: 5 pedidos del 21/12 aprobados sin confirmar por el galpón volvieron a borrador** (pedido de Joaquín), para que el
  encargado los corrija y confirme. Se devolvió el stock de cada movimiento "out" a la fila que habría elegido la aprobación (con stock →
  unidad del pedido → más stock), se borraron sus 58 movimientos (incluidos los rinde) y los 5 remitos internos; quedan precios, líneas y
  `remito_num`. Prueba en transacción deshecha antes. Snapshot: solo bajó la CC de esos 5 clientes, exactamente el total de cada pedido;
  líneas de pedido, CC proveedores, compras, facturas y comisiones idénticas. Los 7 confirmados por el galpón siguen aprobados.
  **Joaquín:** volver a aprobarlos cuando el galpón los confirme (recién ahí vuelven a la CC y descuentan stock).
  18-dic **Costo manual "sin modificar stock" en pedidos** (mercadería comprada aparte para ese pedido, en efectivo, sin cargar en Compras).
  Al guardar un costo tipeado en un pedido en borrador pregunta "¿Dejar el costo manual de $X sin modificar stock?" (una vez por línea):
  - **Sí** → `order_items.costo_sin_stock` = true: ese costo queda en la línea, no descuenta stock, no genera movimientos ni rinde y al aprobar
    no pregunta. Se ve "Manual · sin stock". Cambiar cantidad o borrar la línea/pedido ya aprobado tampoco toca stock.
  - **No** → como siempre: queda el costo manual, descuenta stock y, si no alcanza, al aprobar pregunta costo $0 / rinde / prorrateo.
  Borrar el costo quita la marca. En pedidos ya aprobados no pregunta (el stock ya se descontó). Las líneas viejas no cambian.
  Probado con el código real en una transacción deshecha (crear, aprobar, editar, borrar) y en pantalla (PC y celular).
  **Verifica Joaquín:** cargar un costo a mano en un pedido, poner "Sí", aprobar y ver que el stock de ese producto no cambió.
  18-dic **Impuestos: lo que falta que facture cada proveedor, desde su propia fecha de inicio.**
  - `suppliers.facturar_desde` (texto AAAA-MM-DD, default 2026-04-01). Compras y facturas anteriores no cuentan para ese proveedor.
    Se cambia en la fila del proveedor ("Desde dd/mm/aaaa"); mínimo 01/04/2026 (antes faltan compras cargadas).
  - Tipo 63 (liquidación A, comisiones del banco): su IVA suma como crédito fiscal en el Resumen.
  - IVA del pendiente: solo con las facturas A del proveedor (últimos 6 meses); si no tiene, 10,5%. Las C cuentan como facturado, sin IVA.
  - Se sacó "Cargar saldos iniciales" (pantalla, ruta y función). Quedan los ajustes a mano ("+ Ajuste").
  Commit 9020f3c. **Datos aplicados en producción** (API, usuario de verificación ya desactivado; dry-run igual a la simulación previa):
  inicio 01/05 para JCB y Nonna (a Nonna la pasó Joaquín después: facturó en abril sin compras cargadas) y 01/09 para Rotelli y Kiara, el resto 01/04; `hace_factura` = true en los 12 con CUIT y false en Hernan EFG;
  importadas del CSV anual de ARCA **solo** las facturas de esos 12 proveedores desde su inicio: 93 nuevas + 6 que ya estaban, 0 sin
  categoría, reimportar no duplica. El pendiente de cada uno = "Meses anteriores" + "Falta este mes" = cruce aparte CSV contra Compras.
  Snapshot: CC de clientes y proveedores, compras y pedidos idénticos (solo cambió una factura emitida por la oficina en ese rato).
  El Excel de reclamo por proveedor queda en `diseno-caja/` (no se commitea).
  Los meses adeudados se muestran abreviados en un renglón ("Ago, Sep, Oct, Nov"), en Facturas recibidas y en el Resumen.
  **Pendiente / a saber:** (1) El Resumen de abril a noviembre tiene como recibidas SOLO las de esos proveedores: el IVA compras y el "a pagar"
  de esos meses están incompletos hasta importar el archivo completo de ARCA. (2) Si se corre la fecha de inicio más atrás, hay que importar
  las facturas de esos meses. (3) En la
  importación de ARCA un CUIT de proveedor cargado CON guiones no se reconoce (`'\D'` sin escapar en `cargarContexto`); hoy no hay ninguno.
  **Verifica Joaquín:** la columna "Desde" y el pendiente de cada proveedor en Impuestos → Facturas recibidas; abrir el Excel.
  18-dic **Impuestos: revisión completa antes de enseñárselo a administración.** Verificado en producción con rol `administrativo`:
  todas las consultas y PDFs (dic, nov y mes vacío), factura ficticia y retención en PRUEBA de punta a punta (leer → confirmar → PDF →
  repetida rechazada), borradas después (base y Storage), snapshot idéntico. Pantallas probadas en Chrome automático con datos capturados
  (1366 y 390 px). Primera carga real de una factura por PDF: lee en ~6 s. Arreglado (solo pantalla):
  - "Corregir datos leídos": la coma se perdía al tipear ("1210,5" → 12105). Ahora `CampoMonto` guarda el texto.
  - Saldos iniciales y ajustes: "1500.50" con punto quedaba 150050. Todo el módulo usa `montoNum` de `comun.ts`.
  - Celular: "Facturas recibidas" se desbordaba de ancho. Texto "retenciónes".
  **Falta (a decidir):** no hay forma de borrar ni recategorizar una factura ya confirmada, ni de corregir la regla aprendida de un CUIT.
  Una retención mal cargada se borra desde la CC del cliente. Las pestañas abiertas desde antes de un deploy siguen con la versión vieja
  hasta recargar (fue lo que frenó a Joaquín: "Próximamente" del Bloque A).
  17-dic **Módulo Impuestos — Bloque C** (pestaña "Retenciones").
  Pantalla como la maqueta v4: total del mes y una columna por impuesto con "de qué descuenta" (IVA baja el IVA del mes;
  Ganancias a cuenta de Ganancias; IIBB y SIRTAC a cuenta de Ingresos Brutos; "sin especificar" aparte), zona para
  arrastrar certificados, lista del mes con columna PDF ("Subir PDF" en los que no tienen) y "Descargar todas en un PDF"
  (portada con Cliente / Impuesto / Certificado / Monto + los certificados, mismo job `unir` del Bloque B).
  Fuente única: pagos `RETENCION` (las cargadas desde la CC aparecen solas). Carga por PDF (`server/impuestos-retenciones.ts`):
  Claude lee CUIT del agente, impuesto, número, fecha y monto (tokens en `ai_usage`, source `certificado_retencion`);
  el cliente se reconoce por CUIT (si el CUIT es compartido o no hay, se elige en la lista). Al confirmar, la pantalla
  crea la retención con `POST /api/payments` (`method: "RETENCION"`, `notes: "<IMPUESTO> — Cert. <número>"`,
  `orderIds: []`), lo mismo que "+ Retención", y deja el archivo en `impuestos_archivos.payment_id`. Anti-duplicado:
  mismo archivo (sha256) o mismo cliente + mismo número de certificado → no se carga; misma retención en la CC (cliente,
  impuesto y monto, ±7 días) → "Es esta: vincular PDF" en vez de crear otra. Al borrar la retención desde la CC, el FK
  deja el archivo con `payment_id` NULL. La Posición de IVA ya usaba solo las de IVA (Bloque A). No se tocó la CC ni
  `POST /api/payments`.
  Commits be764b6 y 8104abd (la fecha leída se normaliza a YYYY-MM-DD: Claude la devolvió como DD/MM/YYYY; también en
  la lectura de facturas). **Verificado en producción (17-dic, usuario de verificación, después desactivado; cliente PRUEBA):**
  (1) saldo de PRUEBA 0. (2) Certificado de prueba IIBB de $1.250 cargado por PDF por el mismo camino que la pantalla
  (leer → chequear → `POST /api/payments` RETENCION → vincular): el saldo bajó exactamente $1.250, la CC muestra
  "IIBB — Cert. 9999-00000001", aparece en Retenciones con "PDF" y en el Resumen dentro de IIBB (las de IVA no cambiaron).
  (3) Mismo archivo otra vez → "ya está cargado"; otro archivo con el mismo número → bloqueado; mismo impuesto y monto con
  otro número a 3 días → ofrece "Es esta"; un segundo PDF a la misma retención → rechazado. PDF del mes: 2 páginas
  (portada + el certificado), 0,007 MB, ~1 s. (4) Borrada con `DELETE /api/payments/:id` (lo que usa la CC): saldo igual
  al centavo, pagos de PRUEBA idénticos, los 2 archivos quedaron con `payment_id` NULL. Snapshot general antes/después:
  idéntico. Lectura: ~5 s y ~2.900 tokens de entrada por certificado.
  En la primera corrida, antes del arreglo, el script de verificación (no la pantalla, que exige la fecha) creó una
  retención de PRUEBA con fecha "17/12/2026" porque `POST /api/payments` no valida el formato de la fecha (eso ya era así);
  se borró en el mismo script y el snapshot dio idéntico. Quedan 2 archivos de prueba sin vincular en Storage
  (`impuestos_archivos` 1 y 2).
  17-dic **Módulo Impuestos — Bloque B** (pestaña "Facturas recibidas", "Facturas que te deben" y línea verde del Resumen).
  **Storage** (commit 4cc9f42 + este): `server/impuestos-storage.ts` usa `SUPABASE_PROJECT_URL` y `SUPABASE_SERVICE_ROLE_KEY`
  (Secret File; `SUPABASE_URL` no se toca). Al arrancar mira que el bucket `impuestos` exista y sea privado y lo loguea
  (`Storage impuestos: ...`); nunca lo crea ni lo cambia. Si no está OK no sube ni baja archivos y vuelve a mirar (solo
  lectura, como mucho una vez por minuto). **Falta facturar** (`server/impuestos-facturar.ts`, en vivo, como la CC de
  proveedores): desde el corte 01/12/2026, primero las imputaciones elegidas a mano (`factura_compra_links`, tabla nueva), y
  lo facturado sin imputar del proveedor (NC restan) va a lo más viejo primero: saldo inicial al 30/11 y ajustes
  (`proveedor_saldo_ajuste`, nota obligatoria), después las compras (`purchases.total`, con vacíos). Lo que sobra es
  "facturado de más". Foto al cierre del mes elegido. "Falta este mes" = lo pendiente de las compras del mes; "Meses
  anteriores" = lo pendiente de antes + saldo inicial y ajustes, con los meses abajo. IVA que suma = pendiente × mix del
  proveedor (IVA ÷ total de sus comprobantes A de los últimos 6 meses), o 10,5/110,5 si no tiene (la tasa en el tooltip).
  **Pantalla**: 4 tarjetas, zona para arrastrar PDFs, "Sacar foto" (jscanify + OpenCV en `client/public/vendor/jscanify`, se
  cargan solo al abrir la cámara; 4 esquinas movibles, perspectiva, gris con umbral adaptativo suave, A4 ~150 dpi, PDF con
  pdf-lib; "Usar la foto tal cual"), tabla de proveedores que facturan (switch "Hace factura", barra de facturado, "+ Cargar",
  "Saldo y ajustes"; al tocar el nombre: sus facturas con "Quitar imputación" / "Re-imputar" y sus compras sin facturar),
  "No hacen factura", "Cargar saldos iniciales" (todos juntos, al 30/11; hoy en 0), Combustible y Otras (con "Subir PDF" por
  fila). **Cargar facturas** (`server/impuestos-facturas.ts`): sha256 anti-duplicado → Storage `AAAA/MM/<sha>.<ext>` →
  Claude lee emisor, tipo, número e importes (una llamada; tokens en `ai_usage` source `factura_recibida`) → "Confirmar N
  facturas" (emisor por regla o CUIT; si no, se elige y queda como regla; datos corregibles; "¿A qué compras corresponde?":
  lo más viejo primero o elegir órdenes de compra). Si ya está en ARCA (misma clave) se agrega el archivo y quedan los importes
  de ARCA (aviso si difieren); si no, se crea con origen PDF y `en_arca` falso hasta la próxima importación. **PDF del mes**
  (facturas, combustible, otras): job `unir` del hilo de PDFs, portada con jsPDF (totales e índice, marca lo que no tiene
  PDF) y los archivos por fecha con pdf-lib, de a uno. No toca compras, CC, pagos, stock, caja ni bancos.
  Commit c8e253e. **Verificado en producción (17-dic, usuario de verificación, después desactivado; todo en dry-run):**
  arranque con `Storage impuestos: bucket "impuestos" OK (privado...)` y 0 errores en las tres etapas de migraciones. Diciembre
  con saldo inicial 0: en los 4 proveedores que facturan, comprado y facturado del mes coinciden con un control por SQL, y la
  tasa del mix da 9,50 % en los cuatro (comprobantes al 10,5 %). Lo facturado en diciembre supera a lo comprado en diciembre en
  los cuatro: son facturas de compras de noviembre. Con saldo 0 aparece como "facturado de más" y "falta facturar" da 0; se
  corrige solo al cargar los saldos al 30/11 (la pantalla lo avisa). "Elegir órdenes" contra "lo más viejo primero" en la
  misma factura: con saldo 0 el dry-run devuelve los links pero no cambia nada (todo está cubierto); simulado en memoria con un
  saldo hipotético igual a lo comprado en noviembre, lo más viejo primero deja pendientes las 12 compras de diciembre y el saldo
  baja, y eligiendo las de diciembre quedan en 0 y el saldo queda más alto; el total pendiente es el mismo en los dos casos.
  Snapshot antes y después (CC de proveedores y clientes, compras, pedidos, stock, facturas y el resto): idéntico en los 21
  controles; 0 imputaciones, 0 archivos y 0 ajustes escritos. PDF de "otras" de diciembre: 1 página (portada con las 8, ninguna
  con PDF todavía), 0,008 MB, ~1 s. La portada salía con columnas cortadas: arreglada en 1f11ca8 y vuelta a bajar de producción (8 filas, "Falta" en las 8). No se probó subir un
  archivo ni la lectura con Claude (escribiría en Storage): la primera factura que cargue Joaquín es la prueba.
  Pendiente: Bloque C (Retenciones), que espera el OK de Joaquín.
  17-dic **Módulo Impuestos — Bloque A** (menú "Impuestos", solo admin y administrativo; el resto va a `/orders`).
  Código: `server/impuestos.ts` (parser, importación, categorías, resumen), rutas `/api/impuestos/*` en `routes.ts`,
  `client/src/pages/impuestos/` (Resumen + diálogo "Subir archivos de ARCA", diseño de la maqueta v4). Tablas nuevas, solo
  del módulo, en `runImpuestosMigrations()` (cada instrucción en su try): `comprobantes_fiscales`, `reglas_contraparte`,
  `arca_importaciones`, `impuestos_archivos`, `proveedor_saldo_ajuste` y `suppliers.hace_factura`. `cc_notas` quedó tipada en
  `schema.ts` (sin migración). **Importación**: CSV o Excel de Mis Comprobantes, cualquier rango; las NC van negativas; al
  elegir el archivo se hace un dry-run y recién al Guardar se escribe (upsert por dirección + CUIT + tipo + PV + número: se
  actualizan importes y `en_arca`, se conservan categoría, proveedor, concepto y archivos; lo que ya no viene se lista y no se
  borra). Categoría automática: regla por CUIT → (emitidos) factura o NC del sistema por número, con su cliente → CUIT de
  proveedor o cliente (si hay uno solo) → consumidor final. Lo que no se reconoce se pregunta por emisor y queda guardado
  como regla; mientras falte, el botón de ARCA tiene un "!". **Resumen**: posición de IVA (IVA de ventas − crédito fiscal de
  A/tique A − retenciones de IVA; EXCLUIDA no cuenta, sin categoría sí), barra, "Facturaste y te facturaron" y "Te
  retuvieron" por impuesto. Sin ARCA de emitidos del mes, lo facturado sale del sistema (facturas − NC) y lo dice.
  **NC manual** (`POST /api/invoices/:id/credit-note`): ahora guarda el desglose por alícuota (el mismo que va a ARCA).
  Commit fdb3080. **Datos cargados (una sola vez, por script, sin CUITs en el repo):** 8 reglas iniciales del anexo B
  (teléfono e internet, 4 de peajes, alquiler del galpón, 2 de combustible; la fila 14 queda sin regla) y `hace_factura` = Sí
  en los 4 proveedores con CUIT (Sanjuaninos, JCB, Kiara, Nonna); el resto queda sin definir. **Desglose de las 39 NC
  existentes** (solo `neto_105/iva_105/neto_21/iva_21`; no se reenvió nada a ARCA): 3 del CSV de ARCA, 8 del desglose de la
  factura, 25 de las líneas del pedido y 3 de la cuenta desde el total y el IVA (con solo 10,5 % y 21 % hay una sola partición
  posible). En las 39, la suma por alícuota da exacto `iva_amount` y el total. La huella de total e `iva_amount` de
  `credit_notes` es la misma antes y después.
  **Verificado en producción (17-dic, usuario de verificación, después desactivado):** arranque con
  `Impuestos migrations complete (0 con error)`, sin "migration failed" ni "Startup error". Dry-run de los CSV de ejemplo:
  emitidos 171, IVA $5.378.938,02, total $53.500.360,64 (todos reconocidos: 166 por factura o NC del sistema y 5 del PV 1 por
  CUIT del cliente). Recibidos 16, IVA $2.475.303,12, total $32.705.163,15, con 15 categorizados solos y solo la fila 14 sin
  categoría. El dry-run no escribió nada. Importados de verdad y reimportados: 0 nuevos (171 y 16 iguales). Resumen de
  diciembre con ARCA: igual a la maqueta (10,5 %: $45.014.865 / $22.781.780; 21 %: $3.106.558 / $396.268; facturas C
  $7.028.476; IVA a pagar $2.903.635 sin retenciones de IVA cargadas). Un archivo de emitidos en el campo de recibidos se
  rechaza; sin sesión da 401. **Los CSV de ejemplo se borraron después de la prueba** (0 comprobantes, 0 importaciones): los
  sube Joaquín desde la pantalla. Snapshot de antes y después (saldo de los 95 clientes padre, compras y pagos de los 85
  proveedores, pedidos, stock, facturas y el resto): idéntico en los 21 controles.
  Pendiente de este bloque: "Facturas recibidas", "Retenciones" y "Facturas que te deben" (Bloques B y C).
  17-dic **Arranque limpio (Fase 1 de `docs/AUDITORIA-MIGRACIONES.md`, commit 4639318).** `server/migrate.ts`: se
  borraron del arranque todos los arreglos y backfills de una sola vez del §7 (quedan en git), en `runMigrations()` y en
  `runNcMigrations()`: los 5 pasos de costos rotos, la 910 "Comisiones", los recálculos de `orders.total`, las semillas de
  grupos de precio por nombre, la lista de precios de mayo, los cambios de PV 1 → 4, los backfills de comisiones y de
  facturación, entre otros. Quedó solo esquema idempotente y seeds que solo crean si falta. Cada instrucción corre en su
  propio try y si falla loguea `migration failed: <descripción>` sin cortar las siguientes. `index.ts`: runMigrations, seed
  y runNcMigrations en tries separados. **Grupos de precio**: dejan de mantenerse por código. Al crear un cliente que es
  sede, entra a los grupos del padre y a los grupos que tienen a todas las sedes activas del padre (`storage.createCustomer`,
  solo al crearla). **Dato corregido con OK de Joaquín (antes del deploy):** se sacaron de BLACK POT las 4 sedes de FOOD FOR
  STUDY (ECEA, Felicitas, Planta, Simbron), que había metido la regla por nombre "COLEGIO" y hacían compartir precios entre
  los dos padres. BLACK POT quedó con sus 11 sedes. Verificado en producción (17-dic): arranque con `Migrations complete (0 con error)` y
  `NC migrations complete (0 con error en total)`, sin "migration failed" ni "Startup error". El snapshot de antes y
  después del deploy dio idéntico en los 21 controles. Entre ellos: Σ `orders.total` y cantidad por estado (2.509
  aprobados / $942.494.701,93; 11 borradores), saldo de los 95 clientes padre, compras y pagos de los 85 proveedores,
  Σ avg_cost × stock y huellas de `product_units`, `products`, `stock_movements`, `purchase_items`, facturas,
  `client_group_members` (36), `bank_categories` (48), lista de precios, comisiones y clientes. Prueba con el usuario de
  verificación: sede de prueba bajo BLACK POT creada por API → quedó en BLACK POT (11 → 12 miembros) → borrada (vuelve a 11,
  el cliente no existe más) → snapshot otra vez idéntico. Usuario 31 desactivado.
  17-dic **Auditoría de las migraciones del arranque — Fase 0 (solo lectura, no se tocó código ni datos)** →
  `docs/AUDITORIA-MIGRACIONES.md` (commit 3820637). Cada UPDATE/INSERT de `runMigrations()` convertido en SELECT y medido en
  producción con `BEGIN READ ONLY … ROLLBACK`. Resultados: (1) **hoy ningún arreglo de datos cambia nada**: todo da 0 filas,
  salvo la 430, que reescribe 1.016 compras con el mismo total en cada deploy. (2) **Los recálculos de `orders.total`
  (857 y 1045)** alcanzan 59 y 58 pedidos y **no cambiaría ninguno** (diferencia $0; ningún cliente con saldo abierto
  afectado). Además la CC no usa `orders.total`. (3) La 846 falla por tipo y corta todo lo que sigue. Al menos hasta el 25/06 andaba.
  Si se reactivara el tramo, lo único con efecto real hoy es la 910: **crearía una categoría de Bancos "Comisiones"
  duplicada** (la original se renombró a "Comisiones MP"). (4) **Inesperado: `runNcMigrations()` (corre siempre, aparte)
  tiene 5 arreglos de costos de mayo rotos por el mismo `::text`, que fallan en silencio**. Uno de ellos (paso 3,
  `migrate.ts:1361`) recalcularía el `avg_cost` de 181 productos con toda la historia: un 43,5% de diferencia promedio y
  $461.834 en stock valorizado. **No hay que "arreglarlos"; hay que sacarlos.** (5) Lo que corre en cada arranque pisaría
  decisiones manuales futuras: reactivar unidades desactivadas (597), volver a meter clientes en grupos de precio
  (520-583; una sede nueva de colegio entra sola en BLACK POT), renombrar comprobantes del PV 1 a PV 4 (817/829) y restaurar
  la lista de precios de mayo si se vacía (660). Lista de qué queda en el arranque y qué sale: §7 del doc.
  17-dic **Arreglado el bug de retenciones en la CC** (`cuentas-corrientes/detail.tsx`, commit c4f23d6; §11 de
  `docs/AUDITORIA-IMPUESTOS.md`). "+ Retención" y "Agregar" del cuadro Retenciones ahora crean un pago `method='RETENCION'`
  por `POST /api/payments` (el mismo camino que el modal de cobro), con el impuesto en `notes` ("IIBB", o "IIBB — observación")
  y sin remitos elegidos (el servidor lo aplica a lo más viejo). El tachito del cuadro pide confirmación y borra ese pago
  (`DELETE /api/payments/:id`). La pantalla ya no llama a `/api/withholdings`; la tabla y sus 4 filas quedan como estaban.
  Se invalidan las mismas queries que antes, más los pendientes del cliente (la retención ahora se aplica a remitos).
  Verificado en producción (17-dic, usuario de verificación, cliente PRUEBA id 167, mes 12/2026): antes saldo $0, sin
  retenciones; con una retención de prueba IIBB de $1.234 → saldo −$1.234 (detalle y resumen), retenciones $1.234, la fila
  aparece en el cuadro como "IIBB — verificación automática"; tras borrarla → saldo $0, cuadro vacío, 0 pagos del cliente.
  `withholdings` siguió con 4 filas / $75.516,44 todo el tiempo. El JS publicado ya no llama a `/api/withholdings`. Ojo: la CC
  muestra saldos redondeados al peso (con $1.234,56 bajó $1.235); es el redondeo de siempre, no cambió.
  17-dic **Módulo Impuestos — Fase 0 (solo diagnóstico, no se tocó código ni datos)** → `docs/AUDITORIA-IMPUESTOS.md`
  (commit 603d8c8). El detalle con CUITs, nombres y montos por proveedor está en `diseno-caja/AUDITORIA-IMPUESTOS-ANEXO.md`
  (NO se commitea). Resultados: (1) **retenciones**: la fuente única del módulo son los pagos `method='RETENCION'` con el
  impuesto en `notes` (IIBB/GANANCIAS/IVA/SIRTAC/OTRO; si no, "sin especificar"); `withholdings` no se usa. 65 retenciones
  en 2026 por $9,7M; no hay doble conteo en saldos. (2) **Bug en la CC**: "+ Retención" y "Agregar" del cuadro Retenciones
  graban en `withholdings`, que no resta en el saldo; el tachito borra con el id equivocado y no borra nada. Hay 4 filas
  ahí: 3 ya estaban también como pago; **1 de Ganancias por $30.910 (cliente 76, 15/12) no resta en su CC** → la confirma
  Joaquín con administración, no se toca. Arreglo propuesto en la sección 11 (primer paso antes del Bloque A).
  (3) **Emitidos**: los 166 comprobantes del PV 4 coinciden con el sistema (CAE, fecha y total); los 5 del PV 1 se emiten
  fuera del sistema. Los totales de ARCA dan exactos. (4) **Las notas de crédito no guardan el desglose de IVA por
  alícuota** (las 39; el IVA total sí): la NC manual calcula el desglose pero no se lo pasa a `createCreditNote`
  (`routes.ts:3199`); se arregla en la Fase 1. (5) **Recibidos**: solo 12 de 85 proveedores tienen CUIT; 6 de 16
  comprobantes matchean (4 proveedores) y tienen todo el IVA 10,5%; el resto son gastos y 2 facturas C de un emisor
  desconocido. (6) Lo facturado en el mes no sigue a lo comprado en el mes → el "falta facturar" tiene que ser un saldo
  acumulado por proveedor. El proveedor principal de huevos factura todo al 10,5%. (7) PDFs en Supabase Storage,
  unir con `pdf-lib` en el servidor, foto a escaneo en el navegador, lectura con Claude ~US$0,01–0,02 por comprobante.
  (8) Drift M8: `cc_notas`, `payment_nota_links` y 3 tablas más no están en `schema.ts`; `runMigrations()` es "todo o
  nada" (si falla un statement se saltean los siguientes).
  16-dic **"Bot por cliente" unificada y simplificada** (pedido de Joaquín: "corto y simple"). Se quitaron del menú "Números
  por asignar" (`/wa-pendientes` redirige) y "Costos de automatización" (pantalla, `/api/costos` y `/api/cost-rates`; queda
  `saldoYCloud` para el aviso de saldo bajo y se siguen guardando ai_usage / wa_outbound). La pantalla tiene: interruptores de
  automatizaciones, buscador y tres pestañas. "Todos" = clientes activos en orden alfabético; "Sin teléfono" = sin teléfono de
  PEDIDO (aunque tengan el de administración); "Números por asignar" = solo teléfonos que mandaron un pedido y no están en
  ningún cliente (el contador del menú cuenta lo mismo). Fila: nombre, cantidad de teléfonos, interruptor. Al abrir: teléfonos
  de pedidos y teléfono de administración (`customers.phone`), con tilde "Mismo teléfono para ambas cosas". Sin métricas,
  errores, alias ni reglas en pantalla (las tablas siguen y el bot las usa). Aviso amarillo, solo si hay: pedidos de números ya
  asignados que no se cargaron solos (teléfono de varios clientes sin decir para cuál, o sin renglones), últimos 3 días.
  Los audios y adjuntos ya no aparecen en ninguna lista. Bot: un pedido de un teléfono que solo figura como administración de
  un cliente con el bot apagado va a "Números por asignar" (antes se descartaba sin avisar).
  16-dic **El bot deja de repetir dudas ya corregidas** (`server/interpret-order.ts`, `updateOrderItem`). Causas: (1) un
  producto pedido por UNIDAD o ATADO que se vende por KG se marcaba siempre como duda, aunque el galpón lo pesa; (2) si el
  equipo corregía la unidad ("apio 3 bolsas" → CAJON), la memoria volvía a poner la escrita y preguntaba de nuevo; (3) solo se
  aprendía el primer campo tocado del renglón ("1,4 UNIDAD" cuando terminó en 1,4 KG); (4) las notas del pedido listaban
  también los renglones que estaban bien. Ahora: UNIDAD/ATADO no es duda, BANDEJA sin cargar entra como UNIDAD, la corrección
  del equipo se aplica si el renglón viene escrito igual, una pesada enseña el producto y no la unidad, las memorias cruzadas
  (renglón reusado para otro producto) no se aplican, y las notas llevan solo lo dudoso. Probado sobre 204 interpretaciones
  reales desde el 23/11 (2.467 renglones, re-validando lo ya leído, sin volver a llamar a la IA): dudas 116 → 64, pedidos con
  alguna duda 78 → 52. Siguen en duda: producto nunca comprado, envase que el producto no tiene, KG de algo que se vende por
  atado, cantidades vagas, cambios. Lo corregido en renglones que el bot leyó "bien" todavía no enseña nada.
  Verificar a mano: abrir Bot por cliente y cargar los teléfonos que faltan; en los pedidos nuevos, que las notas sean cortas.
  15-dic **Notas de débito / crédito en la CC de clientes** (commit 72f1881). Comprobantes emitidos fuera del
  sistema (ARCA web, PV 1) que suman (ND) o restan (NC) en el saldo. Tablas `cc_notas` y `payment_nota_links`.
  Entran en "facturación" de todos los saldos (lista de CC, detalle, sedes, deuda de clientes del dashboard).
  En el detalle de CC: tarjeta "Notas de débito / crédito" arriba de los pendientes (alta con tipo/fecha/número/
  concepto/importe; baja solo si no tiene cobros), filas al principio del PDF "Descargar CC" (NC con monto
  negativo), y en el modal de cobro se eligen como un remito más: la ND se cobra primero, la NC se usa como
  crédito (agranda lo imputable a remitos). Lo vinculado a notas se descuenta del pago antes del FIFO, tanto en
  `getPendingOrdersForCustomer` como en `comisiones.cobranzasDeGrupos` (no comisiona). No entran en el FIFO:
  solo por vínculo explícito. La CC del vendedor NO muestra notas todavía (el saldo sí las incluye).
  Caso que lo motivó: un cliente grande con 123 facturas del 10/11 al 26/11 emitidas con "ya incluye IVA"
  (el error bloqueado el 4/12): el cliente pagó lo facturado y la CC esperaba ~10,5% más. Joaquín emitió dos ND
  por ese IVA y hay una NC por mercadería fallada. Hecho por script (fuera del repo): 3 notas cargadas, los 123
  pedidos marcados "sin IVA solo este pedido" (la CC espera lo facturado), y los dos cobros de diciembre
  reimputados a lo facturado (una factura quedó parcial porque el cliente la pagó mal, por $1.353 en vez de
  $1.353.084). Saldo antes/después: bajó exactamente el importe de la NC. Verificar a mano: descargar la CC del
  cliente y ver ND1, ND2 y NC arriba de todo; cuando pague la ND o use la NC, elegirlas en el modal de cobro.
  15-dic **Pedidos: la fecha cambiaba sola al volver de un pedido.** Causa: la "última fecha elegida" (sessionStorage
  `pedidos.fecha`) solo se guardaba al tocar el selector; si la lista arrancaba sola en hoy y se entraba a un pedido, al
  volver se recuperaba una fecha vieja de otro día. Ahora la lista guarda siempre la fecha que está en pantalla (efecto
  sobre `date`), así al volver se recupera exactamente lo que se veía. Sigue igual: desde otro módulo arranca en hoy, y
  la marca de "vuelvo de un pedido" vale 10 segundos. Verificar a mano: abrir Pedidos (hoy), entrar a un pedido, volver
  → sigue en hoy; elegir otro día, entrar, volver → sigue en ese día.
  15-dic **Firmas de mail**: `firma/index.html` y `firma/logo.png` publicados en vegetalesargentinos.com/firma/ (repo
  aparte `Joaqcoli/vegetales-landing`, estático en Render, commit 3e552dd) con Cache-Control de un año para el logo
  (regla de headers en el servicio de Render). La carpeta `firma/` del ERP no se commitea.
  09-dic **Pagos duplicados en CC (clientes y proveedores)**. Diagnóstico en `docs/AUDITORIA-PAGOS-DUPLICADOS.md`:
  el mismo dinero entraba por dos puertas (a mano desde la CC o "pago automático" de una compra, y después desde
  Bancos) porque el pago a mano no quedaba vinculado al movimiento de banco y Bancos lo seguía mostrando pendiente;
  en cobros MP de clientes ni siquiera existía "Pago ya registrado". Hecho: `payments.movement_ref` (como
  proveedores) + candado: el mismo movimiento no se aplica dos veces a un cliente (409). `GET /api/bank/coincidencias`
  (pagos a mano del mismo tercero, mismo importe, ±7 días; clientes incluye padre/sedes) → en los diálogos de asignar
  de Bancos (cliente y proveedor) aparece una caja roja con esos pagos y el botón "Es este pago: vincular"
  (`POST /api/bank/vincular-pago`: setea movement_ref en el pago existente, no crea pago ni toca la CC; Galicia →
  asignacion_cc='asignado'). "Pago ya registrado (no toca CC)" ahora también para cobros MP
  (`POST /api/bank/cobro/ya-registrado`, tabla `bank_cobro_registrado`). Badges en Bancos: "✓ vinculado a pago
  cargado" / "✓ Ya registrado". Al cargar un pago a mano (CC cliente `POST /api/payments` salvo retención/diferencia,
  CC proveedor `POST /api/ap/payments`) el servidor contesta 409 con las coincidencias y la pantalla pide confirmación
  ("¿Es OTRO pago distinto?"); con `force: true` se carga igual. Decisión de Joaquín: los duplicados históricos
  detectados NO se tocan. Vinculación en bloque hecha (09/12, solo setea movement_ref, no toca la CC): 49 cobros MP de
  clientes y 214 pagos MP a proveedores que ya estaban cargados a mano (importe exacto, ±5 días, mismo nombre, 1 a 1);
  quedaron sin vincular 50 cobros y 193 pagos cuyo nombre en MP no coincide con el tercero (se resuelven desde Bancos
  con "Es este pago: vincular" o "Pago ya registrado"); las 648 "Extracción de efectivo" de MP no se vinculan a nada.
  Galicia: 46 cobros "pendiente" sin cruzar (mismo botón nuevo). Usuario "Verif admin" (id 31) queda inactivo, se usa
  para verificar por API con contraseña al azar por corrida.
  Verificar a mano: abrir en Bancos un cobro MP de un cliente que ya tiene el pago cargado → tiene que aparecer la
  caja roja; cargar a mano un pago igual a uno de la semana → tiene que preguntar.
  04-dic **Facturar desde la cuenta corriente** (pedido de Joaquín). En el detalle de la CC, al seleccionar pedidos sin
  factura aparece "Facturar (N)" (cuenta solo los seleccionados sin factura; los ya facturados se ignoran). El diálogo
  pregunta: una factura por pedido (se emiten en orden de fecha, una a la vez: ARCA numera correlativo) o una sola factura
  con todos los pedidos (`orderIds`: ya existía en `POST /api/invoices/create`, el servidor exige mismo cliente facturado y
  agrega "Remitos …" a la descripción); agrupado o detallado (precarga el modo de la última factura del cliente); tipo
  A/B/C (condición IVA derivada: A→RI, B→CF, C→Monotributo); descripción ("FRUTAS Y VERDURAS"); "ya incluye IVA" solo
  si el cliente no lleva IVA. Si una emisión falla se corta ahí y el aviso dice cuántas salieron; lo emitido queda. Al
  terminar refresca CC, pendientes, facturas y pedidos y limpia la selección. Solo presentación + llamadas al endpoint
  existente: no se tocó `invoicing.ts`. Probado por Joaquín: OK. Bug viejo encontrado al probar: "Descargar Facturas"
  y el envío de resumen por WhatsApp desde la CC armaban el PDF siempre detallado ("completo" fijo) ignorando el modo
  guardado en la factura; ahora usan `invoice.detailMode` como Facturas y el pedido. Verificar a mano: bajar desde la CC
  una factura agrupada y ver que salga agrupada; revisar el PDF de una factura única con varios remitos. Además, el 26/11 se regularizaron las 123 facturas A
  sin IVA con dos notas de débito A por período (una por mes) emitidas desde ARCA en línea (fuera del sistema); la
  revisión del resto de las facturas de oct–nov dio 2 facturas A con IVA sumado a clientes sin IVA pendientes de decisión.
  26-nov **Facturas A sin el IVA ("ya incluye IVA" en clientes con IVA)**. Diagnóstico: desde la tanda del 10/11, 123
  facturas A de un cliente padre con IVA sumado se emitieron con la casilla "El total del remito ya incluye IVA" marcada
  → el total facturado quedó igual al neto del remito (le falta el IVA, ~$6,9M en total). Los pedidos están bien; la CC y
  el Excel también (usan el pedido, no la factura). Para clientes que llevan la CC sin IVA esa casilla SÍ corresponde.
  Hecho: en Emitir Factura la casilla queda bloqueada y desmarcada si el pedido lleva IVA (cliente con IVA o pedido
  "+ IVA") y el diálogo muestra neto / IVA / total a facturar; `emitirFactura` rechaza ivaIncluido en factura A de un
  pedido con IVA (cualquier camino). Pendiente (decisión de Joaquín con la administración del cliente): corregir las 123
  facturas con nota de débito por período, nota de débito por remito, o NC total + refacturación. El sistema hoy no emite
  notas de débito: hay que agregarlo (CbteTipo 2/3 con comprobantes asociados). Scripts de control en scratchpad:
  `bp-invoices.cjs` (facturas de un cliente: OK / IVA incluido) e `inv-all.cjs` (todas las facturas A desde octubre).
  26-nov **IVA por pedido y arreglo de una cuenta corriente** (pedido de Joaquín). Causa: a un cliente que siempre llevó la
  CC sin IVA le prendieron "Factura con IVA" con "IVA desde" vacío → TODOS sus remitos viejos se recalcularon con IVA y,
  como los cobros ya estaban imputados en neto, decenas de remitos pagos volvieron a figurar pendientes. Se revisaron todos
  los clientes con saldo: era el único caso. Arreglo de datos: cliente de vuelta sin IVA, el último cobro desestimado
  (pago + bank_payment_links borrados; el movimiento vuelve a quedar para asignar en Bancos) y los dos remitos ya
  facturados con factura A marcados "+ IVA" por pedido. Código: `orders.iva_override` (NULL = según el cliente, true/false
  manda) en la regla única `hasIvaOn(customer, orderDate, ivaOverride)` y en los 12 predicados SQL
  (`COALESCE(o.iva_override, (c.has_iva AND …))`: CC, pendientes de cobro, dashboards, comisiones, exportaciones, remito PDF).
  Detalle del pedido: botón "pasar a + IVA" / "pasar a sin IVA" (confirma si está aprobado; si coincide con el cliente guarda
  NULL), badge "Con IVA · solo este pedido". `PATCH /api/orders/:id/iva`. Guardia: `PATCH /api/customers/:id` que prende
  has_iva sin iva_since a un cliente que no tenía IVA pone iva_since = hoy (AR); la ficha precarga la fecha y explica qué
  hace vaciarla. Flujo para remitos sueltos con factura: en el pedido "pasar a + IVA" → emitir factura → asignar el cobro
  desde Bancos (coincide con el total con IVA). Pendiente de Joaquín: reasignar desde Bancos ese cobro a los dos remitos
  facturados y revisar los remitos sueltos sin cobrar más viejos que otros ya cobrados (lista en el chat del 26/11; no son
  error de cálculo). Script de control de "huecos": scratchpad `cc-check.ts` (correr dentro del repo).
  25-nov **Compras desde la foto de la boleta** (pedido de Joaquín). Compras → "Cargar desde boleta" (`/purchases/boleta`):
  foto (cámara o archivo, se achica a 1600 px en el navegador) → `POST /api/purchases/interpret` → "Nueva compra" abre
  PRECARGADA (proveedor, fecha de hoy, forma de pago habitual, renglones con envase/precio/peso por envase, vacíos,
  notas con fecha y N° de boleta) y se confirma como siempre (`POST /api/purchases` + `receiptLogId`). "Nueva compra" a
  mano sigue igual. `server/interpret-purchase.ts`: dos llamadas a Claude (1: proveedor + cabecera con la lista de
  proveedores y `supplier_receipt_hints`; 2: renglones con catálogo cacheado, historial de compras del proveedor
  (`getSupplierPurchaseHistory`, 120 días), `supplier_product_memory` y forma de pago habitual). Validación en el
  servidor: memoria manda; "35 280" abreviado → ×1000; cajón a < $1.500 → atado/unidad suelto; bolsas 50x70/45x60 → un
  renglón BOLSAS VARIAS; envases ("13x5", "34x 170000", "seña 32", columna Señas) repartidos por cajón si la cantidad
  cierra, si no como "vacíos adicionales" con aviso; control suma vs total de la boleta; sello PAGADO → pagada. Aprende al
  confirmar: renglón → producto/envase por proveedor y pista de membrete si el proveedor se cambió. Tablas nuevas
  (migrate): `purchase_receipt_logs`, `supplier_product_memory` (sembrada con 80 apodos de las boletas del 23–25/11),
  `supplier_receipt_hints` (16 pistas). Tokens a `ai_usage` source `boleta_compra`. Probado contra las 23 boletas de esos
  tres días con un script fuera del repo: proveedor 23/23; el total cierra en 19; las manuscritas muy borrosas (lápiz,
  letra mala) quedan en amarillo con el aviso de que la suma no da. Costo ≈ 20 s y unos centavos de dólar por boleta.
  Pendiente de ver por Joaquín/Nico en pantalla: la tarjeta "Precargado desde la boleta", líneas en amarillo, botón
  "Releer con el proveedor elegido" cuando la confianza no es alta.
  25-nov **Dudas del bot que nadie corrigió, visibles para el galpón** (pedido de Joaquín, caso Munchis "una ramita de
  jengibre" → 1 kg). `order_items.duda_bot` (migrate, IF NOT EXISTS): true cuando el intake del bot deja la línea en duda;
  pasa a false solo si alguien cambia cantidad/unidad/producto (`updateOrderItem`, también vía bot-item). "Confirmar" sin
  tocar nada la deja marcada. El galpón (detalle y hoja de armado) ve debajo de la línea, chico y gris: *pidió: "una ramita
  de jenjibre"* (`getGalponOrder` devuelve rawProductName + dudaBot; `generateArmadoPDF` items.pidio). Admin no cambia.
  `interpret-order`: cantidad VAGA sin número (ramita, un poco, poquito, algo de, manojo, pizca, puñado) → se carga la
  última cantidad del cliente para ese producto, en duda (antes el modelo ponía 1). Nuevo `POST /api/orders/bot-cancel`
  (`storage.botCancelOrder`, solo borradores, agrega nota): lo usa el bot cuando el equipo responde "mañana" a
  "¿lo hacemos hoy?" (ver ESTADO del bot). Pendiente de verificar con un caso real: la línea "pidió:" en galpón.
  Memoria del cliente (`shared/cantidad-vaga.ts`): confirmar sin cambios un renglón vago no memoriza, y una memoria nacida
  así (source confirmacion) no fija la cantidad; la "últ. cant." del historial y "como siempre" ignoran renglones duda_bot.
  Borrada la memoria "una ramita de jenjibre → 1 kg" de Munchis y marcado duda_bot su renglón del 24/11. Verificado en prod
  con /api/orders/interpret: "una ramita de jenjibre" → JENGIBRE 0,35 KG en duda. Commits 952f044, 96136b0, 2ba5fd3.
  24-nov **Segundo grupo "tipo Black Pot" (solo configuración en la base, sin código).** Un cliente padre nuevo
  (empresa con CUIT, con IVA, factura A, RI, modo "diaria") y 4 sedes con `parent_customer_id` + `bill_to='padre'`,
  con IVA, vendedor Juan 5 % y alta propia cada una. La sede que ya venía pidiendo (y tenía el CUIT) quedó colgada
  del padre con su `iva_since` y su alta originales; sus 4 facturas ya emitidas no se tocaron. Funciona igual que
  Black Pot sin tocar código: factura al padre con la sede en la descripción, CC unificada en el padre (el saldo de
  la sede vieja pasó solo), precios por familia (`_getGroupPeerIds` paso 2), comisión por sede (6 meses al 5 %).
  Verificado en prod: fila del padre en `/api/ar/cc/summary`, `getComisionesVendedor("Juan")` lista las 4 sedes,
  `clienteFacturado` de un pedido de la sede vieja devuelve el padre. Los borradores de hoy de las 3 sedes nuevas
  recibieron el precio de la familia en 11 líneas (misma unidad); las de otra unidad las carga Joaquín.
  Sedes nuevas: Clientes → padre, facturar a padre, con IVA, vendedor Juan; el alta y el 5 % corren solos.
  Borrado el usuario vendedor `tmp-vend-…@verif.local` (id 32) que quedó de la verificación del 16/11 con el mismo
  nombre que Juan. También: un cliente más en el grupo de precios manual 3024 y precios de la lista 17/11 (v3, con
  diferencias respecto de la del 20/11) cargados en dos borradores del día.
  23-nov **Números por asignar agrupado por teléfono** (prompt de Joaquín). Una fila por número con perfil de WhatsApp,
  cantidad de mensajes, primero/último, vista previa del último y "Ver mensajes" con
  tildes (hoy tildados, anteriores destildados). Asignar (`POST /api/wa-pending/numero/assign` {phone, customerIds,
  contactName, messageIds}): crea `customer_contacts`, prende `customers.bot_activo` si no estaba, deja 'assigned' solo
  los mensajes tildados (el bot los reprocesa como borradores) y manda el resto a 'ignored'. Ignorar
  (`POST /api/wa-pending/numero/ignore` {phone}): todos los pendientes del número → 'ignored'; un mensaje nuevo entra
  como pendiente y el número reaparece. `GET /api/wa-pending/numeros?status=pending|assigned|ignored` (assigned =
  assigned+processed) y `GET /api/wa-pending/count` (contador de teléfonos pendientes en el ítem del menú, cada 60 s).
  Las rutas por mensaje que usa el bot (`POST /api/wa-pending`, `GET ?status=assigned`, `POST /:id/processed`) NO
  cambiaron; las viejas `/:id/assign` e `/:id/ignore` siguen existiendo. Limpieza inicial hecha el 23/11: 134 mensajes
  pendientes (39 números) pasaron a ignorados en bloque; Pendientes arrancó vacío.
  Sin sugerencias de la IA en pantalla (Joaquín: "prefiero ponerlo yo"); la API sigue devolviendo `sugerencias` por
  si se quiere volver a mostrar. El bot todavía pide la sugerencia a la IA por cada mensaje desconocido: apagarlo es
  un cambio en asistente-vegex (otra sesión).
  18-nov **Recorridos (etapa 1)**: nueva sección admin/administrativo `/recorridos` con el mapa de Google de los pedidos
  de un día (aprobados y borradores), un pin numerado por pedido en orden de horario de entrega (verde antes de las
  10, naranja después, gris sin horario), popup con cliente, horario, bultos / kg sueltos / atados, remito y "Cómo
  llegar"; lista lateral con el mismo orden, botón "Abrir recorrido en Google Maps" (hasta 10 paradas) y sección
  "Sin ubicar" con editor en línea (dirección, localidad, horario) que geocodifica y guarda. Datos nuevos en
  `customers`: `lat`, `lng`, `geo_address` (clave dirección|ciudad con la que se geocodificó; si cambia, se vuelve a
  ubicar), `delivery_from`, `delivery_to` (migración aditiva en `server/migrate.ts`). La geocodificación se hace en
  el NAVEGADOR (`client/src/lib/maps.ts`, Google Geocoder sesgado al AMBA) al guardar el cliente desde Clientes
  (admin y vendedor) o desde Recorridos; el servidor no llama a Google. Endpoint `GET /api/recorridos?date=` (bultos =
  CAJON+BOLSA+BANDEJA como `isBulto`; líneas Bolsa FV excluidas). Clave pública de Google Maps restringida por sitio
  (`https://sistema.vegetalesargentinos.com/*`, APIs Maps JavaScript + Geocoding + Routes) en el proyecto "My First
  Project" de Google Cloud de la empresa: variable `VITE_GOOGLE_MAPS_KEY` (env var de Render + `.env` local; Vite la
  lee de la raíz, `envDir`). En localhost el mapa muestra "Google rechazó la clave" porque el referrer no está
  autorizado (agregar `http://localhost:5001/*` en la clave si se quiere probar local). Pendiente: Joaquín carga las
  direcciones (al 18/11 solo 2 de 60 clientes activos tenían dirección); etapa 2 = ruta optimizada con Routes API.
  Punto de salida (galpón, Capitán Giachino 2380, Malvinas Argentinas) como pin azul oscuro con casita: se geocodifica
  una vez con Google en el navegador (cache localStorage) con posición aproximada de respaldo; es el origen del link
  "Abrir recorrido en Google Maps" y entra en el encuadre del mapa. Horario de entrega: campo de texto "HH:MM"
  normalizado al salir (`client/src/lib/hora.ts`: 8 → 08:00, 930 → 09:30); antes era `<input type="time">`, que en
  navegadores en inglés pide AM/PM y si no se completa manda vacío (por eso los horarios que cargó Joaquín el 18/11
  no se guardaron; hay que volver a cargarlos). PRECISIÓN (pedido de Joaquín): el punto de salida es una coordenada
  fija: mitad de cuadra de Capitán Giachino entre República Argentina y Luis Piedra Buena, Pablo Nogués (-34.4597181, -58.6984946, punto medio de las dos esquinas según Google Maps; antes 2380 y antes geocodificación en vivo que caía ~1,5 km corrida); `customers.geo_precision`
  guarda el location_type de Google (ROOFTOP exacta, RANGE_INTERPOLATED estimada en la cuadra) o MANUAL; si Google no
  encuentra la ALTURA (solo calle o localidad) NO se guarda el pin y se avisa; en Recorridos los pines no exactos llevan
  chip "aprox." ("verificar" si se ubicaron antes de este cambio, sin precisión conocida) y cualquier pin se corrige con
  "Ajustar pin" (icono de mira o link del popup): queda arrastrable, al soltarlo se guarda como MANUAL.
  Equivalencias a bultos (Joaquín, 18/11; en el SQL de `/api/recorridos` y en las tarjetas): 10 kg sueltos = 1 bulto;
  atados por producto: puerro/verdeo/perejil/cilantro 5 = 1, espinaca/remolacha/tomillo/orégano/ciboulette/acelga 10 = 1,
  albahaca 12 = 1, rúcula 24 = 1, otros atados 10 = 1 (supuesto); 12 maples de huevos = 1 cajón; unidades no convierten.
  **Camionetas y asignación de recorridos** (18/11, maqueta aprobada por Joaquín en `diseno-caja/recorridos-camionetas-maqueta.html`):
  tabla `camionetas` (nombre, patente, capacidad en bultos aprox., `disponible`), `orders.camioneta_id / recorrido /
  orden_entrega`, tabla `recorrido_salidas` (fecha, camioneta, recorrido → hora de salida). API: `/api/camionetas`
  (GET/POST/PATCH; DELETE solo admin; al poner no disponible, sus pedidos desde hoy vuelven a sin asignar),
  `GET/PUT /api/recorridos/salidas`, `PATCH /api/recorridos/pedido/:id` (renumera 1..n el recorrido destino y el de origen).
  Pantalla: pestañas Mapa (en cada pedido: Camioneta · Recorrido · Orden, chip de carga vs capacidad; pines con el color
  del recorrido y el número de orden de entrega, gris sin asignar; leyenda) y Camionetas (flota fija con alta, edición,
  disponible; "Carga de hoy" por camioneta y recorrido con hora de salida, barra de carga y pedidos en orden de entrega,
  link "Ver en Google Maps" por recorrido). Sin número de remito en Recorridos (pedido de Joaquín). Un pedido va entero
  en una camioneta; la capacidad es por vuelta.
  **Hoja de recorridos del galpón** (18/11, maqueta v3 aprobada): botón "Imprimir recorrido" junto a "Imprimir pedidos"
  en Galpón → Pedidos; `GET /api/galpon/recorridos?date=` (pedidos con asignación sin teléfono/notas ni montos,
  camionetas disponibles, salidas) y `generateRecorridosPDF` en `client/src/lib/pdf.ts`: una sola hoja A4 blanco y
  negro, por camioneta (nombre grande + patente, línea gruesa, aire entre camionetas) → por recorrido ("SALE HH:MM" en
  recuadro, n pedidos · ≈ bultos) → pedidos en orden de entrega (círculo con el número, cliente + dirección, ≈ bultos,
  casilla "Cargado"); sin productos, sin horario de entrega, sin detalle de bultos, sin firmas; recuadro punteado con
  los pedidos sin asignar al final. `recorridosDelDia(date)` en routes.ts es la consulta compartida con el admin.
  Mismo día: el galpón también reventaba ("s.filter is not a function") al entrar después de cerrar la sesión de admin
  con una pantalla abierta (401 tomado como datos). Las 4 pantallas del galpón pasan a `fetchJson` (ahora vive en
  `client/src/lib/queryClient.ts`; `vendedor/rx.ts` lo reexporta) y el ErrorBoundary de `App.tsx` se reinicia con cada
  cambio de ruta (`RouteBoundary`), así un error no queda pegado al loguearse con otra cuenta.
  17-nov **Vista del vendedor con el estilo del admin, Comisiones simplificada y Cuentas Corrientes del vendedor**
  (solo presentación + una sección nueva de lectura; ningún cálculo cambió). (1) Las 5 pantallas del vendedor
  (Dashboard, Pedidos, detalle de pedido, Clientes, Comisiones) pasan al sistema visual de las pantallas rediseñadas del
  admin (fondo crema, Inter + Bricolage Grotesque, verde oliva, tarjetas y chips): CSS compartido en
  `client/src/pages/vendedor/rx.ts` (clases `vx-*`), con breakpoint de celular. El menú lateral del vendedor ahora es
  el mismo `AppSidebar` del admin (props `items`/`roleLabel`): plegable, drawer en celular, botón de modo oscuro
  (antes era una barra fija de 224 px). (2) Comisiones: sin solapas; selector de mes, 3 números (habilitadas en el mes,
  devengadas en el mes, pendientes de cobro), una tabla con SOLO los clientes que pidieron ese mes (expandible a sus
  pedidos) y las liquidaciones abajo. La info de alta / % vigente / fecha de paso al 1 % se muestra en Clientes
  ("Comisión 5 %" + "Alta dd/mm · 5 % hasta el dd/mm"). `/api/vendedor/comisiones` suma `habilitadasPorMes`
  (cobranzas por mes de cobro + saldados por facturación por mes de pedido, misma regla que el gráfico mensual); el modal
  del admin "Vista del vendedor" usa la misma pantalla. (3) Nueva sección **Cuentas Corrientes** del vendedor
  (`/vendedor/cc` y `/vendedor/cc/:id`): misma fuente que la CC del admin (`getCCSummary`, `getCCCustomerDetail`,
  `getPendingOrdersForCustomer`) vía rutas nuevas `/api/vendedor/cc/summary|customer/:id|pending-orders/:id`, filtradas
  a los clientes del vendedor (padre de la sede si corresponde) y solo lectura: nunca devuelven ganancia/margen ni
  campos internos del cliente. Lista por cliente (saldo anterior, facturación, cobranza, retenciones, saldo, % fiado) y
  detalle (pendientes de períodos anteriores, pedidos del período con estado, pagos con los remitos que cubrieron,
  retenciones, sedes). El detalle tarda ~8 s como el del admin (carga todos los ítems aprobados). Verificado en local
  contra la base de producción con un usuario temporal `name='Juan'` (borrado después) y en producción tras el deploy.
  Verificar a mano: entrar como Juan/Ceci desde el celular → menú, Comisiones (nov/oct), Cuentas Corrientes → un cliente.
  Mismo día, segundo commit: el Dashboard del vendedor muestra 4 números (ventas con IVA, **comisión total** devengada
  por los pedidos del período, **habilitada** por cobranzas del período, **pendiente de cobro** de esos pedidos) y el
  gráfico mensual suma la línea punteada "Comisión total" (`comisionTotal` en `/api/vendedor/dashboard` y
  `dashboard-monthly`, via `pedidosEnRango` / `devengadasPorMes` en `server/comisiones.ts`). Aclarado que Comisiones
  muestra el facturado neto sin IVA y Cuentas Corrientes con IVA (la diferencia de noviembre de Juan era el IVA).
  Tercer y cuarto commit: el gráfico "Mis ventas del mes (por día)" y el KPI "Total ventas" del dashboard del
  vendedor pasan a neto sin IVA (pedido de Joaquín), con la aclaración en pantalla; el gráfico mensual y los top
  clientes siguen con IVA. (El modal de comisiones del admin y el Dashboard admin no cambian.)
  Quinto commit: las pantallas del vendedor hacían `fetch().then(r => r.json())` sin mirar `r.ok`; al cerrar sesión
  con el dashboard abierto, el 401 quedaba como "datos" y la pantalla reventaba ("Cannot read properties of undefined
  (reading 'length')"), y la pantalla de error persistía al loguearse con otra cuenta (le pasó a Joaquín al entrar
  como Ceci). Ahora usan `fetchJson` (`vendedor/rx.ts`): error → estado de error; 401 → aviso de sesión vencida + login.
  Dato: cliente ABASTO TODO CASERO (id 163) reasignado de Ceci a Juan (UPDATE directo, 17/11): Joaquín confirma que
  siempre fue de Juan. Sus 2 pedidos de octubre (ids 2508 y 2674, $514.500 neto) quedaron `comision_saldada` como el
  resto de los pedidos de Juan hasta el 31/10 (comisionados por facturación), así sus cobranzas (oct y nov) no
  generan comisión por cobranza a nadie. Ceci octubre pasa de $70.215 a $54.540.
  Sexto commit: **cierre mensual automático**. `cerrarMesesVencidos()` (`server/comisiones.ts`) corre cada hora desde
  el programador (`server/automation.ts`): cuando termina un mes, liquida para cada vendedor todos los meses
  terminados sin cierre (desde el siguiente al último cerrado). El botón "Cerrar mes" del admin sigue existiendo pero
  ya no hace falta. El cierre ahora también incluye los pedidos SALDADOS del período como ítems sin pago (% × neto,
  chip "facturado" en el detalle del vendedor), para que el cierre de octubre de Juan cuadre con el gráfico mensual.
  Octubre 2026 cerrado para Juan y Ceci con este mismo código (Joaquín: "octubre está cerrado para ambos"); un cobro
  de octubre cargado tarde entra en el cierre de noviembre. El 1/12 el sistema cierra noviembre solo y los vendedores
  arrancan diciembre en $0 habilitado.
  Séptimo commit: Joaquín pidió que los $25.725 de Abasto vayan a noviembre de Juan → los pedidos 2508 y 2674 vuelven a
  comisión por cobranza (sin `comision_saldada`) y se quitaron del cierre de octubre de Juan, que queda en $1.090.754
  (lo que realmente se le pagó). Para que "lo del mes" coincida siempre con lo que se liquida, `aplicarCierres()`:
  los meses cerrados muestran el total de su cierre y el mes en curso muestra todo lo habilitado y no liquidado
  (incluye cobros de meses anteriores cargados tarde). Aplica a la pantalla Comisiones, al gráfico mensual y al KPI del
  dashboard cuando el período es un mes calendario (rangos parciales siguen por fecha de cobro). Noviembre de Juan:
  $110.452 = $84.727 + $25.725.
  16-nov **Comisiones de vendedores: devengada por pedido, habilitada por cobranza** (diagnóstico `cd3eca2` →
  `docs/AUDITORIA-COMISIONES-POR-COBRANZA-2026-11-16.md`; implementación en este commit). Reglas: cada pedido fija su %
  al crearse según la antigüedad del cliente (5 % los primeros 6 meses exactos desde `customers.comision_alta`, después
  1 %; alta = primer pedido, no se recalcula; quien ya compraba antes de octubre 2026 → alta 01/10/2026). La comisión
  es sobre el neto sin IVA y se habilita proporcional a lo cobrado (retenciones y "DIFERENCIA" cubren el pedido pero no
  comisionan); no vence. Pago sin remitos elegidos → ya iba FIFO al pedido impago más viejo (sin cambios). Liquidación
  por mes calendario de cobranza con botón "Cerrar mes" (admin, Dashboard → Comisiones → Detalle). Datos nuevos:
  `customers.comision_alta`, `orders.comision_pct`, `orders.comision_saldada`, tablas `comision_liquidaciones` +
  `comision_liquidacion_items` (migración aditiva en `server/migrate.ts`, ya corrida contra producción el 16/11).
  Motor en `server/comisiones.ts`: mismo reparto de cobranzas que la CC (vínculos explícitos + FIFO), pero pago por
  pago para saber la fecha de cobro; verificado 0 diferencias con `getPendingOrdersForCustomer` en 89 cuentas / 2.154
  pedidos. Transición de Juan: 86 pedidos hasta el 31/10 marcados `comision_saldada` (octubre ya se le pagó por
  facturado); el gráfico mensual del vendedor y el Dashboard muestran para esos meses lo viejo (% × facturado) y desde
  noviembre lo habilitado por cobranza. Pantallas: vendedor → nueva entrada "Comisiones" (resumen del mes, por
  cliente con alta/% vigente/fecha de baja al 1 %, por pedido, cierres); "Mis Clientes" muestra alta y fecha de baja;
  ficha de cliente (admin) reemplaza "% Comisión" por "Fecha de alta (comisión)" (`commission_pct` queda sin uso).
  `/api/vendedor/customers` ahora devuelve `hasIva`/`comisionAlta` en camelCase (antes el badge IVA nunca salía).
  Cuenta de Ceci creada (usuario id 30, rol vendedor, `name = 'Ceci'` = `salesperson_name` de sus 3 clientes); sin
  pedidos saldados: su primer cierre incluye las cobranzas de octubre. Cliente con vendedor `JUAN` normalizado a `Juan`.
  Pendiente: Joaquín cierra octubre de Ceci y noviembre de ambos cuando termine el mes (botón Cerrar mes); un cobro
  cargado tarde entra en el cierre siguiente; editar/borrar un pago ya liquidado genera un ajuste en el cierre
  siguiente. Cambiar a mano la fecha de alta NO recalcula el % de pedidos ya creados.
  Verificar a mano: entrar como Juan → Comisiones (nov: 49 pedidos, habilitadas ≈ $51.558 al 16/11; octubre "Saldado");
  entrar como Ceci → Comisiones (oct ≈ $70.215 habilitadas, nov ≈ $10.050); Dashboard admin → Comisiones → Detalle.
  16-nov **401 en medio del trabajo + costos manuales falsos + anco** (`6e21342`, verificado en producción). (1) La sesión
  vencía a los 7 días exactos del login sin renovarse (`rolling: false`): Joaquín y N. Silva quedaron con "401 Not
  authenticated" el 16/11 a la misma hora en que se habían logueado el 9/11, y la pantalla no mandaba al login. Ahora la
  sesión se renueva con cada request y ante un 401 el front va a `/login?vencida=1` con aviso. (2) Al cambiar el
  PRODUCTO de una línea, el costo buscado se guardaba como manual (`handleProductSelect` → `handleFieldChange("cost")`);
  si no había stock en ese momento quedaba "Manual $0" (cebollón de COLCAR). Mismo arreglo que el 06/11 para unidad:
  actualiza `orig.cost` y descarta respuestas viejas. Datos: 18 líneas de borradores con manual = 0 o = automático
  redondeado limpiadas (override NULL). (3) Compra 1630 (Sanjuaninos, 16/11): anco cargado como 20 KG a $28.000/kg
  (eran 20 BOLSA × 15 kg a $28.000/bolsa); el aviso CONFIRM_REQUIRED se aceptó igual. Corregida por API: stock 300 kg,
  costo $1.866,67/kg ($28.000/bolsa), total de la compra sin cambios. Verificado: COLCAR 2964 muestra cebollón $14.000
  y anco $28.000 de costo, sin manuales. El precio del anco ($42.000) es el último de COLCAR (30/09); la lista dice
  $39.000: se dejó como estaba a la espera de Joaquín.
  10-nov **Modal Registrar Pago (CC)** (`6a936d1`): (1) con varios métodos, el Monto se calcula solo como la suma
  de los métodos (campo de solo lectura "= suma de métodos"); antes Joaquín ponía el total de las facturas en Monto, los
  cheques sumaban menos y Guardar quedaba apagado aunque cargara la diferencia como retención. (2) En el bloque Retención,
  si lo cobrado no cubre las facturas seleccionadas aparece "Falta $X · Cargar como retención" que completa el campo.
  (3) El modal tiene alto máximo 90 % de la ventana con scroll interno (antes se cortaba y había que achicar el zoom).
  Sin cambios de lógica ni de servidor: se siguen registrando cobranza + retención como antes.
  Verificar a mano: pago de FV del 23/10 con 4 cheques ($1.429.920) + retención IIBB $132.745 contra FC 800 y 801.
  10-nov **Diagnóstico pedidos aprobados editados** (`864a08a`, `docs/AUDITORIA-PEDIDOS-APROBADOS-EDITADOS-2026-11-10.md`):
  no hay proceso automático que cambie precios de aprobados; sí edición manual permitida (≈10 % de los aprobados en 6
  meses). Decisión de Joaquín: se mantiene editable, no se bloquea.
  10-nov **Nombre del cliente en el pedido abre su CC** (`8b37793`): en el detalle de pedido (admin/administrativo),
  el nombre bajo el título y el de "Información General" son links a `/cuentas-corrientes/<cliente>` (mes actual). Si el
  cliente es una sede, va directo a la CC unificada del padre. Sin cambios de lógica ni de servidor.
  Verificar a mano: abrir un pedido, tocar el nombre del cliente y caer en su cuenta corriente.
  10-nov **Buscador de clientes en Cuentas Corrientes** (`7b98f9b`): campo "Buscar cliente..." arriba de la tabla,
  mismo estilo que el de Proveedores (que ya existía). Filtra en pantalla sin volver a consultar, ignora mayúsculas y
  acentos; la fila Total suma solo los clientes visibles mientras hay búsqueda. No toca filtros de fecha ni el export.
  Verificar a mano: escribir parte de un nombre y que la lista se achique; borrar y que vuelva todo.
  10-nov **Galpón imprime remitos aprobados** (`2690826`, verificado en producción con usuario galpón temporal: 4/4). El botón
  "Imprimir remito" del detalle de galpón aparece también cuando admin aprobó el pedido (antes solo si el galpón lo había
  confirmado; esa opción previa al cierre se mantiene a pedido de Joaquín). El remito del galpón ahora es el mismo que el de
  admin sin precios: fecha de emisión del remito (`remitos.issued_at`, o la del pedido si no está aprobado) y fusión de
  líneas repetidas en clientes Bolsa FV. `getGalponOrder` devuelve `remitoIssuedAt` y `bolsaFv`; ningún monto.
  Verificar a mano: entrar como galpón a un pedido aprobado del día y que "Imprimir remito" abra el diálogo de impresión.
  06-nov **Costo "manual" que nadie cargó** (diagnóstico en `docs/AUDITORIA-COSTO-MANUAL-2026-11-06.md`; arreglo `e125345`,
  verificado en producción con cliente temporal: 5/5). Caso: espinaca 12 ATADO con costo $8.000 (el del cajón). Causa: al
  cambiar la unidad en el editor de línea de Pedido, la pantalla rellenaba el campo Costo con el de la unidad nueva y al
  guardar lo mandaba como `overrideCostPerUnit` (costo Manual congelado); las respuestas llegaban desordenadas y podía
  quedar el costo del cajón en una línea de atados. En 60 días, 357 de 527 líneas aprobadas con costo manual tenían el
  mismo valor que el automático (no fue decisión de nadie). Arreglo: el costo autocompletado actualiza también la referencia
  (`orig.cost`) y se ignora si la unidad volvió a cambiar; solo viaja como manual lo tipeado. Servidor: `updateOrderItem`
  recalcula `cost_per_unit` al cambiar unidad en borradores (como el precio). Datos: espinaca del 2869 sin manual, $541,67.
  Aprobados no se tocaron (inmutables).
  06-nov **Grupo de precios LAUNDRY-PREGO**: LAUNDRY - MORON (178) y PREGO (173) comparten precio con cuentas corrientes
  separadas, igual que COMO SIEMPRE-MESTIZO y QUINQUELA-MARQUESA (grupo manual en `client_groups`, cargado desde
  `server/migrate.ts` y aplicado ya en producción). Al aprobar un pedido de uno, el precio pasa a los borradores del otro y
  los pedidos nuevos toman el último precio aprobado del grupo.
  04-nov **Unidades mal cargadas y precios "viejos"** (diagnóstico en `docs/AUDITORIA-PEDIDOS-UNIDADES-PRECIOS-2026-11-04.md`,
  `9d42a28`; arreglo `7670308`, verificado en producción con cliente temporal: 7/7). Causas: (1) la memoria del bot pisaba la unidad escrita por el cliente
  ("Mandarina 1 cajón" → 1 KG por la memoria "mandarina 1 kg"); (2) al cambiar unidad o producto de una línea (galpón al
  pesar, o en pantalla) el precio quedaba el de la unidad vieja. Por eso "repollo 4 unidades" entraba en UNIDAD con el último
  precio aprobado en UNIDAD ($1.800, de abril) y el galpón lo pasaba a KG con ese precio; y "batata" entra como BATATA (precio
  de octubre) y al corregir a BATATA BRASIL quedaba el precio viejo. Arreglo: `unidadEscrita()` en `interpret-order.ts` (la
  memoria aporta el producto; la unidad escrita por el cliente queda) y `updateOrderItem` vuelve a buscar el precio del grupo
  para la unidad/producto nuevos en borradores (si no hay, queda vacío). Datos: borradas 4 memorias contradictorias
  (mandarina/naranja) y corregida la manzana roja del pedido 2834 (1 cajón $6.000 → $86.000; total $698.725 → $778.725; sin
  factura ni remito enviado). Pendiente (no pedido): propagar precios a pedidos del grupo ya aprobados el mismo día.
  02-nov **Administrativo sin "Retiros de socios" en Caja** (`390831c`): la sección no se muestra para el rol
  administrativo y el servidor le niega `/api/caja/retiros` (`ROLE_API_DENY`). El resto de Caja queda igual: los
  movimientos con categoría Retiro siguen apareciendo en la lista de movimientos (no se pidió ocultarlos).
  02-nov **Diagnóstico costo de stock** (solo lectura, `docs/AUDITORIA-COSTO-STOCK-2026-11-02.md`): el sistema usa
  promedio ponderado móvil desde el 15/06; FIFO no se usa. Ejemplo real con MORRON ROJO 22–30/10: costo total de lo
  vendido $1.076.877 con promedio vs $1.077.188 con FIFO simulado (0,03 %); día por día la diferencia llega a ±30 %.
  Joaquín decide si mantener el método.
  01-nov **Rol "administrativo"** (`561ec83`): igual que admin, sin Dashboard (no aparece en el menú, al entrar va a
  Pedidos y el servidor le niega los datos exclusivos del Dashboard y comisiones; `/api/dashboard/stats` sí, porque lo
  usa Caja) y sin el "Resumen del día" en Pedidos. `esAdmin()` reemplaza los chequeos de "solo administrador";
  `ROLE_API_DENY` lista lo bloqueado. Cuenta creada: **N. Silva** (`n.silva@vegetalesargentinos.com`, id 13), con la
  contraseña que eligió Joaquín (no se anota acá). Verificado en producción con usuario temporal: 8 módulos con
  acceso, 6 datos del Dashboard bloqueados. No hay pantalla para cambiar contraseña: si hace falta, se cambia por script.
  30-oct **GALICIA: cada extracto agrega solo lo nuevo + toda transferencia a un socio es Retiro** (`4c918b8`).
  Causa: la clave de "movimiento ya cargado" incluía el saldo, que cambia según el día en que se baja el CSV; como cada
  CSV trae días para atrás, los movimientos de los días superpuestos entraban dos veces. Ahora `galiciaClave` = fecha +
  sentido + monto + comprobante (o descripción si no hay comprobante) y el import cuenta cuántas veces está cada uno y
  agrega solo lo que falta. Toda salida cuya leyenda nombra a un socio (nombre y apellido) es Retiro y crea su fila en
  Retiros de socios (Caja), con cualquier concepto. La fecha larga ("Mon Aug 24 2026") ya no se guarda sin año: el
  import falla con mensaje claro. Prueba con los 7 CSV de jun–oct en copia local: resubirlos agrega 0; cargarlos en
  orden desde cero deja los 933 movimientos reales sin repetidos. Las 2 transferencias a Joaquín de agosto (07/08 y
  14/08) quedan como "Préstamo": Joaquín confirmó que agosto suyo está bien (se cambiaron por error y se revirtieron
  el mismo día). Revisión 30/10: todas las transferencias de Galicia a Federico de ago–oct están en Retiros de
  socios; Joaquín no tiene transferencias por Galicia en sep–oct. Galicia cargado hasta el 27/10.
  30/10: con OK de Joaquín se borraron los 3 retiros duplicados de Federico de octubre (05/10 $300.000 y $200.000,
  19/10 $100.000; respaldo JSON en el scratchpad). Octubre Federico por Galicia queda en $1.100.000 (7 retiros).
  Quedan los duplicados de julio (07/07, 13/07) y el de 24/08 sin año (este no suma en Caja): no se pidieron.
  **Pendiente aparte**: duplicados viejos de otras categorías (pago a proveedor 15 filas $23,2 M, alquiler, banco
  propio, seguros, sin categoría) y 79 movimientos del 21–26/08 guardados sin año que Caja no muestra.
- 11-oct **A-01 · soporte para el agente de WhatsApp** (commit "feat(bot): A-01…"). Tablas `customer_contacts`
  (teléfonos de PEDIDO; `customers.phone` es administración y no se usa para identificar) y
  `wa_pending_numbers` (Números por asignar); `orders.source`; `order_intake_logs.external_id`; usuario
  "Bot pedidos" (operator, lista blanca mínima en `ROLE_API_WHITELIST`, entra con `Authorization: Bearer
  BOT_API_TOKEN` → `botBearerAuth` antes de express-session). Endpoints: `GET /api/customers/by-phone`,
  `GET /api/customers/names`, contactos CRUD, `/api/wa-pending*`, `GET /api/orders/dudas`, `/interpret` e
  `/intake` con `source`. Pantallas: "Números por asignar" (`/wa-pendientes`), "Teléfonos de pedido" en la
  ficha del cliente, chips WhatsApp / N dudas en Pedidos. `BOT_API_TOKEN` ya cargado en Render (verificado).
  Vista **"Bot por cliente"** (`/bot-clientes`, `GET /api/bot-clientes`; reemplaza a "Sombra WhatsApp"): por cliente, pedidos y renglones leídos, renglones con error vs lo
  cargado, dudas, % acierto, interruptor "Bot activo" — el número para activar el bot por cliente (≥95 %).
  El agente vive en `../asistente-vegex` (Render, modo SOMBRA).
  13-oct **auto-asignación de Números por asignar**: `GET /api/wa-pending` primero pasa a `assigned` los
  pendientes por "desconocido" cuyo teléfono ya figura en `customer_contacts` (cargado desde Bot por cliente o la
  ficha del cliente; 2 min de gracia por si se carga el mismo número en otra sede) y el bot los reprocesa en su
  próximo ciclo (1 min). Si el reproceso vuelve a dejarlo sin resolver, el pendiente se reabre con el motivo nuevo
  en vez de perderse. Los "repetido" (número conocido, texto ambiguo) siguen siendo manuales.
  29-oct **MIGRACIÓN DE LA BASE A SUPABASE US-WEST-1 (Oregón), misma región que Render.** Proyecto nuevo
  `agrologix-erp-oregon` (ref `kvvjutzqwhhkddszdizs`, org "Vegetales Argentinos", plan Free, Postgres 17). Corte 29/10:
  backup final 09:04:05, restauración 09:07, `DATABASE_URL` en Render cambiada y redeploy 09:14–09:18, producción
  sirviendo desde Oregón a las 09:18 (hora Argentina). Verificación: 61/61 tablas con mismo conteo y máximo de id,
  últimas filas iguales; login, pedidos, aprobar PRUEBA y sync MP probados en producción. Latencia por consulta desde
  Render: 175 ms → 20 ms. Aprobar pedido de PRUEBA: 0,85 s; editar línea: 0,5 s.
  **Proyecto viejo** (ref `inbqbzdrqzrggtnybwtt`, sa-east-1) **pausado el 29/10 09:24, se conserva hasta el 12/11**; Supabase
  permite reanudarlo desde el panel. **Vuelta atrás**: reanudar el viejo (pausando otro proyecto Free si hace falta),
  poner en Render la variable `DATABASE_URL` con la URL vieja (guardada en `.env.migracion` local y en `.env` local como
  `DATABASE_URL_VIEJA_SAO_PAULO`; nunca acá) y redeploy. `server/db.ts` ahora prioriza `DATABASE_URL` sobre `SUPABASE_URL`
  (el Secret File `.env` de Render quedó limpio el 29/10: sin URL de base; respaldo en `.env.secretfile-render.bak` local). Durante el corte se pausó el
  proyecto "Telma" (08:41–09:28) por el límite de 2 proyectos Free; volvió sano. Herramientas de la migración en el
  scratchpad de la sesión (ddl/copiar/verificar/supa/render/ensayo); tokens de Supabase y Render solo en `.env.migracion`.
  29-oct **CIERRE DE RENDIMIENTO** (`65f047a`, `d412b99`, `0191a85`; detalle y tabla completa en
  `docs/AUDITORIA-RENDIMIENTO-2026-10-29.md`). Medido en producción con un pedido de PRUEBA de 30 líneas reales:
  **aprobar 8,0 s → 0,97 s** (servidor 6,1 s → 0,55 s), lista de pedidos después de aprobar 11,9 s → 0,45 s, editar
  línea 1,2 s → 0,5 s, abrir pedido de 40 líneas 0,6–1,0 s → 0,3 s. Qué cambió: (3) remito/factura PDF en un worker
  thread (`server/pdf-worker.ts` → `dist/pdf-worker.cjs`, con caída al hilo principal si no existe) + logo
  `logo-small.jpg` 520 px + envío del remito 2 s después de responder; (4) `getOrder` en 2 consultas con JOIN;
  (5) la pantalla del pedido recarga solo el pedido al editar líneas (aprobar/borrar siguen recargando la lista);
  (6) `approveOrder` con lecturas en lote (`_costContext`: product_units + últimas compras en 3 consultas,
  `_costFromCtx` = misma lógica que `_getCostForUnit`, ahora función de módulo `costForUnitDb`), stock descontado en
  memoria y una sentencia por tabla al final. **Prueba comparativa antes del deploy del paso 6**: 20 pedidos reales
  clonados y aprobados con la versión vieja y la nueva en dos copias locales de producción (decisiones zero/rinde/
  prorate incluidas): 9 tablas idénticas al centavo. Render ya está en **Starter** (lo cambió Joaquín desde el panel;
  la API no permite Free→pago) y no hay arranques en frío en el log. Secret File `.env` de Render sin la URL de São
  Paulo. Queda: borrar un pedido aprobado tarda 5 s (mismo patrón, no estaba pedido). Log `[tiempos]` en Render para
  aprobar, editar línea y PDF.
  26-oct **Meta bloqueó la cuenta de WhatsApp** (error 131031 "Business account has been locked" en todos los envíos
  desde el 25/10 20:24; hasta el 24/10 todo entregado). El bot carga pedidos pero ninguna respuesta llega. Para verlo
  sin adivinar: `wa_outbound.delivery_status/delivery_error` (lo informa el bot desde el webhook
  `whatsapp.message.updated`, habilitado por API en el endpoint del bot el 29/10 13:25), `GET /api/wa-estado`
  y cartel rojo en Bot por cliente.
  19-oct **Lista de Precios**: `price_list_history` guarda cada alta/cambio/baja (antes/después, usuario). Motivo: Joaquín
  pidió volver atrás los cambios de un día y no había forma (la tabla no tenía historial ni updated_at).
  19-oct **bot**: sedes hermanas como candidatas (`findCustomersByPhone`), el pedido es del dueño del teléfono si el texto
  no nombra el local; el reproceso respeta el cliente asignado. Caso Master/St Catherine's dividido a mano (2653).
  La API de Anthropic rechazó llamadas a las 10:39 y 11:04 por saldo de créditos agotado ("credit balance too low").
  15-oct **intérprete (reglas de Joaquín)**: siempre carga aunque haya duda (sin cantidad → última del cliente o 1; producto
  no identificado → renglón con producto vacío, en duda); "planta"/"pieza" = ATADO o UNIDAD según el cliente, nunca KG;
  los encabezados ignorados no generan notas; **memoria por cliente aprende de cada confirmación (check) y corrección**
  de una línea en duda (`customer_product_memory`, source confirmacion/correccion) y manda sobre el modelo
  (`claveRenglon`: mismo texto sin números ni unidades → mismo producto/unidad, status ok).
  15-oct **A-13 · remito automático, facturación según cliente, mensajes automáticos** (ficha en
  `../asistente-vegex/AUTOMATIZACIONES.md`). E1 `f8eaa12` ficha de cliente (checks Remito/Factura por teléfono y
  administración, modo diaria/semanal/mensual/diaria con envío semanal, facturar a, tipo y condición IVA, detalle,
  precios incluyen IVA) + interruptores generales (OFF) en Bot por cliente + tablas `app_settings`, `order_snapshots`,
  `wa_outbound`, `invoice_orders`, `invoice_queue`, `message_templates`. E2 `3976cb9` resguardo del pedido original en
  la primera edición del galpón, notas del galpón, aviso de faltantes editable. E3–E6: `shared/pdf.ts` (generadores
  isomórficos; `client/src/lib/pdf.ts` re-exporta), `server/pdf-server.ts` (remito/factura/NC a Buffer, nombre
  "Remito {Cliente} {dd.mm}"), `server/ycloud.ts` (media, plantillas con header DOCUMENT, envío), `server/invoicing.ts`
  (`emitirFactura` con varios pedidos, facturar al padre, precios con IVA, fecha ARCA en hora Argentina; NC por
  diferencia), `server/automation.ts` (remito al aprobar, corte 14:00 con app_settings, viernes semanal + Black Pot,
  último día hábil mensual, cola "Facturas a emitir", envíos, plantillas), `server/blackpot-excel.ts`. Pantallas:
  /facturas-a-emitir, /configuracion/mensajes; en el pedido: estado del remito por WhatsApp + reenviar, "Emitir nota de
  crédito por $X". **Render: falta cargar `YCLOUD_API_KEY` en el .env del ERP** (sin eso, los envíos quedan en error
  "YCloud no configurado"). `/ejemplo.pdf` es el documento de ejemplo para las plantillas.
  Prueba 15/10 con PRUEBA (167) desde la máquina local con la key de YCloud del bot: pedido 2590 aprobado → remito
  "Remito PRUEBA 15.10.pdf" enviado al número de Joaquín (documento libre, dentro de 24 h) con aviso de faltantes;
  factura 921 enviada como documento de prueba; PRUEBA en modo diaria → ítem #2 en "Facturas a emitir" (aprobarlo
  emite una Factura B real a PRUEBA). 8 plantillas con documento creadas en Meta (`va_*_v1`), todas PENDING.
  **Pendiente de Joaquín:** `YCLOUD_API_KEY` en Render (ERP); marcar los checks Remito/Factura por cliente (hoy solo
  PRUEBA tiene); revisar modos de facturación asignados (33 clientes: 21 diaria, 12 diaria con envío semanal); prender
  los interruptores cuando quiera. Nadie quedó con "precios incluyen IVA" en sí.
  14-oct **intake idempotente**: `POST /api/orders/intake` con un `intakeLogId` que ya tiene `order_id` responde
  `{orderId, itemIds: [], yaCargado: true}` sin cargar líneas. Causa: el bot procesó dos veces el mismo mensaje de
  Brick Towers Del Viso (ciclos de reproceso solapados, ya con mutex) y el borrador 67 del 14/10 quedó con cada
  renglón duplicado; se borraron las 21 líneas repetidas a mano (ids 34206-34227).
  14-oct **`GET /api/wa-questions/open?phone&all=1`**: todas las preguntas abiertas de un teléfono (el equipo tiene
  varias a la vez y el agente elige cuál responde el mensaje).
  14-oct **Stock**: al buscar por nombre aparecen también los productos en cero, con etiqueta "Sin stock" y la fila
  desplegable de últimas compras / costos por proveedor (solo presentación; sin texto en el buscador se siguen
  ocultando). Un producto en cero se muestra una sola vez aunque tenga varias unidades base activas (`65e7f91`).
  Quedan 4 productos activos que no aparecen ni buscando porque no tienen unidad base activa:
  ACEITE OLIVA X2LT, ANANA, HINOJO, NARANJA JUGO.
  **Deuda de datos detectada (14/10):** 48 productos activos tienen 2 o 3 filas base activas (KG y UNIDAD, ATADO y
  KG…) cuando la regla es una fila base por producto; algunos tienen stock en dos unidades a la vez (REMOLACHA
  ATADO 14 + KG 7,3). Pide una limpieza por producto con Joaquín (qué unidad es la base, pasar el stock, desactivar
  la otra). No se tocó.
  14-oct **Bot por cliente**: filtro "Todos / Sin teléfono" (con cantidades) para ir cargando los números de pedido.
  14-oct **dudas del bot en el detalle del pedido**: lista numerada "Dudas del bot" debajo de Notas; la fila va en
  amarillo con "duda N"; el check la confirma al instante (optimista). la línea con `parse_status = 'duda'` sale en amarillo y un check verde "está bien así" (`PATCH /api/orders/:id/items/:itemId` con
  `parseStatus: "ok"`). Editar cantidad, unidad o producto de esa línea también la marca revisada. Así el
  recordatorio de las 23:00 y el chip "N dudas" dejan de contar lo que Joaquín ya revisó.
  14-oct **candado de envíos al cliente** (regla de Joaquín: nunca más de un mensaje): tabla `wa_client_sends` y
  `POST /api/wa-sent` {clave, phone, orderId, kind} → el bot reserva la clave única ANTES de mandar; `ok:false` si ya
  existía o si al mismo teléfono se le escribió hace menos de 2 min. Atómico (UNIQUE), sobrevive reinicios.
  13-oct **candado anti-repetición**: `GET /api/wa-inbox/confirmada?phone&orderId` devuelve la última confirmación
  ("pedido recibido"/"producto agregado") que el bot le mandó a ese teléfono por ese pedido según `wa_inbox`; el agente
  lo consulta antes de escribirle al cliente. Motivo: a Colegio St. Matthews le llegaron 4 "pedido recibido" por un reproceso solapado.
  12-oct **A-12** (`d208163`): tabla `wa_questions` + endpoints `/api/wa-questions*` para que el bot
  pregunte las dudas (al cliente o al equipo) y aplique la respuesta sobre el borrador; `/interpret`
  devuelve `dudaType`, `/intake` devuelve `itemIds`. Vista "Bot por cliente" lista solo los clientes elegidos.
  12-oct: **`customers.bot_activo`** ("Bot activo" en la ficha y badge en la lista): el agente actúa en ACTIVO
  solo para esos clientes. Cliente PRUEBA (167) con el número de Joaquín.
- 11-oct `b2f04ba` **A-04 · IA en Carga Pedido** (desplegado y verificado: tabla creada en prod a los ~2 min,
  endpoint responde 401 sin sesión). `POST /api/orders/interpret`
  (`server/interpret-order.ts`: Anthropic, `ANTHROPIC_MODEL` default `claude-sonnet-5-5`, structured outputs,
  caché 1 h del catálogo, timeout 30 s + 1 reintento, reglas validadas en el server). Tabla nueva `order_intake_logs`.
  `intake.tsx`: IA con fallback al parser local (banner "IA no disponible"), dudas en amarillo + candidatos,
  ignorados, aviso multi-local, nota precargada, foto. Merge/replace, precios, stock: sin cambios.
  **Prueba offline (40 pedidos del grupo de WhatsApp, historial cortado antes del mensaje):** 75,1 % de líneas
  iguales (producto+unidad+cantidad), 13,8 % con producto bien y unidad/cantidad distinta, 25,9 % dudas,
  mediana 5,4 s, USD 0,018 por pedido.
  **Ajuste de variantes (mismo día, segundo commit):** si el cliente no aclara la variante (anco, palta,
  naranja…), va la que más se repite en sus últimos 5 pedidos con ese producto (empate → la más reciente) y la
  línea queda **ok**; solo es duda si nunca compró ninguna variante. El modelo devuelve `dudaType` y el server
  fuerza "ok" en las dudas de variante con historial. Misma prueba: dudas **25,9 % → 13,8 %**, iguales 76,9 %,
  USD 0,022 por pedido (el historial ahora lleva las últimas 5 fechas por producto).
  **Ojo con la métrica:** comparar contra el pedido final NO mide variantes ni unidades pesadas (la variante
  final cambia según lo que se compra; "1 atado de verdeo" se carga como KG pesado). La métrica que vale es
  `order_intake_logs`: propuesta (`proposal`) vs lo que se creó (`final`).
- 08-oct `1385258` CC: sin tope de 500 pedidos al calcular pendientes.
- 07-oct `09fda70` Carga de pedido: el servidor decide el precio; la vista previa rebusca al corregir producto.
- 02-oct `ca8a6e1` Clientes: IVA desde una fecha (`customers.iva_since`).
- 30-sep Pedidos/costos: recálculo de `orders.total` al propagar precios de grupo; stock en una sola unidad por producto + alertas al cargar compras.
- 28/29-sep Grupos de precio nuevos: PLANTA COLEGIOS + COLEGIO SIMBRON · BORGO + NISI MASA · BRASOV + ENTRE BRASAS.
- 21-sep Pedidos: subtotal atómico + lock `FOR UPDATE`; facturas modo agrupado/detallado; CC: diferencia de cobro para cerrar pagos.
- 15-sep Compras: borrar el pago automático vinculado al eliminar una compra.

## En curso / próximo
- A-04 recién desplegado: **verificar en producción** (ver "Verificaciones manuales"). Descartado: pasarle el
  stock al modelo (no se trabaja con stock; la variante final cambia según lo que se compra).
- **Automatizaciones (Asistente Vegex): desde el 11-oct se debaten e implementan en ESTA sesión.** Fichas en
  `../asistente-vegex/AUTOMATIZACIONES.md` (solo se implementan fichas `decidida`); reglas en su `CLAUDE.md`.
- **A-01 (días de entrega)**: últimos 90 días (sin históricos ni cancelados): Lun 150 · Mar 191 · Mié 100 ·
  Jue 59 · Vie 280 · Sáb 1 · Dom 0 pedidos.
- Próximo sugerido: **Caja Paso 2 (MP automático)**, que sigue abierto desde julio.

## Datos que conviene saber (medidos el 2026-10-11)
- `product_units.is_active` NO refleja lo vendible: desde la consolidación de stock, los envases quedaron
  inactivos pero se venden (PAPA LAVADA en BOLSA: 488 líneas en 180 días; 69 de 264 pares producto-unidad
  vendidos están "inactivos"). Para "unidades disponibles" usar activas ∪ vendidas en 180 días
  (`storage.getActiveCatalogWithUnits`). Ojo: el aviso "unidad nueva" del intake usa `/api/products/stock`.
- El texto completo pegado en /intake no se guardaba (solo `order_items.raw_product_name`, el fragmento de
  producto). Desde A-04 queda en `order_intake_logs.raw_text` cuando se usa la IA.
- En el grupo de WhatsApp el cliente va en la **primera línea** del mensaje (texto libre). Hay encabezados sin
  cliente en el ERP: "colegio sworn (Virrey del Pino)", "Verazzi", "Colegio san xavier", "Fabric sushi Gorriti",
  "Washington Lacroze 1973", "Sourhex"; "Hogar" es ambiguo (San Marino / Cardales).

## Pendiente — Caja (orden acordado)
- **Paso 2 · Mercado Pago al disponible — ABIERTO.** El saldo del sistema no coincide con la app de MP.
  Causa raíz: `mpDelta` suma por `date_created`, MP libera por `money_release_date`.
  Sub-bugs diagnosticados y **no aplicados**: (1) no filtra `status` (cuenta authorized/pending);
  (2) fecha UTC en el front (salta después de ~21 hs); (3) monto gross±fee en vez de `transaction_details`;
  (4) `isOutgoing` mal para pagos a comercio/QR/peajes (se suman como ingreso).
  Joaquín quiere **sincronización automática**: no proponer `saldo_base` manual como primera opción.
- **Paso 3 · Galicia por extracto — HECHO** (jun-jul: upload CSV, categorización, cruce de cheques, nuevo formato CSV).
- **Paso 4 · Marcar transferencias internas** ("Banco propio") para que no inflen ingresos (~$5M) — ABIERTO.
- **Paso 5 · Conciliar los tres sistemas paralelos** + doble conteo payments vs caja_movements (M7) — ABIERTO.

## Pendiente — Otros
- **Migraciones**: regla nueva: un arreglo de datos no va en `migrate.ts`; se corre aparte, una vez, con verificación.
  Menor, sin tocar: la FK de `order_intake_logs` se borra y se recrea en cada arranque (es esquema, no cambia datos).
- **Impuestos (próximo):** Bloques A y B hechos. Falta el Bloque C (Retenciones), espera el OK de Joaquín. Saldos iniciales
  al 30/11 en 0 hasta que Joaquín los tenga (pantalla "Cargar saldos iniciales" lista).
- **Performance**: latencia por server (Render) y base (Supabase São Paulo) en regiones distintas.
  Decisión pendiente: mover el server a São Paulo. Después: `Promise.all` en `getDashboardStats`, batch en `approveOrder`.
- **Cheques**: el pago con múltiples cheques ya existe (25-jun) y el composer multi-método (28-jun) — confirmar que cubre lo que faltaba.
  Actualizar el registro de cheques cargados (impacta "Cheques en cartera" / "Cheques emitidos" de Caja).
- **Auditoría (no críticos)**: M8 schema drift (`obligacion_pagos` solo en migrate.ts) · M5 timing async ·
  C2 ledger mezcla kg y bultos · menores (storage.ts ~5.7k líneas, bundle sin code-splitting, `/debug`, console.logs).
- Cambiar contraseñas por defecto de admin y Juan; no hay "cambiar contraseña" en la UI.

## Verificaciones manuales (las hace Joaquín)
- (17-dic fechas) En la CC del cliente del pago 623, el saldo de diciembre tiene que coincidir con la suma de sus remitos
  pendientes; el cobro de $298.420 aparece en abril. Cargar un cobro y un pago a proveedor normales para ver que no los frene.
- (17-dic Impuestos, Bloque C) Impuestos → "Retenciones": arrastrar el PDF de un certificado real que todavía no esté
  cargado, revisar lo leído (cliente, impuesto, número, monto) y guardar; ver que baje la CC de ese cliente y aparezca con
  "PDF". Si la retención ya estaba cargada a mano en la CC, tiene que ofrecer "Es esta: vincular PDF". En una retención
  sin certificado, "Subir PDF". Probar "Descargar todas en un PDF". Mirarlo en el celular.
- (17-dic Impuestos, Bloque B) Impuestos → "Facturas recibidas": revisar la tabla de proveedores contra lo que sabés
  (comprado, facturado, lo que falta). Cargar una factura en PDF de un proveedor ("+ Cargar") y una foto desde el celular
  ("Sacar foto": mover las esquinas, "Escanear"); confirmar que aparece "Ver PDF" y que "Descargar facturas del mes" trae la
  portada y los PDF. Probar "Elegir órdenes de compra" en una factura y después "Quitar imputación". Cuando tengas los
  saldos al 30/11, cargarlos en "Cargar saldos iniciales". Revisar en el Resumen la línea verde y "Facturas que te deben".
- (17-dic Impuestos, Bloque A) Entrar a Impuestos (menú, después de "Facturas a emitir") → "Subir archivos de ARCA" →
  subir los dos CSV de Mis Comprobantes (emitidos y recibidos). Tiene que decir 171 comprobantes y 16 comprobantes, y
  preguntar solo por DIAZ CAROLINA. Elegir qué es (o "Terminar después": el botón queda con "!"). Revisar que el Resumen dé
  como la maqueta. Mirarlo también en el celular. **Variables de Storage (para el Bloque B, todavía no se usan):**
  `SUPABASE_URL` ya existe en el Secret File como respaldo de la conexión a la base (`server/db.ts`): no pisarla con la URL
  https del proyecto. Definir los nombres antes del Bloque B.
- (17-dic Impuestos) Confirmar con administración la retención de Ganancias de $30.910 del 15/12 del cliente 76: hoy
  NO resta en su CC (se cargó con el botón "+ Retención", que no anda). Si es real, cargarla desde el modal de cobro de esa
  CC como retención de Ganancias (o con "+ Retención", que desde el 17-dic ya resta en el saldo).
  Leer `docs/AUDITORIA-IMPUESTOS.md` y responder las preguntas del §13.
- (17-dic migraciones) En un pedido de una sede de BLACK POT, confirmar que los precios sugeridos ya no salen de pedidos de
  colegios de FOOD FOR STUDY (y al revés). Al crear una sede nueva de BLACK POT, verla en Grupos de precio dentro de BLACK POT.
- (29-oct rendimiento) Aprobar un pedido real grande desde la pantalla y confirmar que tarda ~1 s y que el remito por
  WhatsApp llega igual (cuando Meta destrabe la cuenta). Subir a YCloud la documentación que pide Meta (cuenta bloqueada
  desde el 25/10). El evento `whatsapp.message.updated` ya está suscripto en el webhook del bot (29/10, por API).
- **A-01**: Clientes → editar uno → aparece "Teléfonos de pedido" (agregar, editar, borrar). Menú "Números por
  asignar" abre vacío. Pedidos muestra chip "WhatsApp"/"N dudas" cuando el bot cargue algo. El rol operator ya
  no tiene acceso total (solo el bot, por token).
- **A-04**: en /intake pegar un pedido real de WhatsApp → "Analizar pedido" tiene que mostrar "Interpretado por IA"
  (si sale el banner amarillo "IA no disponible", falta `ANTHROPIC_API_KEY` en el Secret File de Render).
  Probar: una duda → elegir candidato o "Confirmar"; subir una foto de pedido; crear el pedido y ver que la
  nota precargada quedó en el pedido. Un pedido con dos locales tiene que mostrar el aviso naranja.
- Login como Juan (vendedor) → `/caja` redirige bien. `operador@erp.com` deshabilitado. Vista galpón OK.
- Costo promedio en una compra con stock existente; edición de peso en galpón actualiza costo.
- Hoja de armado no parte pedidos entre páginas y muestra Nº de remito.

## Decisiones tomadas (no re-discutir)
- Costo = WMA; FIFO y botón "Recalcular costos" eliminados; no se resincronizan costos viejos.
- `/v1/account/balance` de MP no sirve con esta credencial; el saldo sale de movimientos.
- Bolsa FV: se cobra y factura, costo $0, no descuenta stock.
- Revalidación de cuenta por request con caché de 8 s (trade-off aceptado).
- Se trabaja sobre `main` con deploy directo; `develop` abandonada.
- A-04: el modelo propone, el servidor valida; una línea con unidad no vendible, sin cantidad o sin producto
  activo siempre queda "duda". En la vía IA no se pisa la unidad con unit-history ni localStorage.

## Higiene pendiente del repo
- `enero.xlsx` está commiteado en el repo (datos del negocio). Evaluar sacarlo del tracking.
- `replit.md` está desactualizado (dice Replit/Neon). Reemplazado por `CLAUDE.md`.
