-- KINGPACK — Migración 074: Logística y distribución entra al prorrateo 15/85
--
-- Igual que Transporte de carga (mig 073): 15% Huaico / 85% Laprida, solo
-- para el resultado por sucursal. Pedido de Maxi, 30/11/2026.

INSERT INTO prorrateo_sucursal (rubro_id, sucursal_id, porcentaje)
SELECT rg.id, s.id, r.pct
FROM (VALUES ('Huaico', 15), ('Laprida', 85)) r(sucursal, pct)
JOIN sucursales s     ON s.nombre  = r.sucursal
JOIN rubros_gastos rg ON rg.nombre = 'Logística y distribución'
ON CONFLICT DO NOTHING;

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
