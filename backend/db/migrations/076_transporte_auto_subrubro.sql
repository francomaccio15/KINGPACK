-- KINGPACK — Migración 076: crear el transporte solo al crear el subrubro
--
-- Al crear un subrubro bajo el rubro "Transporte de carga" (o moverlo ahí) se
-- crea el transporte vinculado (mig 075). Si se renombra el subrubro y el
-- transporte todavía tenía el mismo nombre, se renombra también.
-- Pedido de Maxi, 30/11/2026.

CREATE OR REPLACE FUNCTION fn_subrubro_crea_transporte() RETURNS trigger AS $$
BEGIN
  IF NEW.rubro_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM rubros_gastos rg WHERE rg.id = NEW.rubro_id AND rg.nombre = 'Transporte de carga')
     AND NOT EXISTS (SELECT 1 FROM transportes t WHERE t.subrubro_gasto_id = NEW.id AND t.deleted_at IS NULL)
  THEN
    INSERT INTO transportes (razon_social, subrubro_gasto_id) VALUES (NEW.nombre, NEW.id);
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.nombre IS DISTINCT FROM OLD.nombre THEN
    UPDATE transportes
       SET razon_social = NEW.nombre, updated_at = NOW()
     WHERE subrubro_gasto_id = NEW.id AND deleted_at IS NULL AND razon_social = OLD.nombre;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_subrubro_crea_transporte ON subrubro_gastos;
CREATE TRIGGER trg_subrubro_crea_transporte
  AFTER INSERT OR UPDATE OF rubro_id, nombre ON subrubro_gastos
  FOR EACH ROW EXECUTE FUNCTION fn_subrubro_crea_transporte();
