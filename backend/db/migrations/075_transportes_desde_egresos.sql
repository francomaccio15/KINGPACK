-- KINGPACK — Migración 075: la solapa Transporte lee los fletes de Egresos
--
-- Los transportistas se venían cargando como subrubros del rubro "Transporte de
-- carga" en Egresos. Cada transporte queda atado a su subrubro y su cuenta
-- corriente se arma EN VIVO con:
--   · cada egreso del subrubro            → cargo (debe = total)
--   · cada egreso_pago de esos egresos    → pago  (haber = monto)
--   · egreso 'pagado' sin pagos detallados (pagado por caja, redondeo, etc.)
--                                         → pago por la diferencia
--   · los movimientos manuales del módulo (movimientos_transporte)
-- Se sigue cargando solo en Egresos: nada se duplica. Pedido de Maxi 30/11/2026.

ALTER TABLE transportes
  ADD COLUMN IF NOT EXISTS subrubro_gasto_id UUID REFERENCES subrubro_gastos(id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_transportes_subrubro
  ON transportes(subrubro_gasto_id) WHERE subrubro_gasto_id IS NOT NULL AND deleted_at IS NULL;

-- Un transporte por cada subrubro de "Transporte de carga" (tal cual se llaman).
INSERT INTO transportes (razon_social, subrubro_gasto_id)
SELECT sg.nombre, sg.id
FROM subrubro_gastos sg
JOIN rubros_gastos rg ON rg.id = sg.rubro_id AND rg.nombre = 'Transporte de carga'
WHERE NOT EXISTS (SELECT 1 FROM transportes t WHERE t.subrubro_gasto_id = sg.id AND t.deleted_at IS NULL);

CREATE OR REPLACE VIEW vw_movimientos_transporte AS
SELECT m.id, m.transporte_id, m.tipo, m.debe, m.haber, m.fecha, m.descripcion, m.medio_pago,
       m.created_at, 'manual'::text AS origen, NULL::uuid AS egreso_id
FROM movimientos_transporte m
UNION ALL
-- Fletes cargados en Egresos
SELECT e.id, t.id, 'pedido', e.total, 0,
       e.fecha_emision::timestamptz, COALESCE(NULLIF(TRIM(e.descripcion), ''), 'Flete'), NULL,
       e.created_at, 'egreso', e.id
FROM transportes t
JOIN egresos e ON e.subrubro_gasto_id = t.subrubro_gasto_id AND e.deleted_at IS NULL
WHERE t.subrubro_gasto_id IS NOT NULL
UNION ALL
-- Pagos de esos egresos
SELECT ep.id, t.id, 'pago', 0, ep.monto,
       ep.fecha_pago, COALESCE(NULLIF(TRIM(ep.observaciones), ''), 'Pago ' || COALESCE(NULLIF(TRIM(e.descripcion), ''), 'flete')),
       mp.nombre, ep.fecha_pago, 'egreso', e.id
FROM transportes t
JOIN egresos e       ON e.subrubro_gasto_id = t.subrubro_gasto_id AND e.deleted_at IS NULL
JOIN egreso_pagos ep ON ep.egreso_id = e.id
LEFT JOIN medios_pago mp ON mp.id = ep.medio_pago_id
WHERE t.subrubro_gasto_id IS NOT NULL
UNION ALL
-- Egresos marcados pagados sin el detalle completo de pagos
SELECT md5(e.id::text || ':sin-detalle')::uuid, t.id, 'pago', 0, e.total - COALESCE(p.pagado, 0),
       e.fecha_emision::timestamptz, 'Pagado (sin detalle de pago)', NULL,
       e.created_at + INTERVAL '1 second', 'egreso', e.id
FROM transportes t
JOIN egresos e ON e.subrubro_gasto_id = t.subrubro_gasto_id AND e.deleted_at IS NULL
LEFT JOIN (SELECT egreso_id, SUM(monto) pagado FROM egreso_pagos GROUP BY 1) p ON p.egreso_id = e.id
WHERE t.subrubro_gasto_id IS NOT NULL
  AND e.estado_pago = 'pagado'
  AND e.total - COALESCE(p.pagado, 0) > 0.005;
