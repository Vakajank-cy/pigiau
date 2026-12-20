// Tests for update-market.mjs (no network):  node scripts/update-market.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigiau-market-'));
process.env.PIGIAU_OUT = dir;
process.env.GEMINI_API_KEY = 'test';
const H = Math.floor(Date.now() / 36e5) * 36e5;
let call = 0;
globalThis.__mockFetch = async (url, opt) => {
  const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) });
  if (url.includes('elering')) return ok({ data: { lt: [0, 1, 2, 3, 4].flatMap((h) => [0, 15, 30, 45].map((m) => ({ timestamp: (H + h * 36e5 + m * 6e4) / 1000, price: [120, 40, 80, 20, 200][h] }))) } });
  if (url.includes('/models?')) return ok({ models: [{ name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] }] });
  call++;
  const text = call === 1
    ? JSON.stringify({ stations: [
        { id: 'circlek', 95: 1.659, diesel: 1.599, lpg: 0.799, url: 'https://www.circlek.lt/degalu-kainos' },
        { id: 'viada', 95: 9.99, diesel: 1.55, url: 'https://viada.lt/kainos' }, // 95 is impossible
        { id: 'neste', 95: 1.62, url: 'https://evil.example.com/x' }, // wrong site
      ], average: { 95: 1.64, diesel: 1.58, lpg: 0.8, url: 'https://www.ena.lt/degalu-kainos' } })
    : JSON.stringify({ prices: [
        { n: 2, shop: 'varle', price: 799.99, url: 'https://www.varle.lt/iphone-16' },
        { n: 2, shop: 'pigu', price: 5, url: 'https://pigu.lt/iphone' }, // too cheap: not the phone
        { n: 9, shop: 'topo', price: 219, url: 'https://www.topocentras.lt/airpods' },
        { n: 9, shop: 'bigbox', price: 199, url: 'https://shop.example.com/airpods' }, // wrong site
      ] });
  return ok({ candidates: [{ content: { parts: [{ text: 'Here:\n' + text }] }, groundingMetadata: { groundingChunks: [] } }] });
};

const m = await import('./update-market.mjs');
const e = m.shapeElectricity([{ timestamp: H / 1000, price: 100 }, { timestamp: H / 1000 + 900, price: 300 }], H + 1000);
assert.equal(e.now, 0.2);

await m.run();
const d = JSON.parse(fs.readFileSync(path.join(dir, 'market.json'), 'utf8'));
assert.equal(d.app, 'pigiau-market');
assert.equal(d.electricity.now, 0.12);
assert.equal(d.electricity.min, 0.02);
assert.equal(d.electricity.cheapest.length, 3);
assert.ok(d.electricity.cheapest.includes(H + 3 * 36e5));
assert.deepEqual(Object.keys(d.fuel.stations).sort(), ['circlek', 'viada']);
assert.equal(d.fuel.stations.viada['95'], undefined);
assert.equal(d.fuel.stations.circlek.lpg, 0.799);
assert.equal(d.fuel.average['95'], 1.64);
assert.deepEqual(Object.keys(d.tech).sort(), ['Apple AirPods Pro 2', 'iPhone 16 128 GB']);
assert.deepEqual(Object.keys(d.tech['iPhone 16 128 GB']), ['varle']);
assert.equal(d.catalog.tech.length, m.TECH.length);
console.log('update-market tests passed');
