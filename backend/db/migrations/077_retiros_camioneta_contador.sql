-- KINGPACK — Migración 077: crédito de la camioneta y contador pasan a Retiros Maxi
--
-- Decisión de Maxi (30/11/2026): el crédito bancario de la camioneta y los
-- honorarios del contador dejan de ser gasto operativo y son retiros de Maxi.
-- Se mueve el subrubro entero (todo el historial). No cambia el resultado
-- acumulado: los retiros también se restan, solo que debajo de la utilidad.
-- Honorarios Sistemas queda como gasto operativo (35/65, mig 073).

UPDATE subrubro_gastos sg
   SET rubro_id = rg.id,
       rubro    = rg.nombre,
       nombre   = v.nuevo
  FROM (VALUES
         ('Crédito bancario camioneta',  'Retiro Maxi: crédito camioneta'),
         ('Honorarios Contador Público', 'Retiro Maxi: honorarios contador')
       ) v(viejo, nuevo),
       rubros_gastos rg
 WHERE sg.nombre = v.viejo
   AND rg.nombre = 'Retiros mensuales';
