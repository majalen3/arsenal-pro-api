'use strict';
const express = require('express');
const { Pool } = require('pg');
const { parseSpecPage } = require('./lib/specparse');
const SF = require('./lib/specfetch');
const CH = require('./lib/specchain');
const A = require('./lib/auth');
const T = require('./lib/teams');
const FB = require('./lib/feedback');
const BDB = require('./lib/balldb');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 5,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) || process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false },
});
pool.on('error', (e) => console.error('pool error', e.message));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let dbReady = false;

async function initDb() {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS lines (
          id SERIAL PRIMARY KEY,
          ball_id TEXT NOT NULL, name TEXT NOT NULL,
          release REAL, aim REAL, speed REAL, rev REAL, oil REAL,
          finish TEXT, pattern TEXT, note TEXT DEFAULT '',
          created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now(),
          UNIQUE (ball_id, name)
        );
        CREATE TABLE IF NOT EXISTS surface_log (
          id SERIAL PRIMARY KEY, ball_id TEXT NOT NULL, date DATE NOT NULL,
          finish TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS pattern_notes (
          id SERIAL PRIMARY KEY, lane TEXT NOT NULL, oil TEXT NOT NULL,
          adjustment TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now()
        );
        ALTER TABLE lines ADD COLUMN IF NOT EXISTS oil REAL;
        ALTER TABLE lines ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT 'legacy';
        ALTER TABLE surface_log ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT 'legacy';
        ALTER TABLE pattern_notes ADD COLUMN IF NOT EXISTS device_id TEXT NOT NULL DEFAULT 'legacy';
        ALTER TABLE lines DROP CONSTRAINT IF EXISTS lines_ball_id_name_key;
        CREATE UNIQUE INDEX IF NOT EXISTS lines_dev_ball_name ON lines (device_id, ball_id, name);
        CREATE INDEX IF NOT EXISTS surface_dev ON surface_log (device_id, ball_id);
        CREATE INDEX IF NOT EXISTS notes_dev ON pattern_notes (device_id, id);
        CREATE TABLE IF NOT EXISTS events (
          device_id TEXT NOT NULL, id TEXT NOT NULL, seq BIGSERIAL, ts BIGINT NOT NULL,
          type TEXT NOT NULL, entity TEXT, entity_id TEXT, schema_v INT, data JSONB,
          src TEXT, prov JSONB, import_id TEXT, created_at TIMESTAMPTZ DEFAULT now(),
          PRIMARY KEY (device_id, id)
        );
        CREATE INDEX IF NOT EXISTS events_dev_seq ON events (device_id, seq);
        ALTER TABLE events ADD COLUMN IF NOT EXISTS src_seq BIGINT;
        -- Global cache of PUBLIC manufacturer spec pages. No device id, no user data (DECISIONS #24), so /api/me has nothing to export/delete here.
        CREATE TABLE IF NOT EXISTS spec_cache (key TEXT PRIMARY KEY, body JSONB NOT NULL, fetched_at TIMESTAMPTZ NOT NULL DEFAULT now());
        -- PinWraith's own ball database, write-back side: balls the legal chain verified become ours permanently.
        CREATE TABLE IF NOT EXISTS ball_specs (key TEXT PRIMARY KEY, brand TEXT NOT NULL, name TEXT NOT NULL, body JSONB NOT NULL, source TEXT, verified_at TIMESTAMPTZ NOT NULL DEFAULT now());
        -- Optional accounts (additive, 2026-10-31). An account's events live in the same events table under device_id 'u:<id>'
        -- (':' is not allowed in a device code, so the device routes can never reach an account stream).
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY, email TEXT NOT NULL, pw_hash TEXT NOT NULL, recovery_hash TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS users_email ON users (lower(email));
        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(), expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
      ` + T.SQL + FB.SQL);   // My Team tables (additive, 2026-10-31; lib/teams.js) + feedback tables (additive, 2026-11-21; lib/feedback.js)
      dbReady = true;
      console.log('database ready');
      return;
    } catch (e) {
      console.error(`db init attempt ${attempt} failed: ${e.message}`);
      await sleep(Math.min(30000, 2000 * attempt));
    }
  }
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
// Account routes only answer the app's own origin(s); the device-code routes keep CORS * (unchanged behaviour).
const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'https://majalen3.github.io').split(',').map((x) => x.trim()).filter(Boolean);
const isAccountPath = (p) => p.startsWith('/api/auth/') || p === '/api/account' || p.startsWith('/api/account/');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Expose-Headers': 'Retry-After, X-Next-Before',
    'Access-Control-Max-Age': '86400',
  });
  if (isAccountPath(req.path)) {
    const o = req.get('origin');
    res.set('Vary', 'Origin');
    if (o && !CORS_ORIGINS.includes(o)) return res.status(403).json({ error: 'origin not allowed' });
    if (o) res.set({ 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Headers': 'Content-Type, Authorization' });
  } else res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Device-Id' });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use((req, res, next) => { const t0 = Date.now(); res.on('finish', () => { if (req.path !== '/api/health') console.log(JSON.stringify({ m: req.method, p: req.path, s: res.statusCode, ms: Date.now() - t0 })); }); next(); });
// Feedback (lib/feedback.js): POST /api/feedback may carry a small screenshot, so it is rate-limited and parsed here (<= 300 kB) first.
app.use('/api/feedback', (req, res, next) => FB.pre(req, res, next, { hit, limited: (r, w) => limited(r, w), express }));
app.use(express.json({ limit: '20kb' }));

// ---- per-device identity + rate limiting (in-memory; fine for a single free instance)
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;
const buckets = new Map();
function hit(key, limit, windowMs) {
  const now = Date.now(); let b = buckets.get(key);
  if (!b || now - b.t0 > windowMs) { b = { t0: now, n: 0, w: windowMs }; buckets.set(key, b); }
  b.n++;
  return b.n <= limit ? 0 : Math.ceil((b.t0 + windowMs - now) / 1000);
}
// 2026-11-21: keep a bucket for its whole window (was 120 s for every bucket, which quietly shortened the hourly limits to ~2-3 minutes).
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t0 > Math.max(120000, b.w || 0)) buckets.delete(k); }, 60000).unref();
const LIMITS = { ip: +(process.env.RL_IP || 600), device: +(process.env.RL_DEVICE || 120), write: +(process.env.RL_WRITE || 40), lookup: +(process.env.RL_LOOKUP || 30) };
app.use('/api', (req, res, next) => {
  if (req.path === '/health') return next();
  let wait = hit('ip:' + req.ip, LIMITS.ip, 60000);
  const dev = req.get('x-device-id');
  if (!wait && dev && DEVICE_RE.test(dev)) {
    wait = hit('d:' + dev, LIMITS.device, 60000);
    if (!wait && req.method !== 'GET') wait = hit('w:' + dev, LIMITS.write, 60000);
  }
  if (wait) { res.set('Retry-After', String(wait)); return res.status(429).json({ error: 'too many requests', retryAfter: wait }); }
  next();
});
const needDevice = (req, res, next) => {
  const d = req.get('x-device-id');
  if (!d || !DEVICE_RE.test(d)) return res.status(400).json({ error: 'X-Device-Id header required (8-64 chars A-Za-z0-9_-)' });
  req.device = d; next();
};
app.use('/api/me', needDevice); app.use('/api/lines', needDevice); app.use('/api/surface-log', needDevice); app.use('/api/pattern-notes', needDevice); app.use('/api/events', needDevice);
const QUOTA = { lines: 300, surface: 500, notes: 200, events: +(process.env.EVENT_QUOTA || 5000) };
const EVENT_BATCH_MAX = 500, EVENT_DATA_MAX = 8000;

// ---- validation helpers
const str = (v, max, { required = false } = {}) => {
  if (v === undefined || v === null || v === '') return required ? null : '';
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).trim();
  if (s.includes('\u0000')) return null;
  if (required && !s) return null;
  return s.length > max ? null : s;
};
const num = (v, min, max) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : NaN;
};
const bad = (res, msg) => res.status(400).json({ error: msg });
const wrap = (fn) => async (req, res, next) => {
  if (!dbReady) return res.status(503).json({ error: 'database not ready, retry shortly' });
  try { await fn(req, res, next); } catch (e) { console.error(e); res.status(500).json({ error: 'server error' }); }
};

app.get('/', (req, res) => res.json({ service: 'arsenal-pro-api', health: '/api/health' }));
app.get('/api/health', async (req, res) => {
  let db = false;
  try { await pool.query('SELECT 1'); db = true; } catch (e) {}
  res.status(200).json({ ok: true, db, ready: dbReady, version: process.env.npm_package_version || '1.0.0', build: process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || null, time: new Date().toISOString() });
});

const lineOut = (r) => ({ id: r.id, ballId: r.ball_id, name: r.name, release: r.release, aim: r.aim, speed: r.speed, rev: r.rev, oil: r.oil, finish: r.finish, pattern: r.pattern, note: r.note, updatedAt: r.updated_at });

app.post('/api/lines', wrap(async (req, res) => {
  const b = req.body; if (!b || typeof b !== 'object' || Array.isArray(b)) return bad(res, 'JSON object body required');
  const ballId = str(b.ballId, 64, { required: true }), name = str(b.name, 60, { required: true });
  if (!ballId) return bad(res, 'ballId required (max 64)');
  if (!name) return bad(res, 'name required (max 60)');
  const release = num(b.release, 0, 40), aim = num(b.aim, -20, 20), speed = num(b.speed, 5, 30), rev = num(b.rev, 0, 800), oil = num(b.oil, 0, 5);
  for (const [k, v] of Object.entries({ release, aim, speed, rev, oil })) if (Number.isNaN(v)) return bad(res, `invalid ${k}`);
  const finish = str(b.finish, 24), pattern = str(b.pattern, 24), note = str(b.note, 200);
  if (finish === null || pattern === null || note === null) return bad(res, 'finish/pattern/note too long or invalid');
  const exists = await pool.query('SELECT 1 FROM lines WHERE device_id=$1 AND ball_id=$2 AND name=$3', [req.device, ballId, name]);
  if (!exists.rowCount) { const c = await pool.query('SELECT count(*)::int AS n FROM lines WHERE device_id=$1', [req.device]); if (c.rows[0].n >= QUOTA.lines) return res.status(429).json({ error: 'saved line limit reached (300); delete some' }); }
  const { rows } = await pool.query(
    `INSERT INTO lines (device_id,ball_id,name,release,aim,speed,rev,oil,finish,pattern,note) VALUES ($11,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (device_id,ball_id,name) DO UPDATE SET release=$3,aim=$4,speed=$5,rev=$6,oil=$7,finish=$8,pattern=$9,note=$10,updated_at=now()
     RETURNING *`, [ballId, name, release, aim, speed, rev, oil, finish, pattern, note, req.device]);
  res.status(201).json(lineOut(rows[0]));
}));
app.get('/api/lines', wrap(async (req, res) => {
  const ballId = str(req.query.ballId, 64);
  if (ballId === null) return bad(res, 'invalid ballId');
  const { rows } = ballId
    ? await pool.query('SELECT * FROM lines WHERE device_id=$2 AND ball_id=$1 ORDER BY updated_at DESC LIMIT 100', [ballId, req.device])
    : await pool.query('SELECT * FROM lines WHERE device_id=$1 ORDER BY updated_at DESC LIMIT 200', [req.device]);
  res.json(rows.map(lineOut));
}));
app.delete('/api/lines/:id', wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) return bad(res, 'invalid id');
  const r = await pool.query('DELETE FROM lines WHERE id=$1 AND device_id=$2', [id, req.device]);
  res.json({ deleted: r.rowCount });
}));

app.post('/api/surface-log', wrap(async (req, res) => {
  const b = req.body; if (!b || typeof b !== 'object' || Array.isArray(b)) return bad(res, 'JSON object body required');
  const ballId = str(b.ballId, 64, { required: true }), finish = str(b.finish, 24, { required: true }), date = str(b.date, 10, { required: true });
  if (!ballId || !finish) return bad(res, 'ballId and finish required');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) return bad(res, 'date must be YYYY-MM-DD');
  const c = await pool.query('SELECT count(*)::int AS n FROM surface_log WHERE device_id=$1', [req.device]);
  if (c.rows[0].n >= QUOTA.surface) return res.status(429).json({ error: 'surface log limit reached (500)' });
  const { rows } = await pool.query('INSERT INTO surface_log (device_id,ball_id,date,finish) VALUES ($4,$1,$2,$3) RETURNING *', [ballId, date, finish, req.device]);
  const r = rows[0];
  res.status(201).json({ id: r.id, ballId: r.ball_id, date: String(b.date), finish: r.finish });
}));
app.get('/api/surface-log', wrap(async (req, res) => {
  const ballId = str(req.query.ballId, 64);
  if (ballId === null) return bad(res, 'invalid ballId');
  const q = `SELECT id, ball_id, to_char(date,'YYYY-MM-DD') AS date, finish FROM surface_log`;
  const { rows } = ballId
    ? await pool.query(q + ' WHERE device_id=$2 AND ball_id=$1 ORDER BY date DESC, id DESC LIMIT 50', [ballId, req.device])
    : await pool.query(q + ' WHERE device_id=$1 ORDER BY date DESC, id DESC LIMIT 100', [req.device]);
  res.json(rows.map((r) => ({ id: r.id, ballId: r.ball_id, date: r.date, finish: r.finish })));
}));

app.post('/api/pattern-notes', wrap(async (req, res) => {
  const b = req.body; if (!b || typeof b !== 'object' || Array.isArray(b)) return bad(res, 'JSON object body required');
  const lane = str(b.lane, 10, { required: true }), oil = str(b.oil, 40, { required: true }), adjustment = str(b.adjustment, 300, { required: true });
  if (!lane || !oil || !adjustment) return bad(res, 'lane (<=10), oil (<=40), adjustment (<=300) required');
  const c = await pool.query('SELECT count(*)::int AS n FROM pattern_notes WHERE device_id=$1', [req.device]);
  if (c.rows[0].n >= QUOTA.notes) return res.status(429).json({ error: 'pattern note limit reached (200)' });
  const { rows } = await pool.query('INSERT INTO pattern_notes (device_id,lane,oil,adjustment) VALUES ($4,$1,$2,$3) RETURNING *', [lane, oil, adjustment, req.device]);
  const r = rows[0];
  res.status(201).json({ id: r.id, lane: r.lane, oil: r.oil, adjustment: r.adjustment, createdAt: r.created_at });
}));
app.get('/api/pattern-notes', wrap(async (req, res) => {
  // Paged: ?before=<id>&limit=<1..200>. With no params the response is the newest 50, as before. Next page: X-Next-Before header.
  const limit = req.query.limit === undefined ? 50 : num(req.query.limit, 1, 200), before = req.query.before === undefined ? null : num(req.query.before, 1, 2147483647);
  if (Number.isNaN(limit) || limit === null || Number.isNaN(before) || !Number.isInteger(limit) || (before !== null && !Number.isInteger(before))) return bad(res, 'limit must be 1-200 and before a note id');
  const { rows } = await pool.query('SELECT * FROM pattern_notes WHERE device_id=$1 AND ($2::int IS NULL OR id < $2) ORDER BY id DESC LIMIT $3', [req.device, before, limit + 1]);
  const more = rows.length > limit; if (more) rows.pop();
  if (more) res.set('X-Next-Before', String(rows[rows.length - 1].id));
  res.json(rows.map((r) => ({ id: r.id, lane: r.lane, oil: r.oil, adjustment: r.adjustment, createdAt: r.created_at })));
}));

// ---- v2 event log sync (additive; v1 endpoints unchanged). Idempotent by (device_id, id).
const TYPE_RE = /^[a-zA-Z]+\.[a-zA-Z]+$/;
function eventIn(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  if (typeof e.id !== 'string' || !e.id || e.id.length > 80 || e.id.includes('\u0000')) return null;
  if (typeof e.type !== 'string' || e.type.length > 60 || !TYPE_RE.test(e.type)) return null;
  if (!Number.isSafeInteger(e.ts) || e.ts < 0) return null;
  const opt = (v, max) => (v === undefined || v === null ? null : typeof v === 'string' && v.length <= max && !v.includes('\u0000') ? v : undefined);
  const entityId = opt(e.entityId, 200), src = opt(e.deviceId, 64), importId = opt(e.importId, 80);
  if (entityId === undefined || src === undefined || importId === undefined) return null;
  const obj = (v) => (v === undefined || v === null ? null : typeof v === 'object' && !Array.isArray(v) ? v : undefined);
  const data = obj(e.data), prov = obj(e.prov);
  if (data === undefined || prov === undefined) return null;
  const dj = JSON.stringify(data); if (dj.length > EVENT_DATA_MAX || dj.includes('\\u0000')) return null;
  const sv = e.schemaV === undefined || e.schemaV === null ? null : Number.isInteger(e.schemaV) && e.schemaV >= 0 && e.schemaV < 1000 ? e.schemaV : undefined;
  if (sv === undefined) return null;
  const srcSeq = e.seq === undefined || e.seq === null ? null : Number.isSafeInteger(e.seq) && e.seq >= 0 ? e.seq : undefined;
  if (srcSeq === undefined) return null;
  return { id: e.id, srcSeq, ts: e.ts, type: e.type, entity: e.type.split('.')[0], entityId, sv, data: dj, src, prov: prov === null ? null : JSON.stringify(prov), importId };
}
// seq = the writing phone's own sequence (part of the envelope, used to order same-ms events); serverSeq = cursor order.
const eventOut = (r) => ({ id: r.id, seq: r.src_seq === null ? undefined : Number(r.src_seq), serverSeq: String(r.seq), ts: Number(r.ts), type: r.type, entity: r.entity, entityId: r.entity_id, schemaV: r.schema_v, data: r.data, deviceId: r.src, prov: r.prov || undefined, importId: r.import_id || undefined });
async function postEvents(key, quota, req, res) {
  const list = req.body && req.body.events;
  if (!Array.isArray(list) || !list.length) return bad(res, 'body must be {events:[...]} with at least one event');
  if (list.length > EVENT_BATCH_MAX) return bad(res, `at most ${EVENT_BATCH_MAX} events per batch`);
  const evs = list.map(eventIn); const i = evs.indexOf(null);
  if (i >= 0) return bad(res, `event ${i} is invalid (id <=80 chars, type "entity.verb", integer ts, object data <=${EVENT_DATA_MAX} chars)`);
  const ids = [...new Set(evs.map((e) => e.id))];
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const known = (await c.query('SELECT id FROM events WHERE device_id=$1 AND id = ANY($2)', [key, ids])).rows.map((r) => r.id);
    const fresh = ids.length - known.length;
    const stored = Number((await c.query('SELECT count(*) AS n FROM events WHERE device_id=$1', [key])).rows[0].n);
    if (fresh && stored + fresh > quota) {
      await c.query('ROLLBACK');
      return res.status(429).json({ error: `event quota reached: this sync stream can store ${quota} events on the server (${stored} stored). Everything stays on your phone; download a backup from Me to keep a copy.`, quota: quota, stored });
    }
    let accepted = 0;
    for (const e of evs) {
      const r = await c.query('INSERT INTO events (device_id,id,ts,type,entity,entity_id,schema_v,data,src,prov,import_id,src_seq) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,$12) ON CONFLICT (device_id,id) DO NOTHING',
        [key, e.id, e.ts, e.type, e.entity, e.entityId, e.sv, e.data, e.src, e.prov, e.importId, e.srcSeq]);
      accepted += r.rowCount;
    }
    const cur = (await c.query('SELECT COALESCE(max(seq),0) AS s FROM events WHERE device_id=$1', [key])).rows[0].s;
    await c.query('COMMIT');
    res.status(200).json({ accepted, duplicates: evs.length - accepted, cursor: String(cur), stored: stored + accepted, quota: quota });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
async function getEvents(key, req, res) {
  const after = req.query.after === undefined ? 0 : /^\d{1,18}$/.test(String(req.query.after)) ? String(req.query.after) : null;
  const limit = req.query.limit === undefined ? 500 : num(req.query.limit, 1, 500);
  if (after === null || Number.isNaN(limit) || !Number.isInteger(limit)) return bad(res, 'after must be a cursor from a previous response and limit 1-500');
  const { rows } = await pool.query('SELECT * FROM events WHERE device_id=$1 AND seq > $2 ORDER BY seq LIMIT $3', [key, after, limit + 1]);
  const more = rows.length > limit; if (more) rows.pop();
  res.json({ events: rows.map(eventOut), cursor: rows.length ? String(rows[rows.length - 1].seq) : String(after), more });
}
app.post('/api/events', wrap((req, res) => postEvents(req.device, QUOTA.events, req, res)));
app.get('/api/events', wrap((req, res) => getEvents(req.device, req, res)));

app.get('/api/me', wrap(async (req, res) => {
  const [l, sl, n, ev] = await Promise.all([
    pool.query('SELECT * FROM lines WHERE device_id=$1 ORDER BY id', [req.device]),
    pool.query("SELECT ball_id, to_char(date,'YYYY-MM-DD') AS date, finish FROM surface_log WHERE device_id=$1 ORDER BY id", [req.device]),
    pool.query('SELECT lane, oil, adjustment FROM pattern_notes WHERE device_id=$1 ORDER BY id', [req.device]),
    pool.query('SELECT * FROM events WHERE device_id=$1 ORDER BY seq', [req.device])]);
  res.json({ exportedAt: new Date().toISOString(), lines: l.rows.map(lineOut), surfaceLog: sl.rows.map((r) => ({ ballId: r.ball_id, date: r.date, finish: r.finish })), patternNotes: n.rows, events: ev.rows.map(eventOut) });
}));
app.delete('/api/me', wrap(async (req, res) => {
  const out = {};
  for (const t of ['lines', 'surface_log', 'pattern_notes', 'events']) out[t] = (await pool.query(`DELETE FROM ${t} WHERE device_id=$1`, [req.device])).rowCount;
  res.json({ deleted: out });
}));

// ---- optional accounts (2026-10-31). The app works fully without one; signing in adds a private, synced copy of
// the bowler's own event stream (balls, layouts, bags, profile, games, shots). Bearer tokens, not cookies: the app
// (github.io) and this API (onrender.com) are different sites, so cookies would be third-party; a header is also CSRF-proof.
const PEPPER = process.env.SESSION_PEPPER || '';
const SESSION_DAYS = +(process.env.SESSION_DAYS || 30);
const ACCOUNT_QUOTA = +(process.env.ACCOUNT_EVENT_QUOTA || 20000);
const AUTH_LIMITS = { signupIp: +(process.env.RL_SIGNUP || 5), loginIp: +(process.env.RL_LOGIN_IP || 20), loginEmail: +(process.env.RL_LOGIN_EMAIL || 8) };
const streamOf = (userId) => 'u:' + userId;
const userOut = (u) => ({ id: u.id, email: u.email, createdAt: u.created_at });
const accountsOn = (req, res, next) => (PEPPER.length >= 32 ? next() : res.status(503).json({ error: 'accounts are not configured on this server (SESSION_PEPPER missing)' }));
const limited = (res, wait) => { res.set('Retry-After', String(wait)); return res.status(429).json({ error: 'too many attempts, try again later', retryAfter: wait }); };
async function issueSession(userId) {
  const token = A.newToken(), exp = new Date(Date.now() + SESSION_DAYS * 86400e3);
  await pool.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,$3)', [A.tokenHash(token, PEPPER), userId, exp]);
  await pool.query('DELETE FROM sessions WHERE user_id=$1 AND expires_at < now()', [userId]);
  return { token, expiresAt: exp.toISOString() };
}
const needUser = wrap(async (req, res, next) => {
  const t = A.bearer(req); if (!t) return res.status(401).json({ error: 'sign in required' });
  const r = await pool.query('SELECT u.id, u.email, u.created_at, u.pw_hash FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash=$1 AND s.expires_at > now()', [A.tokenHash(t, PEPPER)]);
  if (!r.rowCount) return res.status(401).json({ error: 'session expired or signed out' });
  const wait = hit('acct:' + r.rows[0].id, LIMITS.device, 60000) || (req.method !== 'GET' ? hit('acctw:' + r.rows[0].id, LIMITS.write, 60000) : 0);
  if (wait) return limited(res, wait);
  req.user = r.rows[0]; req.tokenHash = A.tokenHash(t, PEPPER); next();
});
const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
app.use('/api/auth', accountsOn); app.use('/api/account', accountsOn);

app.post('/api/auth/signup', wrap(async (req, res) => {
  const b = body(req), email = A.normEmail(b.email), pp = A.passwordProblem(b.password);
  if (!email) return bad(res, 'a valid email is required');
  if (pp) return bad(res, pp);
  const wait = hit('su:' + req.ip, AUTH_LIMITS.signupIp, 3600e3); if (wait) return limited(res, wait);
  const id = A.newUserId(), recoveryKey = A.newRecoveryKey();
  const [pw, rk] = await Promise.all([A.hashSecret(b.password), A.hashSecret(A.normRecovery(recoveryKey))]);
  const r = await pool.query('INSERT INTO users (id, email, pw_hash, recovery_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *', [id, email, pw, rk]);
  if (!r.rowCount) return res.status(409).json({ error: 'an account with this email already exists; sign in instead' });
  const s = await issueSession(id);
  res.status(201).json({ ...s, user: userOut(r.rows[0]), recoveryKey });
}));
app.post('/api/auth/login', wrap(async (req, res) => {
  const b = body(req), email = A.normEmail(b.email);
  if (!email || typeof b.password !== 'string' || b.password.length > 200) return bad(res, 'email and password required');
  const wait = hit('li:' + req.ip, AUTH_LIMITS.loginIp, 900e3) || hit('le:' + email, AUTH_LIMITS.loginEmail, 900e3); if (wait) return limited(res, wait);
  const r = await pool.query('SELECT * FROM users WHERE lower(email)=$1', [email]);
  const ok = r.rowCount ? await A.verifySecret(b.password, r.rows[0].pw_hash) : (await A.burn(b.password), false);
  if (!ok) return res.status(401).json({ error: 'email or password is wrong' });
  res.json({ ...(await issueSession(r.rows[0].id)), user: userOut(r.rows[0]) });
}));
// Password reset without email: the one-time recovery key shown at sign-up. Using it rotates the key and signs out every device.
app.post('/api/auth/recover', wrap(async (req, res) => {
  const b = body(req), email = A.normEmail(b.email), key = A.normRecovery(b.recoveryKey), pp = A.passwordProblem(b.newPassword);
  if (!email || key.length !== 20) return bad(res, 'email and the 20-character recovery key are required');
  if (pp) return bad(res, pp);
  const wait = hit('li:' + req.ip, AUTH_LIMITS.loginIp, 900e3) || hit('le:' + email, AUTH_LIMITS.loginEmail, 900e3); if (wait) return limited(res, wait);
  const r = await pool.query('SELECT * FROM users WHERE lower(email)=$1', [email]);
  const ok = r.rowCount && r.rows[0].recovery_hash ? await A.verifySecret(key, r.rows[0].recovery_hash) : (await A.burn(key), false);
  if (!ok) return res.status(401).json({ error: 'email or recovery key is wrong' });
  const recoveryKey = A.newRecoveryKey(), u = r.rows[0];
  const [pw, rk] = await Promise.all([A.hashSecret(b.newPassword), A.hashSecret(A.normRecovery(recoveryKey))]);
  await pool.query('UPDATE users SET pw_hash=$2, recovery_hash=$3, updated_at=now() WHERE id=$1', [u.id, pw, rk]);
  await pool.query('DELETE FROM sessions WHERE user_id=$1', [u.id]);
  res.json({ ...(await issueSession(u.id)), user: userOut(u), recoveryKey });
}));
app.post('/api/auth/logout', needUser, wrap(async (req, res) => {
  const all = body(req).all === true;
  const r = all ? await pool.query('DELETE FROM sessions WHERE user_id=$1', [req.user.id]) : await pool.query('DELETE FROM sessions WHERE token_hash=$1', [req.tokenHash]);
  res.json({ signedOut: r.rowCount });
}));
app.get('/api/account', needUser, wrap(async (req, res) => {
  const n = Number((await pool.query('SELECT count(*) AS n FROM events WHERE device_id=$1', [streamOf(req.user.id)])).rows[0].n);
  res.json({ user: userOut(req.user), stored: n, quota: ACCOUNT_QUOTA });
}));
app.post('/api/account/events', needUser, wrap((req, res) => postEvents(streamOf(req.user.id), ACCOUNT_QUOTA, req, res)));
app.get('/api/account/events', needUser, wrap((req, res) => getEvents(streamOf(req.user.id), req, res)));
app.get('/api/account/export', needUser, wrap(async (req, res) => {
  const ev = await pool.query('SELECT * FROM events WHERE device_id=$1 ORDER BY seq', [streamOf(req.user.id)]);
  res.set('Content-Disposition', 'attachment; filename="arsenal-pro-account.json"');
  res.json({ exportedAt: new Date().toISOString(), user: userOut(req.user), events: ev.rows.map(eventOut), teams: await T.exportUserTeams(pool, req.user.id) });
}));
// Deleting an account needs the password again; it removes the user, every session and every event in the account stream.
app.delete('/api/account', needUser, wrap(async (req, res) => {
  const pw = body(req).password;
  if (typeof pw !== 'string' || !(await A.verifySecret(pw, req.user.pw_hash))) return res.status(401).json({ error: 'password is wrong' });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const ev = await c.query('DELETE FROM events WHERE device_id=$1', [streamOf(req.user.id)]);
    const tm = await T.deleteUserTeams(c, req.user.id);   // hands off the secretary role; deletes teams left empty
    const ss = await c.query('DELETE FROM sessions WHERE user_id=$1', [req.user.id]);
    await c.query('DELETE FROM users WHERE id=$1', [req.user.id]);
    await c.query('COMMIT');
    res.json({ deleted: { account: 1, sessions: ss.rowCount, events: ev.rowCount, teamMemberships: tm } });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}));
// My Team (community hub): /api/account/teams/* (account CORS allowlist + needUser on every route; see lib/teams.js).
T.mount(app, { pool, needUser, wrap, hit, limited, bad, body, pepper: () => PEPPER });
// First-party feedback, survey, opt-in usage counts and crash reports (2026-11-21). Anonymous submit; owner read needs FEEDBACK_ADMIN_TOKEN.
FB.mount(app, { pool, wrap, hit, limited, bad, body, secret: () => PEPPER || 'arsenal-pro-feedback-receipt-v1' });

// ---- ball spec lookup on the maker's own site (allowlisted hosts only; see lib/specfetch.js). Proposal only: the app
// shows every field with its source and the user confirms before anything is saved. Missing fields are simply absent.
// Cache key version: bumped with the t123u search fallback so misses saved by the old lookup are not served again.
const CK = 'v5:';   // v5: own ball database reads first (data/ball_database.json + ball_specs write-back); v4 bodies predate PR #17 and must not be served
const LOOKUP_TTL = { found: 30 * 86400e3, other: 86400e3 };
async function cacheGet(key) {
  if (!dbReady) return null;
  try { const r = await pool.query('SELECT body, fetched_at FROM spec_cache WHERE key=$1', [key]); if (!r.rows.length) return null;
    const ttl = r.rows[0].body.status === 'found' ? LOOKUP_TTL.found : LOOKUP_TTL.other;
    return Date.now() - new Date(r.rows[0].fetched_at).getTime() < ttl ? r.rows[0].body : null; } catch (e) { return null; }
}
async function cachePut(key, body) {
  if (!dbReady) return;
  try { await pool.query('INSERT INTO spec_cache (key, body, fetched_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET body=EXCLUDED.body, fetched_at=now()', [key, body]); } catch (e) { console.error('spec_cache', e.message); }
}
// Own ball database first: seed rows, then balls previously verified by the chain and written back.
// Guarded so no-DB local/test runs still work; a DB failure falls through to the chain, never blocks lookup.
async function ownDbLookup(brandQ, name) {
  const seed = BDB.lookupSeed(brandQ, name);
  if (seed) return BDB.toResponse(seed, brandQ);
  if (!dbReady) return null;
  try {
    const r = await pool.query('SELECT body FROM ball_specs WHERE key=$1', [BDB.keyOf(brandQ, name)]);
    if (r.rows.length && r.rows[0].body && !BDB.isBanned(r.rows[0].body.sourceUrl)) return BDB.toResponse(r.rows[0].body, brandQ);
  } catch (e) { console.error('ball_specs read', e.message); }
  return null;
}
async function ownDbWriteBack(brandQ, name, result) {
  if (!dbReady) return;
  const row = BDB.rowFromChain(brandQ, name, result);
  if (!row) return;
  try {
    await pool.query('INSERT INTO ball_specs (key, brand, name, body, source, verified_at) VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (key) DO UPDATE SET body=EXCLUDED.body, source=EXCLUDED.source, verified_at=now()',
      [BDB.keyOf(brandQ, name), row.brand, row.name, row, row.sourceUrl]);
  } catch (e) { console.error('ball_specs write', e.message); }
}
async function fetchSpecPage(url, brand) {
  const r = await SF.guardedFetch(url);
  if (r.status === 'blocked' || r.status === 'busy') return { status: r.status, why: r.why, retryAfter: r.retryAfter, brand: brand && brand.key };
  if (!r.ok) return { status: 'not-found', why: `maker page answered ${r.status}`, brand: brand && brand.key, tried: url };
  const p = parseSpecPage(r.body);
  const base = { brand: brand && brand.key, source: { url: r.url, host: new URL(r.url).hostname, fetchedAt: new Date().toISOString(), title: p.title } };
  if (!Object.keys(p.fields).length && !Object.keys(p.weights).length) return { status: 'not-found', noSpecs: true, why: 'The maker page for this ball lists no specs (no RG or differential).', ...base };
  return { status: 'found', ...base, fields: p.fields, weights: p.weights, headlineWeight: p.headlineWeight };
}
// Legal source chain (lib/specchain.js): maker page → archived maker page → USBC list → public secondary, per-field source, nothing overwritten.
async function withChain(out, brandName, name, makerUrls) {
  if (!out) return out;
  if (out.status === 'candidates') {
    // No exact maker page was confirmed, but the chain can still pull the data in (archived maker copy, USBC, secondary).
    // Only a chain result with real fields replaces the pick-list; otherwise the candidates stand, with the chain attached.
    const chained = await CH.runChain({ brand: brandName, name, maker: { status: 'not-found' }, makerUrls });
    if (chained.status === 'found') return Object.assign(chained, { candidates: out.candidates, brand: chained.brand || out.brand });
    return Object.assign({}, out, { chain: chained.chain, usbc: chained.usbc });
  }
  const chained = await CH.runChain({ brand: brandName, name, maker: out, makerUrls });
  if (out.searchUrl) chained.searchUrl = out.searchUrl;
  if (out.brand && !chained.brand) chained.brand = out.brand;
  return chained.status === 'not-found' || chained.status === 'blocked' || chained.status === 'busy' ? Object.assign({}, out, { chain: chained.chain, why: chained.why || out.why }) : chained;
}
app.get('/api/spec-lookup', async (req, res) => {
  const t0 = Date.now();
  const wait = hit('lk:' + req.ip, LIMITS.lookup, 600000);
  if (wait) { res.set('Retry-After', String(wait)); return res.status(429).json({ error: 'too many lookups', retryAfter: wait }); }
  const url = str(req.query.url, 300), brandQ = str(req.query.brand, 40), name = str(req.query.name, 60);
  if (url === null || brandQ === null || name === null) return bad(res, 'brand (<=40), name (<=60) or url (<=300) must be short strings');
  if (!url && !(brandQ && name)) return bad(res, 'brand and name, or url, required');
  const send = (body, cached) => res.json({ ...body, cached: !!cached, ms: Date.now() - t0 });
  try {
    if (url) {
      const c = SF.checkUrl(url); if (!c.ok) return bad(res, 'url rejected: ' + c.why);
      const key = CK + 'u:' + c.url.href, hitc = await cacheGet(key); if (hitc) return send(hitc, true);
      const hb = SF.brandForHost(c.url.hostname);
      const out = await withChain(await fetchSpecPage(c.url.href, hb), (hb && hb.key) || brandQ, name, [c.url.href]);
      if (out.status === 'found' || out.status === 'not-found' || out.status === 'usbc-only') await cachePut(key, out);
      return send(out);
    }
    const own = await ownDbLookup(brandQ, name);
    if (own) return send(own);
    const brand = SF.brandOf(brandQ);
    if (!brand || brand.strategy === 'unsupported') {   // no maker route: the USBC list and public references can still help (never the banned sites)
      const base = { status: 'unsupported', why: brand ? brand.why : 'No maker lookup for this brand yet. Pick from the catalog or type the specs in.', brand: brand ? brand.key : brandQ };
      const ch = await withChain(base, brandQ, name, []);
      if (ch.status === 'found') await ownDbWriteBack(brandQ, name, ch);
      return send(ch.status === 'found' || ch.status === 'usbc-only' ? Object.assign(ch, { makerWhy: base.why }) : Object.assign(base, { chain: ch.chain }));
    }
    const qt = SF.tokens(name); if (!qt.length) return bad(res, 'name has no searchable words');
    const key = CK + 'q:' + brand.key + '|' + qt.join(' '), hitc = await cacheGet(key); if (hitc) return send(hitc, true);
    const cands = await SF.discover(brand, name);
    let out;
    if (!cands.length) out = { status: 'not-found', why: "no product on the maker's site matches that name", brand: brand.key };
    else if (cands[0].template || cands[0].score === 1 || (cands[0].score >= 0.75 && (!cands[1] || cands[0].score - cands[1].score >= 0.15))) {
      out = await fetchSpecPage(cands[0].url, brand);
      // t123u: a guessed address that is not there is not the end: search the maker's own site for the real page.
      if (out.status === 'not-found' && cands[0].template && !out.noSpecs) {
        const alt = await SF.stormSearch(brand, name).catch(() => []);
        if (alt.length && alt[0].score === 1 && (!alt[1] || alt[1].score < 1)) out = await fetchSpecPage(alt[0].url, brand);
        else if (alt.length) out = { status: 'candidates', brand: brand.key, candidates: alt.map(({ url: u, label, score }) => ({ url: u, label, score: Math.round(score * 100) / 100 })) };
        else out.why = "No page with that name on the maker's site.";
      }
      const su = SF.searchUrlFor(brand, name); if (su && out.status !== 'found') out.searchUrl = su;
    } else out = { status: 'candidates', brand: brand.key, candidates: cands.map(({ url: u, label, score }) => ({ url: u, label, score: Math.round(score * 100) / 100 })) };
    // Archive-check only an address that is meant to be this ball (the guessed template, or a confirmed top match);
    // an ambiguous candidate is a different ball and its archived copy must never lend numbers.
    const makerUrls = cands.length && (cands[0].template || out.status !== 'candidates') ? [cands[0].url] : [];
    out = await withChain(out, brandQ, name, makerUrls);
    if (out.status === 'found') await ownDbWriteBack(brandQ, name, out);
    if (out.status === 'found' || out.status === 'not-found' || out.status === 'candidates' || out.status === 'usbc-only') await cachePut(key, out);
    return send(out);
  } catch (e) { console.error('spec-lookup', e.message); return res.status(502).json({ status: 'error', error: 'lookup failed', why: e.code === 'TOO_LARGE' ? 'maker page too large' : 'maker site did not answer in time' }); }
});

app.use((req, res) => res.status(404).json({ error: 'not found' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'body too large' });
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'invalid JSON' });
  console.error(err); res.status(500).json({ error: 'server error' });
});

const server = app.listen(PORT, '0.0.0.0', () => console.log('listening on', PORT));
process.on('SIGTERM', () => { console.log('SIGTERM, closing'); server.close(() => pool.end().finally(() => process.exit(0))); setTimeout(() => process.exit(0), 8000).unref(); });
initDb();
