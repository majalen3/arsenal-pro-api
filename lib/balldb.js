'use strict';
// PinWraith's own ball database. The lookup reads this FIRST; the live web chain is only
// how a new ball gets in. Seed rows (data/ball_database.json) come from manufacturer pages,
// archived manufacturer pages, and verified catalog rows, each with sourceUrl + attribution.
// A field the source does not print is absent, never invented. Banned sources
// (bowlingballvideos, bowwwl, bowlingball.com, BowlingThisMonth) are rejected on load and
// on write-back, even wrapped in a web.archive.org address. Growth-batch fields may carry
// fieldSources/weightsSource when their source differs from the row source.
const fs = require('fs');
const path = require('path');
const { nn, SPEC_FIELDS } = require('./specchain');

const BANNED = ['bowlingballvideos', 'bowwwl', 'bowlingball.com', 'bowlingthismonth'];
const isBanned = (u) => !!u && BANNED.some((b) => String(u).toLowerCase().includes(b));
const keyOf = (brand, name) => nn(brand) + '|' + nn(name);
const host = (u) => { try { return new URL(u).hostname; } catch (e) { return null; } };

let SEED = null;
function loadSeed(deps) {
  if (deps && deps.rows) return index(deps.rows);
  if (SEED) return SEED;
  let rows = [];
  try { rows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'ball_database.json'), 'utf8')).rows || []; } catch (e) { rows = []; }
  SEED = index(rows);
  return SEED;
}
function index(rows) {
  const m = new Map();
  for (const r of rows || []) {
    if (!r || !r.brand || !r.name || !r.sourceUrl || !r.attribution || isBanned(r.sourceUrl)) continue;
    m.set(keyOf(r.brand, r.name), r);
    for (const a of r.aliases || []) m.set(keyOf(r.brand, a), r);
  }
  return m;
}
function lookupSeed(brand, name, deps) {
  if (!brand || !name) return null;
  return loadSeed(deps).get(keyOf(brand, name)) || null;
}

const SRC_TYPE = { maker: 'maker', archive: 'archived-maker', secondary: 'secondary', 'verified-row': 'secondary' };
// Build the exact response shape the chain returns, so the app needs no change.
function toResponse(row, brandQ) {
  const src = {
    type: SRC_TYPE[row.specStatus] || 'secondary',
    url: row.sourceUrl,
    host: host(row.sourceUrl),
    fetchedAt: row.checked ? row.checked + 'T00:00:00.000Z' : null,
    attribution: row.attribution,
    title: `${row.brand} ${row.name}`,
  };
  if (row.originalUrl) src.original = row.originalUrl;
  const fields = {};
  for (const [k, v] of Object.entries(row.fields || {})) {
    if (!SPEC_FIELDS.includes(k) || v == null || v === '') continue;
    // Per-field source (growth batches) wins over the row source so attribution stays honest.
    const fs = (row.fieldSources || {})[k];
    const fsrc = fs && fs.sourceUrl && !isBanned(fs.sourceUrl) ? {
      type: fs.type || 'secondary', url: fs.sourceUrl, host: host(fs.sourceUrl),
      fetchedAt: fs.checked ? fs.checked + 'T00:00:00.000Z' : null,
      attribution: fs.attribution || row.attribution, title: `${row.brand} ${row.name}`,
    } : src;
    fields[k] = { v, raw: String(v), label: 'PinWraith ball database', src: fsrc };
  }
  const weights = row.weights || {};
  const missing = SPEC_FIELDS.filter((k) => !fields[k] && !((k === 'rg' || k === 'diff' || k === 'intDiff') && Object.values(weights).some((w) => w[k] != null)));
  const headlineWeight = weights['15'] ? 15 : (Object.keys(weights).length ? Number(Object.keys(weights).sort((a, b) => Number(b) - Number(a))[0]) : null);
  return {
    status: 'found',
    brand: brandQ ? String(brandQ).toLowerCase() : String(row.brand).toLowerCase(),
    brandName: row.brand,
    name: row.name,
    ownDatabase: true,
    chain: [{ step: 'own-database', type: src.type, outcome: 'found', url: row.sourceUrl, why: 'PinWraith ball database (checked ' + (row.checked || 'n/a') + ')', fields: Object.keys(fields).concat(Object.keys(weights).length ? ['weights'] : []) }],
    missing,
    sourceTypes: [src.type],
    conflicts: [],
    fields,
    weights,
    weightsSrc: Object.keys(weights).length ? (row.weightsSource && row.weightsSource.sourceUrl && !isBanned(row.weightsSource.sourceUrl) ? {
      type: row.weightsSource.type || 'secondary', url: row.weightsSource.sourceUrl, host: host(row.weightsSource.sourceUrl),
      fetchedAt: row.weightsSource.checked ? row.weightsSource.checked + 'T00:00:00.000Z' : null,
      attribution: row.weightsSource.attribution || row.attribution, title: `${row.brand} ${row.name}`,
    } : src) : null,
    headlineWeight,
    source: src,
  };
}

// Convert a found chain result into a database row for permanent write-back.
// Returns null unless it carries real fields and a non-banned source.
function rowFromChain(brand, name, result) {
  if (!brand || !name || !result || result.status !== 'found') return null;
  const fields = {};
  let sourceUrl = result.source && result.source.url;
  let attribution = result.source && result.source.attribution;
  let specStatus = 'verified-row';
  for (const [k, f] of Object.entries(result.fields || {})) {
    if (!SPEC_FIELDS.includes(k) || !f || f.v == null || f.v === '') continue;
    fields[k] = f.v;
    if (!sourceUrl && f.src && f.src.url) { sourceUrl = f.src.url; attribution = f.src.attribution; }
    if (f.src && f.src.type === 'maker') specStatus = 'maker';
    else if (f.src && f.src.type === 'archived-maker' && specStatus !== 'maker') specStatus = 'archive';
  }
  const weights = result.weights || {};
  if (!Object.keys(fields).length && !Object.keys(weights).length) return null;
  if (!sourceUrl || isBanned(sourceUrl)) return null;
  return {
    brand: String(brand), name: String(name), fields, weights,
    sourceUrl, attribution: attribution || 'Verified by PinWraith lookup chain',
    checked: new Date().toISOString().slice(0, 10), specStatus,
  };
}

module.exports = { lookupSeed, toResponse, rowFromChain, keyOf, isBanned, BANNED };
