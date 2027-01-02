// Unit tests for PinWraith's own ball database (lib/balldb.js + data/ball_database.json). No network, no DB.
// node --test test/balldb.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const BDB = require('../lib/balldb.js');
const SEED = JSON.parse(fs.readFileSync(new URL('../data/ball_database.json', import.meta.url)));

test('seed hit: Storm Lights Out answers from our database with 15 lb values', () => {
  const row = BDB.lookupSeed('Storm', 'Lights Out');
  assert.ok(row, 'Lights Out is in the seed');
  const r = BDB.toResponse(row, 'Storm');
  assert.equal(r.status, 'found');
  assert.equal(r.ownDatabase, true);
  assert.equal(r.weights['15'].rg, 2.55);
  assert.equal(r.weights['15'].diff, 0.038);
  assert.equal(r.fields.coverstock.v, 'R2S Hybrid Reactive');
  assert.equal(r.fields.core.v, 'Turbine');
  assert.ok(r.fields.coverstock.src.url, 'every field carries its source');
  assert.ok(r.fields.coverstock.src.attribution, 'attribution travels');
  assert.ok(!r.missing.includes('rg') && !r.missing.includes('diff'));
});

test('seed hit: Radical Rack Attack Solid with 15 lb values', () => {
  const r = BDB.toResponse(BDB.lookupSeed('Radical', 'Rack Attack Solid'), 'Radical');
  assert.equal(r.status, 'found');
  assert.equal(r.weights['15'].rg, 2.542);
  assert.equal(r.weights['15'].diff, 0.024);
  assert.equal(r.fields.symmetry.v, 'Symmetric');
  assert.equal(r.headlineWeight, 15);
});

test('seed hit: Hy-Road Solid and Hy-Road 40 no longer empty', () => {
  for (const name of ['Hy-Road Solid', 'Hy-Road 40']) {
    const r = BDB.toResponse(BDB.lookupSeed('Storm', name), 'Storm');
    assert.equal(r.weights['15'].rg, 2.57, name);
    assert.equal(r.weights['15'].diff, 0.046, name);
  }
});

test('alias: IQ Tour resolves to the maker !Q Tour Edition row', () => {
  const row = BDB.lookupSeed('Storm', 'IQ Tour');
  assert.ok(row);
  assert.equal(row.name, '!Q Tour Edition');
});

test('miss returns null (chain then runs)', () => {
  assert.equal(BDB.lookupSeed('Storm', 'No Such Ball Exists'), null);
  assert.equal(BDB.lookupSeed('', ''), null);
});

test('seed integrity: every row sourced, attributed, no banned source', () => {
  assert.ok(SEED.rows.length >= 160, 'seed carries the verified catalog');
  for (const r of SEED.rows) {
    assert.ok(r.brand && r.name, 'brand+name');
    assert.ok(r.sourceUrl && /^https?:\/\//.test(r.sourceUrl), `${r.brand} ${r.name} sourceUrl`);
    assert.ok(r.attribution, `${r.brand} ${r.name} attribution`);
    assert.ok(r.checked, `${r.brand} ${r.name} checked date`);
    assert.equal(BDB.isBanned(r.sourceUrl), false, `${r.brand} ${r.name} banned source`);
  }
});

test('write-back row: chain result converts, banned or empty rejected', () => {
  const found = { status: 'found', source: { url: 'https://www.stormbowling.com/x', attribution: 'Storm' },
    fields: { coverstock: { v: 'R2S Pearl', src: { type: 'maker', url: 'https://www.stormbowling.com/x' } } },
    weights: { '15': { rg: 2.57, diff: 0.046 } } };
  const row = BDB.rowFromChain('Storm', 'Test Ball', found);
  assert.equal(row.fields.coverstock, 'R2S Pearl');
  assert.equal(row.specStatus, 'maker');
  assert.equal(BDB.rowFromChain('Storm', 'X', { status: 'usbc-only', fields: {}, weights: {} }), null);
  const banned = { status: 'found', source: { url: 'https://bowwwl.com/x' }, fields: { core: { v: 'Y', src: { type: 'secondary', url: 'https://bowwwl.com/x' } } }, weights: {} };
  assert.equal(BDB.rowFromChain('Storm', 'X', banned), null);
});

test('growth batch 1: 18 partial rows completed, per-field sources travel', () => {
  const CORE = ['rg', 'diff', 'coverstock', 'coverType', 'finish', 'core', 'symmetry'];
  const has = (r, f) => (f === 'rg' || f === 'diff')
    ? Object.values(r.weights || {}).some((w) => w[f] != null) || (r.fields || {})[f] != null
    : (r.fields || {})[f] != null && (r.fields || {})[f] !== '';
  const complete = SEED.rows.filter((r) => CORE.every((f) => has(r, f)));
  assert.equal(SEED.rows.length, 180);
  assert.equal(complete.length, 126, '107 after batch 1, 126 after batch 2 (8 fills + 11 new)');
  const hb = BDB.toResponse(BDB.lookupSeed('900 Global', 'Honey Badger'), '900 Global');
  assert.equal(hb.weights['15'].rg, 2.57);
  assert.equal(hb.weights['15'].diff, 0.041);
  assert.match(hb.weightsSrc.url, /bowlidex\.com/);
  const raw = BDB.toResponse(BDB.lookupSeed('Hammer', 'Raw Hammer Black Grey'), 'Hammer');
  assert.equal(raw.fields.symmetry.v, 'Symmetric');
  assert.match(raw.fields.symmetry.src.url, /hammerbowling\.com/);
  assert.match(raw.fields.symmetry.src.attribution, /CORE TYPE Symmetric/);
  for (const r of SEED.rows) {
    for (const fs of Object.values(r.fieldSources || {})) assert.equal(BDB.isBanned(fs.sourceUrl), false, `${r.name} field source`);
    if (r.weightsSource) assert.equal(BDB.isBanned(r.weightsSource.sourceUrl), false, `${r.name} weights source`);
  }
});

test('growth batch 2: new tester balls answer from own database', () => {
  const ion = BDB.toResponse(BDB.lookupSeed('Storm', 'Ion Max'), 'Storm');
  assert.equal(ion.weights['15'].rg, 2.47);
  assert.equal(ion.weights['15'].diff, 0.055);
  const bl = BDB.toResponse(BDB.lookupSeed('Hammer', 'Blacklist'), 'Hammer');
  assert.equal(bl.fields.symmetry.v, 'Symmetric');
  assert.match(bl.fields.symmetry.src.attribution, /symmetrical core/);
});
