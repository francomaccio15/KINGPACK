'use client';

import { useCallback, useEffect, useState } from 'react';
import NumericInput from '@/components/NumericInput';
import Modal from '@/components/ui/Modal';
import { formatoStock, unidadesPorBulto } from '@/lib/unidades';

type Sucursal = { id: string; nombre: string };
type Art = {
  id: string; codigo: string; nombre: string;
  stock_total: string; stock_adelante: string; stock_deposito: string;
  unidades_por_bulto?: number;
};

const API = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001';
const apiFetch = (p: string, o: RequestInit = {}) => {
  const t = typeof window !== 'undefined' ? localStorage.getItem('kp_token') : null;
  return fetch(`${API}${p}`, {
    ...o,
    headers: {
      'Content-Type': 'application/json',
      ...(o.headers as Record<string, string> || {}),
      ...(t ? { Authorization: `Bearer ${t}` } : {}),
    },
  });
};

// ─── Fila editable ─────────────────────────────────────────────────────────────
function FilaStock({
  art, sucursalId, onSaved, modo = 'fila',
}: {
  art: Art; sucursalId: string;
  onSaved: (id: string, cantidad: number, adelante: number, deposito: number) => void;
  /**
   * `fila` para la tabla de escritorio y `card` para mobile. Los dos comparten
   * el mismo estado y el mismo guardar: cambia solo como se dibuja.
   */
  modo?: 'fila' | 'card';
}) {
  // Valores crudos de la base: unidades sueltas.
  const adeActual = parseFloat(art.stock_adelante) || 0;
  const depActual = parseFloat(art.stock_deposito) || 0;

  // Artículo con bulto: el conteo se puede cargar en bultos o en unidades.
  // Arranca en bultos solo si no hay sueltas (si no, no se pueden escribir).
  const upb = unidadesPorBulto(art);
  const [enBultos, setEnBultos] = useState(upb > 1 && adeActual % upb === 0 && depActual % upb === 0);
  const div = enBultos ? upb : 1;

  const [ade, setAde]       = useState(String(adeActual / div));
  const [dep, setDep]       = useState(String(depActual / div));
  const [saving, setSaving] = useState(false);
  const [estado, setEstado] = useState<'idle' | 'ok' | 'err'>('idle');
  const [msg, setMsg]       = useState('');

  const nAde = parseFloat(ade);
  const nDep = parseFloat(dep);
  const adeOk = Number.isFinite(nAde) && nAde >= 0;
  const depOk = Number.isFinite(nDep) && nDep >= 0;
  const total = (adeOk ? nAde : 0) + (depOk ? nDep : 0);   // en la unidad de carga
  const totalTexto = Number.isFinite(total) ? formatoStock(total * div, upb) : '—';

  const cambio = adeOk && depOk &&
    (Math.abs(nAde * div - adeActual) > 0.0001 || Math.abs(nDep * div - depActual) > 0.0001);

  const cambiarUnidad = (bultos: boolean) => {
    if (bultos === enBultos) return;
    const desde = enBultos ? upb : 1;
    const hasta = bultos ? upb : 1;
    const conv = (v: string) => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? String(+(n * desde / hasta).toFixed(3)) : v;
    };
    setAde(conv(ade)); setDep(conv(dep)); setEnBultos(bultos); setEstado('idle');
  };

  const selectorUnidad = upb > 1 && (
    <div className="inline-flex rounded-md border border-kp-border overflow-hidden text-2xs font-semibold" role="group" aria-label="Unidad de carga">
      {([[true, `Bultos ×${upb}`], [false, 'Unidades']] as const).map(([b, label]) => (
        <button
          key={label}
          type="button"
          onClick={() => cambiarUnidad(b)}
          aria-pressed={enBultos === b}
          className={`px-2 py-1 transition-colors ${enBultos === b ? 'bg-kp-red text-white' : 'text-kp-gray hover:text-kp-white'}`}
        >
          {label}
        </button>
      ))}
    </div>
  );

  const guardar = async () => {
    if (!cambio) return;
    setSaving(true); setEstado('idle'); setMsg('');
    try {
      const r = await apiFetch(`/api/articulos/${art.id}/stock`, {
        method: 'PUT',
        body: JSON.stringify({
          sucursal_id: sucursalId,
          cantidad_adelante: nAde,
          cantidad_deposito: nDep,
          unidad_carga:      enBultos ? 'bulto' : 'unidad',
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Error al guardar');
      setEstado('ok');
      onSaved(art.id, d.cantidad, d.cantidad_adelante, d.cantidad_deposito);
    } catch (e: any) {
      setEstado('err'); setMsg(e.message);
    } finally {
      setSaving(false);
    }
  };

  // ── Sumar / Restar: mueve una cantidad sobre lo que hay, sin fijar el total ──
  const [ajOpen, setAjOpen]       = useState(false);
  const [ajOp, setAjOp]           = useState<'sumar' | 'restar'>('sumar');
  const [ajCant, setAjCant]       = useState('');
  const [ajUbic, setAjUbic]       = useState<'deposito' | 'adelante'>('deposito');
  const [ajBultos, setAjBultos]   = useState(false);
  const [ajMotivo, setAjMotivo]   = useState('');
  const [ajSaving, setAjSaving]   = useState(false);
  const [ajError, setAjError]     = useState('');

  const ajN = parseFloat(ajCant);
  const ajOk = Number.isFinite(ajN) && ajN > 0;
  const ajUnidades = ajOk ? ajN * (ajBultos ? upb : 1) : 0;           // en unidades de stock
  const ajActualUbic = ajUbic === 'adelante' ? adeActual : depActual;
  const ajQuedaUbic = ajActualUbic + (ajOp === 'restar' ? -ajUnidades : ajUnidades);
  const ajQuedaTotal = adeActual + depActual + (ajOp === 'restar' ? -ajUnidades : ajUnidades);
  const ajNegativo = ajOk && ajQuedaUbic < -0.0001;

  const abrirAjuste = (op: 'sumar' | 'restar') => {
    setAjOp(op); setAjCant(''); setAjUbic('deposito'); setAjBultos(false);
    setAjMotivo(''); setAjError(''); setAjOpen(true);
  };

  const aplicarAjuste = async () => {
    if (!ajOk || ajNegativo) return;
    setAjSaving(true); setAjError('');
    try {
      const r = await apiFetch(`/api/articulos/${art.id}/stock/ajuste`, {
        method: 'POST',
        body: JSON.stringify({
          sucursal_id:  sucursalId,
          ubicacion:    ajUbic,
          operacion:    ajOp,
          cantidad:     ajN,
          unidad_carga: ajBultos ? 'bulto' : 'unidad',
          motivo:       ajMotivo.trim() || undefined,
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Error al ajustar el stock');
      // Los campos del conteo pasan a mostrar el stock nuevo. Si quedan sueltas,
      // se muestran en unidades (en bultos no se pueden escribir).
      const nAde2 = parseFloat(d.cantidad_adelante) || 0;
      const nDep2 = parseFloat(d.cantidad_deposito) || 0;
      const sigueEnBultos = enBultos && nAde2 % upb === 0 && nDep2 % upb === 0;
      const div2 = sigueEnBultos ? upb : 1;
      setEnBultos(sigueEnBultos);
      setAde(String(nAde2 / div2)); setDep(String(nDep2 / div2));
      setEstado('ok');
      onSaved(art.id, d.cantidad, nAde2, nDep2);
      setAjOpen(false);
    } catch (e: any) {
      setAjError(e.message);
    } finally {
      setAjSaving(false);
    }
  };

  const botonesAjuste = (compacto: boolean) => (
    <div className={`inline-flex rounded-lg border border-kp-border overflow-hidden ${compacto ? 'text-xs' : 'text-sm'} font-semibold`}>
      <button type="button" onClick={() => abrirAjuste('sumar')} title="Sumar al stock"
        className={`${compacto ? 'px-2.5 py-1.5' : 'px-4 min-h-touch'} text-emerald-400 hover:bg-emerald-500/10 transition-colors`}>
        + Sumar
      </button>
      <button type="button" onClick={() => abrirAjuste('restar')} title="Restar del stock"
        className={`${compacto ? 'px-2.5 py-1.5' : 'px-4 min-h-touch'} border-l border-kp-border text-amber-400 hover:bg-amber-500/10 transition-colors`}>
        − Restar
      </button>
    </div>
  );

  const segCls = (activo: boolean) =>
    `px-3 py-2 rounded-lg text-sm font-medium border transition-colors ${activo
      ? 'bg-kp-red/15 border-kp-red text-kp-white'
      : 'bg-kp-surface2 border-kp-border text-kp-gray-lt hover:border-kp-gray'}`;

  const modalAjuste = (
    <Modal
      open={ajOpen}
      onClose={() => !ajSaving && setAjOpen(false)}
      title={`${ajOp === 'sumar' ? 'Sumar a' : 'Restar de'}l stock`}
      size="sm"
    >
      <div className="space-y-4">
        <div className="rounded-xl bg-kp-surface2 border border-kp-border px-4 py-3">
          <p className="text-sm font-medium text-kp-white leading-tight">{art.nombre}</p>
          <p className="text-2xs text-kp-gray font-mono mt-0.5">{art.codigo}</p>
          <p className="text-xs text-kp-gray mt-2">
            Stock actual <span className="font-bold text-kp-white tabular-nums">{formatoStock(adeActual + depActual, upb)}</span>
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button type="button" onClick={() => setAjOp('sumar')} className={segCls(ajOp === 'sumar')}>+ Sumar</button>
          <button type="button" onClick={() => setAjOp('restar')} className={segCls(ajOp === 'restar')}>− Restar</button>
        </div>

        <div>
          <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Cantidad *</label>
          <NumericInput
            value={ajCant}
            onChange={e => { setAjCant(e.target.value); setAjError(''); }}
            onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') aplicarAjuste(); }}
            placeholder="0"
            autoFocus
            className="w-full bg-kp-surface2 border border-kp-border rounded-lg px-3 py-2 min-h-touch md:min-h-touch-sm text-base md:text-sm text-right text-kp-white focus:outline-none focus:border-kp-red transition-colors"
          />
          {upb > 1 && (
            <div className="grid grid-cols-2 gap-2 mt-2">
              <button type="button" onClick={() => setAjBultos(false)} className={segCls(!ajBultos)}>Unidades</button>
              <button type="button" onClick={() => setAjBultos(true)} className={segCls(ajBultos)}>Bultos ×{upb}</button>
            </div>
          )}
        </div>

        <div>
          <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Ubicación</label>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" onClick={() => setAjUbic('deposito')} className={segCls(ajUbic === 'deposito')}>
              Depósito <span className="text-2xs text-kp-gray">({formatoStock(depActual, upb)})</span>
            </button>
            <button type="button" onClick={() => setAjUbic('adelante')} className={segCls(ajUbic === 'adelante')}>
              Adelante <span className="text-2xs text-kp-gray">({formatoStock(adeActual, upb)})</span>
            </button>
          </div>
        </div>

        <div>
          <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Motivo (opcional)</label>
          <input
            value={ajMotivo}
            onChange={e => setAjMotivo(e.target.value)}
            placeholder={ajOp === 'sumar' ? 'ej: entraron sueltas, se abrió un bulto…' : 'ej: rotura, muestra…'}
            className="w-full bg-kp-surface2 border border-kp-border rounded-lg px-3 py-2 min-h-touch md:min-h-touch-sm text-base md:text-sm text-kp-white placeholder:text-kp-gray focus:outline-none focus:border-kp-red transition-colors"
          />
        </div>

        {ajOk && (
          <p className={`text-xs ${ajNegativo ? 'text-kp-red' : 'text-kp-gray'}`}>
            {ajNegativo
              ? `No hay tanto en ${ajUbic === 'adelante' ? 'adelante' : 'el depósito'}.`
              : <>Queda: <span className="font-bold text-kp-white tabular-nums">{formatoStock(ajQuedaTotal, upb)}</span></>}
          </p>
        )}

        {ajError && (
          <p className="text-sm text-kp-red bg-kp-red/10 border border-kp-red/30 rounded-lg px-3 py-2">{ajError}</p>
        )}

        <div className="flex gap-2 pt-1">
          <button onClick={() => setAjOpen(false)} disabled={ajSaving}
            className="flex-1 text-sm py-2 rounded-lg border border-kp-border text-kp-gray hover:text-kp-white transition-colors disabled:opacity-50">
            Cancelar
          </button>
          <button onClick={aplicarAjuste} disabled={ajSaving || !ajOk || ajNegativo}
            className="flex-1 text-sm py-2 rounded-lg bg-kp-red hover:bg-kp-red-dark text-kp-white font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
            {ajSaving ? 'Guardando…' : ajOp === 'sumar' ? 'Sumar' : 'Restar'}
          </button>
        </div>
      </div>
    </Modal>
  );

  const inputCls = 'w-24 bg-kp-surface2 border border-kp-border rounded-lg px-3 py-1.5 text-sm text-right text-kp-white ' +
    'placeholder:text-kp-gray focus:outline-none focus:border-kp-red transition-colors';

  if (modo === 'card') {
    return (
      <div className="rounded-xl border border-kp-border bg-kp-surface p-3">
        <p className="text-sm font-medium text-kp-white leading-tight">{art.nombre}</p>
        <p className="text-2xs text-kp-gray font-mono mt-0.5">{art.codigo}</p>
        {selectorUnidad && <div className="mt-2">{selectorUnidad}</div>}

        <div className="grid grid-cols-2 gap-2 mt-3">
          <div>
            <label className="block text-2xs text-kp-gray uppercase tracking-widest mb-1">Adelante</label>
            <NumericInput
              decimals={0}
              value={ade}
              onChange={e => { setAde(e.target.value); setEstado('idle'); }}
              placeholder="0"
              className="w-full bg-kp-surface2 border border-kp-border rounded-lg px-3 min-h-touch text-base text-right text-kp-white focus:outline-none focus:border-kp-red transition-colors"
            />
          </div>
          <div>
            <label className="block text-2xs text-kp-gray uppercase tracking-widest mb-1">Depósito</label>
            <NumericInput
              decimals={0}
              value={dep}
              onChange={e => { setDep(e.target.value); setEstado('idle'); }}
              placeholder="0"
              className="w-full bg-kp-surface2 border border-kp-border rounded-lg px-3 min-h-touch text-base text-right text-kp-white focus:outline-none focus:border-kp-red transition-colors"
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 mt-3">
          <p className="text-2xs text-kp-gray">
            Stock actual{' '}
            <span className="text-sm font-bold text-kp-white tabular-nums">
              {totalTexto}
            </span>
          </p>
          <button
            onClick={guardar}
            disabled={!cambio || saving}
            className="flex-1 max-w-[50%] min-h-touch rounded-lg text-sm font-semibold transition-colors disabled:opacity-40
              bg-kp-red text-white hover:bg-kp-red-dark disabled:hover:bg-kp-red"
          >
            {saving ? 'Guardando…' : estado === 'ok' && !cambio ? '✓ Guardado' : 'Guardar'}
          </button>
        </div>
        {estado === 'err' && <p className="text-2xs text-kp-red mt-1">{msg}</p>}
        <div className="mt-2">{botonesAjuste(false)}</div>
        {modalAjuste}
      </div>
    );
  }

  return (
    <tr className="border-b border-kp-border/40 hover:bg-kp-surface2/30 transition-colors">
      <td className="px-4 py-2 font-mono text-xs text-kp-gray whitespace-nowrap">{art.codigo}</td>
      <td className="px-4 py-2 text-kp-white">
        {art.nombre}
        {selectorUnidad && <div className="mt-1">{selectorUnidad}</div>}
      </td>
      <td className="px-4 py-2">
        <div className="flex justify-end">
          <NumericInput
            value={ade}
            onChange={e => { setAde(e.target.value); setEstado('idle'); }}
            onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') guardar(); }}
            placeholder="0"
            className={inputCls}
          />
        </div>
      </td>
      <td className="px-4 py-2">
        <div className="flex justify-end">
          <NumericInput
            value={dep}
            onChange={e => { setDep(e.target.value); setEstado('idle'); }}
            onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Enter') guardar(); }}
            placeholder="0"
            className={inputCls}
          />
        </div>
      </td>
      <td className="px-4 py-2 text-center tabular-nums font-semibold text-kp-white whitespace-nowrap">
        {totalTexto}
      </td>
      <td className="px-4 py-2">
        <div className="flex items-center justify-end gap-2">
          {botonesAjuste(true)}
          {modalAjuste}
          <button
            onClick={guardar}
            disabled={!cambio || saving}
            title={cambio ? 'Guardar cantidades' : 'Sin cambios'}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors disabled:opacity-40
              bg-kp-red text-white hover:bg-kp-red-dark disabled:hover:bg-kp-red"
          >
            {saving ? '…' : estado === 'ok' && !cambio ? '✓' : 'Guardar'}
          </button>
        </div>
        {estado === 'err' && <p className="text-2xs md:text-[11px] text-kp-red text-right mt-1">{msg}</p>}
      </td>
    </tr>
  );
}

// ─── Editor principal ────────────────────────────────────────────────────────
export default function StockEditor({
  sucursales, sucursalActivaId,
}: {
  sucursales: Sucursal[]; sucursalActivaId: string;
}) {
  const [sucursalId, setSucursalId] = useState(sucursalActivaId || sucursales.find(s => /laprida/i.test(s.nombre))?.id || sucursales[0]?.id || '');

  // Al cambiar la sucursal en el selector del header (router.refresh reinyecta
  // sucursalActivaId como prop, pero el estado del cliente no se re-inicializa
  // solo), sincronizar el desplegable. En vista "Todas" (id vacío) se mantiene
  // la última sucursal elegida, porque acá siempre se edita una en concreto.
  useEffect(() => {
    if (sucursalActivaId) setSucursalId(sucursalActivaId);
  }, [sucursalActivaId]);
  const [q, setQ]             = useState('');
  const [arts, setArts]       = useState<Art[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState('');

  // Exportar planilla de conteo (PDF en blanco para recuento físico)
  const [showConteo, setShowConteo]       = useState(false);
  const [conteoSuc, setConteoSuc]         = useState('');
  const [conteoUbic, setConteoUbic]       = useState<'deposito' | 'adelante'>('deposito');
  const [conteoLoading, setConteoLoading] = useState(false);
  const [conteoError, setConteoError]     = useState('');

  const abrirConteo = () => {
    setConteoSuc(sucursalId);
    setConteoUbic('deposito');
    setConteoError('');
    setShowConteo(true);
  };

  const generarConteo = async () => {
    if (!conteoSuc) { setConteoError('Elegí una sucursal.'); return; }
    setConteoLoading(true); setConteoError('');
    try {
      const r = await apiFetch(`/api/articulos/pdf-conteo?sucursal_id=${conteoSuc}&ubicacion=${conteoUbic}`);
      if (!r.ok) {
        let msg = 'Error al generar la planilla';
        try { const d = await r.json(); msg = d.error || msg; } catch { /* no-json */ }
        throw new Error(msg);
      }
      const blob = await r.blob();
      const url  = URL.createObjectURL(blob);
      window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      setShowConteo(false);
    } catch (e: any) {
      setConteoError(e.message);
    } finally {
      setConteoLoading(false);
    }
  };

  const cargar = useCallback(async () => {
    if (!sucursalId) { setArts([]); return; }
    setLoading(true); setError('');
    try {
      const qs = new URLSearchParams({ sucursal_id: sucursalId, activo: 'true', limit: '1000' });
      if (q.trim()) qs.set('q', q.trim());
      const r = await apiFetch(`/api/articulos?${qs}`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Error al cargar artículos');
      setArts(d.articulos || []);
    } catch (e: any) {
      setError(e.message); setArts([]);
    } finally {
      setLoading(false);
    }
  }, [sucursalId, q]);

  // Debounce de búsqueda / recarga al cambiar sucursal
  useEffect(() => {
    const t = setTimeout(cargar, 300);
    return () => clearTimeout(t);
  }, [cargar]);

  const onSaved = (id: string, cantidad: number, adelante: number, deposito: number) =>
    setArts(prev => prev.map(a => (a.id === id
      ? { ...a, stock_total: String(cantidad), stock_adelante: String(adelante), stock_deposito: String(deposito) }
      : a)));

  const selectCls = 'bg-kp-surface2 border border-kp-border rounded-lg px-3 py-2 min-h-touch md:min-h-touch-sm text-base md:text-sm text-kp-white focus:outline-none focus:border-kp-red transition-colors';

  return (
    <div className="space-y-4">

      {/* Controles */}
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Sucursal</label>
          <select value={sucursalId} onChange={e => setSucursalId(e.target.value)} className={selectCls}>
            {sucursales.length === 0 && <option value="">— sin sucursales —</option>}
            {sucursales.map(s => <option key={s.id} value={s.id}>{s.nombre}</option>)}
          </select>
        </div>
        <div className="flex-1 w-full md:min-w-[200px]">
          <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Buscar artículo</label>
          <input
            value={q}
            onChange={e => setQ(e.target.value)}
            placeholder="Código o nombre…"
            className={`${selectCls} w-full`}
          />
        </div>
        <button
          onClick={abrirConteo}
          className="flex items-center gap-2 bg-kp-red hover:bg-kp-red-dark text-kp-white text-sm font-semibold px-4 py-2 rounded-lg transition-colors whitespace-nowrap"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round"
              d="M12 10v6m0 0-3-3m3 3 3-3M3 17v3a1 1 0 001 1h16a1 1 0 001-1v-3M16 6l-4-4-4 4" />
          </svg>
          Exportar planilla de conteo
        </button>
      </div>

      <p className="text-xs text-kp-gray/70">
        Ingresá la cantidad real contada en cada ubicación (Adelante y Depósito). El <span className="text-kp-white font-semibold">Stock actual</span> es la suma de ambas; el sistema calcula la diferencia y la registra como ajuste.
        Para agregar o sacar una cantidad sin recontar (ej. entraron sueltas), usá <span className="text-kp-white font-semibold">+ Sumar / − Restar</span>: se suma sobre lo que haya en ese momento.
      </p>

      {error && (
        <p className="text-sm text-kp-red bg-kp-red/10 border border-kp-red/30 rounded-lg px-4 py-2">{error}</p>
      )}

      {/* Tabla (escritorio) */}
      <div className="hidden md:block print:block overflow-x-auto rounded-xl border border-kp-border shadow-lg shadow-black/40">
        <table data-rt="1" className="min-w-full text-sm">
          <thead>
            <tr className="bg-kp-surface2 border-b border-kp-border">
              <th className="text-left px-4 py-3 text-kp-gray uppercase tracking-widest text-xs font-semibold whitespace-nowrap">Código</th>
              <th className="text-left px-4 py-3 text-kp-gray uppercase tracking-widest text-xs font-semibold">Nombre</th>
              <th className="text-right px-4 py-3 text-kp-gray uppercase tracking-widest text-xs font-semibold whitespace-nowrap">Stock adelante</th>
              <th className="text-right px-4 py-3 text-kp-gray uppercase tracking-widest text-xs font-semibold whitespace-nowrap">Stock depósito</th>
              <th className="text-center px-4 py-3 text-kp-gray uppercase tracking-widest text-xs font-semibold whitespace-nowrap">Stock actual</th>
              <th className="text-right px-4 py-3 text-kp-gray uppercase tracking-widest text-xs font-semibold whitespace-nowrap"></th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr><td colSpan={6} className="px-4 py-10 text-center text-kp-gray">Cargando…</td></tr>
            ) : arts.length === 0 ? (
              <tr><td colSpan={6} className="px-4 py-10 text-center text-kp-gray">
                {sucursalId ? 'No hay artículos para mostrar.' : 'Elegí una sucursal.'}
              </td></tr>
            ) : (
              arts.map(a => (
                <FilaStock key={`${sucursalId}-${a.id}`} art={a} sucursalId={sucursalId} onSaved={onSaved} />
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Tarjetas (mobile): contar stock se hace con el telefono en la mano,
          asi que cada articulo va con sus dos campos y su propio guardar. */}
      <div className="md:hidden print:hidden space-y-2">
        {loading ? (
          <p className="py-10 text-center text-kp-gray text-sm">Cargando…</p>
        ) : arts.length === 0 ? (
          <p className="py-10 text-center text-kp-gray text-sm">
            {sucursalId ? 'No hay artículos para mostrar.' : 'Elegí una sucursal.'}
          </p>
        ) : (
          arts.map(a => (
            <FilaStock key={`card-${sucursalId}-${a.id}`} modo="card" art={a} sucursalId={sucursalId} onSaved={onSaved} />
          ))
        )}
      </div>

      {/* ── Modal: exportar planilla de conteo ── */}
      <Modal
        open={showConteo}
        onClose={() => !conteoLoading && setShowConteo(false)}
        title="Planilla de conteo"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-kp-gray/80">
            Se genera un PDF con todos los artículos y una columna en blanco para anotar la cantidad contada.
          </p>

          <div>
            <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Sucursal</label>
            <select value={conteoSuc} onChange={e => setConteoSuc(e.target.value)} className={`${selectCls} w-full`}>
              {sucursales.length === 0 && <option value="">— sin sucursales —</option>}
              {sucursales.map(s => <option key={s.id} value={s.id}>{s.nombre}</option>)}
            </select>
          </div>

          <div>
            <label className="block text-xs text-kp-gray uppercase tracking-widest mb-1">Ubicación</label>
            <div className="grid grid-cols-2 gap-2">
              {([['deposito', 'Depósito'], ['adelante', 'Frente del local']] as const).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => setConteoUbic(val)}
                  className={`px-3 py-2 rounded-lg text-sm font-medium border transition-colors
                    ${conteoUbic === val
                      ? 'bg-kp-red/15 border-kp-red text-kp-white'
                      : 'bg-kp-surface2 border-kp-border text-kp-gray-lt hover:border-kp-gray'}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {conteoError && (
            <p className="text-sm text-kp-red bg-kp-red/10 border border-kp-red/30 rounded-lg px-3 py-2">{conteoError}</p>
          )}

          <div className="flex gap-2 pt-1">
            <button onClick={() => setShowConteo(false)} disabled={conteoLoading}
              className="flex-1 text-sm py-2 rounded-lg border border-kp-border text-kp-gray hover:text-kp-white transition-colors disabled:opacity-50">
              Cancelar
            </button>
            <button onClick={generarConteo} disabled={conteoLoading || !conteoSuc}
              className="flex-1 text-sm py-2 rounded-lg bg-kp-red hover:bg-kp-red-dark text-kp-white font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed">
              {conteoLoading ? 'Generando…' : 'Generar PDF'}
            </button>
          </div>
        </div>
          
      </Modal>
    </div>
  );
}
