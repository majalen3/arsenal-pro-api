// Pure unit tests for the spec lookup (no server, no network): node --test test/specs.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const P = require('../lib/specparse.js'), F = require('../lib/specfetch.js');
const FX = JSON.parse(fs.readFileSync(new URL('./fixtures/spec-pages.json', import.meta.url)));
const vals = (r) => Object.fromEntries(Object.entries(r.fields).map(([k, v]) => [k, v.v]));

test('Storm layout: labels with colons, S_ prefixes, headline weight', () => {
  const r = P.parseSpecPage(FX.storm);
  assert.deepEqual(vals(r), { core: 'Velocity', finish: '3000 Grit', symmetry: 'Symmetric', diff: 0.051, rg: 2.48, coverstock: 'TX-16 Solid', releaseDate: '2016-10-04', coverType: 'Solid' });
  assert.equal(r.fields.coverType.derived, true);
  assert.deepEqual(r.weights, { 16: { rg: 2.48, diff: 0.051 } });
  assert.equal(r.fields.intDiff, undefined, 'empty PSA must not become a value');
});
test('Roto Grip on the Storm site: R_ prefix, PSA = intermediate diff', () => {
  const r = P.parseSpecPage(FX.rotogrip);
  assert.equal(r.fields.core.v, 'Momentous AI'); assert.equal(r.fields.intDiff.v, 0.017); assert.equal(r.fields.symmetry.v, 'Asymmetric'); assert.equal(r.fields.coverType.v, 'Pearl');
});
test('Craft (Brunswick family): column weight table, no headline taken from the table', () => {
  const r = P.parseSpecPage(FX.craft);
  assert.equal(r.fields.rg, undefined); assert.equal(r.fields.diff, undefined);
  assert.deepEqual(r.weights[15], { rg: 2.48, diff: 0.035 }); assert.deepEqual(r.weights[16], { rg: 2.493, diff: 0.03 });
  assert.equal(r.fields.coverType.v, 'Hybrid'); assert.equal(r.fields.symmetry.v, 'Symmetric'); assert.equal(r.fields.symmetry.derived, true);
  assert.equal(r.fields.releaseDate.v, '2024-08-15');
});
test('Shopify (Hammer): uppercase labels, "#16 RG (x) Diff (y)"', () => {
  const r = P.parseSpecPage(FX.shopify);
  assert.deepEqual(r.weights, { 16: { rg: 2.51, diff: 0.048 }, 15: { rg: 2.5, diff: 0.058 }, 14: { rg: 2.5, diff: 0.056 } });
  assert.equal(r.fields.intDiff.v, 0.016); assert.equal(r.fields.symmetry.v, 'Asymmetric'); assert.equal(r.fields.condition.v, 'Medium to Heavy Oil');
});
test('Row-wise table (Track/Ebonite)', () => {
  const r = P.parseSpecPage(FX.rows);
  assert.deepEqual(r.weights[16], { rg: 2.51, diff: 0.036 }); assert.equal(Object.keys(r.weights).length, 3); assert.equal(r.fields.intDiff.v, 0.005);
});
test('No spec block → no fields (nothing invented)', () => {
  const r = P.parseSpecPage(FX.empty); assert.deepEqual(r.fields, {}); assert.deepEqual(r.weights, {});
});
test('Zero invented values: every returned raw value appears in the source text', () => {
  for (const k of ['storm', 'rotogrip', 'craft', 'shopify', 'rows', 'motiv']) {
    const text = P.htmlToLines(FX[k]).join('\n'), r = P.parseSpecPage(FX[k]);
    for (const [f, v] of Object.entries(r.fields)) assert.ok(text.includes(v.raw), `${k}.${f} raw "${v.raw}" not in source`);
    const nums = new Set((text.match(/\d*\.\d+/g) || []).map(Number));
    for (const w of Object.values(r.weights)) for (const n of Object.values(w)) assert.ok(nums.has(n), `${k} weight value ${n} not in source`);
  }
});
test('dates and kinds', () => {
  assert.equal(P.isoDate('10/04/16'), '2016-10-04'); assert.equal(P.isoDate('Sept 20, 2022'), '2022-09-20'); assert.equal(P.isoDate('soon'), null);
  assert.equal(P.coverKind('HK22 - Havoc Hybrid'), 'Hybrid'); assert.equal(P.coverKind('Reactive'), null);
  assert.equal(P.symKind('Asymmetrical'), 'Asymmetric'); assert.equal(P.symKind('Symmetrical'), 'Symmetric');
});
test('URL guard: allowlist, https only, no creds, no odd ports', () => {
  assert.equal(F.checkUrl('https://radicalbowling.com/products/balls/x').ok, true);
  assert.equal(F.checkUrl('https://www.stormbowling.com/storm-phaze-ii-bowling-ball').ok, true);
  for (const u of ['http://radicalbowling.com/', 'https://evil.example.com/', 'https://radicalbowling.com.evil.io/', 'https://user:pw@radicalbowling.com/', 'https://radicalbowling.com:8443/', 'https://169.254.169.254/latest', 'file:///etc/passwd', 'not a url'])
    assert.equal(F.checkUrl(u).ok, false, u);
});
test('private address detection', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.4', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.equal(F.isPrivateIp(ip), true, ip);
  for (const ip of ['104.18.2.3', '2606:4700::1']) assert.equal(F.isPrivateIp(ip), false, ip);
});
test('robots.txt: Storm-style groups, crawl-delay, wildcard disallow', () => {
  const r = F.parseRobots('User-agent: Yandex\nDisallow: /\n\nUser-agent: *\nCrawl-delay: 10\nDisallow: /ajax\nDisallow:\nUser-agent: *\nDisallow: /*?*filter[\nCrawl-delay: 10\n');
  assert.equal(r.delay, 10);
  assert.equal(F.robotsAllows(r, '/storm-phaze-ii-bowling-ball'), true);
  assert.equal(F.robotsAllows(r, '/ajax/thing'), false);
  assert.equal(F.robotsAllows(r, '/x?a=1&filter[c]=2'), false);
  const all = F.parseRobots('User-agent: *\nDisallow: /'); assert.equal(F.robotsAllows(all, '/products/x'), false);
  const mine = F.parseRobots('User-agent: *\nDisallow: /\nUser-agent: ArsenalProSpecLookup\nAllow: /products/'); assert.equal(F.robotsAllows(mine, '/products/x'), true);
});
test('discovery scoring: only an exact ordered name scores 1', () => {
  const q = F.tokens('Black Widow Black/Gold');
  assert.equal(F.score(q, F.tokens('black-widow-black-gold')), 1);
  assert.ok(F.score(q, F.tokens('black-widow-gold')) < 1);
  assert.ok(F.score(F.tokens('Prism'), F.tokens('prism-warp')) < 0.75);
  assert.equal(F.score(F.tokens('Rattler Big Bite'), F.tokens('rattler-big-bite')), 1);
});
test('brands: aliases and Motiv route', () => {
  assert.equal(F.brandOf('Roto Grip').prefix, 'roto-grip'); assert.equal(F.brandOf('900 GLOBAL').prefix, '900-global');
  assert.equal(F.brandOf('Motiv').strategy, 'motiv'); assert.equal(F.brandOf('Acme'), null);
});

test('Motiv: explicit weight panels, no first-panel headline leaking across weights', () => {
  const r = P.parseSpecPage(FX.motiv);
  assert.equal(r.title, 'Jackal Ghost V2 | Heavy Oil');
  assert.deepEqual(r.weights[15], { rg:2.47, diff:0.054, intDiff:0.015 });
  assert.deepEqual(r.weights[16], { rg:2.48, diff:0.047, intDiff:0.013 });
  assert.equal(r.fields.rg, undefined); assert.equal(r.fields.diff, undefined); assert.equal(r.fields.intDiff, undefined);
  assert.equal(r.headlineWeight, null); assert.equal(r.fields.symmetry.v, 'Asymmetric');
  assert.equal(r.fields.coverType, undefined, 'HFS Reactive does not print solid/pearl/hybrid; do not guess');
});
test('Motiv guard accepts only maker hosts and rejects lookalikes', () => {
  for (const h of ['www.motivbowling.com','motivbowling.com']) {
    assert.equal(F.checkUrl('https://' + h + '/products/balls/heavy-oil/jackal-ghost-v2.html').ok, true);
    assert.equal(F.brandForHost(h).key, 'motiv');
  }
  for (const u of ['https://motivbowling.com.evil.test/', 'http://motivbowling.com/', 'https://motivbowling.com:444/', 'https://u:p@motivbowling.com/']) assert.equal(F.checkUrl(u).ok, false);
});
test('Motiv discovery: same scoring, exact/ambiguous/unknown model handling; cached sitemap only', async () => {
  const b = F.brandOf('Motiv'), c = F._caches.sitemapCache;
  c.set(b.key, { at:Date.now(), urls:[
    'https://www.motivbowling.com/products/balls/heavy-oil/jackal-ghost.html',
    'https://www.motivbowling.com/products/balls/heavy-oil/jackal-ghost-v2.html',
    'https://www.motivbowling.com/products/balls/heavy-oil/jackal-ambush.html'] });
  try {
    const r = await F.discover(b, 'Motiv Jackal Ghost V2'); assert.equal(r[0].score, 1); assert.match(r[0].url, /jackal-ghost-v2.html$/);
    const partial = await F.discover(b, 'Jackal'); assert.ok(partial.length > 1); assert.ok(partial.every(x => x.score < 1));
    assert.deepEqual(await F.discover(b, 'Nonexistent Zzz'), []);
  } finally { c.delete(b.key); }
});

// t123u: a guessed Storm-site address that is missing falls back to the site's own product search.
test('storm-site search results become candidates for the right brand only (900 Global, Roto Grip)', () => {
  const html = '<a href="/900-global-sublime-bowling-ball">x</a><a href="/900-global-sublime-focus-bowling-ball">y</a><a href="/roto-grip-hustle-bowling-ball-earth">z</a><a href="/roto-grip-hustle-sos-bowling-ball">w</a><a href="/900-global-brand">b</a>';
  const g = F.BRANDS.find((b) => b.key === '900 global'), rg = F.BRANDS.find((b) => b.key === 'roto grip');
  const s = F.searchCands(g, 'Sublime', html);
  assert.deepEqual(s.map((c) => c.label), ['sublime', 'sublime focus']); assert.equal(s[0].score, 1);
  assert.equal(s[0].url, 'https://www.stormbowling.com/900-global-sublime-bowling-ball');
  const h = F.searchCands(rg, 'Hustle Earth', html); assert.equal(h[0].url, 'https://www.stormbowling.com/roto-grip-hustle-bowling-ball-earth'); assert.equal(h[0].score, 1);
  assert.ok(F.searchCands(rg, 'Hustle', html).every((c) => c.url.includes('/roto-grip-')));
  assert.equal(F.searchUrlFor(g, 'Sublime'), 'https://www.stormbowling.com/product_search/?q=Sublime');
  assert.equal(F.searchUrlFor(F.BRANDS.find((b) => b.strategy !== 'storm'), 'x'), null);
});
test('older Storm layout ("15 lbs." panels): per-weight RG/diff, never a headline value of the first (lightest) weight', () => {
  const r = P.parseSpecPage(FX.storm_archived);
  assert.deepEqual(r.weights, { 14: { rg: 2.55, diff: 0.03 }, 15: { rg: 2.53, diff: 0.03 }, 16: { rg: 2.53, diff: 0.03 } });
  assert.equal(r.fields.rg, undefined, 'a bare RG would be the 14 lb value with no weight attached'); assert.equal(r.fields.diff, undefined);
  assert.equal(r.fields.core.v, 'Hustle');
});

const BOWLIDEX = '<title>Storm Hy-Road Pearl | The Bowlidex</title><h1>Storm Hy-Road Pearl</h1>' +
  '<dl><dt>Cover</dt><dd>R2S Pearl</dd><dt>Factory finish</dt><dd>1500-grit Polish</dd><dt>Color</dt><dd>Blue / Purple</dd>' +
  '<dt>Core (15 lb)</dt><dd>Inverted Fe\u00b2 Technology</dd></dl>' +
  '<table><thead><tr><th></th><th>R.G. / Differential / Bias</th></tr></thead><tbody>' +
  '<tr><td>16 lb</td><td>2.520</td><td>0.058</td><td>0.000</td></tr>' +
  '<tr><td>15 lb</td><td>2.570</td><td>0.046</td><td>0.000</td></tr>' +
  '<tr><td>14 lb</td><td>2.580</td><td>0.037</td><td>0.000</td></tr></tbody></table>' +
  '<p>Release date</p><p>July 16, 2013</p>';
test('Bowlidex reference layout: per-weight table, bare Cover/Core labels, symmetry from printed zero bias', () => {
  const r = P.parseSpecPage(BOWLIDEX);
  assert.deepEqual(r.weights, { 16: { rg: 2.52, diff: 0.058 }, 15: { rg: 2.57, diff: 0.046 }, 14: { rg: 2.58, diff: 0.037 } });
  assert.equal(r.fields.coverstock.v, 'R2S Pearl'); assert.equal(r.fields.coverType.v, 'Pearl');
  assert.equal(r.fields.finish.v, '1500-grit Polish'); assert.match(r.fields.core.v, /Inverted Fe/);
  assert.equal(r.fields.releaseDate.v, '2013-07-16');
  assert.equal(r.fields.symmetry.v, 'Symmetric'); assert.equal(r.fields.symmetry.derived, true);
  assert.equal(r.fields.rg, undefined, 'table values stay per-weight, never a headline');
});
test('storm-site search also finds maker archive pages (retired balls), SKU segment is not part of the name', () => {
  const html = '<a href="/storm-hy-road-bowling-ball">x</a>' +
    '<a href="/products/featured/bowling-balls-archive/bbmtyo-hy-road-x">y</a>' +
    '<a href="https://www.stormbowling.com/products/featured/bowling-balls-archive/bbmtyp-hy-road-pearl">z</a>';
  const storm = F.BRANDS.find((b) => b.key === 'storm');
  const s = F.searchCands(storm, 'Hy-Road Pearl', html);
  assert.equal(s[0].score, 1); assert.equal(s[0].label, 'hy road pearl');
  assert.equal(s[0].url, 'https://www.stormbowling.com/products/featured/bowling-balls-archive/bbmtyp-hy-road-pearl');
  const x = F.searchCands(storm, 'Hy-Road X', html);
  assert.equal(x[0].score, 1); assert.match(x[0].url, /bowling-balls-archive\/bbmtyo-hy-road-x$/);
});
test('Bowlidex is a chain-only host: blocked without the opt-in, allowed with it', () => {
  assert.equal(F.checkUrl('https://bowlidex.com/balls/storm/hy-road-pearl').ok, false);
  assert.equal(F.checkUrl('https://bowlidex.com/balls/storm/hy-road-pearl', F.CHAIN_HOSTS).ok, true);
});
