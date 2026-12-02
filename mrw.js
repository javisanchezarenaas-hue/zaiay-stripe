'use strict';
/** Envío MRW: precio según la zona del código postal (desde Calicanto / Torrent, Valencia) y el peso del pedido. Todo editable en /admin → Envío. */
const db = require('./db');
const { httpErr, num } = require('./util');

const DEFAULT = {
  enabled: true,
  pointEnabled: true,          // recogida en oficina / punto MRW
  pointMode: 'oficina',        // 'oficina' = la oficina MRW de la zona del cliente · 'puntos' = el cliente elige un punto MRW de una lista
  pointDiscount: 0.80,         // € menos que a domicilio
  serviceHome: '0800',         // código de servicio MRW (Ecommerce) a domicilio
  servicePoint: '0800',        // código de servicio MRW para punto MRW
  urbanPostcodes: ['46900', '46901', '46902'],          // Torrent
  provincePrefixes: ['46'],                              // provincia de Valencia
  regionalPrefixes: ['03', '12', '44', '16', '02'],      // Alicante, Castellón, Teruel, Cuenca, Albacete
  blockedPrefixes: ['07', '35', '38', '51', '52'],       // Baleares, Canarias, Ceuta, Melilla
  packagingKg: 0.2,
  tiers: [2, 5, 10, 15, 20, 25, 30, 35, 40],
  rates: {
    urbano: [6.22, 7.54, 10.33, 12.44, 14.19, 16.63, 19.71, 21.68, 23.87],
    provincial: [6.22, 7.54, 10.33, 12.44, 14.19, 16.63, 19.71, 21.68, 23.87],
    regional: [7.20, 9.37, 11.57, 13.80, 16.02, 19.87, 24.11, 26.53, 29.15],
    nacional: [8.95, 11.71, 14.48, 17.25, 20.02, 24.86, 30.14, 33.14, 36.45],
  },
  extra5: { urbano: 2.90, provincial: 2.90, regional: 4.06, nacional: 5.11 },
};
const ZONES = ['urbano', 'provincial', 'regional', 'nacional'];
const LABEL = { urbano: 'Urbano', provincial: 'Provincial', regional: 'Regional', nacional: 'Nacional' };

async function config() {
  const r = (await db.query(`SELECT value FROM meta WHERE key = 'mrw_config'`)).rows[0];
  let saved = {}; try { saved = r ? JSON.parse(r.value) : {}; } catch (e) {}
  if (/^(no|off|false|0)$/i.test(process.env.ENVIO_MRW || '')) saved.enabled = false; // ENVIO_MRW=no en Render: envío fijo, sin MRW
  return { ...DEFAULT, ...saved, rates: { ...DEFAULT.rates, ...(saved.rates || {}) }, extra5: { ...DEFAULT.extra5, ...(saved.extra5 || {}) } };
}
const list = (v, len) => (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map(x => String(x).trim()).filter(Boolean).filter(x => new RegExp(`^\\d{${len}}$`).test(x));
async function saveConfig(b) {
  const c = await config();
  const out = { ...c, enabled: b.enabled !== undefined ? !!b.enabled : c.enabled };
  if (b.pointEnabled !== undefined) out.pointEnabled = !!b.pointEnabled;
  if (b.pointMode !== undefined) out.pointMode = b.pointMode === 'puntos' ? 'puntos' : 'oficina';
  if (b.pointDiscount !== undefined) { const v = Number(b.pointDiscount); if (!isFinite(v) || v < 0 || v > 20) throw httpErr(400, 'Descuento de punto MRW no válido'); out.pointDiscount = Math.round(v * 100) / 100; }
  for (const k of ['serviceHome', 'servicePoint']) if (b[k] !== undefined) { const v = String(b[k]).trim(); if (!/^\d{4}$/.test(v)) throw httpErr(400, 'El código de servicio MRW son 4 números (ej. 0800)'); out[k] = v; }
  if (b.urbanPostcodes !== undefined) out.urbanPostcodes = list(b.urbanPostcodes, 5);
  for (const k of ['provincePrefixes', 'regionalPrefixes', 'blockedPrefixes']) if (b[k] !== undefined) out[k] = list(b[k], 2);
  if (b.packagingKg !== undefined) { const v = Number(b.packagingKg); if (!isFinite(v) || v < 0 || v > 5) throw httpErr(400, 'Peso del embalaje no válido'); out.packagingKg = v; }
  if (b.rates) for (const z of ZONES) if (b.rates[z]) {
    const arr = b.rates[z].map(Number);
    if (arr.length !== out.tiers.length || arr.some(x => !isFinite(x) || x < 0 || x > 500)) throw httpErr(400, `Tarifa ${LABEL[z]} no válida`);
    out.rates[z] = arr;
  }
  if (b.extra5) for (const z of ZONES) if (b.extra5[z] !== undefined) { const v = Number(b.extra5[z]); if (!isFinite(v) || v < 0 || v > 100) throw httpErr(400, 'Importe por cada 5 kg no válido'); out.extra5[z] = v; }
  await db.query(`DELETE FROM meta WHERE key = 'mrw_config'`);
  await db.query(`INSERT INTO meta (key, value) VALUES ('mrw_config', $1)`, [JSON.stringify(out)]);
  return out;
}

/** Oficina MRW que reparte cada código postal (lista que dio MRW: AGENCIAS_Y_POBLACIONES). */
let OFI = null;
function officeFor(cp) { if (!OFI) { try { OFI = require('./mrw-oficinas.json'); } catch (e) { OFI = {}; } } const r = OFI[String(cp || '').trim()]; return r ? { franq: r[0], km: r[1] } : null; }

/** Peso por defecto (gramos) si el producto no tiene uno puesto en el panel. */
function defaultWeight(p) {
  const cat = p.cat_slug || p.category || '', n = String(p.name || '').toLowerCase();
  if (cat === 'monos' || cat === 'abrigo' || /mono|chaqueta|sudadera/.test(n)) return 500;
  if (cat === 'pantalones' || /pantal|malla/.test(n)) return 350;
  if (cat === 'tops' || /top|camiseta/.test(n)) return 200;
  if (/toalla/.test(n)) return 400;
  if (/bols|tote/.test(n)) return 800;
  return 100;
}
const weightOf = p => (num(p.weight_grams) > 0 ? num(p.weight_grams) : defaultWeight(p));

/** Zona de un código postal: 'urbano' | 'provincial' | 'regional' | 'nacional' | 'bloqueada' | null (no válido). */
function zoneFor(cp, c) {
  cp = String(cp || '').trim(); if (!/^\d{5}$/.test(cp)) return null;
  const pre = cp.slice(0, 2), n = Number(pre); if (n < 1 || n > 52) return null;
  if (c.blockedPrefixes.includes(pre)) return 'bloqueada';
  if (c.urbanPostcodes.includes(cp)) return 'urbano';
  if (c.provincePrefixes.includes(pre)) return 'provincial';
  if (c.regionalPrefixes.includes(pre)) return 'regional';
  return 'nacional';
}
function priceFor(zone, kg, c) {
  const r = c.rates[zone]; let i = c.tiers.findIndex(t => kg <= t + 1e-9);
  if (i >= 0) return Math.round(r[i] * 100);
  const last = c.tiers[c.tiers.length - 1];
  return Math.round((r[r.length - 1] + Math.ceil((kg - last) / 5) * c.extra5[zone]) * 100);
}
/** Presupuesto de envío. items = [{id, qty}]; netCents = importe de prendas ya con descuento. */
async function quote(c, postalCode, items, netCents, freeFromCents, delivery) {
  const cp = String(postalCode || '').replace(/\s+/g, '');
  const zone = zoneFor(cp, c);
  if (!zone) return { error: 'Escribe un código postal de España válido (5 números)' };
  if (zone === 'bloqueada') return { error: 'De momento no enviamos a Baleares, Canarias, Ceuta ni Melilla. Escríbenos y lo vemos.', zone };
  let grams = 0;
  for (const it of items) {
    const p = (await db.query(`SELECT p.id, p.name, p.weight_grams, c.slug AS cat_slug FROM products p JOIN categories c ON c.id = p.category_id WHERE p.id = $1`, [it.id])).rows[0];
    if (p) grams += weightOf(p) * Math.max(1, Math.floor(Number(it.qty) || 1));
  }
  const kg = Math.round((grams / 1000 + (items.length ? c.packagingKg : 0)) * 100) / 100;
  const full = priceFor(zone, kg, c);
  const free = freeFromCents > 0 && netCents >= freeFromCents;
  const pointCents = Math.max(0, full - Math.round((Number(c.pointDiscount) || 0) * 100));
  const punto = delivery === 'punto';
  const office = officeFor(cp);
  const base = punto ? pointCents : full;
  return { postalCode: cp, zone, zoneLabel: LABEL[zone], weightKg: kg, priceCents: base, shippingCents: free ? 0 : base, free, delivery: punto ? 'punto' : 'domicilio',
    homeCents: free ? 0 : full, pointCents: free ? 0 : pointCents, office };
}
/** Aviso si la dirección que puso en Stripe es de otra zona (o bloqueada) respecto al código postal con el que se calculó el envío. */
async function addressWarning(meta, actualCp) {
  if (!meta || !meta.postal_code || !actualCp || meta.delivery === 'punto') return '';
  if (meta.delivery === 'oficina') { const o = officeFor(String(actualCp).replace(/\s+/g, '')); if (!o) return `AVISO ENVÍO: el cliente eligió recoger en oficina MRW pero el CP de su dirección (${actualCp}) no está en la lista de oficinas de MRW.`; }
  const c = await config(), a = String(actualCp).replace(/\s+/g, ''), paidZone = meta.ship_zone, realZone = zoneFor(a, c);
  if (!realZone || realZone === paidZone) return '';
  const order = ['urbano', 'provincial', 'regional', 'nacional', 'bloqueada'];
  if (order.indexOf(realZone) <= order.indexOf(paidZone)) return '';
  return `AVISO ENVÍO: se cobró para CP ${meta.postal_code} (${LABEL[paidZone] || paidZone}) pero la dirección de entrega es CP ${a} (${LABEL[realZone] || 'zona sin envío'}).`;
}
module.exports = { officeFor, config, saveConfig, quote, zoneFor, priceFor, defaultWeight, weightOf, addressWarning, LABEL };
