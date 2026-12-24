// The price job (docs/DECISIONS.md D164, D169): reads every World of Warcraft: Forever auction house from Blizzard's
// Battle.net API and stores a price summary of every item per house in Supabase (supabase/migrations/
// 20261205b_market_board.sql, ah_ingest). Runs every two hours from .github/workflows/market-prices.yml.
//
//   node scripts/market/fetch-prices.mjs            fetch and upload
//   node scripts/market/fetch-prices.mjs --dry-run  fetch and print a summary, upload nothing
//
// Needs BNET_CLIENT_ID and BNET_CLIENT_SECRET (a client from develop.battle.net), and for uploads
// SUPABASE_SERVICE_ROLE_KEY (a Supabase "secret key", sb_secret_..., which replaced service_role, D246). The Supabase address comes from config/site.json. MARKET_REGIONS overrides the regions in
// config/market.json ("us,eu").
//
// The Forever endpoints aren't documented by Blizzard yet; these are the ones that work (checked 2026-12-04):
//   /data/wow/ruleset/index                          the rulesets (PvP, Normal, RP, RP-PvP)
//   /data/wow/ruleset/{id}/auctions/                 that ruleset's houses (the trailing slash matters)
//   /data/wow/ruleset/{id}/auctions/{house}          a house's auctions
//   /data/wow/ruleset/{id}/auctions/{house}/commodities
// all in the dynamic-forever-{region} namespace. Every ruleset lists the same houses, so each house is read once.
// Blizzard's API terms: at most 36,000 calls an hour (we make about 35 a region), and nothing kept past 30 days (the
// database drops it).
//
// Sales are estimated by comparing each house with the last snapshot (core.mjs soldSince). The last snapshot's
// tracked auctions are kept in .market-state/ (the workflow carries it between runs in the Actions cache; it holds
// auction ids, items and prices, nothing about players). With no state, or state over five hours old, sales are
// left empty for that run.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REGION_CODE, compact, snapshotTime, summarize } from './core.mjs';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readJson = p => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const dryRun = process.argv.includes('--dry-run');
const summary = [];
let failed = 0;
let seen = 0;
const log = s => { console.log(s); summary.push(s); };

const env = k => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set. Add it under the repo's Settings > Secrets and variables > Actions.`);
  return v;
};

async function token() {
  const res = await fetch('https://oauth.battle.net/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${env('BNET_CLIENT_ID')}:${env('BNET_CLIENT_SECRET')}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`Battle.net sign-in failed (${res.status}). Check BNET_CLIENT_ID and BNET_CLIENT_SECRET.`);
  return (await res.json()).access_token;
}

async function api(region, bearer, p) {
  const url = `https://${region}.api.blizzard.com${p}${p.includes('?') ? '&' : '?'}namespace=dynamic-forever-${region}&locale=en_US`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${bearer}` } });
    if (res.ok) return { body: await res.json(), lastModified: res.headers.get('last-modified') };
    if (res.status === 404) return null;
    if (attempt >= 3) throw new Error(`${p}: ${res.status}`);
    await new Promise(r => setTimeout(r, 2000 * attempt));
  }
}

// Every list of { id, name } objects in a response, whatever Blizzard calls the field.
const listsOf = body => Object.values(body ?? {}).filter(v => Array.isArray(v) && v.every(x => x && typeof x === 'object' && 'id' in x));
const nameOf = x => (typeof x.name === 'string' ? x.name : x.name?.en_US ?? '');

const STATE_DIR = path.join(ROOT, '.market-state');
function loadState(region) {
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(STATE_DIR, `${region}.json.gz`))).toString()); } catch { return {}; }
}
function saveState(region, state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(STATE_DIR, `${region}.json.gz`), zlib.gzipSync(JSON.stringify(state)));
}

async function readRegion(region, bearer) {
  const before = loadState(region);
  const after = {};
  const index = await api(region, bearer, '/data/wow/ruleset/index');
  const rulesets = listsOf(index?.body).flat();
  if (!rulesets.length) throw new Error(`${region}: no rulesets listed`);
  const houses = new Map(); // house id -> { name, ruleset }
  for (const rs of rulesets) {
    const list = await api(region, bearer, `/data/wow/ruleset/${rs.id}/auctions/`);
    for (const h of listsOf(list?.body).flat()) if (!houses.has(h.id)) houses.set(h.id, { name: nameOf(h), ruleset: rs.id });
  }
  const out = [];
  for (const [id, h] of houses) {
    seen++;
    try {
      const house = await api(region, bearer, `/data/wow/ruleset/${h.ruleset}/auctions/${id}`);
      const comm = await api(region, bearer, `/data/wow/ruleset/${h.ruleset}/auctions/${id}/commodities`);
      const at = snapshotTime(house?.lastModified ?? comm?.lastModified);
      const prev = before[id];
      if (prev?.at === at) {
        // Blizzard hasn't refreshed this house since the last run: it's stored already.
        after[id] = prev;
        log(`- ${region.toUpperCase()} ${h.name || id}: no new snapshot since ${at}`);
        continue;
      }
      const usable = prev && Date.parse(at) - Date.parse(prev.at) > 0 && Date.parse(at) - Date.parse(prev.at) < 5 * 3600_000;
      const { rows, state } = summarize(house?.body?.auctions, comm?.body?.auctions, null, usable ? prev.auctions : null);
      after[id] = { at, auctions: state };
      const listed = (house?.body?.auctions?.length ?? 0) + (comm?.body?.auctions?.length ?? 0);
      const sold = usable ? rows.reduce((s, r) => s + (r.sold ?? 0), 0) : null;
      out.push({ house: REGION_CODE[region] * 1000 + id, region, name: h.name || house?.body?.name || `House ${id}`, at, rows });
      log(`- ${region.toUpperCase()} ${h.name || id}: ${listed} auctions, ${rows.length} items${sold == null ? '' : `, about ${sold} sold since the last snapshot`} (${at})`);
    } catch (e) {
      log(`- ${region.toUpperCase()} ${h.name || id}: failed (${e.message})`);
      failed++;
      if (before[id]) after[id] = before[id];
    }
  }
  if (!dryRun) saveState(region, after);
  return out;
}

async function supabase(p, body, prefer) {
  const url = readJson('config/site.json').communityApi.url;
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  const res = await fetch(`${url}${p}`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Supabase ${p}: ${res.status} ${(await res.text()).slice(0, 300)}`);
}

async function upload(houses) {
  // One call a house: the database folds the snapshot into the board and the day (ah_ingest).
  for (const h of houses) {
    await supabase('/rest/v1/rpc/ah_ingest', { p_house: h.house, p_region: h.region, p_name: h.name, p_at: h.at, p_items: compact(h.rows) });
  }
  // Then rebuild each realm's stored board, so page views read it instead of working it out (D176). One call per realm
  // (D197): all realms in one call ran past the API's 8 second limit and the site's board froze on Dec 9 unnoticed.
  // A failure here leaves the site on old prices, so it shows as a warning on the run, not just a log line.
  let failed = 0;
  for (const h of houses) {
    try { await supabase('/rest/v1/rpc/ah_refresh_house', { p_house: h.house }); }
    catch (e) { failed++; console.log(`::warning::Board refresh failed for ${h.name}: ${e.message}`); }
  }
  if (failed) log(`Board refresh failed for ${failed} of ${houses.length} realms; the site shows their older board.`);
}

async function main() {
  const market = readJson('config/market.json');
  const regions = (process.env.MARKET_REGIONS || market.regions.join(',')).split(',').map(s => s.trim()).filter(r => r in REGION_CODE);
  log(`## Auction house prices\n\nEvery item in ${regions.join(', ')}.\n`);
  const bearer = await token();
  const houses = [];
  // One region being down doesn't cost the others their update (D249).
  let down = 0;
  for (const region of regions) {
    try { houses.push(...(await readRegion(region, bearer))); }
    catch (e) { down++; console.log(`::warning::${region.toUpperCase()} could not be read: ${e.message}`); log(`- ${region.toUpperCase()}: failed (${e.message})`); }
  }
  if (down === regions.length || (seen && failed === seen)) throw new Error('No house could be read.');
  if (!houses.length) log('\nNo new snapshots to save.');
  if (dryRun) log(`\nDry run: ${houses.reduce((s, h) => s + h.rows.length, 0)} rows not uploaded.`);
  else {
    await upload(houses);
    log(`\nSaved ${houses.reduce((s, h) => s + h.rows.length, 0)} item prices for ${houses.length} houses.`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n`);
}

main().catch(e => {
  console.error(e.message);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join('\n')}\n\n**Failed:** ${e.message}\n`);
  process.exit(1);
});
