const express = require('express');
const { pool } = require('../config/db');
const { sucursalEfectiva, requireRol } = require('../middleware/auth');
const { validarListaCheques, buscarDuplicado } = require('../services/cheques-validacion');
const { registrarMovimientoBancario, revertirMovimientosBancarios, resolverCuentaCobro } = require('../services/movimientos-bancarios');

const router = express.Router();

const arsFmt = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 2 });
const fmtMoneda = (v) => arsFmt.format(parseFloat(v) || 0);

// Recalcula la columna `saldo` (saldo acumulado por renglón) de toda la cuenta
// corriente de un cliente en orden cronológico. Se usa después de editar un
// movimiento (ej: el monto de un pago), donde los saldos posteriores quedan
// desfasados. La base arranca en el saldo inicial del cliente más sus
// correcciones, igual que el cálculo del saldo actual.
async function recomputarSaldosCliente(client, cliente_id) {
  const { rows: [base] } = await client.query(
    `SELECT COALESCE(c.saldo_inicial, 0) + COALESCE(cs.total_correcciones, 0) AS base
       FROM clientes c
       LEFT JOIN (SELECT cliente_id, SUM(monto) AS total_correcciones
                    FROM correcciones_saldo_cliente GROUP BY cliente_id) cs
         ON cs.cliente_id = c.id
      WHERE c.id = $1`,
    [cliente_id]
  );
  let saldo = parseFloat(base?.base ?? '0');
  const { rows: movs } = await client.query(
    `SELECT id, debe, haber FROM cuentas_corrientes_cliente
      WHERE cliente_id = $1 ORDER BY fecha ASC, id ASC`,
    [cliente_id]
  );
  for (const m of movs) {
    saldo = parseFloat((saldo + parseFloat(m.debe) - parseFloat(m.haber)).toFixed(2));
    await client.query(
      `UPDATE cuentas_corrientes_cliente SET saldo = $1 WHERE id = $2`,
      [saldo, m.id]
    );
  }
}

// ─── GET /api/clientes/cond-iva ───────────────────────────────────────────────
router.get('/cond-iva', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT id, nombre FROM cond_iva ORDER BY nombre');
    res.json({ cond_iva: rows });
  } catch (err) { next(err); }
});

// ─── GET /api/clientes ────────────────────────────────────────────────────────
// ?q=           busca en razon_social o cuit
// ?activo=      true (default) | false | all
// ?limit=       default 200
// ?offset=      default 0
router.get('/', async (req, res, next) => {
  try {
    const { q, activo = 'true', limit = 200, offset = 0 } = req.query;

    const conditions = ['c.deleted_at IS NULL'];
    const params = [];
    let idx = 1;

    if (activo !== 'all') {
      conditions.push(`c.activo = $${idx++}`);
      params.push(activo !== 'false');
    }
    if (q && q.trim()) {
      conditions.push(`(c.razon_social ILIKE $${idx} OR c.cuit ILIKE $${idx})`);
      params.push(`%${q.trim()}%`);
      idx++;
    }
    const sucId = sucursalEfectiva(req);
    if (sucId) {
      conditions.push(`c.sucursal_default_id = $${idx++}`);
      params.push(sucId);
    }

    const where = conditions.join(' AND ');
    const countParams = [...params];

    params.push(Math.min(parseInt(limit) || 200, 5000));
    params.push(Math.max(parseInt(offset) || 0, 0));

    const [{ rows }, { rows: countRows }] = await Promise.all([
      pool.query(`
        SELECT
          c.id, c.razon_social, c.cuit, c.telefono, c.direccion, c.activo,
          c.limite_credito, c.descuento_adicional, c.saldo_inicial,
          ci.nombre                           AS cond_iva,
          lp.nombre                           AS lista_precio,
          lp.id                               AS lista_precio_id,
          suc.nombre                          AS sucursal_nombre,
          c.created_at,
          -- Saldo actual = saldo_inicial + debe - haber + correcciones
          c.saldo_inicial
            + COALESCE(SUM(cc.debe) - SUM(cc.haber), 0)
            + COALESCE(cs_agg.total_correcciones, 0)    AS saldo_actual
        FROM clientes c
        LEFT JOIN cond_iva ci        ON ci.id  = c.cond_iva_id
        LEFT JOIN listas_precios lp  ON lp.id  = c.lista_precio_id
        LEFT JOIN sucursales suc     ON suc.id = c.sucursal_default_id
        LEFT JOIN cuentas_corrientes_cliente cc ON cc.cliente_id = c.id
        LEFT JOIN (
          SELECT cliente_id, SUM(monto) AS total_correcciones
            FROM correcciones_saldo_cliente GROUP BY cliente_id
        ) cs_agg ON cs_agg.cliente_id = c.id
        WHERE ${where}
        GROUP BY c.id, ci.nombre, lp.nombre, lp.id, suc.nombre, cs_agg.total_correcciones
        ORDER BY c.razon_social
        LIMIT $${idx} OFFSET $${idx + 1}
      `, params),
      pool.query(`SELECT COUNT(*) FROM clientes c WHERE ${where}`, countParams),
    ]);

    res.json({ count: parseInt(countRows[0].count), clientes: rows });
  } catch (err) { next(err); }
});

// ─── POST /api/clientes ───────────────────────────────────────────────────────
router.post('/', async (req, res, next) => {
  try {
    const {
      razon_social, cuit, cond_iva_id, telefono, direccion,
      sucursal_default_id, lista_precio_id,
      descuento_adicional = 0,
      forzar_cuit_duplicado = false,
    } = req.body;
    // El comercial no maneja cuenta corriente: el cliente nace sin crédito ni saldo.
    const esComercial = req.usuario?.rol === 'comercial';
    const limite_credito = esComercial ? 0 : (req.body.limite_credito ?? 0);
    const saldo_inicial  = esComercial ? 0 : (req.body.saldo_inicial ?? 0);

    if (!razon_social || !cond_iva_id) {
      return res.status(400).json({ error: 'razon_social y cond_iva_id son requeridos' });
    }

    const cuitNorm = cuit?.trim() || null;

    // Se permiten clientes con CUIT repetido (misma persona/empresa con cuentas
    // separadas), pero como red de seguridad contra duplicados por tipeo se avisa
    // si el CUIT ya existe. El frontend confirma y reenvía con forzar_cuit_duplicado.
    if (cuitNorm && !forzar_cuit_duplicado) {
      const { rows: dup } = await pool.query(
        `SELECT id, razon_social FROM clientes WHERE cuit = $1 AND deleted_at IS NULL LIMIT 1`,
        [cuitNorm]
      );
      if (dup[0]) {
        return res.status(409).json({
          error: 'CUIT_DUPLICADO',
          cuit_duplicado: true,
          cliente_existente: dup[0],
          mensaje: `Ya existe el cliente "${dup[0].razon_social}" con el CUIT ${cuitNorm}. ¿Crear de todas formas?`,
        });
      }
    }

    const { rows } = await pool.query(`
      INSERT INTO clientes
        (razon_social, cuit, cond_iva_id, telefono, direccion,
         sucursal_default_id, lista_precio_id, limite_credito, descuento_adicional, saldo_inicial)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING id, razon_social, cuit, activo, created_at
    `, [
      razon_social.trim(),
      cuitNorm,
      cond_iva_id,
      telefono?.trim() || null,
      direccion?.trim() || null,
      sucursal_default_id || null,
      lista_precio_id || null,
      parseFloat(limite_credito) || 0,
      parseFloat(descuento_adicional) || 0,
      parseFloat(saldo_inicial) || 0,
    ]);

    res.status(201).json({ cliente: rows[0] });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/clientes/:id ────────────────────────────────────────────────────
router.get('/:id', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        c.*,
        ci.nombre                           AS cond_iva,
        lp.nombre                           AS lista_precio,
        suc.nombre                          AS sucursal_nombre,
        c.saldo_inicial
          + COALESCE(SUM(cc.debe) - SUM(cc.haber), 0)
          + COALESCE(cs_agg.total_correcciones, 0)    AS saldo_actual
      FROM clientes c
      LEFT JOIN cond_iva ci        ON ci.id  = c.cond_iva_id
      LEFT JOIN listas_precios lp  ON lp.id  = c.lista_precio_id
      LEFT JOIN sucursales suc     ON suc.id = c.sucursal_default_id
      LEFT JOIN cuentas_corrientes_cliente cc ON cc.cliente_id = c.id
      LEFT JOIN (
        SELECT cliente_id, SUM(monto) AS total_correcciones
          FROM correcciones_saldo_cliente GROUP BY cliente_id
      ) cs_agg ON cs_agg.cliente_id = c.id
      WHERE c.id = $1 AND c.deleted_at IS NULL
      GROUP BY c.id, ci.nombre, lp.nombre, suc.nombre, cs_agg.total_correcciones
    `, [req.params.id]);

    if (!rows[0]) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json({ cliente: rows[0] });
  } catch (err) { next(err); }
});

// ─── PUT /api/clientes/:id ────────────────────────────────────────────────────
router.put('/:id', async (req, res, next) => {
  try {
    // Aviso (no bloqueo) si se edita el CUIT hacia uno que ya usa OTRO cliente.
    const cuitNorm = typeof req.body.cuit === 'string' ? (req.body.cuit.trim() || null) : req.body.cuit;
    if (cuitNorm && !req.body.forzar_cuit_duplicado) {
      const { rows: dup } = await pool.query(
        `SELECT id, razon_social FROM clientes WHERE cuit = $1 AND id <> $2 AND deleted_at IS NULL LIMIT 1`,
        [cuitNorm, req.params.id]
      );
      if (dup[0]) {
        return res.status(409).json({
          error: 'CUIT_DUPLICADO',
          cuit_duplicado: true,
          cliente_existente: dup[0],
          mensaje: `Ya existe el cliente "${dup[0].razon_social}" con el CUIT ${cuitNorm}. ¿Guardar de todas formas?`,
        });
      }
    }

    const fields = ['razon_social','cuit','cond_iva_id','telefono','direccion',
                    'sucursal_default_id','lista_precio_id','limite_credito',
                    'descuento_adicional','activo']
      // El comercial no maneja cuenta corriente: no toca el límite de crédito.
      .filter(f => !(f === 'limite_credito' && req.usuario?.rol === 'comercial'));
    const updates = [];
    const params  = [];
    let idx = 1;

    for (const f of fields) {
      if (req.body[f] !== undefined) {
        updates.push(`${f} = $${idx++}`);
        params.push(req.body[f] === '' ? null : req.body[f]);
      }
    }

    if (!updates.length) return res.status(400).json({ error: 'Nada que actualizar' });

    params.push(req.params.id);
    const { rows } = await pool.query(
      `UPDATE clientes SET ${updates.join(', ')} WHERE id = $${idx} AND deleted_at IS NULL RETURNING id`,
      params
    );

    if (!rows[0]) return res.status(404).json({ error: 'Cliente no encontrado' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ─── GET /api/clientes/:id/movimientos ───────────────────────────────────────
router.get('/:id/movimientos', async (req, res, next) => {
  try {
    const { limit = 100, offset = 0 } = req.query;

    const [{ rows: movs }, { rows: corrs }, { rows: cliente }] = await Promise.all([
      pool.query(`
        SELECT cc.id, cc.debe, cc.haber, cc.saldo, cc.fecha, cc.origen_tipo, cc.origen_id,
               cc.medio_pago_id, mp.nombre AS medio_nombre, cc.cuenta_bancaria_id
          FROM cuentas_corrientes_cliente cc
          LEFT JOIN medios_pago mp ON mp.id = cc.medio_pago_id
         WHERE cc.cliente_id = $1
         ORDER BY cc.fecha DESC
         LIMIT $2 OFFSET $3
      `, [req.params.id, parseInt(limit), parseInt(offset)]),

      pool.query(`
        SELECT id, monto, motivo, fecha
          FROM correcciones_saldo_cliente
         WHERE cliente_id = $1
         ORDER BY fecha DESC
      `, [req.params.id]),

      pool.query(`
        SELECT saldo_inicial FROM clientes WHERE id = $1
      `, [req.params.id]),
    ]);

    res.json({
      saldo_inicial: parseFloat(cliente[0]?.saldo_inicial || 0),
      movimientos:   movs,
      correcciones:  corrs,
    });
  } catch (err) { next(err); }
});

// ─── POST /api/clientes/:id/ajuste-saldo ─────────────────────────────────────
// Ajuste manual del saldo de cuenta corriente del cliente. Registra una
// corrección firmada en correcciones_saldo_cliente:
//   tipo 'cargo'   → monto positivo  (aumenta la deuda del cliente)
//   tipo 'credito' → monto negativo  (baja la deuda / genera saldo a favor)
// Disponible para cajero y administrador.
router.post('/:id/ajuste-saldo', requireRol('cajero', 'administrador'), async (req, res, next) => {
  try {
    const { monto, tipo = 'cargo', motivo } = req.body;
    const monN = Math.abs(parseFloat(monto) || 0);
    if (monN <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
    if (tipo !== 'cargo' && tipo !== 'credito') {
      return res.status(400).json({ error: 'Tipo inválido (cargo | credito)' });
    }
    if (!motivo || !String(motivo).trim()) {
      return res.status(400).json({ error: 'El motivo es requerido' });
    }

    const { rows: cli } = await pool.query(
      'SELECT id FROM clientes WHERE id = $1 AND deleted_at IS NULL',
      [req.params.id]
    );
    if (!cli[0]) return res.status(404).json({ error: 'Cliente no encontrado' });

    const montoFirmado = tipo === 'credito' ? -monN : monN;
    await pool.query(
      `INSERT INTO correcciones_saldo_cliente (cliente_id, monto, motivo)
       VALUES ($1, $2, $3)`,
      [req.params.id, montoFirmado, String(motivo).trim()]
    );

    res.status(201).json({ ok: true });
  } catch (err) { next(err); }
});

// ─── GET /api/clientes/:id/compras-mensuales ─────────────────────────────────
// Total comprado por el cliente en cada uno de los últimos 12 meses. "Comprado"
// = ventas reales: se excluyen anuladas y preventas (presupuestos). Los meses sin
// compras vuelven en 0 para que el gráfico quede parejo.
router.get('/:id/compras-mensuales', async (req, res, next) => {
  try {
    const { rows } = await pool.query(`
      SELECT to_char(m.mes, 'YYYY-MM')      AS mes,
             COALESCE(v.total, 0)::float    AS total,
             COALESCE(v.cantidad, 0)::int   AS cantidad
        FROM generate_series(
               date_trunc('month', CURRENT_DATE) - INTERVAL '11 months',
               date_trunc('month', CURRENT_DATE),
               INTERVAL '1 month'
             ) AS m(mes)
        LEFT JOIN (
          SELECT date_trunc('month', fecha) AS mes,
                 SUM(total)  AS total,
                 COUNT(*)    AS cantidad
            FROM ventas
           WHERE cliente_id = $1
             AND deleted_at IS NULL
             AND estado NOT IN ('anulada', 'preventa')
             AND fecha >= date_trunc('month', CURRENT_DATE) - INTERVAL '11 months'
           GROUP BY 1
        ) v ON v.mes = m.mes
       ORDER BY m.mes ASC
    `, [req.params.id]);

    res.json({ meses: rows });
  } catch (err) { next(err); }
});

// ─── POST /api/clientes/:id/pagos ─────────────────────────────────────────────
// Cobro de cuenta corriente. Con cheque, el mismo cheque puede pagar a varios
// clientes a la vez (ej.: una empresa que paga lo de otra): `otros_clientes`
// trae [{ cliente_id, monto }]. Se registra UN solo cheque por el total y a cada
// cliente se le asienta su haber (y su ingreso de caja) por su parte.
router.post('/:id/pagos', async (req, res, next) => {
  try {
    const { monto, concepto, medio_pago_id, sucursal_id, cheque, cuenta_bancaria_id: cuentaPedidaId } = req.body;
    if (!monto || parseFloat(monto) <= 0) {
      return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
    }

    const otros = Array.isArray(req.body.otros_clientes) ? req.body.otros_clientes : [];
    if (otros.length && !cheque) {
      return res.status(400).json({ error: 'Solo un cobro con cheque puede repartirse entre varios clientes' });
    }
    const imputaciones = [{ cliente_id: req.params.id, monto: parseFloat(monto) }];
    for (const [i, o] of otros.entries()) {
      const ref = `Cliente adicional ${i + 1}`;
      if (!o?.cliente_id) return res.status(400).json({ error: `${ref}: falta el cliente` });
      const m = String(o.monto ?? '').trim();
      if (!(Number(m) > 0) || !/^\d+(\.\d{1,2})?$/.test(m)) {
        return res.status(400).json({ error: `${ref}: el monto debe ser mayor a 0 y con 2 decimales como máximo` });
      }
      if (imputaciones.some(x => x.cliente_id === o.cliente_id)) {
        return res.status(400).json({ error: `${ref}: el cliente está repetido` });
      }
      imputaciones.push({ cliente_id: o.cliente_id, monto: Number(m) });
    }
    const compartido  = imputaciones.length > 1;
    const totalCheque = Math.round(imputaciones.reduce((s, x) => s + x.monto, 0) * 100) / 100;

    // El cheque de una cobranza es por el monto cobrado (la suma de todas las
    // partes si se reparte): mismas reglas que el alta en Cheques (librador,
    // CUIT, físico/ECHEQ, vigencia).
    //
    // Si el cheque ya está cargado (ej.: ayer se cargó entero a otro cliente y
    // hoy aparece el resto del reparto), con `sumar_a_cheque_existente` la parte
    // de este cobro se suma a ese mismo cheque en vez de crear uno nuevo. Solo se
    // permite si sigue en cartera; si no, el 409 explica por qué.
    let chequeOk = null;
    let chequeExistente = null;
    if (cheque) {
      const v = validarListaCheques([{ ...cheque, importe: totalCheque.toFixed(2) }], 'recibido');
      if (v.error) return res.status(400).json({ error: v.error });
      chequeOk = v.cheques[0];
      const dup = await buscarDuplicado(pool, chequeOk);
      if (dup) {
        if (!req.body.sumar_a_cheque_existente || !dup.sumable) {
          return res.status(409).json({
            error: dup.mensaje,
            cheque_existente: {
              id: dup.id, importe: dup.importe, origen_nombre: dup.origen_nombre,
              estado: dup.estado, sumable: dup.sumable,
            },
          });
        }
        chequeExistente = dup;
      }
    }

    const dbClient = await pool.connect();
    try {
      await dbClient.query('BEGIN');

      // Cuenta que recibe el cobro: un QR de una sucursal con cuenta fija va ahí
      // siempre (Huaico → Mercado Pago, mig 071). Misma sucursal que la caja.
      const sucursalCobro = req.usuario?.rol === 'cajero'
        ? (req.usuario.sucursal_default_id || null)
        : (sucursal_id || req.usuario?.sucursal_default_id || null);
      const { id: cuenta_bancaria_id } = await resolverCuentaCobro(dbClient, {
        medio_pago_id, sucursal_id: sucursalCobro, cuenta_bancaria_id: cuentaPedidaId,
      });

      // ¿El medio de pago es cheque? En ese caso registramos el cheque recibido en
      // el módulo de cheques (en cartera) para poder seguir su vencimiento/estado.
      let esCheque = false;
      if (medio_pago_id) {
        const { rows: mpRows } = await dbClient.query(
          `SELECT nombre FROM medios_pago WHERE id = $1`, [medio_pago_id]
        );
        esCheque = /cheque/i.test(mpRows[0]?.nombre || '');
      }
      if (compartido && !(esCheque && chequeOk)) {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'Solo un cobro con cheque puede repartirse entre varios clientes' });
      }

      // Saldo actual de cada cliente antes del pago
      for (const imp of imputaciones) {
        const { rows: [saldoRow] } = await dbClient.query(`
          SELECT c.saldo_inicial
                 + COALESCE(SUM(cc.debe) - SUM(cc.haber), 0)
                 + COALESCE(cs_agg.total_correcciones, 0) AS saldo_actual,
                 c.razon_social
            FROM clientes c
            LEFT JOIN cuentas_corrientes_cliente cc ON cc.cliente_id = c.id
            LEFT JOIN (
              SELECT cliente_id, SUM(monto) AS total_correcciones
                FROM correcciones_saldo_cliente GROUP BY cliente_id
            ) cs_agg ON cs_agg.cliente_id = c.id
           WHERE c.id = $1 AND c.deleted_at IS NULL
           GROUP BY c.id, c.saldo_inicial, c.razon_social, cs_agg.total_correcciones
        `, [imp.cliente_id]);

        if (!saldoRow) {
          await dbClient.query('ROLLBACK');
          return res.status(404).json({ error: 'Cliente no encontrado' });
        }
        imp.razon_social = saldoRow.razon_social;
        imp.saldoDespues = (parseFloat(saldoRow.saldo_actual) || 0) - imp.monto;
      }
      const principal = imputaciones[0];

      for (const imp of imputaciones) {
        const { rows: [mov] } = await dbClient.query(`
          INSERT INTO cuentas_corrientes_cliente
            (cliente_id, debe, haber, saldo, origen_tipo, medio_pago_id, cuenta_bancaria_id)
          VALUES ($1, 0, $2, $3, 'pago', $4, $5)
          RETURNING id, haber, saldo, fecha
        `, [imp.cliente_id, imp.monto, imp.saldoDespues, medio_pago_id || null, cuenta_bancaria_id || null]);
        imp.mov = mov;
      }

      // Si hay concepto, registrar corrección de texto
      if (concepto?.trim()) {
        await dbClient.query(`
          INSERT INTO correcciones_saldo_cliente (cliente_id, monto, motivo)
          VALUES ($1, 0, $2)
        `, [req.params.id, concepto.trim()]);
      }
      // En la ficha de los demás clientes queda anotado de dónde vino el pago.
      for (const imp of imputaciones.slice(1)) {
        await dbClient.query(`
          INSERT INTO correcciones_saldo_cliente (cliente_id, monto, motivo)
          VALUES ($1, 0, $2)
        `, [imp.cliente_id,
            `Pagado con cheque ${chequeOk.banco} #${chequeOk.numero_cheque} junto a ${principal.razon_social}: ${fmtMoneda(imp.monto)}`]);
      }
      if (chequeExistente) {
        await dbClient.query(`
          INSERT INTO correcciones_saldo_cliente (cliente_id, monto, motivo)
          VALUES ($1, 0, $2)
        `, [principal.cliente_id,
            `Pagado con parte del cheque ${chequeOk.banco} #${chequeOk.numero_cheque} (cargado antes a ${chequeExistente.origen_nombre}): ${fmtMoneda(principal.monto)}`]);
      }

      // Sucursal operativa del pago. El efectivo/cheque entra en la caja del
      // OPERADOR que recibe el pago, NO en la sucursal por defecto del cliente. Un
      // cajero sólo puede mover SU propia caja, así que para cajeros se usa siempre
      // su sucursal del JWT (se ignora el sucursal_id del body, que trae la sucursal
      // default del cliente).
      const sucId = req.usuario?.rol === 'cajero'
        ? (req.usuario.sucursal_default_id || null)
        : (sucursal_id || req.usuario?.sucursal_default_id || null);

      if (esCheque && chequeExistente) {
        // El cheque ya está en cartera: se agranda su importe con esta parte y
        // queda anotado a quién se le imputó. No toca el banco (en cartera no
        // impacta; lo hará al acreditarse por el total).
        const agregado = `Sumado ${new Date().toLocaleDateString('es-AR')}: `
          + imputaciones.map(x => `${x.razon_social} ${fmtMoneda(x.monto)}`).join(' · ');
        const { rowCount } = await dbClient.query(`
          UPDATE cheques_manuales
             SET importe = importe + $1,
                 observaciones = CONCAT_WS(' — ', NULLIF(observaciones, ''), $2::text)
           WHERE id = $3 AND tipo = 'recibido' AND estado = 'en_cartera' AND deleted_at IS NULL
        `, [totalCheque, agregado, chequeExistente.id]);
        if (!rowCount) {
          await dbClient.query('ROLLBACK');
          return res.status(409).json({ error: 'El cheque ya no está en cartera: no se le puede sumar otra parte' });
        }
      } else if (esCheque && chequeOk) {
        if (!sucId) {
          await dbClient.query('ROLLBACK');
          return res.status(400).json({ error: 'No se pudo determinar la sucursal para registrar el cheque' });
        }
        // Un solo cheque por el total; si se repartió, el detalle queda en las
        // observaciones (el cliente del cheque es el que lo entregó).
        const reparto = compartido
          ? 'Repartido: ' + imputaciones.map(x => `${x.razon_social} ${fmtMoneda(x.monto)}`).join(' · ')
          : null;
        const obs = [concepto?.trim(), reparto].filter(Boolean).join(' — ') || null;
        await dbClient.query(`
          INSERT INTO cheques_manuales
            (tipo, banco, numero_cheque, fecha_emision, fecha_vencimiento,
             importe, estado, sucursal_id, cliente_id, observaciones,
             forma, modalidad, librador_cuit, librador_nombre, banco_sucursal, banco_cbu)
          VALUES ('recibido', $1, $2, $3, $4, $5, 'en_cartera', $6, $7, $8, $9, $10, $11, $12, $13, $14)
        `, [
          chequeOk.banco,
          chequeOk.numero_cheque,
          chequeOk.fecha_emision,
          chequeOk.fecha_vencimiento,
          totalCheque,
          sucId,
          req.params.id,
          obs,
          chequeOk.forma, chequeOk.modalidad, chequeOk.librador_cuit, chequeOk.librador_nombre,
          chequeOk.banco_sucursal, chequeOk.banco_cbu,
        ]);
      }

      // Registrar en caja si hay medio_pago_id y caja abierta: un ingreso por
      // cliente, cada uno atado a su movimiento de cuenta corriente.
      if (medio_pago_id && sucId) {
        const { rows: cajaRows } = await dbClient.query(
          `SELECT id FROM cajas WHERE sucursal_id = $1 AND estado = 'abierta' LIMIT 1`,
          [sucId]
        );
        if (cajaRows[0]) {
          for (const imp of imputaciones) {
            const compartidoCon = compartido
              ? 'cheque compartido con ' + imputaciones.filter(x => x !== imp).map(x => x.razon_social).join(', ')
              : null;
            const detalle = [concepto?.trim(), compartidoCon].filter(Boolean).join('; ');
            const conceptoCaja = detalle
              ? `Pago cliente — ${imp.razon_social} (${detalle})`
              : `Pago cliente — ${imp.razon_social}`;
            await dbClient.query(`
              INSERT INTO movimientos_caja
                (caja_id, tipo, concepto, monto, medio_pago_id, usuario_id, cuenta_bancaria_id,
                 origen_tipo, origen_id)
              VALUES ($1, 'ingreso', $2, $3, $4, $5, $6, 'pago_cliente', $7)
            `, [cajaRows[0].id, conceptoCaja, imp.monto, medio_pago_id, req.usuario?.id ?? null,
                cuenta_bancaria_id || null, imp.mov.id]);
          }
        }
      }

      // Si el cobro entró por transferencia, acreditar la cuenta bancaria. Va
      // fuera del bloque de caja a propósito: que la plata entre al banco no
      // depende de que haya una caja abierta en la sucursal. Un cobro repartido
      // es siempre con cheque (no acredita acá), así que hay un único cliente.
      await registrarMovimientoBancario(dbClient, {
        cuenta_bancaria_id: cuenta_bancaria_id || null,
        tipo: 'ingreso',
        monto: principal.monto,
        concepto: `Pago cliente — ${principal.razon_social}`,
        origen_tipo: 'pago_cliente',
        origen_id: principal.mov.id,
        usuario_id: req.usuario?.id ?? null,
      });

      await dbClient.query('COMMIT');
      res.status(201).json({ movimiento: principal.mov, saldo_nuevo: principal.saldoDespues });
    } catch (err) {
      await dbClient.query('ROLLBACK');
      throw err;
    } finally {
      dbClient.release();
    }
  } catch (err) { next(err); }
});

// ─── PUT /api/clientes/:id/pagos/:movId ───────────────────────────────────────
// Editar un pago ya registrado (monto y/o medio de pago). El motivo es
// OBLIGATORIO: queda como nota de equipo (campanita del admin) y como corrección
// en la ficha del cliente. Sólo cajero/administrador.
//
// • Monto solamente (sin cambiar el medio): igual que siempre — actualiza el
//   haber y avisa al admin, sin tocar caja ni banco.
// • Cambio de medio (ej.: se cargó Efectivo por error y era Transferencia):
//   revierte el impacto del medio viejo (banco por origen + su fila de caja) y
//   aplica el medio nuevo con el monto nuevo. La fila de caja del cobro se busca
//   por origen y, para los cobros viejos que no lo guardaron, por fecha+concepto.
//   Sólo se hace de forma automática si es seguro; si no, se rechaza con un
//   mensaje para que lo ajuste el admin:
//     - la caja del pago ya está cerrada,
//     - el medio nuevo es efectivo y no hay ninguna caja abierta,
//     - hay un cheque de por medio (su ciclo se maneja aparte),
//     - falta la cuenta destino de un medio bancario.
// • Cambio de cliente (`cliente_destino_id`: se le cargó el cobro a otro
//   cliente): el mismo pago pasa a la cuenta corriente del cliente correcto y
//   desaparece del historial del equivocado. La caja y el banco NO se tocan (la
//   plata entró igual); sólo se corrige el texto de sus movimientos, también
//   con la caja cerrada. No aplica a cheques (el cheque está a nombre del cliente).
router.put('/:id/pagos/:movId', requireRol('cajero', 'administrador'), async (req, res, next) => {
  const { id, movId } = req.params;
  const { monto, motivo, medio_pago_id, cuenta_bancaria_id, cliente_destino_id } = req.body;
  const montoNum = parseFloat(monto);
  const destinoId = cliente_destino_id && cliente_destino_id !== id ? String(cliente_destino_id) : null;
  if (destinoId && !/^[0-9a-f-]{36}$/i.test(destinoId)) {
    return res.status(400).json({ error: 'Cliente destino inválido' });
  }

  if (!montoNum || montoNum <= 0) {
    return res.status(400).json({ error: 'El monto debe ser mayor a 0' });
  }
  if (!motivo?.trim()) {
    return res.status(400).json({ error: 'Debe indicar el motivo de la edición' });
  }

  const dbClient = await pool.connect();
  try {
    await dbClient.query('BEGIN');

    // El movimiento a editar debe ser un pago de este cliente
    const { rows: [mov] } = await dbClient.query(`
      SELECT cc.id, cc.fecha, cc.haber, cc.medio_pago_id, cc.cuenta_bancaria_id,
             c.razon_social, mp.nombre AS medio_nombre
        FROM cuentas_corrientes_cliente cc
        JOIN clientes c ON c.id = cc.cliente_id
        LEFT JOIN medios_pago mp ON mp.id = cc.medio_pago_id
       WHERE cc.id = $1 AND cc.cliente_id = $2 AND cc.origen_tipo = 'pago'
       FOR UPDATE OF cc
    `, [movId, id]);

    if (!mov) {
      await dbClient.query('ROLLBACK');
      return res.status(404).json({ error: 'Pago no encontrado' });
    }

    const montoAnterior = parseFloat(mov.haber) || 0;

    // ¿Piden cambiar el medio (o la cuenta destino)?
    const medioNuevoId  = medio_pago_id || null;
    let cuentaNuevaId = cuenta_bancaria_id || null;
    const cambiaMedio   = medioNuevoId && medioNuevoId !== (mov.medio_pago_id || null);
    const cambiaCuenta  = medioNuevoId && medioNuevoId === (mov.medio_pago_id || null)
                          && cuentaNuevaId !== (mov.cuenta_bancaria_id || null);
    const reasignar     = cambiaMedio || cambiaCuenta;

    let detalleMedio = '';

    if (reasignar) {
      // Fila de caja del cobro, si existe. Nos dice con qué medio entró (respaldo
      // cuando el cobro histórico no guardó su medio en la cuenta corriente) y en
      // qué caja quedó. Puede NO existir: transferencia registrada sin caja abierta.
      // En ese caso el medio nuevo entra en la caja abierta del operador (igual que
      // al cobrar).
      const { rows: [cajaMovLink] } = await dbClient.query(`
        SELECT mc.id, mc.caja_id, cj.estado, mp.nombre AS caja_medio_nombre
          FROM movimientos_caja mc
          JOIN cajas cj ON cj.id = mc.caja_id
          LEFT JOIN medios_pago mp ON mp.id = mc.medio_pago_id
         WHERE mc.origen_tipo = 'pago_cliente' AND mc.origen_id = $1
      `, [movId]);

      // Cobros anteriores a que la fila de caja guardara su origen: quedaron con
      // origen_tipo/origen_id en NULL, así que hay que reconocerla por sus datos.
      // La fila se insertó en la MISMA transacción que el cobro, de modo que
      // comparten el timestamp exacto (`NOW()` es el del inicio de la transacción);
      // con eso más el concepto la identificación es unívoca. Si apareciera más de
      // una candidata no se adopta ninguna: mejor dejar la caja quieta que borrar
      // la fila equivocada.
      let cajaMov = cajaMovLink ?? null;
      if (!cajaMov) {
        const { rows: legacy } = await dbClient.query(`
          SELECT mc.id, mc.caja_id, cj.estado, mp.nombre AS caja_medio_nombre
            FROM movimientos_caja mc
            JOIN cajas cj ON cj.id = mc.caja_id
            LEFT JOIN medios_pago mp ON mp.id = mc.medio_pago_id
           WHERE mc.origen_tipo IS NULL
             AND mc.origen_id IS NULL
             AND mc.tipo = 'ingreso'
             AND mc.fecha = $1
             AND starts_with(mc.concepto, 'Pago cliente — ' || $2)
           LIMIT 2
        `, [mov.fecha, mov.razon_social]);
        if (legacy.length === 1) cajaMov = legacy[0];
      }

      // Si tiene fila de caja pero su caja ya está cerrada, no se toca (arqueo cerrado).
      if (cajaMov && cajaMov.estado !== 'abierta') {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'La caja de este cobro ya está cerrada; el cambio de medio lo tiene que ajustar el administrador.' });
      }

      // Medio viejo: el guardado en el cobro; si es un cobro histórico sin medio,
      // el de su fila de caja (si la hay).
      const medioViejoNombre = mov.medio_nombre || cajaMov?.caja_medio_nombre || '';

      // Datos del medio nuevo
      const { rows: [medioNuevo] } = await dbClient.query(
        `SELECT id, nombre, requiere_cuenta, caja_fuerte_sucursal_id FROM medios_pago WHERE id = $1`,
        [medioNuevoId]
      );
      if (!medioNuevo) {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'Medio de pago inválido' });
      }

      // Los cheques tienen su propio ciclo (cartera → depositado → acreditado):
      // no se reasignan automáticamente.
      const esChequeViejo = /cheque/i.test(medioViejoNombre);
      const esChequeNuevo = /cheque/i.test(medioNuevo.nombre || '');
      if (esChequeViejo || esChequeNuevo) {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'Los cobros con cheque se corrigen desde el módulo Cheques o por el administrador.' });
      }

      // QR de una sucursal con cuenta fija (Huaico → Mercado Pago, mig 071): la
      // sucursal es la de la caja del cobro o, si no tiene, la del operador.
      {
        let sucQR = req.usuario?.sucursal_default_id || null;
        if (cajaMov?.caja_id) {
          const { rows: [cj] } = await dbClient.query(
            `SELECT sucursal_id FROM cajas WHERE id = $1`, [cajaMov.caja_id]
          );
          sucQR = cj?.sucursal_id ?? sucQR;
        }
        ({ id: cuentaNuevaId } = await resolverCuentaCobro(dbClient, {
          medio_pago_id: medioNuevoId, sucursal_id: sucQR, cuenta_bancaria_id: cuentaNuevaId,
        }));
      }

      // El medio nuevo bancario (Transferencia por su flag; QR / Débito por nombre)
      // necesita cuenta destino.
      const requiereCuenta = medioNuevo.requiere_cuenta === true
        || /qr|tarjeta de d[eé]bito/i.test(medioNuevo.nombre || '');
      if (requiereCuenta && !cuentaNuevaId) {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'Seleccioná la cuenta que recibe el pago.' });
      }

      // Caja donde entra el medio nuevo: la misma fila de caja si el cobro ya la
      // tenía; si no, la caja abierta del operador (un cajero sólo mueve la suya,
      // igual que al cobrar). Un medio bancario no necesita caja: va contra el banco.
      let cajaDestinoId = cajaMov?.caja_id ?? null;
      if (!cajaDestinoId) {
        const sucId = req.usuario?.sucursal_default_id || null;
        if (sucId) {
          const { rows: [cajaAbierta] } = await dbClient.query(
            `SELECT id FROM cajas WHERE sucursal_id = $1 AND estado = 'abierta' LIMIT 1`,
            [sucId]
          );
          cajaDestinoId = cajaAbierta?.id ?? null;
        }
      }

      // El efectivo tiene que caer en una caja abierta; si no hay, no se puede
      // registrar el cambio. Un medio bancario sí (va contra el banco).
      if (!requiereCuenta && !cajaDestinoId) {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'No hay una caja abierta para registrar el efectivo del cambio de medio; abrí la caja o que lo ajuste el administrador.' });
      }

      // ── Revertir el impacto del medio VIEJO ──────────────────────────────────
      // Banco: borra los movimientos bancarios del pago y devuelve el saldo.
      await revertirMovimientosBancarios(dbClient, 'pago_cliente', movId);
      // Caja: borra la fila del pago si existía (arqueo se recalcula al cierre).
      if (cajaMov) {
        await dbClient.query(`DELETE FROM movimientos_caja WHERE id = $1`, [cajaMov.id]);
      }

      // ── Aplicar el medio NUEVO con el monto nuevo ───────────────────────────
      const conceptoCaja = `Pago cliente — ${mov.razon_social} (medio corregido)`;
      const cuentaCajaMov = requiereCuenta ? cuentaNuevaId : null;
      if (cajaDestinoId) {
        await dbClient.query(`
          INSERT INTO movimientos_caja
            (caja_id, tipo, concepto, monto, medio_pago_id, usuario_id, cuenta_bancaria_id,
             origen_tipo, origen_id)
          VALUES ($1, 'ingreso', $2, $3, $4, $5, $6, 'pago_cliente', $7)
        `, [cajaDestinoId, conceptoCaja, montoNum, medioNuevoId, req.usuario?.id ?? null,
            cuentaCajaMov, movId]);
      }

      // Si el medio nuevo va contra el banco, acreditar la cuenta.
      if (requiereCuenta) {
        await registrarMovimientoBancario(dbClient, {
          cuenta_bancaria_id: cuentaNuevaId,
          tipo: 'ingreso',
          monto: montoNum,
          concepto: `Pago cliente — ${mov.razon_social} (medio corregido)`,
          origen_tipo: 'pago_cliente',
          origen_id: movId,
          usuario_id: req.usuario?.id ?? null,
        });
      }

      // Guardar el nuevo medio/cuenta en el propio pago.
      await dbClient.query(
        `UPDATE cuentas_corrientes_cliente
            SET haber = $1, medio_pago_id = $2, cuenta_bancaria_id = $3
          WHERE id = $4`,
        [montoNum, medioNuevoId, cuentaCajaMov, movId]
      );

      detalleMedio = ` Medio: ${medioViejoNombre || '—'} → ${medioNuevo.nombre}.`;
    } else {
      // Sólo monto: no toca caja ni banco (comportamiento de siempre).
      await dbClient.query(
        `UPDATE cuentas_corrientes_cliente SET haber = $1 WHERE id = $2`,
        [montoNum, movId]
      );
    }

    // ── Cambio de cliente ────────────────────────────────────────────────────
    let detalleCliente = '';
    let clienteFinalId = id;
    if (destinoId) {
      const { rows: [destino] } = await dbClient.query(
        `SELECT id, razon_social FROM clientes WHERE id = $1 AND deleted_at IS NULL`,
        [destinoId]
      );
      if (!destino) {
        await dbClient.query('ROLLBACK');
        return res.status(404).json({ error: 'Cliente destino no encontrado' });
      }

      // Medio con el que quedó el cobro (el del pago o, si es histórico, el de su caja).
      const { rows: [medioFinal] } = await dbClient.query(`
        SELECT COALESCE(mp.nombre, mpc.nombre, '') AS nombre
          FROM cuentas_corrientes_cliente cc
          LEFT JOIN medios_pago mp ON mp.id = cc.medio_pago_id
          LEFT JOIN movimientos_caja mc ON mc.origen_tipo = 'pago_cliente' AND mc.origen_id = cc.id
          LEFT JOIN medios_pago mpc ON mpc.id = mc.medio_pago_id
         WHERE cc.id = $1
         LIMIT 1
      `, [movId]);
      if (/cheque/i.test(medioFinal?.nombre || '')) {
        await dbClient.query('ROLLBACK');
        return res.status(400).json({ error: 'Un cobro con cheque no se puede pasar a otro cliente desde acá: el cheque está a nombre del cliente. Lo ajusta el administrador.' });
      }

      await dbClient.query(
        `UPDATE cuentas_corrientes_cliente SET cliente_id = $1 WHERE id = $2`,
        [destino.id, movId]
      );

      // Caja y banco: la plata no se mueve, sólo el nombre en el concepto.
      const viejo = `Pago cliente — ${mov.razon_social}`;
      const nuevo = `Pago cliente — ${destino.razon_social}`;
      const { rowCount: cajaLinkeada } = await dbClient.query(`
        UPDATE movimientos_caja SET concepto = replace(concepto, $1, $2)
         WHERE origen_tipo = 'pago_cliente' AND origen_id = $3
      `, [viejo, nuevo, movId]);
      if (!cajaLinkeada) {
        // Cobro histórico sin origen en caja: mismo criterio que arriba (fecha
        // exacta + concepto, y sólo si la candidata es única).
        const { rows: legacy } = await dbClient.query(`
          SELECT id FROM movimientos_caja
           WHERE origen_tipo IS NULL AND origen_id IS NULL AND tipo = 'ingreso'
             AND fecha = $1 AND starts_with(concepto, $2)
           LIMIT 2
        `, [mov.fecha, viejo]);
        if (legacy.length === 1) {
          await dbClient.query(
            `UPDATE movimientos_caja SET concepto = replace(concepto, $1, $2) WHERE id = $3`,
            [viejo, nuevo, legacy[0].id]
          );
        }
      }
      await dbClient.query(`
        UPDATE movimientos_cuenta_bancaria SET concepto = replace(concepto, $1, $2)
         WHERE origen_tipo = 'pago_cliente' AND origen_id = $3
      `, [viejo, nuevo, movId]);

      clienteFinalId = destino.id;
      detalleCliente = ` Cliente: ${mov.razon_social} → ${destino.razon_social}.`;
      await recomputarSaldosCliente(dbClient, destino.id);
    }

    await recomputarSaldosCliente(dbClient, id);

    // Traza en la ficha del cliente (monto 0: no altera el saldo, es informativo).
    // Si el pago se pasó a otro cliente, la traza va en la ficha del correcto: en
    // la del equivocado no queda rastro, para que no se preste a confusión.
    const detalle = destinoId
      ? `Pago de ${fmtMoneda(montoNum)} traído desde ${mov.razon_social} (se había cargado a ese cliente).${montoNum !== montoAnterior ? ` Monto: ${fmtMoneda(montoAnterior)} → ${fmtMoneda(montoNum)}.` : ''}${detalleMedio} Motivo: ${motivo.trim()}`
      : `Pago editado: ${fmtMoneda(montoAnterior)} → ${fmtMoneda(montoNum)}.${detalleMedio} Motivo: ${motivo.trim()}`;
    await dbClient.query(
      `INSERT INTO correcciones_saldo_cliente (cliente_id, monto, motivo)
       VALUES ($1, 0, $2)`,
      [clienteFinalId, detalle]
    );

    // Aviso al administrador vía nota de equipo (aparece en la campanita)
    const nota = `✏️ Pago editado — ${mov.razon_social}: ${fmtMoneda(montoAnterior)} → ${fmtMoneda(montoNum)}.${detalleMedio}${detalleCliente} Motivo: ${motivo.trim()}`;
    await dbClient.query(
      `INSERT INTO notas_equipo (contenido, tipo, usuario_id)
       VALUES ($1, 'aviso', $2)`,
      [nota, req.usuario.id]
    );

    const { rows: [actualizado] } = await dbClient.query(
      `SELECT id, cliente_id, debe, haber, saldo, fecha, origen_tipo, origen_id
         FROM cuentas_corrientes_cliente WHERE id = $1`,
      [movId]
    );

    await dbClient.query('COMMIT');
    res.json({ movimiento: actualizado, cliente_id: clienteFinalId });
  } catch (err) {
    await dbClient.query('ROLLBACK');
    next(err);
  } finally {
    dbClient.release();
  }
});

// ─── GET /api/clientes/:id/pdf-estado-cuenta ─────────────────────────────────
router.get('/:id/pdf-estado-cuenta', async (req, res, next) => {
  try {
    const [{ rows: [cliente] }, { rows: movs }] = await Promise.all([
      pool.query(`
        SELECT c.razon_social, c.cuit, c.direccion, c.telefono,
               ci.nombre AS cond_iva,
               lp.nombre AS lista_precio,
               c.saldo_inicial,
               c.saldo_inicial
                 + COALESCE(SUM(cc.debe) - SUM(cc.haber), 0)
                 + COALESCE(cs_agg.total_correcciones, 0) AS saldo_actual,
               c.limite_credito
          FROM clientes c
          LEFT JOIN cond_iva ci        ON ci.id  = c.cond_iva_id
          LEFT JOIN listas_precios lp  ON lp.id  = c.lista_precio_id
          LEFT JOIN cuentas_corrientes_cliente cc ON cc.cliente_id = c.id
          LEFT JOIN (
            SELECT cliente_id, SUM(monto) AS total_correcciones
              FROM correcciones_saldo_cliente GROUP BY cliente_id
          ) cs_agg ON cs_agg.cliente_id = c.id
         WHERE c.id = $1 AND c.deleted_at IS NULL
         GROUP BY c.id, ci.nombre, lp.nombre, cs_agg.total_correcciones
      `, [req.params.id]),
      pool.query(`
        SELECT debe, haber, saldo, fecha, origen_tipo, origen_id
          FROM cuentas_corrientes_cliente
         WHERE cliente_id = $1
         ORDER BY fecha ASC
      `, [req.params.id]),
    ]);

    if (!cliente) return res.status(404).json({ error: 'Cliente no encontrado' });

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ margin: 0, size: 'A4', bufferPages: true });

    const slug = cliente.razon_social.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="estado-cuenta-${slug}.pdf"`);
    doc.pipe(res);

    const PW = doc.page.width;   // 595
    const PH = doc.page.height;  // 842
    const ML = 45;
    const MR = 45;
    const CW = PW - ML - MR;

    const ars = v => new Intl.NumberFormat('es-AR', {
      style: 'currency', currency: 'ARS', minimumFractionDigits: 2,
    }).format(parseFloat(v) || 0);

    const fmtFecha = f => new Date(f).toLocaleDateString('es-AR', {
      day: '2-digit', month: '2-digit', year: 'numeric',
    });

    const TIPO_LABEL = { venta: 'Venta', facturacion: 'Facturación', pago: 'Pago', correccion: 'Corrección', consumo_nc: 'Saldo a favor', anulacion: 'Anulación', edicion_venta: 'Modificación' };

    // ── HEADER ────────────────────────────────────────────────────────────────
    const HEADER_H = 88;
    doc.rect(0, 0, PW, HEADER_H).fill('#111111');
    doc.rect(0, 0, PW, 4).fill('#333333');
    doc.rect(ML, 20, 3, 32).fill('#333333');

    doc.fillColor('#ffffff').fontSize(24).font('Helvetica-Bold')
       .text('KING PACK', ML + 12, 20);
    doc.fillColor('#ffffff').fontSize(9).font('Helvetica-Bold')
       .text('DESCARTABLES', ML + 12, 48);
    doc.fillColor('#aaaaaa').fontSize(9).font('Helvetica')
       .text('·  ESTADO DE CUENTA', ML + 120, 48);

    const fecha = new Date().toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
    doc.fillColor('#888888').fontSize(8).font('Helvetica')
       .text(`Fecha: ${fecha}`, 0, 24, { align: 'right', width: PW - MR });

    // ── DATOS DEL CLIENTE ─────────────────────────────────────────────────────
    let curY = HEADER_H + 16;

    doc.fillColor('#1a1a1a').fontSize(13).font('Helvetica-Bold')
       .text(cliente.razon_social.toUpperCase(), ML, curY);
    curY += 18;

    const infoItems = [];
    if (cliente.cuit)       infoItems.push(`CUIT: ${cliente.cuit}`);
    if (cliente.cond_iva)   infoItems.push(`Cond. IVA: ${cliente.cond_iva}`);
    if (cliente.lista_precio) infoItems.push(`Lista: ${cliente.lista_precio}`);
    if (cliente.telefono)   infoItems.push(`Tel: ${cliente.telefono}`);
    if (cliente.direccion)  infoItems.push(cliente.direccion);

    doc.fillColor('#666666').fontSize(8).font('Helvetica')
       .text(infoItems.join('   ·   '), ML, curY, { width: CW * 0.65 });
    curY += 14;

    // Saldo actual — badge derecho
    const saldoActual  = parseFloat(cliente.saldo_actual) || 0;
    const limiteCredito = parseFloat(cliente.limite_credito) || 0;
    const excede = limiteCredito > 0 && saldoActual > limiteCredito;

    const badgeColor = excede ? '#1a1a1a' : saldoActual > 0 ? '#444444' : '#666666';
    doc.rect(PW - MR - 130, HEADER_H + 14, 130, 44).fill(badgeColor);
    doc.fillColor('#ffffff').fontSize(7.5).font('Helvetica-Bold')
       .text('SALDO ACTUAL', PW - MR - 126, HEADER_H + 19, { width: 122, align: 'center' });
    doc.fillColor('#ffffff').fontSize(14).font('Helvetica-Bold')
       .text(ars(saldoActual), PW - MR - 126, HEADER_H + 32, { width: 122, align: 'center' });

    curY = Math.max(curY, HEADER_H + 62);

    // Separator line
    doc.strokeColor('#e0e0e0').lineWidth(0.7)
       .moveTo(ML, curY).lineTo(PW - MR, curY).stroke();
    curY += 14;

    // ── COLUMN HEADERS ────────────────────────────────────────────────────────
    const COL_FECHA = ML;
    const COL_TIPO  = ML + 68;
    const COL_DEBE  = PW - MR - 210;
    const COL_HABER = PW - MR - 140;
    const COL_SALDO = PW - MR;

    doc.rect(0, curY, PW, 20).fill('#f2f2f2');
    doc.rect(0, curY + 19, PW, 1).fill('#d0d0d0');

    doc.fillColor('#555555').fontSize(7).font('Helvetica-Bold');
    doc.text('FECHA',  COL_FECHA, curY + 7, { width: 60 });
    doc.text('TIPO',   COL_TIPO,  curY + 7, { width: 90 });
    doc.text('DEBE',   0, curY + 7, { align: 'right', width: PW - MR - 140 });
    doc.text('HABER',  0, curY + 7, { align: 'right', width: PW - MR - 70 });
    doc.text('SALDO',  0, curY + 7, { align: 'right', width: PW - MR });
    curY += 22;

    const ROW_H = 20;
    let rowIndex = 0;

    const ensureSpace = () => {
      if (curY + ROW_H > PH - 55) {
        doc.addPage();
        doc.rect(0, 0, PW, 20).fill('#f2f2f2');
        doc.rect(0, 19, PW, 1).fill('#d0d0d0');
        doc.fillColor('#555555').fontSize(7).font('Helvetica-Bold');
        doc.text('FECHA', COL_FECHA, 7, { width: 60 });
        doc.text('TIPO',  COL_TIPO,  7, { width: 90 });
        doc.text('DEBE',  0, 7, { align: 'right', width: PW - MR - 140 });
        doc.text('HABER', 0, 7, { align: 'right', width: PW - MR - 70 });
        doc.text('SALDO', 0, 7, { align: 'right', width: PW - MR });
        curY = 22;
        rowIndex = 0;
      }
    };

    // Fila saldo inicial
    ensureSpace();
    if (rowIndex % 2 === 1) doc.rect(0, curY, PW, ROW_H).fill('#f9f9f9');
    doc.fillColor('#999999').fontSize(7.5).font('Helvetica-Oblique')
       .text('—', COL_FECHA, curY + 6, { width: 60 });
    doc.fillColor('#999999').fontSize(7.5).font('Helvetica-Oblique')
       .text('Saldo inicial', COL_TIPO, curY + 6, { width: 90 });
    doc.fillColor('#444444').fontSize(8).font('Helvetica-Bold')
       .text(ars(cliente.saldo_inicial), 0, curY + 5, { align: 'right', width: PW - MR });
    doc.strokeColor('#eeeeee').lineWidth(0.4)
       .moveTo(ML, curY + ROW_H).lineTo(PW - MR, curY + ROW_H).stroke();
    curY += ROW_H;
    rowIndex++;

    // Consolidar ediciones para el documento del cliente: cada venta aparece UNA sola
    // vez con su monto final (venta original + sus 'edicion_venta' del mismo origen_id
    // se suman en un único renglón "Venta"). Así no se imprimen los ajustes internos,
    // que se prestan a confusión. El saldo corrido se recalcula para que el documento
    // cierre. (Las correcciones manuales de saldo no se itemizan en este documento.)
    const movsConsolidados = (() => {
      const ventaAgg = new Map();   // origen_id -> entrada acumulada
      const out = [];
      for (const m of movs) {
        const neto = (parseFloat(m.debe) || 0) - (parseFloat(m.haber) || 0);
        if ((m.origen_tipo === 'venta' || m.origen_tipo === 'edicion_venta') && m.origen_id) {
          const existente = ventaAgg.get(m.origen_id);
          if (existente) {
            existente.neto += neto;           // acumula en la venta ya listada (no agrega renglón)
          } else {
            const entrada = { origen_tipo: 'venta', fecha: m.fecha, neto };
            ventaAgg.set(m.origen_id, entrada);
            out.push(entrada);                // conserva la posición de la venta original
          }
        } else {
          out.push({ origen_tipo: m.origen_tipo, fecha: m.fecha, neto });
        }
      }
      let saldo = parseFloat(cliente.saldo_inicial) || 0;
      return out
        // descarta ventas que quedaron en cero tras la edición (no aportan ni saldo)
        .filter(e => !(e.origen_tipo === 'venta' && Math.abs(e.neto) < 0.005))
        .map(e => {
          saldo = parseFloat((saldo + e.neto).toFixed(2));
          return {
            origen_tipo: e.origen_tipo,
            fecha: e.fecha,
            debe:  e.neto > 0 ? e.neto : 0,
            haber: e.neto < 0 ? -e.neto : 0,
            saldo,
          };
        });
    })();

    // Movimientos
    for (const m of movsConsolidados) {
      ensureSpace();
      if (rowIndex % 2 === 1) doc.rect(0, curY, PW, ROW_H).fill('#f9f9f9');

      const debe  = parseFloat(m.debe)  || 0;
      const haber = parseFloat(m.haber) || 0;
      const saldo = parseFloat(m.saldo) || 0;

      doc.fillColor('#777777').fontSize(7.5).font('Helvetica')
         .text(fmtFecha(m.fecha), COL_FECHA, curY + 6, { width: 60 });

      doc.fillColor('#333333').fontSize(7.5).font('Helvetica')
         .text(TIPO_LABEL[m.origen_tipo] ?? m.origen_tipo ?? '—', COL_TIPO, curY + 6, { width: 90 });

      // Debe
      if (debe > 0) {
        doc.fillColor('#333333').fontSize(8).font('Helvetica-Bold')
           .text(ars(debe), 0, curY + 5, { align: 'right', width: PW - MR - 140 });
      } else {
        doc.fillColor('#cccccc').fontSize(8).font('Helvetica')
           .text('—', 0, curY + 5, { align: 'right', width: PW - MR - 140 });
      }

      // Haber
      if (haber > 0) {
        doc.fillColor('#666666').fontSize(8).font('Helvetica-Bold')
           .text(ars(haber), 0, curY + 5, { align: 'right', width: PW - MR - 70});
      } else {
        doc.fillColor('#cccccc').fontSize(8).font('Helvetica')
           .text('—', 0, curY + 5, { align: 'right', width: PW - MR - 70});
      }

      // Saldo
      const saldoColor = saldo > 0 ? '#333333' : saldo < 0 ? '#666666' : '#555555';
      doc.fillColor(saldoColor).fontSize(8.5).font('Helvetica-Bold')
         .text(ars(saldo), 0, curY + 5, { align: 'right', width: PW - MR });

      doc.strokeColor('#eeeeee').lineWidth(0.4)
         .moveTo(ML, curY + ROW_H).lineTo(PW - MR, curY + ROW_H).stroke();

      curY += ROW_H;
      rowIndex++;
    }

    // ── RESUMEN FINAL ─────────────────────────────────────────────────────────
    curY += 10;
    ensureSpace();

    doc.rect(ML, curY, CW, 32).fill('#f5f5f5');
    doc.strokeColor(excede ? '#444444' : '#d0d0d0').lineWidth(0.8)
       .rect(ML, curY, CW, 32).stroke();

    doc.fillColor('#555555').fontSize(7.5).font('Helvetica-Bold')
       .text('SALDO TOTAL AL ' + fecha, ML + 10, curY + 8);
    doc.fillColor(badgeColor).fontSize(13).font('Helvetica-Bold')
       .text(ars(saldoActual), 0, curY + 6, { align: 'right', width: PW - MR });

    if (excede) {
      doc.fillColor('#333333').fontSize(7).font('Helvetica-Bold')
         .text(`⚠  Límite de crédito excedido (límite: ${ars(limiteCredito)})`, ML + 10, curY + 21);
    }

    curY += 44;

    // ── FOOTER ────────────────────────────────────────────────────────────────
    doc.strokeColor('#cccccc').lineWidth(0.7)
       .moveTo(ML, curY).lineTo(PW - MR, curY).stroke();
    curY += 8;

    doc.fillColor('#888888').fontSize(7).font('Helvetica')
       .text('* Documento generado automáticamente. No válido como comprobante fiscal.', ML, curY, { width: CW });
    curY += 12;

    doc.fillColor('#555555').fontSize(7.5).font('Helvetica-Bold')
       .text('Laprida 270 – Ciudad de Salta', ML, curY);
    doc.fillColor('#888888').fontSize(7.5).font('Helvetica')
       .text('  ·  Tel: 3872220486', ML + 143, curY);

    const totalPages = doc.bufferedPageRange().count;
    for (let i = 0; i < totalPages; i++) {
      doc.switchToPage(i);
      if (totalPages > 1) {
        doc.fillColor('#aaaaaa').fontSize(7).font('Helvetica')
           .text(`Pág. ${i + 1} / ${totalPages}`, 0, PH - 22, { align: 'right', width: PW - MR });
      }
    }

    doc.end();
  } catch (err) { next(err); }
});

module.exports = router;
