-- KINGPACK — Migración 073: prorrateo de gastos entre sucursales (solo resultado)
--
-- Algunos gastos se cargan (y se pagan) en una sucursal pero, para el estado de
-- resultados, se reparten entre las dos. Esto NO toca el egreso, su pago, la CC
-- del proveedor ni la caja/banco: es solo una regla de imputación que leen los
-- reportes de resultado cuando se filtra por sucursal.
--
-- Cada regla apunta a UN nivel: subrubro, rubro o categoría de resultado. Gana
-- el nivel más específico que tenga reglas (subrubro > rubro > categoría). Los
-- porcentajes de un mismo alcance tienen que sumar 100.
--
-- Reglas pedidas por Maxi (30/11/2026):
--   Honorarios Sistemas            35% Huaico / 65% Laprida
--   Transporte de carga (rubro)    15% Huaico / 85% Laprida
--   Monotributo                    100% Huaico
--   Monotributo Norma Hinojosa     100% Huaico
--   FINANCIEROS (categoría)        10% Huaico / 90% Laprida
--   Crédito Huaico                 100% Huaico (pisa a FINANCIEROS)
--   Sueldo Jime Torres             100% Huaico

CREATE TABLE IF NOT EXISTS prorrateo_sucursal (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  categoria_resultado_id UUID REFERENCES categorias_resultado(id) ON DELETE CASCADE,
  rubro_id               UUID REFERENCES rubros_gastos(id)        ON DELETE CASCADE,
  subrubro_id            UUID REFERENCES subrubro_gastos(id)      ON DELETE CASCADE,
  sucursal_id            UUID NOT NULL REFERENCES sucursales(id),
  porcentaje             NUMERIC(5,2) NOT NULL CHECK (porcentaje > 0 AND porcentaje <= 100),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (num_nonnulls(categoria_resultado_id, rubro_id, subrubro_id) = 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_prorrateo_alcance
  ON prorrateo_sucursal (COALESCE(subrubro_id, rubro_id, categoria_resultado_id), sucursal_id);

-- Subrubros de monotributo (hoy el monotributo caía en "Impuestos nacionales").
INSERT INTO subrubro_gastos (nombre, rubro, rubro_id)
SELECT v.nombre, rg.nombre, rg.id
FROM (VALUES ('Monotributo'), ('Monotributo Norma Hinojosa')) v(nombre)
JOIN rubros_gastos rg ON rg.nombre = 'Impuestos pagados'
ON CONFLICT (nombre) DO NOTHING;

-- Reglas
INSERT INTO prorrateo_sucursal (subrubro_id, rubro_id, categoria_resultado_id, sucursal_id, porcentaje)
SELECT sg.id, rg.id, cr.id, s.id, r.pct
FROM (VALUES
  ('sub',   'Honorarios Sistemas',        'Huaico',  35),
  ('sub',   'Honorarios Sistemas',        'Laprida', 65),
  ('rubro', 'Transporte de carga',        'Huaico',  15),
  ('rubro', 'Transporte de carga',        'Laprida', 85),
  ('sub',   'Monotributo',                'Huaico', 100),
  ('sub',   'Monotributo Norma Hinojosa', 'Huaico', 100),
  ('cat',   'FINANCIEROS',                'Huaico',  10),
  ('cat',   'FINANCIEROS',                'Laprida', 90),
  ('sub',   'Crédito Huaico',             'Huaico', 100),
  ('sub',   'Sueldo Jime Torres',         'Huaico', 100)
) r(nivel, nombre, sucursal, pct)
JOIN sucursales s ON s.nombre = r.sucursal
LEFT JOIN subrubro_gastos      sg ON r.nivel = 'sub'   AND sg.nombre = r.nombre
LEFT JOIN rubros_gastos        rg ON r.nivel = 'rubro' AND rg.nombre = r.nombre
LEFT JOIN categorias_resultado cr ON r.nivel = 'cat'   AND cr.nombre = r.nombre
WHERE num_nonnulls(sg.id, rg.id, cr.id) = 1
ON CONFLICT DO NOTHING;

-- Cada alcance tiene que sumar 100%.
DO $$
DECLARE malo TEXT;
BEGIN
  SELECT string_agg(alcance::text || '=' || tot::text, ', ') INTO malo
  FROM (SELECT COALESCE(subrubro_id, rubro_id, categoria_resultado_id) alcance, SUM(porcentaje) tot
          FROM prorrateo_sucursal GROUP BY 1 HAVING SUM(porcentaje) <> 100) x;
  IF malo IS NOT NULL THEN
    RAISE EXCEPTION 'prorrateo_sucursal: alcances que no suman 100: %', malo;
  END IF;
END $$;

-- Una fila por (egreso, sucursal imputada). Sin regla → una sola fila con la
-- sucursal y el total del egreso. Σ monto por egreso = total del egreso.
CREATE OR REPLACE VIEW egresos_imputados AS
WITH base AS (
  SELECT e.id, e.subrubro_gasto_id, e.fecha_emision, e.tipo_operacion, e.deleted_at,
         e.sucursal_id, e.total, sg.rubro_id, rg.categoria_resultado_id,
         CASE
           WHEN EXISTS (SELECT 1 FROM prorrateo_sucursal p WHERE p.subrubro_id = e.subrubro_gasto_id) THEN 'sub'
           WHEN EXISTS (SELECT 1 FROM prorrateo_sucursal p WHERE p.rubro_id = sg.rubro_id) THEN 'rubro'
           WHEN EXISTS (SELECT 1 FROM prorrateo_sucursal p WHERE p.categoria_resultado_id = rg.categoria_resultado_id) THEN 'cat'
         END AS nivel
  FROM egresos e
  LEFT JOIN subrubro_gastos sg ON sg.id = e.subrubro_gasto_id
  LEFT JOIN rubros_gastos   rg ON rg.id = sg.rubro_id
)
SELECT b.id, b.subrubro_gasto_id, b.fecha_emision, b.tipo_operacion, b.deleted_at,
       b.sucursal_id AS sucursal_origen_id,
       p.sucursal_id,
       ROUND(b.total * p.porcentaje / 100, 2) AS monto,
       p.porcentaje,
       b.total
FROM base b
JOIN prorrateo_sucursal p
  ON (b.nivel = 'sub'   AND p.subrubro_id            = b.subrubro_gasto_id)
  OR (b.nivel = 'rubro' AND p.rubro_id               = b.rubro_id)
  OR (b.nivel = 'cat'   AND p.categoria_resultado_id = b.categoria_resultado_id)
UNION ALL
SELECT b.id, b.subrubro_gasto_id, b.fecha_emision, b.tipo_operacion, b.deleted_at,
       b.sucursal_id, b.sucursal_id, b.total, 100::numeric(5,2), b.total
FROM base b
WHERE b.nivel IS NULL;
