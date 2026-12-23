// Cheaper – fuel, electricity and tech prices.
// Runs every hour on GitHub next to update-prices.mjs and writes data/market.json, which the app reads.
//  - electricity: Nord Pool day-ahead price for Lithuania from the free Elering API (no key needed)
//  - fuel: Gemini with Google Search finds today's pump prices of the big Lithuanian station chains
//  - tech: Gemini with Google Search finds today's prices of popular phones and gadgets in Lithuanian shops
// Only prices that come with a source page of the right site and a sane number are kept.
//
// Run by hand:  GEMINI_API_KEY=… node scripts/update-market.mjs
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = process.env.PIGIAU_OUT || path.join(ROOT, 'data');
const KEY = process.env.GEMINI_API_KEY || '';
const fetchFn = globalThis.__mockFetch || fetch;

export const FUEL_TYPES = { '95': [0.8, 3.5], diesel: [0.8, 3.5], lpg: [0.3, 1.8] };
export const STATIONS = {
  circlek: { name: 'Circle K', domains: ['circlek.lt'] },
  viada: { name: 'Viada', domains: ['viada.lt'] },
  neste: { name: 'Neste', domains: ['neste.lt'] },
  orlen: { name: 'Orlen', domains: ['orlen.lt'] },
  baltic: { name: 'Baltic Petroleum', domains: ['balticpetroleum.lt'] },
  emsi: { name: 'Emsi', domains: ['emsi.lt'] },
};
// sites that list the pump prices of many stations
const FUEL_SITES = ['ena.lt', 'degalukainos.lt', 'benzinoskainos.lt', 'fuelo.net', 'kuras.lt', 'lt.fuelo.net', 'degalinės.lt'];

export const TECH_SHOPS = {
  varle: { name: 'Varle', domains: ['varle.lt'] },
  pigu: { name: 'Pigu', domains: ['pigu.lt'] },
  topo: { name: 'Topo centras', domains: ['topocentras.lt'] },
  technorama: { name: 'Technorama', domains: ['technorama.lt'] },
  bigbox: { name: 'Bigbox', domains: ['bigbox.lt'] },
  telia: { name: 'Telia', domains: ['telia.lt'] },
};
export const TECH = [
  ['iPhone 17 256 GB', 'phone', [600, 2000]],
  ['iPhone 16 128 GB', 'phone', [450, 1500]],
  ['iPhone 16e 128 GB', 'phone', [350, 1100]],
  ['Samsung Galaxy S25 128 GB', 'phone', [450, 1400]],
  ['Samsung Galaxy A56 5G 128 GB', 'phone', [200, 650]],
  ['Samsung Galaxy A26 5G 128 GB', 'phone', [130, 450]],
  ['Google Pixel 10 128 GB', 'phone', [450, 1300]],
  ['Xiaomi Redmi Note 14 Pro 256 GB', 'phone', [150, 600]],
  ['Apple AirPods Pro 2', 'audio', [120, 400]],
  ['Apple iPad 11 (A16) 128 GB Wi-Fi', 'tablet', [250, 700]],
  ['Apple MacBook Air 13 M4 16 GB 256 GB', 'laptop', [750, 2000]],
  ['Sony PlayStation 5 Slim Digital', 'console', [300, 750]],
  ['Nintendo Switch 2', 'console', [350, 800]],
  ['Apple Watch Series 11 42 mm', 'watch', [280, 800]],
];

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (_) { return ''; } };
const onDomain = (h, list) => list.some((d) => h === d || h.endsWith('.' + d));
const round = (x, d = 3) => Math.round(Number(x) * 10 ** d) / 10 ** d;

export function parseJSON(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch (_) { return null; }
}

// ---------- Gemini ----------
const PREFER = [/^gemini-3\.5-flash$/, /^gemini-3[\d.]*-flash$/, /^gemini-flash-latest$/, /^gemini-[\d.]+-flash$/, /flash/];
let MODELS = null;
async function models() {
  if (MODELS) return MODELS;
  let names = [];
  try {
    const r = await fetchFn('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': KEY } });
    if (r.ok) names = ((await r.json()).models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name.replace(/^models\//, ''));
  } catch (_) {}
  const ranked = [];
  for (const re of PREFER) for (const n of names.filter((x) => re.test(x) && !/preview|exp|tts|image|audio|live|embed|lite/.test(x)).sort().reverse()) if (!ranked.includes(n)) ranked.push(n);
  MODELS = [process.env.GEMINI_MODEL, ...ranked, 'gemini-flash-latest', 'gemini-2.5-flash'].filter((n, i, a) => n && a.indexOf(n) === i).slice(0, 5);
  return MODELS;
}
async function askGemini(text) {
  const body = { contents: [{ role: 'user', parts: [{ text }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0 } };
  let lastErr = '';
  for (const m of await models()) {
    const r = await fetchFn(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY }, body: JSON.stringify(body),
    });
    if (!r.ok) { lastErr = `${r.status} ${(await r.text()).slice(0, 160)}`; if (r.status === 404 || r.status === 400) continue; throw new Error('Gemini ' + lastErr); }
    const c = ((await r.json()).candidates || [])[0] || {};
    const grounded = new Set();
    for (const ch of ((c.groundingMetadata || {}).groundingChunks || [])) {
      const t = ((ch.web || {}).title || '').toLowerCase().replace(/^www\./, '');
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(t)) grounded.add(t);
    }
    return { json: parseJSON(((c.content || {}).parts || []).map((p) => p.text || '').join('')), grounded };
  }
  throw new Error('No Gemini model: ' + lastErr);
}

// ---------- electricity ----------
export function shapeElectricity(rows, now = Date.now()) {
  // rows: [{timestamp (s), price (€/MWh)}] → €/kWh without VAT and fees
  const pts = (rows || []).filter((r) => Number.isFinite(r.price) && Number.isFinite(r.timestamp))
    .map((r) => ({ t: r.timestamp * 1000, p: round(r.price / 1000, 4) })).sort((a, b) => a.t - b.t);
  if (!pts.length) return null;
  // hourly averages (Nord Pool now gives 15-minute prices)
  const hours = new Map();
  for (const x of pts) { const h = Math.floor(x.t / 36e5) * 36e5; const a = hours.get(h) || []; a.push(x.p); hours.set(h, a); }
  const hourly = [...hours].map(([t, a]) => ({ t, p: round(a.reduce((s, v) => s + v, 0) / a.length, 4) }));
  const cur = hourly.filter((x) => x.t <= now).pop() || hourly[0];
  const ahead = hourly.filter((x) => x.t >= Math.floor(now / 36e5) * 36e5);
  const cheapest = [...ahead].sort((a, b) => a.p - b.p).slice(0, 3).map((x) => x.t).sort((a, b) => a - b);
  return { unit: '€/kWh', now: cur.p, nowAt: cur.t, min: Math.min(...ahead.map((x) => x.p)), max: Math.max(...ahead.map((x) => x.p)), cheapest, hourly };
}
async function electricity() {
  const start = new Date(Date.now() - 6 * 36e5).toISOString();
  const end = new Date(Date.now() + 42 * 36e5).toISOString();
  const r = await fetchFn(`https://dashboard.elering.ee/api/nps/price?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`);
  if (!r.ok) throw new Error('Elering ' + r.status);
  const j = await r.json();
  return shapeElectricity((j.data || {}).lt);
}

// ---------- fuel ----------
function fuelPrompt() {
  return `You check fuel prices in Lithuania for a price comparison app.
Search the web now and find TODAY's pump prices in euros per litre at these station chains in Lithuania: ${Object.values(STATIONS).map((s) => s.name).join(', ')}.
Also find today's Lithuanian average price (for example from ena.lt, the Lithuanian Energy Agency).
Fuel types: "95" (petrol A95), "diesel", "lpg" (autogas, dujos).
Rules: only prices you saw on a web page from the last 3 days; never guess. Leave out what you could not find.
Answer with JSON only:
{"stations":[{"id":"<${Object.keys(STATIONS).join('|')}>","95":<number|null>,"diesel":<number|null>,"lpg":<number|null>,"url":"<page>"}],
 "average":{"95":<number|null>,"diesel":<number|null>,"lpg":<number|null>,"url":"<page>"}}`;
}
export function checkFuel(json, grounded) {
  const okNum = (type, v) => { const r = FUEL_TYPES[type]; v = Number(v); return v >= r[0] && v <= r[1] ? round(v, 3) : null; };
  const okUrl = (u, own) => { const h = hostOf(u); return h && (onDomain(h, own) || onDomain(h, FUEL_SITES) || grounded.has(h)); };
  const stations = {};
  for (const s of (json && json.stations) || []) {
    const st = STATIONS[s.id];
    if (!st || !okUrl(s.url, st.domains)) continue;
    const row = {};
    for (const type of Object.keys(FUEL_TYPES)) { const v = okNum(type, s[type]); if (v) row[type] = v; }
    if (Object.keys(row).length) stations[s.id] = { ...row, url: String(s.url).slice(0, 300) };
  }
  let average = null;
  const a = json && json.average;
  if (a && okUrl(a.url, [])) {
    const row = {};
    for (const type of Object.keys(FUEL_TYPES)) { const v = okNum(type, a[type]); if (v) row[type] = v; }
    if (Object.keys(row).length) average = { ...row, url: String(a.url).slice(0, 300) };
  }
  return { stations, average };
}

// ---------- tech ----------
function techPrompt() {
  return `You check electronics prices in Lithuania for a price comparison app.
Search the web now and find the CURRENT price in euros of each product below in these Lithuanian shops: ${Object.values(TECH_SHOPS).map((s) => s.name + ' (' + s.domains[0] + ')').join(', ')}.
Rules: same model, same memory size, new (not used or refurbished). Only prices you saw on the shop's own page; never guess. Leave out what you could not find. For each product give at most the 3 cheapest shops.
Answer with JSON only:
{"prices":[{"n":<product number>,"shop":"<${Object.keys(TECH_SHOPS).join('|')}>","price":<euros>,"url":"<product page>"}]}
Products:
${TECH.map((p, i) => `${i + 1}. ${p[0]}`).join('\n')}`;
}
export function checkTech(json) {
  const out = {};
  for (const a of (json && json.prices) || []) {
    const p = TECH[(a.n | 0) - 1], shop = TECH_SHOPS[a.shop];
    const price = round(a.price, 2);
    if (!p || !shop || !(price >= p[2][0] && price <= p[2][1])) continue;
    if (!onDomain(hostOf(a.url), shop.domains)) continue;
    (out[p[0]] = out[p[0]] || {})[a.shop] = { price, url: String(a.url).slice(0, 300) };
  }
  return out;
}

// ---------- run ----------
export async function run() {
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'market.json');
  let old = {};
  try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  const now = new Date().toISOString(), day = now.slice(0, 10);
  const data = { app: 'pigiau-market', version: 1, updated: now, electricity: old.electricity || null, fuel: old.fuel || null, tech: old.tech || {}, history: old.history || {}, errors: {} };
  const hist = (k, v) => { const h = (data.history[k] = data.history[k] || {}); h[day] = h[day] ? Math.min(h[day], v) : v; for (const d of Object.keys(h).sort().slice(0, -60)) delete h[d]; };

  try { const e = await electricity(); if (e) { data.electricity = { ...e, at: now }; hist('el', e.min); } } catch (e) { data.errors.electricity = String(e.message).slice(0, 160); }

  if (KEY) {
    try {
      const { json, grounded } = await askGemini(fuelPrompt());
      const f = checkFuel(json, grounded);
      if (Object.keys(f.stations).length || f.average) {
        const prev = (old.fuel && old.fuel.stations) || {};
        data.fuel = { at: now, average: f.average || (old.fuel && old.fuel.average) || null, stations: { ...prev, ...Object.fromEntries(Object.entries(f.stations).map(([k, v]) => [k, { ...v, at: now }])) } };
        for (const type of Object.keys(FUEL_TYPES)) {
          const vals = Object.values(data.fuel.stations).map((s) => s[type]).filter(Boolean);
          if (vals.length) hist('fuel-' + type, Math.min(...vals));
        }
      }
    } catch (e) { data.errors.fuel = String(e.message).slice(0, 160); }
    try {
      const t = checkTech((await askGemini(techPrompt())).json);
      for (const [name, shops] of Object.entries(t)) {
        data.tech[name] = { ...(data.tech[name] || {}), ...Object.fromEntries(Object.entries(shops).map(([k, v]) => [k, { ...v, at: now }])) };
        hist('tech-' + name, Math.min(...Object.values(shops).map((s) => s.price)));
      }
    } catch (e) { data.errors.tech = String(e.message).slice(0, 160); }
  } else data.errors.gemini = 'no GEMINI_API_KEY';

  // drop old prices: fuel after 4 days, tech after 10
  const cut = (ms) => (x) => Date.parse(x.at) > Date.now() - ms;
  if (data.fuel) for (const [k, v] of Object.entries(data.fuel.stations)) if (!cut(4 * 864e5)(v)) delete data.fuel.stations[k];
  for (const [n, shops] of Object.entries(data.tech)) { for (const [k, v] of Object.entries(shops)) if (!cut(10 * 864e5)(v)) delete shops[k]; if (!Object.keys(shops).length) delete data.tech[n]; }
  data.catalog = { stations: Object.fromEntries(Object.entries(STATIONS).map(([k, v]) => [k, v.name])), shops: Object.fromEntries(Object.entries(TECH_SHOPS).map(([k, v]) => [k, v.name])), tech: TECH.map((p) => [p[0], p[1]]) };
  fs.writeFileSync(file, JSON.stringify(data));
  console.log('market.json:', JSON.stringify({ electricity: !!data.electricity, fuel: data.fuel ? Object.keys(data.fuel.stations).length : 0, tech: Object.keys(data.tech).length, errors: data.errors }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  run().catch((e) => { console.error(e); process.exit(1); });
}
