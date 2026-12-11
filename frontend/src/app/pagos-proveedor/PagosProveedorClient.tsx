'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import NumericInput from '@/components/NumericInput';
import Modal from '@/components/ui/Modal';
import ChequeDatosExtra from '@/components/cheques/ChequeDatosExtra';
import { type ChequeExtra, chequeExtraVacio, errorCheque, chequeExtraPayload } from '@/lib/cheques';
import { sucursalPorDefecto, useSucursalActiva } from '@/lib/sucursalActivaCliente';

// ─── Tipos ────────────────────────────────────────────────────────────────────
interface Proveedor {
  id: string;
  razon_social: string;
  cuit: string | null;
  saldo_facturado?: string | null;
  saldo_no_facturado?: string | null;
}
interface EgresoPendiente {
  id: string;
  tipo_comprobante: string | null;
  punto_venta: string | null;
  numero_comprobante: string | null;
  fecha_emision: string;
  descripcion: string;
  total: string;
  pagado?: string;
  pendiente?: string;
  estado_pago: 'pendiente' | 'parcial';
  fecha_vencimiento_pago: string | null;
}
interface MedioPago { id: string; nombre: string; requiere_cuenta: boolean }
interface Cuenta   { id: string; nombre: string }
interface Sucursal { id: string; nombre: string }
type Cheque = ChequeExtra & { banco: string; numero_cheque: string; fecha_vencimiento: string; importe: string };
const chequeVacio = (): Cheque => ({ ...chequeExtraVacio(), banco: '', numero_cheque: '', fecha_vencimiento: '', importe: '' });
// Cheque recibido en cartera, disponible para endosar a un proveedor.
interface ChequeCartera {
  id: string; origen_tipo: string; banco: string | null; numero_cheque: string | null;
  importe: string; fecha_vencimiento: string | null; origen_nombre: string | null;
  librador_nombre?: string | null;
  estado?: string;
}
/** Búsqueda en la lista de endoso: texto (banco, nº, cliente, librador) o
 *  número/importe tipeado con o sin puntos ("408.240" encuentra 408240.00). */
const chequeCoincide = (c: ChequeCartera, q: string) => {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  if ([c.banco, c.numero_cheque, c.origen_nombre, c.librador_nombre]
    .some(v => (v ?? '').toLowerCase().includes(t))) return true;
  const dig = t.replace(/[^\d]/g, '');
  if (!dig || /[a-z]/.test(t)) return false;
  const entero = String(Math.trunc(parseFloat(c.importe) || 0));
  return entero.includes(dig) || (c.numero_cheque ?? '').replace(/\D/g, '').includes(dig);
};
const ESTADO_CHEQUE_LABEL: Record<string, string> = {
  en_cartera: 'En cartera', depositado: 'Depositado', acreditado: 'Acreditado',
  endosado: 'Endosado', rechazado: 'Rechazado', anulado: 'Anulado',
};
interface MedioLinea { medio_pago_id: string; monto: string; cuenta_bancaria_id: string }
interface PagoHist {
  id: string;
  fecha: string;
  monto: string;
  medio_pago_nombre: string;
  sucursal_nombre: string | null;
  observaciones: string | null;
  anulado: boolean;
  aplicaciones_count: string;
  proveedor_nombre?: string;
  // Parte del pago que todavia no se imputo a ningun comprobante (saldo a favor).
  sin_imputar?: string;
  proveedor_id?: string;
  // Columna en la que el pago descuento: facturado (blanco) o no (negro).
  facturado?: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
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
const ars = new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', minimumFractionDigits: 2, maximumFractionDigits: 3 });
const fmt = (v: string | number | null) => { const n = parseFloat(String(v ?? '')); return isNaN(n) ? '—' : ars.format(n); };
const fmtFecha = (s: string) => { const d = new Date(s); return isNaN(d.getTime()) ? '—' : d.toLocaleDateString('es-AR'); };
// Fecha "solo día" (vencimientos) a DD/MM/AAAA, sin pasar por Date para no correrse
// un día por zona horaria: toma la parte YYYY-MM-DD del string y la reordena.
const fmtVenc = (s: string | null) => {
  const p = String(s ?? '').slice(0, 10).split('-');
  return p.length === 3 && p[0] ? `${p[2]}/${p[1]}/${p[0]}` : 's/f';
};
const hoyAR = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());

// Reparte `disponible` entre las líneas en proporción a su monto (pago parcial).
// Cada línea se redondea a 2 decimales y el residuo del redondeo se acomoda en
// las más grandes, sin superar su tope, para que la suma cierre EXACTO con lo
// que se paga: el backend rechaza el pago si la suma imputada no coincide.
function prorratear(
  lineas: { egreso_id: string; monto: number }[],
  disponible: number,
): { egreso_id: string; monto: number }[] {
  const base = lineas.reduce((s, l) => s + l.monto, 0);
  if (base <= 0 || disponible <= 0) return [];

  const out = lineas
    .map(l => ({ egreso_id: l.egreso_id, max: l.monto, monto: +(l.monto * disponible / base).toFixed(2) }))
    .filter(l => l.monto > 0);
  if (out.length === 0) return [];

  let dif = +(disponible - out.reduce((s, l) => s + l.monto, 0)).toFixed(2);
  const orden = out.map((_, i) => i).sort((a, b) => out[b].monto - out[a].monto);
  for (const i of orden) {
    if (Math.abs(dif) < 0.005) break;
    const ajustado = +Math.min(out[i].max, Math.max(0, out[i].monto + dif)).toFixed(2);
    dif = +(dif - (ajustado - out[i].monto)).toFixed(2);
    out[i].monto = ajustado;
  }
  return out.filter(l => l.monto > 0).map(({ egreso_id, monto }) => ({ egreso_id, monto }));
}

const TIPO_COMP_LABEL: Record<string, string> = {
  factura_a: 'Fac. A', factura_b: 'Fac. B', factura_c: 'Fac. C',
  nota_debito_a: 'ND A', nota_debito_b: 'ND B', nota_debito_c: 'ND C',
  nota_credito_a: 'NC A', nota_credito_b: 'NC B', nota_credito_c: 'NC C',
  informal: 'Informal',
};

function Spinner() {
  return (
    <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
    </svg>
  );
}

// ─── Componente principal ─────────────────────────────────────────────────────
export default function PagosProveedorClient() {
  // Catálogos
  const [proveedores, setProveedores]     = useState<Proveedor[]>([]);
  const [mediosPago, setMediosPago]       = useState<MedioPago[]>([]);
  const [cuentas, setCuentas]             = useState<Cuenta[]>([]);
  const [sucursales, setSucursales]       = useState<Sucursal[]>([]);

  // Selección de proveedor
  const [busca, setBusca]                 = useState('');
  const [proveedorId, setProveedorId]     = useState('');
  const [pendientes, setPendientes]       = useState<EgresoPendiente[]>([]);
  const [loadingPend, setLoadingPend]     = useState(false);
  const [historial, setHistorial]         = useState<PagoHist[]>([]);

  // Registro global de todos los pagos a proveedores (siempre visible)
  const [todosPagos, setTodosPagos]       = useState<PagoHist[]>([]);
  const [loadingTodos, setLoadingTodos]   = useState(false);
  const [filtroRegistro, setFiltroRegistro] = useState('');

  // Modo de pago
  const [modo, setModo]                   = useState<'aplicar' | 'cuenta'>('aplicar');

  // Aplicar a comprobantes: { egresoId: { sel, monto } }
  const [aplic, setAplic]                 = useState<Record<string, { sel: boolean; monto: string; pend: number }>>({});

  // Pago a cuenta
  const [montoCuenta, setMontoCuenta]     = useState('');
  const [facturado, setFacturado]         = useState(false);

  // Forma de pago (uno o varios medios: pago dividido)
  const [medios, setMedios]               = useState<MedioLinea[]>([]);
  const [sucursalId, setSucursalId]       = useState('');
  // Reflejar en vivo el cambio del selector del header.
  const sucursalActiva = useSucursalActiva();
  useEffect(() => {
    if (sucursalActiva && sucursales.some(s => s.id === sucursalActiva)) {
      setSucursalId(sucursalActiva);
    }
  }, [sucursalActiva, sucursales]); // eslint-disable-line react-hooks/exhaustive-deps
  const [fecha, setFecha]                 = useState(hoyAR());
  const [observaciones, setObs]           = useState('');
  const [cheques, setCheques]             = useState<Cheque[]>([]);
  // Cheque como pago: emitir uno nuevo ('nuevo') o endosar uno en cartera ('endoso').
  const [chequeModo, setChequeModo]       = useState<'nuevo' | 'endoso'>('nuevo');
  const [chequesCartera, setChequesCartera] = useState<ChequeCartera[]>([]);
  // Todos los cheques recibidos (cualquier estado), solo para mostrarlos en la
  // lista de endoso; los que no están en cartera se ven pero no se pueden tildar.
  const [chequesRecibidos, setChequesRecibidos] = useState<ChequeCartera[]>([]);
  const [endososSel, setEndososSel]       = useState<Set<string>>(new Set());
  const [loadingCartera, setLoadingCartera] = useState(false);
  const [qEndoso, setQEndoso] = useState('');
  // Por defecto solo los endosables: los ya usados (endosados, acreditados…)
  // confunden ("me salen cheques que no tengo"). Se pueden ver a pedido.
  const [verUsados, setVerUsados] = useState(false);

  const [saving, setSaving]               = useState(false);
  const [error, setError]                 = useState<string | null>(null);
  const [okMsg, setOkMsg]                 = useState<string | null>(null);

  // Imputación de un pago a cuenta ya registrado contra comprobantes pendientes
  const [imputarTarget, setImputarTarget] = useState<PagoHist | null>(null);
  const [impPend, setImpPend]             = useState<EgresoPendiente[]>([]);
  const [impSel, setImpSel]               = useState<Record<string, { sel: boolean; monto: string; pend: number }>>({});
  const [impLoading, setImpLoading]       = useState(false);
  const [impReclasificar, setImpReclas]   = useState(true);
  const [imputando, setImputando]         = useState(false);
  const [impError, setImpError]           = useState<string | null>(null);

  // Anulación de un pago del historial
  const [anularTarget, setAnularTarget]   = useState<PagoHist | null>(null);
  const [motivoAnular, setMotivoAnular]   = useState('');
  const [anulando, setAnulando]           = useState(false);
  const [anularError, setAnularError]     = useState<string | null>(null);

  // ── Cargar catálogos ──────────────────────────────────────────────────────
  useEffect(() => {
    Promise.all([
      apiFetch('/api/proveedores?limit=500&activo=all').then(r => r.json()).catch(() => ({ proveedores: [] })),
      apiFetch('/api/ventas/medios-pago?contexto=pago_proveedor').then(r => r.json()).catch(() => ({ medios: [] })),
      apiFetch('/api/cuentas-bancarias').then(r => r.json()).catch(() => ({ cuentas: [] })),
      apiFetch('/api/sucursales').then(r => r.json()).catch(() => ({ sucursales: [] })),
    ]).then(([prov, mp, cb, suc]) => {
      setProveedores(prov.proveedores ?? []);
      const mediosArr: MedioPago[] = mp.medios ?? mp.medios_pago ?? [];
      setMediosPago(mediosArr);
      if (mediosArr.length > 0) setMedios([{ medio_pago_id: mediosArr[0].id, monto: '', cuenta_bancaria_id: '' }]);
      setCuentas(cb.cuentas ?? []);
      const sArr = suc.sucursales ?? [];
      setSucursales(sArr);
      if (sArr.length > 0) {
        setSucursalId(sucursalPorDefecto(sArr));
      }
    });
  }, []);

  // ── Cargar pendientes + historial al elegir proveedor ──────────────────────
  const cargarProveedor = useCallback(async (id: string) => {
    setLoadingPend(true);
    setError(null); setOkMsg(null);
    try {
      const [pend, hist] = await Promise.all([
        apiFetch(`/api/egresos/pendientes?proveedor_id=${id}&limit=200`).then(r => r.json()).catch(() => ({ egresos: [] })),
        apiFetch(`/api/pagos-proveedor?proveedor_id=${id}&limit=20`).then(r => r.json()).catch(() => ({ pagos: [] })),
      ]);
      const egresos: EgresoPendiente[] = pend.egresos ?? [];
      setPendientes(egresos);
      setHistorial(hist.pagos ?? []);
      // Inicializar mapa de aplicaciones con el SALDO pendiente real (total menos
      // lo ya pagado), no con el total del comprobante: un egreso 'parcial' se
      // ofrece por lo que falta. El backend valida el tope igual.
      const map: Record<string, { sel: boolean; monto: string; pend: number }> = {};
      for (const e of egresos) {
        const pend = parseFloat(e.pendiente ?? e.total) || 0;
        map[e.id] = { sel: false, monto: pend.toFixed(2), pend };
      }
      setAplic(map);
    } finally {
      setLoadingPend(false);
    }
  }, []);

  useEffect(() => {
    if (proveedorId) cargarProveedor(proveedorId);
    else { setPendientes([]); setHistorial([]); setAplic({}); }
  }, [proveedorId, cargarProveedor]);

  // ── Registro global: todos los pagos a proveedores ─────────────────────────
  const cargarTodos = useCallback(async () => {
    setLoadingTodos(true);
    try {
      const data = await apiFetch('/api/pagos-proveedor?limit=200&incluir_anulados=true')
        .then(r => r.json()).catch(() => ({ pagos: [] }));
      setTodosPagos(data.pagos ?? []);
    } finally {
      setLoadingTodos(false);
    }
  }, []);

  useEffect(() => { cargarTodos(); }, [cargarTodos]);

  const registroFiltrado = useMemo(() => {
    const q = filtroRegistro.trim().toLowerCase();
    if (!q) return todosPagos;
    return todosPagos.filter(p =>
      (p.proveedor_nombre ?? '').toLowerCase().includes(q) ||
      (p.observaciones ?? '').toLowerCase().includes(q) ||
      (p.medio_pago_nombre ?? '').toLowerCase().includes(q));
  }, [filtroRegistro, todosPagos]);

  // ── Derivados ──────────────────────────────────────────────────────────────
  const proveedor = proveedores.find(p => p.id === proveedorId);
  const saldoProv = proveedor
    ? (parseFloat(proveedor.saldo_facturado ?? '0') || 0) + (parseFloat(proveedor.saldo_no_facturado ?? '0') || 0)
    : 0;

  const provFiltrados = useMemo(() => {
    const q = busca.trim().toLowerCase();
    if (!q) return proveedores;
    return proveedores.filter(p =>
      p.razon_social.toLowerCase().includes(q) || (p.cuit ?? '').toLowerCase().includes(q));
  }, [busca, proveedores]);

  // Helpers por medio de pago
  const nombreMedio    = (id: string) => mediosPago.find(m => m.id === id)?.nombre ?? '';
  const esEfectivoId   = (id: string) => /efectivo/i.test(nombreMedio(id));
  const esChequeId     = (id: string) => /cheque/i.test(nombreMedio(id));
  const requiereCuenta = (id: string) => !!mediosPago.find(m => m.id === id)?.requiere_cuenta;

  const hayEfectivo = medios.some(m => esEfectivoId(m.medio_pago_id));
  const hayCheque   = medios.some(m => esChequeId(m.medio_pago_id));

  const totalCheques = cheques.reduce((s, c) => s + (parseFloat(c.importe) || 0), 0);
  const totalEndosos = chequesCartera
    .filter(c => endososSel.has(c.id))
    .reduce((s, c) => s + (parseFloat(c.importe) || 0), 0);
  // Importe cubierto por la línea de medio Cheque: emitidos nuevos o endosados.
  const totalChequePago = chequeModo === 'endoso' ? totalEndosos : totalCheques;
  // Monto efectivo de una línea: si es cheque, lo determina el detalle de cheques.
  const montoLinea = (m: MedioLinea) => esChequeId(m.medio_pago_id) ? totalChequePago : (parseFloat(m.monto) || 0);
  const totalMedios = medios.reduce((s, m) => s + montoLinea(m), 0);

  // Al incluir un medio Cheque en modo "nuevo", mostrar una fila lista para completar;
  // al quitarlo, limpiar filas y selección de endoso.
  useEffect(() => {
    if (hayCheque && chequeModo === 'nuevo') {
      setCheques(prev => prev.length === 0
        ? [chequeVacio()]
        : prev);
    } else if (!hayCheque) {
      setCheques([]);
      setEndososSel(new Set());
      setChequeModo('nuevo');
    }
  }, [hayCheque, chequeModo]);

  // ── Endoso que llega desde la ficha de un cheque (?endosar=<id>) ───────────
  // Arranca con una línea Cheque en modo «Endosar en cartera» y ese cheque
  // tildado. Tiene que ir DESPUÉS del efecto de arriba: cuando los medios se
  // cargan (o recargan) ese efecto ve "sin cheque" y resetea el modo; si este
  // corriera antes, el reset le ganaría.
  const [endosarId, setEndosarId] = useState<string | null>(null);
  useEffect(() => {
    setEndosarId(new URLSearchParams(window.location.search).get('endosar'));
  }, []);
  useEffect(() => {
    if (!endosarId || mediosPago.length === 0) return;
    const medioCheque = mediosPago.find(m => /cheque/i.test(m.nombre));
    if (!medioCheque) return;
    setMedios([{ medio_pago_id: medioCheque.id, monto: '', cuenta_bancaria_id: '' }]);
    setChequeModo('endoso');
    setEndososSel(new Set([endosarId]));
  }, [endosarId, mediosPago]);

  // Traer todos los cheques recibidos al entrar al modo endoso. Solo los que
  // están en cartera son endosables; el resto se lista con su estado.
  useEffect(() => {
    if (!hayCheque || chequeModo !== 'endoso' || chequesRecibidos.length > 0) return;
    setLoadingCartera(true);
    apiFetch('/api/cheques?tipo=recibido&limit=500')
      .then(r => r.json())
      .then(d => {
        const todos: ChequeCartera[] = d.cheques ?? [];
        setChequesRecibidos(todos);
        setChequesCartera(todos.filter(c => c.estado === 'en_cartera'));
      })
      .catch(() => { setChequesRecibidos([]); setChequesCartera([]); })
      .finally(() => setLoadingCartera(false));
  }, [hayCheque, chequeModo, chequesRecibidos.length]);

  // Lista a mostrar: primero los endosables (vencimiento más próximo arriba),
  // después el resto (más recientes arriba).
  const listaEndoso = useMemo(() => {
    const base = chequesRecibidos.length > 0 ? chequesRecibidos : chequesCartera;
    const venc = (c: ChequeCartera) => c.fecha_vencimiento ?? '';
    const cart = base.filter(c => (c.estado ?? 'en_cartera') === 'en_cartera')
      .sort((a, b) => venc(a).localeCompare(venc(b)));
    const otros = base.filter(c => (c.estado ?? 'en_cartera') !== 'en_cartera')
      .sort((a, b) => venc(b).localeCompare(venc(a)));
    return [...cart, ...otros];
  }, [chequesRecibidos, chequesCartera]);
  const listaEndosoVisible = useMemo(
    () => listaEndoso.filter(c =>
      (verUsados || (c.estado ?? 'en_cartera') === 'en_cartera') && chequeCoincide(c, qEndoso)),
    [listaEndoso, qEndoso, verUsados]);

  const toggleEndoso = (id: string) =>
    setEndososSel(prev => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });

  // En «Pago a cuenta» un cheque endosado va entero (no se puede endosar por
  // menos): el monto a pagar sigue a lo que suman los medios al tildar cheques,
  // así los centavos del cheque no traban el pago.
  useEffect(() => {
    if (modo !== 'cuenta' || chequeModo !== 'endoso' || endososSel.size === 0) return;
    setMontoCuenta(totalMedios.toFixed(2));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endososSel]);

  const totalAplicado = useMemo(() =>
    Object.values(aplic).reduce((s, a) => s + (a.sel ? (parseFloat(a.monto) || 0) : 0), 0),
    [aplic]);

  const totalPago = modo === 'aplicar' ? totalAplicado : (parseFloat(montoCuenta) || 0);

  // ── Pago parcial ───────────────────────────────────────────────────────────
  // Si los medios suman menos que lo tildado, se paga igual: el importe se
  // prorratea entre los comprobantes seleccionados y lo no cubierto queda como
  // deuda (el backend deja cada egreso en 'parcial' y sigue listándose acá).
  const esParcial   = modo === 'aplicar' && totalMedios > 0 && totalMedios < totalPago - 0.01;
  const restoDeuda  = esParcial ? +(totalPago - totalMedios).toFixed(2) : 0;
  // Pago de más: se imputa lo tildado y el sobrante queda como pago a cuenta
  // (saldo a favor) del mismo pago, en vez de rebotar todo a «Pago a cuenta».
  const excedente   = modo === 'aplicar' && totalPago > 0 && totalMedios - totalPago > 0.01
    ? +(totalMedios - totalPago).toFixed(2) : 0;
  const seleccionados = useMemo(() =>
    Object.entries(aplic)
      .filter(([, a]) => a.sel && parseFloat(a.monto) > 0)
      .map(([egreso_id, a]) => ({ egreso_id, monto: parseFloat(a.monto), pend: a.pend })),
    [aplic]);

  // ── Mutadores ───────────────────────────────────────────────────────────────
  const toggleEgreso = (id: string) => setAplic(p => ({ ...p, [id]: { ...p[id], sel: !p[id].sel } }));
  const setMontoEgreso = (id: string, v: string) => setAplic(p => ({ ...p, [id]: { ...p[id], monto: v } }));
  const seleccionarTodos = (sel: boolean) =>
    setAplic(p => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, { ...v, sel }])));

  // Medios de pago (líneas)
  const addMedio = () => {
    const usados = new Set(medios.map(m => m.medio_pago_id));
    const libre = mediosPago.find(m => !usados.has(m.id)) ?? mediosPago[0];
    if (libre) setMedios(p => [...p, { medio_pago_id: libre.id, monto: '', cuenta_bancaria_id: '' }]);
  };
  const updMedio = (i: number, f: keyof MedioLinea, v: string) =>
    setMedios(p => p.map((m, j) => j === i ? { ...m, [f]: v } : m));
  const delMedio = (i: number) => setMedios(p => p.length > 1 ? p.filter((_, j) => j !== i) : p);
  // Autocompletar el monto de una línea con lo que falta para llegar al total
  const restoMedio = (i: number) => +(totalPago - medios.reduce((s, m, j) => s + (j === i ? 0 : montoLinea(m)), 0)).toFixed(2);

  const addCheque = () => setCheques(p => [...p, chequeVacio()]);
  const patchCheque = (i: number, cambios: Partial<Cheque>) => setCheques(p => p.map((c, j) => j === i ? { ...c, ...cambios } : c));
  const updCheque = (i: number, f: keyof Cheque, v: string) => setCheques(p => p.map((c, j) => j === i ? { ...c, [f]: v } : c));
  const delCheque = (i: number) => setCheques(p => p.filter((_, j) => j !== i));

  // ── Envío ─────────────────────────────────────────────────────────────────
  const submit = async () => {
    setError(null); setOkMsg(null);
    if (!proveedorId) return setError('Seleccioná un proveedor');
    if (medios.length === 0 || medios.some(m => !m.medio_pago_id)) return setError('Seleccioná el medio de pago');
    if (totalPago <= 0) return setError('El monto a pagar debe ser mayor a 0');
    if (medios.some(m => !esChequeId(m.medio_pago_id) && montoLinea(m) <= 0)) return setError('Ingresá el monto de cada medio de pago');
    if (medios.some(m => requiereCuenta(m.medio_pago_id) && !m.cuenta_bancaria_id)) return setError('Seleccioná la cuenta bancaria del medio correspondiente');
    // En «aplicar» se admite pagar de MENOS (queda parcial y se prorratea) y de
    // MÁS (se imputa lo tildado y el sobrante queda como saldo a favor).
    if (modo === 'cuenta' && Math.abs(totalMedios - totalPago) > 0.01) {
      return setError(`Los medios de pago (${ars.format(totalMedios)}) deben sumar el total a pagar (${ars.format(totalPago)})`);
    }
    if (modo === 'aplicar') {
      if (totalMedios <= 0) return setError('Ingresá el monto de los medios de pago');
      if (seleccionados.some(s => s.monto - s.pend > 0.01)) {
        return setError('Hay un comprobante con un monto mayor a su saldo pendiente');
      }
    }
    if (hayCheque && chequeModo === 'nuevo' && cheques.filter(c => c.fecha_vencimiento && c.importe).length === 0) {
      return setError('Cargá el detalle de los cheques');
    }
    if (hayCheque && chequeModo === 'endoso' && endososSel.size === 0) {
      return setError('Elegí al menos un cheque en cartera para endosar');
    }

    // Lo que realmente se paga son los medios cargados. Si alcanza para todo lo
    // tildado se imputa tal cual; si no, se prorratea entre esos comprobantes.
    const montoPagado = modo === 'aplicar' ? +totalMedios.toFixed(2) : totalPago;
    const aplicaciones = modo === 'aplicar'
      ? (esParcial
          ? prorratear(seleccionados.map(({ egreso_id, monto }) => ({ egreso_id, monto })), montoPagado)
          : seleccionados.map(({ egreso_id, monto }) => ({ egreso_id, monto })))
      : [];

    if (modo === 'aplicar' && aplicaciones.length === 0) return setError('Seleccioná al menos un comprobante a pagar');

    // Cheques propios: una fila con algún dato es un cheque y tiene que estar
    // completa (antes las incompletas se descartaban sin aviso).
    const chequesNuevos = (hayCheque && chequeModo === 'nuevo')
      ? cheques.filter(c => c.banco || c.numero_cheque || c.importe)
      : [];
    // Un cheque de cliente que ya está en cartera no se emite de nuevo: se
    // endosa. Si los cargados a mano están todos en cartera, se pasan solos a
    // «Endosar en cartera» para que el usuario revise y confirme.
    if (chequesNuevos.length > 0) {
      let cartera = chequesCartera;
      if (cartera.length === 0) {
        try {
          const r = await apiFetch('/api/cheques?tipo=recibido&estado=en_cartera&limit=500');
          cartera = (await r.json()).cheques ?? [];
        } catch { cartera = []; }
      }
      const norm = (s: string | null) => (s ?? '').replace(/\D/g, '').replace(/^0+/, '');
      const mismoBanco = (a: string | null, b: string) => {
        const x = (a ?? '').trim().toLowerCase(), y = b.trim().toLowerCase();
        return !x || !y || x.includes(y) || y.includes(x);
      };
      const enCartera = chequesNuevos.map(c => cartera.find(k =>
        norm(c.numero_cheque) !== '' && norm(k.numero_cheque) === norm(c.numero_cheque) && mismoBanco(k.banco, c.banco)));
      if (enCartera.some(Boolean)) {
        if (enCartera.every(Boolean)) {
          setChequesCartera(cartera);
          setChequeModo('endoso');
          setEndososSel(new Set(enCartera.map(k => k!.id)));
          return setError('Esos cheques ya están en cartera (son de clientes): los pasé a «Endosar en cartera». Revisá el total y volvé a tocar «Registrar pago».');
        }
        const nums = chequesNuevos.filter((_, i) => enCartera[i]).map(c => `#${c.numero_cheque}`).join(', ');
        return setError(`Los cheques ${nums} ya están en cartera: quitalos de acá y elegilos en «Endosar en cartera».`);
      }
    }
    for (const [i, c] of chequesNuevos.entries()) {
      const err = errorCheque(c, 'emitido');
      if (err) return setError(`Cheque ${i + 1}: ${err}`);
    }

    const body = {
      proveedor_id: proveedorId,
      monto: montoPagado,
      fecha,
      sucursal_id: sucursalId || null,
      observaciones: observaciones.trim() || null,
      facturado: modo === 'cuenta' ? facturado : undefined,
      aplicaciones,
      medios: medios.map(m => ({
        medio_pago_id: m.medio_pago_id,
        monto: montoLinea(m),
        cuenta_bancaria_id: m.cuenta_bancaria_id || null,
      })),
      cheques: chequesNuevos.map(c => ({
        banco: c.banco.trim(), numero_cheque: c.numero_cheque.trim(),
        fecha_vencimiento: c.fecha_vencimiento, importe: c.importe,
        ...chequeExtraPayload(c, 'emitido'),
      })),
      endosos: (hayCheque && chequeModo === 'endoso')
        ? chequesCartera
            .filter(c => endososSel.has(c.id))
            .map(c => ({ cheque_origen: c.origen_tipo, cheque_id: c.id, importe: parseFloat(c.importe) }))
        : [],
    };

    setSaving(true);
    try {
      const res = await apiFetch('/api/pagos-proveedor', { method: 'POST', body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? 'Error al registrar el pago'); return; }
      setOkMsg(esParcial
        ? `Pago parcial de ${ars.format(montoPagado)} registrado. Quedan ${ars.format(restoDeuda)} como deuda con el proveedor.`
        : excedente > 0
        ? `Pago de ${ars.format(montoPagado)} registrado. Se imputaron ${ars.format(montoPagado - excedente)} a los comprobantes y ${ars.format(excedente)} quedan a favor (pago a cuenta).`
        : `Pago de ${ars.format(montoPagado)} registrado correctamente.`);
      // Reset del formulario y recarga del proveedor (saldos actualizados)
      setMontoCuenta(''); setObs(''); setCheques([]);
      setChequeModo('nuevo'); setEndososSel(new Set()); setChequesCartera([]); setChequesRecibidos([]); setEndosarId(null);
      setMedios(mediosPago.length > 0 ? [{ medio_pago_id: mediosPago[0].id, monto: '', cuenta_bancaria_id: '' }] : []);
      await recargarSaldos();
      await cargarProveedor(proveedorId);
      await cargarTodos();
    } catch {
      setError('Error de conexión con el servidor');
    } finally {
      setSaving(false);
    }
  };

  const recargarSaldos = async () => {
    const prov = await apiFetch('/api/proveedores?limit=500&activo=all').then(r => r.json()).catch(() => ({ proveedores: [] }));
    setProveedores(prov.proveedores ?? []);
  };

  // ── Imputación de un pago a cuenta ya registrado ───────────────────────────
  // Trae los comprobantes pendientes del proveedor del pago y pre-tilda los más
  // viejos hasta agotar el saldo sin imputar (mismo criterio que aplicaría a mano
  // el usuario: primero lo que vence antes).
  const abrirImputar = async (h: PagoHist) => {
    setImputarTarget(h);
    setImpError(null);
    setImpReclas(true);
    setImpSel({});
    setImpPend([]);
    setImpLoading(true);
    try {
      const provId = h.proveedor_id ?? proveedorId;
      const data = await apiFetch(`/api/egresos/pendientes?proveedor_id=${provId}&limit=200`)
        .then(r => r.json()).catch(() => ({ egresos: [] }));
      const egresos: EgresoPendiente[] = data.egresos ?? [];
      setImpPend(egresos);

      let resto = parseFloat(h.sin_imputar ?? h.monto) || 0;
      const map: Record<string, { sel: boolean; monto: string; pend: number }> = {};
      for (const e of egresos) {
        const pend = parseFloat(e.pendiente ?? e.total) || 0;
        const asignado = Math.min(pend, Math.max(0, resto));
        map[e.id] = { sel: asignado > 0.005, monto: asignado.toFixed(2), pend };
        resto = +(resto - asignado).toFixed(2);
      }
      setImpSel(map);
    } finally {
      setImpLoading(false);
    }
  };

  // Pagos del proveedor elegido con dinero todavía sin imputar.
  const pagosSinImputar = useMemo(
    () => historial.filter(h => !h.anulado && parseFloat(h.sin_imputar ?? '0') > 0.01),
    [historial],
  );
  const sinImputarProv = useMemo(
    () => pagosSinImputar.reduce((s, h) => s + (parseFloat(h.sin_imputar ?? '0') || 0), 0),
    [pagosSinImputar],
  );

  const impDisponible = parseFloat(imputarTarget?.sin_imputar ?? imputarTarget?.monto ?? '0') || 0;
  const impTotal = Object.values(impSel).reduce((s, a) => s + (a.sel ? (parseFloat(a.monto) || 0) : 0), 0);

  // Comprobantes tildados que están en la columna contraria a la del pago: el
  // pago descontó de "blanco" y se aplica a informales, o al revés. Si no se
  // reclasifica, el total del proveedor queda bien pero el desglose facturado /
  // no facturado queda cruzado.
  const impCruzados = useMemo(() => {
    if (!imputarTarget) return [];
    const pagoFact = !!imputarTarget.facturado;
    return impPend.filter(e => {
      const a = impSel[e.id];
      if (!a?.sel || (parseFloat(a.monto) || 0) <= 0) return false;
      const compFact = !!(e.tipo_comprobante && e.tipo_comprobante !== 'informal');
      return compFact !== pagoFact;
    });
  }, [impPend, impSel, imputarTarget]);
  const impMontoCruzado = impCruzados.reduce(
    (s, e) => s + (parseFloat(impSel[e.id]?.monto ?? '0') || 0), 0);

  const confirmarImputar = async () => {
    if (!imputarTarget) return;
    setImpError(null);
    const aplicaciones = Object.entries(impSel)
      .filter(([, a]) => a.sel && (parseFloat(a.monto) || 0) > 0)
      .map(([egreso_id, a]) => ({ egreso_id, monto: +(parseFloat(a.monto)).toFixed(2) }));
    if (aplicaciones.length === 0) { setImpError('Seleccioná al menos un comprobante'); return; }
    if (impTotal - impDisponible > 0.01) {
      setImpError(`Estás imputando ${ars.format(impTotal)} y el pago solo tiene ${ars.format(impDisponible)} sin imputar`);
      return;
    }
    if (Object.entries(impSel).some(([, a]) => a.sel && (parseFloat(a.monto) || 0) - a.pend > 0.01)) {
      setImpError('Hay un comprobante con un monto mayor a su saldo pendiente');
      return;
    }
    setImputando(true);
    try {
      const res = await apiFetch(`/api/pagos-proveedor/${imputarTarget.id}/imputar`, {
        method: 'POST',
        body: JSON.stringify({ aplicaciones, reclasificar: impReclasificar && impCruzados.length > 0 }),
      });
      const data = await res.json();
      if (!res.ok) { setImpError(data.error ?? 'Error al imputar el pago'); return; }
      setImputarTarget(null);
      setOkMsg(`Se imputaron ${ars.format(data.imputado ?? impTotal)} a ${aplicaciones.length} comprobante(s).`
        + ((data.sin_imputar ?? 0) > 0.01 ? ` Quedan ${ars.format(data.sin_imputar)} sin imputar.` : ''));
      await recargarSaldos();
      if (proveedorId) await cargarProveedor(proveedorId);
      await cargarTodos();
    } catch {
      setImpError('Error de conexión con el servidor');
    } finally {
      setImputando(false);
    }
  };

  const confirmarAnular = async () => {
    if (!anularTarget) return;
    setAnularError(null);
    if (!motivoAnular.trim()) { setAnularError('Ingresá el motivo de la anulación'); return; }
    setAnulando(true);
    try {
      const res = await apiFetch(`/api/pagos-proveedor/${anularTarget.id}/anular`, {
        method: 'POST', body: JSON.stringify({ motivo: motivoAnular.trim() }),
      });
      const data = await res.json();
      if (!res.ok) { setAnularError(data.error ?? 'Error al anular el pago'); return; }
      setAnularTarget(null);
      setMotivoAnular('');
      setOkMsg('Pago anulado.');
      await recargarSaldos();
      if (proveedorId) await cargarProveedor(proveedorId);
      await cargarTodos();
    } catch {
      setAnularError('Error de conexión con el servidor');
    } finally {
      setAnulando(false);
    }
  };

  const inputCls = 'w-full bg-kp-surface border border-kp-border rounded-lg px-3 py-2 min-h-touch md:min-h-touch-sm text-base md:text-sm text-kp-white placeholder-kp-gray focus:outline-none focus:border-kp-red transition-colors';
  const labelCls = 'block text-xs font-semibold uppercase tracking-widest text-kp-gray mb-1';
  const cardCls  = 'rounded-xl border border-kp-border p-5 space-y-4 bg-kp-surface';

  return (
    <section className="space-y-5 pb-12">
      {/* Encabezado */}
      <div className="flex items-center gap-2">
        <span className="w-1 h-5 md:h-6 bg-kp-red rounded-full block shrink-0" />
        <h2 className="text-lg md:text-2xl font-bold uppercase tracking-wide">Pago a Proveedores</h2>
      </div>

      {endosarId && (
        <div className="rounded-xl border border-sky-700/50 bg-sky-950/30 px-4 py-3 text-sm text-sky-200">
          Estás endosando un cheque de cartera: ya está tildado en el medio <b>Cheque</b>.
          Elegí el proveedor y qué comprobantes paga (o «Pago a cuenta»). Al registrar el pago,
          el cheque pasa a endosado y baja la deuda con ese proveedor.
        </div>
      )}

      {/* ── Selección de proveedor ── */}
      <div className={cardCls}>
        <h3 className="text-xs font-bold uppercase tracking-widest text-kp-gray">Proveedor</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className={labelCls}>Buscar</label>
            <input type="search" placeholder="Razón social o CUIT…" value={busca}
              onChange={e => setBusca(e.target.value)} className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Proveedor *</label>
            <select value={proveedorId} onChange={e => setProveedorId(e.target.value)} className={inputCls}>
              <option value="">— Seleccionar —</option>
              {provFiltrados.map(p => (
                <option key={p.id} value={p.id}>{p.razon_social}{p.cuit ? ` (${p.cuit})` : ''}</option>
              ))}
            </select>
          </div>
        </div>
        {proveedor && (
          <div className="flex flex-wrap items-center gap-4 pt-1">
            <div className="rounded-lg bg-kp-surface2 border border-kp-border px-4 py-2">
              <span className="block text-2xs md:text-[11px] uppercase tracking-widest text-kp-gray">Saldo que le debemos</span>
              <span className={`text-lg font-bold tabular-nums ${saldoProv > 0.005 ? 'text-kp-red' : saldoProv < -0.005 ? 'text-green-400' : 'text-kp-gray'}`}>
                {fmt(saldoProv)}
              </span>
            </div>
            <a href="/proveedores" className="text-xs text-kp-gray hover:text-kp-white underline">Ver cuenta corriente completa →</a>
          </div>
        )}
        {/* Pagos ya cobrados por el proveedor que nunca se imputaron a un comprobante:
            mientras siguen sin imputar, esas facturas figuran impagas y alertan por
            vencimiento aunque el dinero ya haya salido. */}
        {/* Sin comprobantes pendientes no hay nada que imputar. Si el saldo sigue
            siendo deuda, esos pagos a cuenta ya están cancelando el saldo inicial y
            no hay nada que avisar; solo si quedamos a favor se informa, sin botones. */}
        {proveedor && sinImputarProv > 0.01 && !loadingPend && pendientes.length === 0 && saldoProv < -0.005 && (
          <p className="text-xs text-kp-gray">
            Tenemos <span className="font-semibold text-green-400">{fmt(-saldoProv)}</span> a favor con este proveedor.
            Se podrán imputar cuando se cargue una factura suya.
          </p>
        )}
        {proveedor && sinImputarProv > 0.01 && pendientes.length > 0 && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 space-y-2">
            <p className="text-sm text-amber-300">
              <span className="font-bold">{fmt(sinImputarProv)}</span> ya pagados a este proveedor sin imputar a ningún comprobante.
              {' Mientras no se imputen, sus facturas siguen figurando impagas y alertan por vencimiento.'}
            </p>
            {pagosSinImputar.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {pagosSinImputar.map(h => (
                  <button key={h.id} type="button" onClick={() => abrirImputar(h)}
                    className="text-xs px-3 py-1.5 rounded-lg border border-amber-500/50 text-amber-300 hover:bg-amber-500/20 transition-colors">
                    Imputar {fmt(h.sin_imputar!)} del {fmtFecha(h.fecha)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {proveedorId && (
        <>
          {/* ── Modo de pago ── */}
          <div className="flex gap-3">
            {([
              ['aplicar', 'Aplicar a comprobantes', 'Pagar facturas/egresos pendientes'],
              ['cuenta',  'Pago a cuenta',           'Descontar del saldo global'],
            ] as [typeof modo, string, string][]).map(([val, label, hint]) => (
              <button key={val} type="button" onClick={() => setModo(val)}
                className={['flex-1 text-left px-5 py-3 rounded-xl border-2 transition-colors',
                  modo === val ? 'border-kp-red bg-kp-red/10' : 'border-kp-border bg-kp-surface hover:border-kp-gray'].join(' ')}>
                <div className={`text-sm font-bold ${modo === val ? 'text-kp-white' : 'text-kp-gray-lt'}`}>
                  {modo === val && <span className="inline-block w-2 h-2 rounded-full bg-kp-red mr-2 align-middle" />}{label}
                </div>
                <div className="text-xs text-kp-gray mt-0.5">{hint}</div>
              </button>
            ))}
          </div>

          {/* ── Aplicar a comprobantes ── */}
          {modo === 'aplicar' && (
            <div className={cardCls}>
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-widest text-kp-gray">Comprobantes pendientes ({pendientes.length})</h3>
                {pendientes.length > 0 && (
                  <div className="flex gap-2 text-xs">
                    <button onClick={() => seleccionarTodos(true)} className="text-kp-gray hover:text-kp-white underline">Todos</button>
                    <button onClick={() => seleccionarTodos(false)} className="text-kp-gray hover:text-kp-white underline">Ninguno</button>
                  </div>
                )}
              </div>

              {loadingPend ? (
                <div className="flex justify-center py-10 text-kp-gray"><Spinner /></div>
              ) : pendientes.length === 0 ? (
                <p className="text-center py-8 text-sm text-kp-gray">Este proveedor no tiene comprobantes pendientes de pago. Usá «Pago a cuenta» si querés registrar un pago igual.</p>
              ) : (
                <div className="rounded-xl border border-kp-border overflow-hidden">
                  <table className="min-w-full text-sm">
                    <thead>
                      <tr className="bg-kp-surface2 border-b border-kp-border">
                        <th className="w-8 px-3 py-2" />
                        <th className="text-left px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Comprobante</th>
                        <th className="text-left px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Descripción</th>
                        <th className="text-center px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Venc.</th>
                        <th className="text-right px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Total</th>
                        <th className="text-right px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest w-36">A pagar</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-kp-border">
                      {pendientes.map(e => {
                        const a = aplic[e.id];
                        return (
                          <tr key={e.id} className={`bg-kp-surface transition-colors ${a?.sel ? 'bg-kp-red/5' : 'hover:bg-kp-surface2'}`}>
                            <td className="px-3 py-2 text-center">
                              <input type="checkbox" checked={a?.sel ?? false} onChange={() => toggleEgreso(e.id)} className="rounded border-kp-border" />
                            </td>
                            <td className="px-3 py-2 whitespace-nowrap">
                              <span className="text-xs font-semibold text-kp-white">{TIPO_COMP_LABEL[e.tipo_comprobante ?? ''] ?? e.tipo_comprobante ?? '—'}</span>
                              {e.numero_comprobante && <span className="ml-1 text-xs text-kp-gray font-mono">{e.punto_venta ? `${e.punto_venta}-` : ''}{e.numero_comprobante}</span>}
                              {e.estado_pago === 'parcial' && <span className="ml-1 text-2xs md:text-[10px] text-blue-400">(parcial)</span>}
                            </td>
                            <td className="px-3 py-2 text-xs text-kp-gray-lt max-w-[220px] truncate">{e.descripcion}</td>
                            <td className="px-3 py-2 text-center text-xs text-kp-gray whitespace-nowrap">{e.fecha_vencimiento_pago ? fmtFecha(e.fecha_vencimiento_pago) : '—'}</td>
                            <td className="px-3 py-2 text-right tabular-nums text-xs text-kp-gray-lt">
                              {fmt(e.total)}
                              {a && Math.abs(a.pend - (parseFloat(e.total) || 0)) > 0.01 && (
                                <span className="block text-2xs md:text-[10px] text-blue-400">pendiente {fmt(a.pend)}</span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              <NumericInput value={a?.monto ?? ''} disabled={!a?.sel}
                                onChange={ev => setMontoEgreso(e.id, ev.target.value)}
                                className={`w-full text-right bg-kp-surface2 border border-kp-border rounded px-2 py-1 text-sm text-kp-white focus:outline-none focus:border-kp-red disabled:opacity-40`} />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* ── Pago a cuenta ── */}
          {modo === 'cuenta' && (
            <div className={cardCls}>
              <h3 className="text-xs font-bold uppercase tracking-widest text-kp-gray">Pago a cuenta</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className={labelCls}>Monto a pagar *</label>
                  <NumericInput placeholder="0.00" value={montoCuenta} onChange={e => setMontoCuenta(e.target.value)}
                    className={`${inputCls} text-lg font-bold`} />
                </div>
                <div className="flex items-end pb-1">
                  <label className="flex items-center gap-2 cursor-pointer text-sm text-kp-gray-lt">
                    <input type="checkbox" checked={facturado} onChange={e => setFacturado(e.target.checked)} className="rounded border-kp-border" />
                    Imputar como <span className="text-kp-white font-semibold">facturado</span> (por defecto: no facturado)
                  </label>
                </div>
              </div>
            </div>
          )}

          {/* ── Forma de pago ── */}
          <div className={cardCls}>
            <h3 className="text-xs font-bold uppercase tracking-widest text-kp-gray">Forma de pago</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <div>
                <label className={labelCls}>Fecha</label>
                <input type="date" value={fecha} onChange={e => setFecha(e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Sucursal</label>
                <select value={sucursalId} onChange={e => setSucursalId(e.target.value)} className={inputCls}>
                  <option value="">— Sin asignar —</option>
                  {sucursales.map(s => <option key={s.id} value={s.id}>{s.nombre}</option>)}
                </select>
              </div>
            </div>

            {/* Medios de pago (uno o varios: pago dividido) */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className={labelCls}>Medios de pago * <span className="normal-case text-kp-gray/60">— podés dividir el pago</span></label>
                <button type="button" onClick={addMedio}
                  className="flex items-center gap-1 text-xs font-semibold text-white bg-kp-red/90 hover:bg-kp-red transition-colors px-3 py-1.5 rounded-lg shadow">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" className="w-3.5 h-3.5">
                    <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                  </svg>
                  Agregar medio
                </button>
              </div>

              {medios.map((m, i) => {
                const cheque = esChequeId(m.medio_pago_id);
                const cuenta = requiereCuenta(m.medio_pago_id);
                const resto  = restoMedio(i);
                return (
                  <div key={i} className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-end rounded-lg border border-kp-border bg-kp-surface2/40 p-2">
                    <div className="sm:col-span-4">
                      <label className={labelCls}>Medio</label>
                      <select value={m.medio_pago_id} onChange={e => updMedio(i, 'medio_pago_id', e.target.value)} className={inputCls}>
                        {mediosPago.map(mp => <option key={mp.id} value={mp.id}>{mp.nombre}</option>)}
                      </select>
                    </div>
                    <div className={cuenta ? 'sm:col-span-4' : 'sm:col-span-7'}>
                      <div className="flex items-center justify-between">
                        <label className={labelCls}>Monto</label>
                        {!cheque && resto > 0 && (
                          <button type="button" onClick={() => updMedio(i, 'monto', String(resto))}
                            className="text-2xs md:text-[10px] text-kp-red hover:underline mb-1">usar resto {fmt(resto)}</button>
                        )}
                      </div>
                      {cheque
                        ? <div className={`${inputCls} flex items-center justify-between text-kp-gray-lt`}>
                            <span className="tabular-nums">{fmt(totalCheques)}</span>
                            <span className="text-2xs md:text-[10px] text-kp-gray">según cheques ↓</span>
                          </div>
                        : <NumericInput value={m.monto} placeholder="0.00" onChange={e => updMedio(i, 'monto', e.target.value)} className={inputCls} />
                      }
                    </div>
                    {cuenta && (
                      <div className="sm:col-span-3">
                        <label className={labelCls}>Cuenta *</label>
                        <select value={m.cuenta_bancaria_id} onChange={e => updMedio(i, 'cuenta_bancaria_id', e.target.value)} className={inputCls}>
                          <option value="">— Cuenta —</option>
                          {cuentas.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
                        </select>
                      </div>
                    )}
                    <div className="sm:col-span-1 flex justify-end">
                      {medios.length > 1 && (
                        <button type="button" onClick={() => delMedio(i)} title="Quitar medio"
                          className="text-kp-gray hover:text-kp-red px-2 py-2">✕</button>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Total medios vs total a pagar */}
              <div className="flex items-center justify-between rounded-lg bg-kp-surface2 border border-kp-border px-4 py-2">
                <span className="text-xs uppercase tracking-widest text-kp-gray">Total medios</span>
                <div className="text-right">
                  <span className={`text-sm font-bold tabular-nums ${
                    totalPago <= 0                            ? 'text-kp-red'
                    : esParcial || excedente > 0              ? 'text-amber-400'
                    : Math.abs(totalMedios - totalPago) <= 0.01 ? 'text-green-400'
                    : 'text-kp-red'}`}>
                    {fmt(totalMedios)}
                  </span>
                  {esParcial ? (
                    <span className="block text-2xs md:text-[11px] text-amber-400">
                      Pago parcial — quedan {fmt(restoDeuda)} como deuda, prorrateados entre {seleccionados.length} comprobante{seleccionados.length === 1 ? '' : 's'}
                    </span>
                  ) : excedente > 0 ? (
                    <span className="block text-2xs md:text-[11px] text-amber-400">
                      Se pasan {fmt(excedente)}: se imputa lo tildado y el sobrante queda a favor (pago a cuenta)
                    </span>
                  ) : totalPago > 0 && Math.abs(totalMedios - totalPago) > 0.01 && (
                    <span className="block text-2xs md:text-[11px] text-kp-red">
                      {totalMedios < totalPago ? `Faltan ${fmt(totalPago - totalMedios)}` : `Se pasan ${fmt(totalMedios - totalPago)}`}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div>
              <label className={labelCls}>Observaciones</label>
              <input type="text" value={observaciones} onChange={e => setObs(e.target.value)}
                placeholder="Referencia, nº de transferencia, etc." className={inputCls} />
            </div>

            {/* Cheques */}
            {hayCheque && (
              <div className="space-y-3 pt-3 border-t border-kp-border">
                {/* Modo: emitir un cheque nuevo o endosar uno recibido en cartera */}
                <div className="flex items-center gap-2">
                  {(['nuevo', 'endoso'] as const).map(m => (
                    <button key={m} type="button" onClick={() => setChequeModo(m)}
                      className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
                        chequeModo === m
                          ? 'border-kp-red bg-kp-red/10 text-kp-white'
                          : 'border-kp-border text-kp-gray hover:text-kp-white'}`}>
                      {m === 'nuevo' ? 'Emitir cheque nuevo' : 'Endosar en cartera'}
                    </button>
                  ))}
                </div>

                {chequeModo === 'nuevo' ? (
                  <>
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-bold uppercase tracking-widest text-kp-gray">Cheques ({cheques.length})</p>
                      <button type="button" onClick={addCheque}
                        className="flex items-center gap-1 text-xs font-semibold text-white bg-kp-red/90 hover:bg-kp-red transition-colors px-3 py-1.5 rounded-lg shadow">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" className="w-3.5 h-3.5">
                          <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
                        </svg>
                        Agregar cheque
                      </button>
                    </div>

                    {cheques.map((ch, i) => {
                      const restante = +(totalPago - cheques.reduce((s, c, j) => s + (j === i ? 0 : (parseFloat(c.importe) || 0)), 0)).toFixed(2);
                      return (
                        <div key={i} className="grid grid-cols-2 sm:grid-cols-12 gap-3 items-end rounded-lg border border-kp-border bg-kp-surface2/40 p-3">
                          <div className="sm:col-span-3"><label className={labelCls}>Banco</label>
                            <input type="text" value={ch.banco} placeholder="Banco" onChange={e => updCheque(i, 'banco', e.target.value)} className={inputCls} /></div>
                          <div className="sm:col-span-3"><label className={labelCls}>Nº Cheque</label>
                            <input type="text" value={ch.numero_cheque} placeholder="00000000" onChange={e => updCheque(i, 'numero_cheque', e.target.value)} className={inputCls} /></div>
                          <div className="sm:col-span-3"><label className={labelCls}>Fecha del cheque *</label>
                            <input type="date" value={ch.fecha_vencimiento} onChange={e => updCheque(i, 'fecha_vencimiento', e.target.value)} className={inputCls} /></div>
                          <div className="sm:col-span-3">
                            <div className="flex items-center justify-between">
                              <label className={labelCls}>Importe *</label>
                              {restante > 0 && (
                                <button type="button" onClick={() => updCheque(i, 'importe', String(restante))}
                                  className="text-2xs md:text-[10px] text-kp-red hover:underline mb-1">usar resto {fmt(restante)}</button>
                              )}
                            </div>
                            <div className="flex gap-2">
                              <NumericInput value={ch.importe} placeholder="0.00" onChange={e => updCheque(i, 'importe', e.target.value)} className={inputCls} />
                              <button type="button" onClick={() => delCheque(i)} title="Quitar cheque"
                                className="self-stretch px-2 text-kp-gray hover:text-kp-red">✕</button>
                            </div>
                          </div>
                          <div className="col-span-2 sm:col-span-12">
                            <ChequeDatosExtra value={ch} onChange={c => patchCheque(i, c)} tipo="emitido"
                              fechaVencimiento={ch.fecha_vencimiento} />
                          </div>
                        </div>
                      );
                    })}
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <p className="text-xs font-bold uppercase tracking-widest text-kp-gray">
                        Cheques en cartera — {chequesCartera.length} ({endososSel.size} elegido{endososSel.size === 1 ? '' : 's'})
                      </p>
                      <input
                        type="search" value={qEndoso} onChange={e => setQEndoso(e.target.value)}
                        placeholder="Buscar nº, importe, banco, cliente o librador"
                        aria-label="Buscar cheque para endosar"
                        className="h-8 w-72 max-w-full px-2 text-xs rounded-md bg-kp-surface2 border border-kp-border text-kp-white placeholder:text-kp-gray focus:outline-none focus:border-kp-red"
                      />
                    </div>
                    {listaEndoso.length > chequesCartera.length && (
                      <label className="flex items-center gap-2 text-xs text-kp-gray cursor-pointer select-none w-fit">
                        <input type="checkbox" checked={verUsados} onChange={e => setVerUsados(e.target.checked)}
                          className="accent-kp-red" />
                        Mostrar también los ya usados ({listaEndoso.length - chequesCartera.length}: endosados, acreditados, rechazados…)
                      </label>
                    )}
                    {loadingCartera ? (
                      <p className="text-xs text-kp-gray">Cargando cheques…</p>
                    ) : listaEndoso.length === 0 ? (
                      <p className="text-xs text-kp-gray">No hay cheques recibidos cargados.</p>
                    ) : (
                      <div className="space-y-1 max-h-[28rem] overflow-y-auto pr-1">
                        {chequesCartera.length === 0 && (
                          <p className="text-xs text-kp-gray pb-1">Ningún cheque está en cartera: no hay nada para endosar ahora.</p>
                        )}
                        {listaEndosoVisible.length === 0 && qEndoso.trim() !== '' && (
                          <p className="text-xs text-kp-gray pb-1">
                            Ningún cheque {verUsados ? '' : 'en cartera '}coincide con «{qEndoso.trim()}».
                          </p>
                        )}
                        {listaEndosoVisible.map(c => {
                          const endosable = (c.estado ?? 'en_cartera') === 'en_cartera';
                          const sel = endosable && endososSel.has(c.id);
                          return (
                            <button key={c.id} type="button" disabled={!endosable}
                              onClick={() => endosable && toggleEndoso(c.id)}
                              title={endosable ? undefined : 'Solo se pueden endosar cheques en cartera'}
                              className={`w-full flex items-center gap-3 text-left rounded-lg border px-3 py-2 transition-colors ${
                                !endosable ? 'border-kp-border/60 bg-transparent opacity-50 cursor-not-allowed'
                                : sel ? 'border-kp-red bg-kp-red/10' : 'border-kp-border bg-kp-surface2/40 hover:border-kp-gray'}`}>
                              <span className={`shrink-0 w-4 h-4 rounded border flex items-center justify-center text-2xs md:text-[10px] ${
                                sel ? 'bg-kp-red border-kp-red text-white' : 'border-kp-gray text-transparent'}`}>✓</span>
                              <span className="flex-1 min-w-0">
                                <span className="block text-sm text-kp-white truncate">
                                  {(c.banco || 's/banco')} #{c.numero_cheque || 's/nº'}
                                  {c.origen_nombre ? ` · ${c.origen_nombre}` : ''}
                                </span>
                                {c.librador_nombre && c.librador_nombre !== c.origen_nombre && (
                                  <span className="block text-2xs md:text-[11px] text-kp-gray truncate">
                                    Librador: {c.librador_nombre}
                                  </span>
                                )}
                                <span className="block text-2xs md:text-[10px] text-kp-gray">
                                  Vence {fmtVenc(c.fecha_vencimiento)}
                                  {' · '}
                                  <span className={endosable ? 'text-green-400' : ''}>
                                    {ESTADO_CHEQUE_LABEL[c.estado ?? 'en_cartera'] ?? c.estado}
                                  </span>
                                </span>
                              </span>
                              <span className="shrink-0 text-sm font-semibold tabular-nums text-kp-white">{fmt(parseFloat(c.importe) || 0)}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {/* Total (define el importe del medio Cheque) */}
                <div className="flex items-center justify-between rounded-lg bg-kp-surface2 border border-kp-border px-4 py-2">
                  <span className="text-xs uppercase tracking-widest text-kp-gray">
                    {chequeModo === 'endoso' ? 'Total a endosar' : 'Total cheques'}
                  </span>
                  <span className="text-sm font-bold tabular-nums text-kp-white">{fmt(totalChequePago)}</span>
                </div>
              </div>
            )}
          </div>

          {/* ── Resumen + confirmar ── */}
          <div className={`${cardCls} sticky bottom-2 shadow-2xl`}>
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-6">
                <div>
                  <span className="block text-2xs md:text-[11px] uppercase tracking-widest text-kp-gray">Total a pagar</span>
                  <span className="text-2xl font-bold tabular-nums text-kp-white">{fmt(totalPago)}</span>
                </div>
                <div>
                  <span className="block text-2xs md:text-[11px] uppercase tracking-widest text-kp-gray">Saldo resultante</span>
                  <span className="text-lg font-bold tabular-nums text-kp-gray-lt">{fmt(saldoProv - totalPago)}</span>
                </div>
              </div>
              <button onClick={submit} disabled={saving || totalPago <= 0}
                className="flex items-center gap-2 px-6 py-3 rounded-lg bg-kp-red text-white text-sm font-semibold shadow-lg shadow-kp-red/20 hover:bg-kp-red/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
                {saving ? <><Spinner /> Registrando…</> : 'Registrar pago'}
              </button>
            </div>
            {error && <p className="text-sm text-kp-red bg-kp-red/10 border border-kp-red/30 rounded-lg px-4 py-2">{error}</p>}
            {okMsg && <p className="text-sm text-green-400 bg-green-500/10 border border-green-500/30 rounded-lg px-4 py-2">{okMsg}</p>}
          </div>

          {/* ── Historial de pagos ── */}
          {historial.length > 0 && (
            <div>
              <h3 className="text-sm font-bold uppercase tracking-widest text-kp-gray-lt mb-2 pl-1">Últimos pagos a este proveedor</h3>
              <div className="rounded-xl border border-kp-border overflow-hidden">
                <table className="min-w-full text-sm">
                  <thead>
                    <tr className="bg-kp-surface2 border-b border-kp-border">
                      <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Fecha</th>
                      <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Medio</th>
                      <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Detalle</th>
                      <th className="text-right px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Monto</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-kp-border">
                    {historial.map(h => (
                      <tr key={h.id} className={`bg-kp-surface ${h.anulado ? 'opacity-40 line-through' : ''}`}>
                        <td className="px-4 py-2 text-xs text-kp-gray whitespace-nowrap">{fmtFecha(h.fecha)}</td>
                        <td className="px-4 py-2 text-xs text-kp-gray-lt">{h.medio_pago_nombre}{h.sucursal_nombre ? ` · ${h.sucursal_nombre}` : ''}</td>
                        <td className="px-4 py-2 text-xs text-kp-gray-lt">
                          {parseInt(h.aplicaciones_count) > 0 ? `${h.aplicaciones_count} comprobante(s)` : 'Pago a cuenta'}
                          {h.observaciones ? ` — ${h.observaciones}` : ''}
                          {h.anulado ? ' · ANULADO' : ''}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums font-semibold text-kp-white">{fmt(h.monto)}</td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          {!h.anulado && pendientes.length > 0 && parseFloat(h.sin_imputar ?? '0') > 0.01 && (
                            <button onClick={() => abrirImputar(h)}
                              className="text-xs text-amber-400 hover:text-amber-300 px-2 py-1 mr-1 rounded border border-amber-500/40 hover:bg-amber-500/10 transition-colors">
                              Imputar {fmt(h.sin_imputar!)}
                            </button>
                          )}
                          {!h.anulado && (
                            <button onClick={() => { setAnularTarget(h); setMotivoAnular(''); setAnularError(null); }}
                              className="text-xs text-kp-gray hover:text-kp-red px-2 py-1 rounded border border-transparent hover:border-kp-red/40 hover:bg-kp-red/10 transition-colors">
                              Anular
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── Registro global de pagos a proveedores (siempre visible) ── */}
      <div className="pt-2 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="w-1 h-5 bg-kp-red rounded-full block" />
            <h3 className="text-sm font-bold uppercase tracking-widest text-kp-white">Registro de pagos a proveedores</h3>
            <span className="text-xs text-kp-gray">({registroFiltrado.length})</span>
          </div>
          <input
            type="search"
            value={filtroRegistro}
            onChange={e => setFiltroRegistro(e.target.value)}
            placeholder="Buscar por proveedor, medio u observación…"
            className="w-full sm:w-80 bg-kp-surface border border-kp-border rounded-lg px-3 py-2 min-h-touch md:min-h-touch-sm text-base md:text-sm text-kp-white placeholder-kp-gray focus:outline-none focus:border-kp-red transition-colors"
          />
        </div>

        <div className="rounded-xl border border-kp-border overflow-x-auto">
          <table data-rt="1" className="min-w-full text-sm">
            <thead>
              <tr className="bg-kp-surface2 border-b border-kp-border">
                <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest whitespace-nowrap">Fecha</th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Proveedor</th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Medio</th>
                <th className="text-left px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Detalle</th>
                <th className="text-right px-4 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Monto</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-kp-border">
              {loadingTodos ? (
                <tr><td colSpan={6} className="text-center py-10 text-kp-gray"><div className="flex justify-center"><Spinner /></div></td></tr>
              ) : registroFiltrado.length === 0 ? (
                <tr><td colSpan={6} className="text-center py-8 text-sm text-kp-gray">
                  {filtroRegistro ? 'No hay pagos que coincidan con la búsqueda.' : 'Todavía no se registraron pagos a proveedores.'}
                </td></tr>
              ) : registroFiltrado.map(h => (
                <tr key={h.id} className={`bg-kp-surface transition-colors hover:bg-kp-surface2 ${h.anulado ? 'opacity-40 line-through' : ''}`}>
                  <td className="px-4 py-2 text-xs text-kp-gray whitespace-nowrap">{fmtFecha(h.fecha)}</td>
                  <td className="px-4 py-2 text-xs font-semibold text-kp-white">{h.proveedor_nombre ?? '—'}</td>
                  <td className="px-4 py-2 text-xs text-kp-gray-lt whitespace-nowrap">{h.medio_pago_nombre}{h.sucursal_nombre ? ` · ${h.sucursal_nombre}` : ''}</td>
                  <td className="px-4 py-2 text-xs text-kp-gray-lt max-w-[280px] truncate">
                    {parseInt(h.aplicaciones_count) > 0 ? `${h.aplicaciones_count} comprobante(s)` : 'Pago a cuenta'}
                    {h.observaciones ? ` — ${h.observaciones}` : ''}
                    {h.anulado ? ' · ANULADO' : ''}
                  </td>
                  <td className="px-4 py-2 text-right tabular-nums font-semibold text-kp-white whitespace-nowrap">{fmt(h.monto)}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {!h.anulado && parseFloat(h.sin_imputar ?? '0') > 0.01 && (
                      <button onClick={() => abrirImputar(h)}
                        className="text-xs text-amber-400 hover:text-amber-300 px-2 py-1 mr-1 rounded border border-amber-500/40 hover:bg-amber-500/10 transition-colors">
                        Imputar {fmt(h.sin_imputar!)}
                      </button>
                    )}
                    {!h.anulado && (
                      <button onClick={() => { setAnularTarget(h); setMotivoAnular(''); setAnularError(null); }}
                        className="text-xs text-kp-gray hover:text-kp-red px-2 py-1 rounded border border-transparent hover:border-kp-red/40 hover:bg-kp-red/10 transition-colors">
                        Anular
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Modal de imputación de un pago a cuenta ── */}
      <Modal
        open={!!imputarTarget}
        onClose={() => !imputando && setImputarTarget(null)}
        title="Imputar pago a comprobantes"
        size="lg"
      >
        <div className="space-y-4">
          <p className="text-sm text-kp-gray-lt">
            Pago del {imputarTarget ? fmtFecha(imputarTarget.fecha) : ''} por{' '}
            <span className="font-bold text-kp-white">{fmt(imputarTarget?.monto ?? 0)}</span>
            {imputarTarget?.proveedor_nombre ? ` — ${imputarTarget.proveedor_nombre}` : ''}.
            Sin imputar: <span className="font-bold text-amber-300">{fmt(impDisponible)}</span>.
          </p>
          <p className="text-xs text-kp-gray">
            El dinero ya está descontado de la cuenta corriente: imputar solo vincula el pago con los comprobantes
            y los marca como pagados. No genera un pago nuevo ni toca caja ni banco.
          </p>

          {impLoading ? (
            <div className="flex justify-center py-10 text-kp-gray"><Spinner /></div>
          ) : impPend.length === 0 ? (
            <p className="text-center py-6 text-sm text-kp-gray">Este proveedor no tiene comprobantes pendientes para imputar.</p>
          ) : (
            <div className="rounded-xl border border-kp-border overflow-x-auto">
              <table className="min-w-full text-sm">
                <thead>
                  <tr className="bg-kp-surface2 border-b border-kp-border">
                    <th className="w-8 px-3 py-2" />
                    <th className="text-left px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Comprobante</th>
                    <th className="text-center px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Venc.</th>
                    <th className="text-right px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest">Pendiente</th>
                    <th className="text-right px-3 py-2 text-xs font-semibold text-kp-gray uppercase tracking-widest w-36">A imputar</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-kp-border">
                  {impPend.map(e => {
                    const a = impSel[e.id];
                    return (
                      <tr key={e.id} className={`bg-kp-surface ${a?.sel ? 'bg-kp-red/5' : ''}`}>
                        <td className="px-3 py-2 text-center">
                          <input type="checkbox" checked={a?.sel ?? false}
                            onChange={() => setImpSel(prev => ({ ...prev, [e.id]: { ...prev[e.id], sel: !prev[e.id]?.sel } }))}
                            className="rounded border-kp-border" />
                        </td>
                        <td className="px-3 py-2">
                          <span className="text-xs font-semibold text-kp-white">{TIPO_COMP_LABEL[e.tipo_comprobante ?? ''] ?? e.tipo_comprobante ?? '—'}</span>
                          {e.numero_comprobante && <span className="ml-1 text-xs text-kp-gray font-mono">{e.punto_venta ? `${e.punto_venta}-` : ''}{e.numero_comprobante}</span>}
                          <span className="block text-2xs md:text-[11px] text-kp-gray truncate max-w-[220px]">{e.descripcion}</span>
                        </td>
                        <td className="px-3 py-2 text-center text-xs text-kp-gray whitespace-nowrap">{fmtVenc(e.fecha_vencimiento_pago)}</td>
                        <td className="px-3 py-2 text-right tabular-nums text-xs text-kp-gray-lt">{fmt(a?.pend ?? e.total)}</td>
                        <td className="px-3 py-2">
                          <NumericInput value={a?.monto ?? ''} disabled={!a?.sel}
                            onChange={ev => setImpSel(prev => ({ ...prev, [e.id]: { ...prev[e.id], monto: ev.target.value } }))}
                            className="w-full text-right bg-kp-surface2 border border-kp-border rounded px-2 py-1 text-sm text-kp-white focus:outline-none focus:border-kp-red disabled:opacity-40" />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {impCruzados.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 space-y-2">
              <p className="text-sm text-amber-300">
                Este pago se cargó como <span className="font-bold">{imputarTarget?.facturado ? 'facturado (blanco)' : 'no facturado (negro)'}</span>
                {' '}y lo estás aplicando a {impCruzados.length} comprobante{impCruzados.length !== 1 ? 's' : ''}
                {' '}<span className="font-bold">{imputarTarget?.facturado ? 'informales (negro)' : 'con factura (blanco)'}</span>
                {' '}por {fmt(impMontoCruzado)}.
              </p>
              <label className="flex items-start gap-2 text-xs text-amber-300/90 cursor-pointer">
                <input type="checkbox" checked={impReclasificar}
                  onChange={e => setImpReclas(e.target.checked)}
                  className="mt-0.5 rounded border-kp-border" />
                <span>
                  Corregir el desglose facturado / no facturado del proveedor.
                  El total que le debemos no cambia: solo se mueve ese importe de una columna a la otra.
                </span>
              </label>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <span className="block text-2xs md:text-[11px] uppercase tracking-widest text-kp-gray">Total a imputar</span>
              <span className={`text-xl font-bold tabular-nums ${impTotal - impDisponible > 0.01 ? 'text-kp-red' : 'text-kp-white'}`}>{fmt(impTotal)}</span>
            </div>
            <div>
              <span className="block text-2xs md:text-[11px] uppercase tracking-widest text-kp-gray">Quedaría sin imputar</span>
              <span className="text-lg font-bold tabular-nums text-kp-gray-lt">{fmt(Math.max(0, impDisponible - impTotal))}</span>
            </div>
          </div>

          {impError && <p className="text-sm text-kp-red bg-kp-red/10 border border-kp-red/30 rounded-lg px-4 py-2">{impError}</p>}

          <div className="flex gap-3 pt-1">
            <button onClick={() => setImputarTarget(null)} disabled={imputando}
              className="flex-1 py-2 rounded-lg border border-kp-border text-sm text-kp-gray hover:text-kp-white hover:border-kp-gray transition-colors disabled:opacity-50">
              Cancelar
            </button>
            <button onClick={confirmarImputar} disabled={imputando || impTotal <= 0}
              className="flex-1 flex items-center justify-center gap-2 py-2 rounded-lg bg-kp-red text-white text-sm font-semibold hover:bg-kp-red/90 transition-colors disabled:opacity-50">
              {imputando ? <><Spinner /> Imputando…</> : 'Imputar'}
            </button>
          </div>
        </div>
      </Modal>

      {/* ── Modal de anulación ── */}
      <Modal
        open={!!anularTarget}
        onClose={() => !anulando && setAnularTarget(null)}
        title="Anular pago"
        size="md"
      >
        <div className="space-y-4">
          <p className="text-sm text-kp-gray-lt">
            Vas a anular el pago de <span className="font-bold text-kp-white">{fmt(anularTarget?.monto ?? 0)}</span> del {anularTarget ? fmtFecha(anularTarget.fecha) : ""} ({anularTarget?.medio_pago_nombre}).
          </p>
          <p className="text-xs text-amber-400/80">
            Se revertirá la cuenta corriente y el estado de los comprobantes imputados.
          </p>
          <div>
            <label className={labelCls}>Motivo *</label>
            <input type="text" value={motivoAnular} onChange={e => setMotivoAnular(e.target.value)}
              placeholder="Ej: cargado por error" className={inputCls} autoFocus />
          </div>
          {anularError && <p className="text-sm text-kp-red bg-kp-red/10 border border-kp-red/30 rounded-lg px-4 py-2">{anularError}</p>}
          <div className="flex gap-3 pt-1">
            <button onClick={() => setAnularTarget(null)} disabled={anulando}
              className="flex-1 py-2 rounded-lg border border-kp-border text-sm text-kp-gray hover:text-kp-white hover:border-kp-gray transition-colors disabled:opacity-50">
              Cancelar
            </button>
            <button onClick={confirmarAnular} disabled={anulando}
              className="flex-1 flex items-center justify-center gap-2 py-2 rounded-lg bg-kp-red text-white text-sm font-semibold hover:bg-kp-red/90 transition-colors disabled:opacity-50">
              {anulando ? <><Spinner /> Anulando…</> : 'Anular pago'}
            </button>
          </div>
        </div>
          
      </Modal>
    </section>
  );
}
