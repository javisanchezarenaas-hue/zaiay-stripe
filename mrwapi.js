'use strict';
/**
 * Conexión con MRW (SAGEC): crear envíos, descargar etiquetas, cancelar y buscar puntos MRW.
 * Variables en Render:
 *   MRW_USUARIO, MRW_PASSWORD           (las da MRW)
 *   MRW_ENTORNO = pruebas | real         (pruebas hasta que MRW active producción)
 *   MRW_FRANQUICIA (04308), MRW_ABONADO (021105), MRW_DEPARTAMENTO (vacío)
 *   MRW_AUTO = no                        (opcional: no crear envíos solos al cobrar)
 */
const db = require('./db');
const { httpErr, iso, num } = require('./util');

const ENV = () => (/^(real|prod|produccion|producción|pro)$/i.test(process.env.MRW_ENTORNO || '') ? 'real' : 'pruebas');
const URL_ = () => process.env.MRW_URL || (ENV() === 'real' ? 'https://sagec.mrw.es/MRWEnvio.asmx' : 'https://sagec-test.mrw.es/MRWEnvio.asmx');
const AUTH = () => ({
  franq: process.env.MRW_FRANQUICIA || '04308', abon: process.env.MRW_ABONADO || '021105', dep: process.env.MRW_DEPARTAMENTO || '',
  user: process.env.MRW_USUARIO || process.env.MRW_USER || '', pass: process.env.MRW_PASSWORD || process.env.MRW_PASS || '',
});
const configured = () => { const a = AUTH(); return !!(a.user && a.pass && a.franq && a.abon); };
const autoCreate = () => configured() && ENV() === 'real' && !/^(no|off|false|0)$/i.test(process.env.MRW_AUTO || '');
const status = () => ({ configured: configured(), env: ENV(), auto: autoCreate(), franquicia: AUTH().franq, abonado: AUTH().abon });

const x = v => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unx = v => String(v || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&');
/** Construye XML a partir de [nombre, valor] o [nombre, [hijos]]; omite valores vacíos. */
function el(name, v) {
  if (Array.isArray(v)) { const inner = v.filter(Boolean).map(([n, c]) => el(n, c)).join(''); return inner ? `<mrw:${name}>${inner}</mrw:${name}>` : ''; }
  if (v === undefined || v === null || v === '') return '';
  return `<mrw:${name}>${x(v)}</mrw:${name}>`;
}
const tag = (xml, name) => { const m = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml); return m ? unx(m[1].trim()) : ''; };

async function soap(action, body) {
  if (!configured()) throw httpErr(503, 'MRW no está configurado: faltan MRW_USUARIO y MRW_PASSWORD en Render');
  const a = AUTH();
  const env = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:mrw="http://www.mrw.es/"><soap:Header><mrw:AuthInfo>`
    + `<mrw:CodigoFranquicia>${x(a.franq)}</mrw:CodigoFranquicia><mrw:CodigoAbonado>${x(a.abon)}</mrw:CodigoAbonado><mrw:CodigoDepartamento>${x(a.dep)}</mrw:CodigoDepartamento>`
    + `<mrw:UserName>${x(a.user)}</mrw:UserName><mrw:Password>${x(a.pass)}</mrw:Password></mrw:AuthInfo></soap:Header><soap:Body>${body}</soap:Body></soap:Envelope>`;
  let res, text;
  try {
    res = await fetch(URL_(), { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"http://www.mrw.es/${action}"` }, body: env, signal: AbortSignal.timeout(30000) });
    text = await res.text();
  } catch (e) { throw httpErr(502, 'No se pudo conectar con MRW: ' + e.message); }
  if (!res.ok) {
    const f = tag(text, 'faultstring') || tag(text, 'Text') || String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    console.error('[mrw soap]', action, res.status, String(text || '').slice(0, 1500));
    throw httpErr(502, `MRW respondió con error (${res.status})` + (f ? ': ' + f : ''));
  }
  return text;
}

// ---------- Direcciones ----------
const VIAS = [[/^(calle|c\/|cl\.?|c\.)\s*/i, 'CL'], [/^(avenida|avda\.?|av\.?|avd\.?)\s+/i, 'AV'], [/^(plaza|pza\.?|pl\.?|plz\.?)\s+/i, 'PZ'], [/^(paseo|p[º°o]\.?|pso\.?)\s+/i, 'PS'],
  [/^(camino|cmno\.?|cm\.?)\s+/i, 'CM'], [/^(carretera|ctra\.?|cr\.?)\s+/i, 'CR'], [/^(ronda|rda\.?)\s+/i, 'RD'], [/^(partida|pda\.?)\s+/i, 'PD'], [/^(urbanizaci[oó]n|urb\.?)\s+/i, 'UR'],
  [/^(traves[ií]a|trav\.?)\s+/i, 'TR'], [/^(glorieta|gta\.?)\s+/i, 'GL'], [/^(pol[ií]gono|pol\.?)\s+/i, 'PG'], [/^(barrio|bo\.?)\s+/i, 'BO']];
function splitAddress(line1, line2) {
  let s = String(line1 || '').replace(/\s+/g, ' ').trim(), tipo = 'CL';
  for (const [re, c] of VIAS) if (re.test(s)) { tipo = c; s = s.replace(re, '').trim(); break; }
  let via = s, numero = '', resto = '';
  const m = /^(.*?)[,\s]+(?:n[º°o.]?\s*|num\.?\s*|número\s*)?(\d{1,5}[a-z]?)\b[,\s]*(.*)$/i.exec(s);
  if (m && m[1].trim()) { via = m[1].replace(/[,\s]+$/, ''); numero = m[2]; resto = m[3]; }
  resto = [resto, line2].map(v => String(v || '').trim()).filter(Boolean).join(', ');
  return { tipo, via: via.slice(0, 60), numero: numero.slice(0, 10), resto: resto.slice(0, 60) };
}
const phoneEs = p => { let d = String(p || '').replace(/\D/g, ''); if (d.length === 11 && d.startsWith('34')) d = d.slice(2); if (d.length === 13 && d.startsWith('0034')) d = d.slice(4); return d; };
function fechaMadrid(d = new Date()) { const [y, m, dd] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d).split('-'); return `${dd}/${m}/${y}`; }

// ---------- Puntos MRW ----------
function parsePoints(xml) {
  const out = []; const re = /<PuntoDeRedDTO>([\s\S]*?)<\/PuntoDeRedDTO>/g; let m;
  while ((m = re.exec(xml))) {
    let b = m[1]; const vinc = /<CodigoPuntoVinculado>([\s\S]*?)<\/CodigoPuntoVinculado>/.exec(b);
    const franq = vinc ? tag(vinc[1], 'Codigo') : ''; if (vinc) b = b.replace(vinc[0], '');
    const dir = (/<Direccion>([\s\S]*?)<\/Direccion>/.exec(b) || [, ''])[1]; b = b.replace(/<Direccion>[\s\S]*?<\/Direccion>/, '');
    const p = { code: tag(b, 'Codigo'), type: tag(b, 'Tipo'), name: tag(b, 'Nombre'), franq,
      cp: tag(dir, 'CodigoPostal'), city: tag(dir, 'Poblacion'), province: tag(dir, 'Provincia'),
      street: [tag(dir, 'TipoVia'), tag(dir, 'NombreVia'), tag(dir, 'NumeroVia')].filter(Boolean).join(' '), resto: tag(dir, 'Resto'),
      lat: Number(tag(dir, 'Latitud').replace(',', '.')) || null, lng: Number(tag(dir, 'Longitud').replace(',', '.')) || null };
    if (p.code && p.name) out.push(p);
  }
  return out;
}
const pointCache = new Map(); let allPoints = { at: 0, list: null };
async function pointsByCP(cp) {
  cp = String(cp || '').replace(/\D/g, ''); if (!/^\d{5}$/.test(cp)) throw httpErr(400, 'Código postal no válido');
  const c = pointCache.get(cp); if (c && Date.now() - c.at < 6 * 3600e3) return c.list;
  let list = [];
  try {
    const xml = await soap('GetPointsByCP', el('GetPointsByCP', [['request', [['Point', [['codigoPoint', ''], ['CodigoPostal', cp]]]]]]));
    list = parsePoints(xml);
  } catch (e) { if (e.status === 503) throw e; console.error('[mrw points]', e.message); }
  if (list.length < 3) { // completa con la lista general, por cercanía de código postal
    try {
      if (!allPoints.list || Date.now() - allPoints.at > 24 * 3600e3) { const xml = await soap('GetPointsDB', el('GetPointsDB', [['request', [['Point', [['codigoPoint', '']]]]]])); allPoints = { at: Date.now(), list: parsePoints(xml) }; }
      const seen = new Set(list.map(p => p.code)), n = Number(cp);
      const near = allPoints.list.filter(p => !seen.has(p.code) && /^\d{5}$/.test(p.cp) && p.cp.slice(0, 2) === cp.slice(0, 2)).sort((a, b) => Math.abs(Number(a.cp) - n) - Math.abs(Number(b.cp) - n));
      list = list.concat(near).slice(0, 12);
    } catch (e) { if (e.status === 503) throw e; console.error('[mrw pointsdb]', e.message); }
  }
  list = list.slice(0, 12);
  pointCache.set(cp, { at: Date.now(), list }); if (pointCache.size > 2000) pointCache.clear();
  return list;
}
const publicPoint = p => ({ code: p.code, name: p.name, address: [p.street, p.resto].filter(Boolean).join(', '), cp: p.cp, city: p.city, lat: p.lat, lng: p.lng });
async function findPoint(cp, code) { const list = await pointsByCP(cp); return list.find(p => p.code === String(code || '')) || null; }

// ---------- Envíos ----------
function buildTransm(o, cfg, opts = {}) {
  const punto = o.delivery_type === 'punto', oficina = o.delivery_type === 'oficina', avisoOf = punto || oficina; let pt = {}; try { pt = JSON.parse(o.pickup_point || '{}'); } catch (e) {}
  const tel = phoneEs(o.customer_phone), mobile = /^[67]\d{8}$/.test(tel);
  const a = punto ? { tipo: '', via: pt.street || '', numero: '', resto: pt.resto || '' } : splitAddress(o.ship_line1, o.ship_line2);
  const kg = Math.max(1, Math.ceil(Number(o.weight_kg) || 1));
  const notif = [];
  if (o.customer_email) { notif.push(['NotificacionRequest', [['CanalNotificacion', '1'], ['TipoNotificacion', avisoOf ? '3' : '4'], ['MailSMS', o.customer_email]]]); notif.push(['NotificacionRequest', [['CanalNotificacion', '1'], ['TipoNotificacion', '2'], ['MailSMS', o.customer_email]]]); }
  if (mobile) notif.push(['NotificacionRequest', [['CanalNotificacion', '2'], ['TipoNotificacion', avisoOf ? '3' : '4'], ['MailSMS', tel]]]);
  return el('TransmEnvio', [['request', [
    opts.modify ? ['ModificaDatosEnvio', [['NumeroEnvioOriginal', opts.modify]]] : null,
    ['DatosEntrega', [
      ['Direccion', [['CodigoTipoVia', a.tipo], ['Via', a.via], ['Numero', a.numero], ['Resto', a.resto],
        ['CodigoPostal', punto ? (pt.cp || o.ship_cp) : o.ship_cp], ['Poblacion', punto ? (pt.city || o.ship_city) : o.ship_city], ['Estado', punto ? '' : o.ship_state],
        punto ? ['TipoPuntoEntrega', pt.type] : null, punto ? ['CodigoPuntoEntrega', pt.code] : null, punto ? ['CodigoFranquiciaAsociadaPuntoEntrega', pt.franq] : null]],
      ['Nombre', String(o.customer_name || '').slice(0, 60)], ['Telefono', tel], ['Contacto', String(o.customer_name || '').slice(0, 60)], ['ALaAtencionDe', String(o.customer_name || '').slice(0, 60)],
      ['Observaciones', punto ? `Recogida en punto MRW ${pt.name || ''}`.slice(0, 120) : oficina ? 'Entrega en oficina MRW: el cliente pasa a recoger' : ''],
    ]],
    ['DatosServicio', [['Fecha', fechaMadrid()], ['Referencia', o.id], ['EnFranquicia', avisoOf ? 'E' : 'N'], ['CodigoServicio', ENV() === 'pruebas' ? (process.env.MRW_SERVICIO_PRUEBAS || '0205') : (avisoOf ? cfg.servicePoint : cfg.serviceHome)],
      ['NumeroBultos', '1'], ['Peso', String(kg)], ['EntregaSabado', 'N'], ['Reembolso', 'N'], notif.length ? ['Notificaciones', notif] : null]],
  ]]]);
}
async function transm(o, cfg, opts) {
  const xml = await soap('TransmEnvio', buildTransm(o, cfg, opts));
  const r = { estado: tag(xml, 'Estado'), mensaje: tag(xml, 'Mensaje'), solicitud: tag(xml, 'NumeroSolicitud'), envio: tag(xml, 'NumeroEnvio'), url: tag(xml, 'Url') };
  if (r.estado !== '1' && !r.envio) throw httpErr(502, 'MRW no aceptó el envío: ' + (r.mensaje || 'sin mensaje'));
  return r;
}

async function labelPdf(numeroEnvio) {
  if (!/^[A-Za-z0-9]{6,20}$/.test(String(numeroEnvio || ''))) throw httpErr(400, 'Número de envío no válido');
  const xml = await soap('GetEtiquetaEnvio', el('GetEtiquetaEnvio', [['request', [['NumeroEnvio', numeroEnvio], ['SeparadorNumerosEnvio', ';'], ['TipoEtiquetaEnvio', '0'], ['ReportTopMargin', '1100'], ['ReportLeftMargin', '650']]]]));
  let b64 = tag(xml, 'EtiquetaFile');
  if (!b64) { const m = />\s*(JVBER[A-Za-z0-9+/=\s]{100,})\s*</.exec(xml); b64 = m ? m[1] : ''; }
  if (!b64) throw httpErr(502, 'MRW no devolvió la etiqueta' + (tag(xml, 'Mensaje') ? ': ' + tag(xml, 'Mensaje') : ''));
  const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
  if (buf.slice(0, 4).toString() !== '%PDF') throw httpErr(502, 'La etiqueta de MRW no es un PDF válido');
  return buf;
}

async function cancel(numeroEnvio) {
  const xml = await soap('CancelarEnvio', el('CancelarEnvio', [['request', [['CancelaEnvio', [['NumeroEnvioOriginal', numeroEnvio]]]]]]));
  const est = tag(xml, 'Estado'), msg = tag(xml, 'Mensaje');
  if (est !== '1') throw httpErr(502, 'MRW no pudo cancelar el envío' + (msg ? ': ' + msg : ''));
  return { ok: true, mensaje: msg };
}

/** Crea (o vuelve a crear) el envío MRW de un pedido y lo guarda. */
async function createForOrder(orderId, { force } = {}) {
  const o = (await db.query(`SELECT * FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!o) throw httpErr(404, 'Pedido no encontrado');
  if (['cancelado', 'reembolsado', 'sin_stock'].includes(o.status)) throw httpErr(409, 'Este pedido está ' + o.status + ': no se crea envío');
  if (o.mrw_envio && !force) throw httpErr(409, 'Este pedido ya tiene envío MRW ' + o.mrw_envio);
  if (o.delivery_type !== 'punto' && !/^\d{5}$/.test(String(o.ship_cp || ''))) throw httpErr(400, 'El pedido no tiene una dirección de entrega completa');
  const cfg = await require('./mrw').config();
  try {
    const r = await transm(o, cfg);
    await db.query(`UPDATE orders SET mrw_envio = $1, mrw_solicitud = $2, mrw_env = $3, mrw_error = '', mrw_message = $4, mrw_at = $5, status = CASE WHEN status = 'pagado' THEN 'preparando' ELSE status END, updated_at = $5 WHERE id = $6`,
      [r.envio || '', r.solicitud || '', ENV(), String(r.mensaje || '').slice(0, 1000), iso(), orderId]);
    console.log(`[mrw] ${orderId} → envío ${r.envio} (${ENV()})`);
    return { ok: true, envio: r.envio, solicitud: r.solicitud, mensaje: r.mensaje, env: ENV() };
  } catch (e) {
    await db.query(`UPDATE orders SET mrw_error = $1, mrw_at = $2 WHERE id = $3`, [String(e.message).slice(0, 1000), iso(), orderId]);
    console.error('[mrw]', orderId, e.message);
    throw e;
  }
}
async function labelForOrder(orderId) {
  const o = (await db.query(`SELECT mrw_envio FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!o) throw httpErr(404, 'Pedido no encontrado');
  if (!o.mrw_envio) throw httpErr(409, 'Este pedido aún no tiene envío MRW');
  return labelPdf(o.mrw_envio);
}
async function cancelForOrder(orderId) {
  const o = (await db.query(`SELECT mrw_envio FROM orders WHERE id = $1`, [orderId])).rows[0];
  if (!o) throw httpErr(404, 'Pedido no encontrado');
  if (!o.mrw_envio) throw httpErr(409, 'Este pedido no tiene envío MRW');
  const r = await cancel(o.mrw_envio);
  await db.query(`UPDATE orders SET mrw_envio = '', mrw_solicitud = '', mrw_message = $1, note = CASE WHEN note = '' THEN CAST($2 AS TEXT) ELSE note || ' ' || CAST($2 AS TEXT) END, updated_at = $3 WHERE id = $4`,
    [String(r.mensaje || '').slice(0, 1000), `Envío MRW ${o.mrw_envio} cancelado.`, iso(), orderId]);
  return r;
}
/** Envío de prueba (solo en entorno de pruebas) para mandar etiquetas a MRW y que activen producción. */
async function testShipment(b = {}) {
  if (ENV() === 'real') throw httpErr(409, 'Las pruebas solo se hacen con MRW_ENTORNO=pruebas');
  const cfg = await require('./mrw').config(), punto = b.delivery === 'punto' && cfg.pointMode === 'puntos', oficina = b.delivery === 'punto' && !punto;
  const o = { id: 'PRUEBA-' + Date.now().toString(36).toUpperCase(), delivery_type: punto ? 'punto' : oficina ? 'oficina' : 'domicilio', customer_name: 'Cliente Prueba ZAIAY', customer_email: '', customer_phone: '600000000',
    ship_line1: 'Calle Mayor 10', ship_line2: '2º A', ship_cp: '28013', ship_city: 'Madrid', ship_state: 'Madrid', weight_kg: 1, pickup_point: '{}' };
  if (punto) { const list = await pointsByCP('46900'); if (!list.length) throw httpErr(502, 'MRW no ha devuelto puntos para probar'); o.pickup_point = JSON.stringify(list[0]); }
  const r = await transm(o, cfg);
  return { ok: true, envio: r.envio, solicitud: r.solicitud, mensaje: r.mensaje, reference: o.id };
}
/** Tras cobrar: crea el envío solo (si MRW está en real). Nunca rompe el pedido. */
function autoForOrder(orderId) {
  if (!autoCreate()) return;
  setTimeout(() => createForOrder(orderId).catch(() => {}), 50);
}
/** Diagnóstico (solo admin): manda una operación SOAP tal cual y devuelve la respuesta. */
async function raw(b = {}) {
  const action = String(b.action || ''); if (!/^[A-Za-z]{3,40}$/.test(action)) throw httpErr(400, 'Acción no válida');
  if (!configured()) throw httpErr(503, 'MRW no configurado');
  const a = AUTH();
  const env = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:mrw="http://www.mrw.es/"><soap:Header><mrw:AuthInfo>`
    + `<mrw:CodigoFranquicia>${x(a.franq)}</mrw:CodigoFranquicia><mrw:CodigoAbonado>${x(a.abon)}</mrw:CodigoAbonado><mrw:CodigoDepartamento>${x(a.dep)}</mrw:CodigoDepartamento>`
    + `<mrw:UserName>${x(a.user)}</mrw:UserName><mrw:Password>${x(a.pass)}</mrw:Password></mrw:AuthInfo></soap:Header><soap:Body>${String(b.body || '')}</soap:Body></soap:Envelope>`;
  let res;
  if (b.get) res = await fetch(URL_() + String(b.get), { signal: AbortSignal.timeout(30000) });
  else if (b.soap12) res = await fetch(URL_(), { method: 'POST', headers: { 'Content-Type': `application/soap+xml; charset=utf-8; action="http://www.mrw.es/${action}"` }, body: env.replace('http://schemas.xmlsoap.org/soap/envelope/', 'http://www.w3.org/2003/05/soap-envelope'), signal: AbortSignal.timeout(30000) });
  else res = await fetch(URL_(), { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"http://www.mrw.es/${action}"`, ...(b.headers || {}) }, body: b.noDecl ? env.replace(/^<\?xml[^>]*\?>/, '') : env, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  return { url: URL_(), status: res.status, text: text.replace(/<style>[\s\S]*?<\/style>/i, '').slice(0, 8000) };
}
const sample = (b = {}) => require('./mrw').config().then(cfg => ({ xml: buildTransm({ id: 'PRUEBA-1', delivery_type: b.delivery === 'punto' ? 'oficina' : 'domicilio', customer_name: 'Cliente Prueba ZAIAY', customer_email: '', customer_phone: '600000000', ship_line1: 'Calle Mayor 10', ship_line2: '2º A', ship_cp: '28013', ship_city: 'Madrid', ship_state: 'Madrid', weight_kg: 1, pickup_point: '{}' }, cfg) }));
module.exports = { raw, sample, status, configured, pointsByCP, findPoint, publicPoint, createForOrder, labelForOrder, cancelForOrder, labelPdf, testShipment, autoForOrder, splitAddress, phoneEs, buildTransm, parsePoints };
