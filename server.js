// Tandoor Tales — standalone public ordering server (zero dependencies, Node built-ins only)
// Serves the single-file frontend + JSON API.
//
// MULTI-TENANT: every Google account is one restaurant (tenant) with its own
// completely separate store — its own menu, tables, table links, orders and
// loyalty. Data lives in one file per tenant under DATA_DIR/users/<sub>.json,
// plus a small tenants index (DATA_DIR/tenants.json). The old single global
// data.json is kept only as the legacy store: on the FIRST Google login ever
// it is migrated into that tenant's store (and marked claimed so no second
// account can claim it). Customers need no login: a table QR link opens that
// shop's menu. The owner PIN (OWNER_KEY) still works as a fallback and binds
// to the tenant that claimed the legacy shop (or the legacy store itself
// while it is still unclaimed).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const DIR = __dirname;
const DATA_DIR = process.env.DATA_DIR || DIR;
const DATA_FILE = path.join(DATA_DIR, 'data.json'); // legacy global store
const TENANTS_FILE = path.join(DATA_DIR, 'tenants.json');
const USERS_DIR = path.join(DATA_DIR, 'users');
const INDEX_FILE = path.join(DIR, 'index.html');
const PUBLIC_URL_FILE = path.join(DIR, 'public-url.txt');
const PORT = Number(process.env.PORT || 3000);

let db;
function loadDb() {
  // On a fresh persistent volume DATA_DIR may be empty: seed it from the
  // bundled data.json shipped in the repo instead of crashing on startup.
  if (!fs.existsSync(DATA_FILE)) {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const bundled = path.join(DIR, 'data.json');
    if (bundled !== DATA_FILE && fs.existsSync(bundled)) {
      fs.copyFileSync(bundled, DATA_FILE);
    }
  }
  db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}
function saveDb() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
loadDb();

// Fresh installs (e.g. a public repo clone with an empty tableLinks list) get
// fresh per-table tokens on boot. Real tokens are never committed anywhere.
if (!Array.isArray(db.tableLinks) || db.tableLinks.length === 0) {
  db.tableLinks = [];
  const n = (db.settings && db.settings.tableCount) || 20;
  for (let t = 1; t <= n; t++) {
    db.tableLinks.push({ tableNo: t, token: crypto.randomBytes(16).toString('hex'), active: true });
  }
  saveDb();
}

// ---------- Multi-tenant stores ----------
// tenants.json: { tenants: { [sub]: { sub, email, name, shopName, createdAt } },
//                 legacyClaimedBy: <sub> | null }
let tenants = { tenants: {}, legacyClaimedBy: null };
function loadTenants() {
  try {
    const t = JSON.parse(fs.readFileSync(TENANTS_FILE, 'utf8'));
    if (t && typeof t === 'object') {
      tenants = { tenants: t.tenants || {}, legacyClaimedBy: t.legacyClaimedBy || null };
    }
  } catch (e) { /* first run: no tenants file yet */ }
}
function saveTenants() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = TENANTS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(tenants, null, 2));
  fs.renameSync(tmp, TENANTS_FILE);
}
loadTenants();

function tenantFile(sub) {
  return path.join(USERS_DIR, String(sub).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 128) + '.json');
}
const tenantCache = new Map(); // sub -> store object (kept in memory, like the legacy db)
function getTenant(sub) {
  if (tenantCache.has(sub)) return tenantCache.get(sub);
  const data = JSON.parse(fs.readFileSync(tenantFile(sub), 'utf8'));
  tenantCache.set(sub, data);
  return data;
}
function saveTenant(sub) {
  const data = tenantCache.get(sub);
  if (!data) return;
  fs.mkdirSync(USERS_DIR, { recursive: true });
  const f = tenantFile(sub);
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, f);
}
function freshLinks(n) {
  const links = [];
  for (let t = 1; t <= n; t++) {
    links.push({ tableNo: t, token: crypto.randomBytes(16).toString('hex'), active: true });
  }
  return links;
}
function newEmptyTenantStore(sub, email, shopName) {
  return {
    sub, email, shopName,
    dishes: [],
    settings: { shopName, gstPercent: 5, earnPerHundred: 10, redeemBlockPoints: 10, redeemBlockValue: 5, tableCount: 20 },
    tableLinks: freshLinks(20),
    orders: [], loyalty: {}, customers: {}, nextOrderNo: 1001, nextDishId: 1
  };
}
// Per-customer records live inside the tenant's store, keyed by Google sub:
// { name, email, photo, points, orders: [orderNos], createdAt,
//   settings: { displayName, vegOnly } }. Points are per Google account and
// persist in the store, so they survive across devices and sessions.
function custMap(store) {
  if (!store.customers) store.customers = {};
  return store.customers;
}
function legacyHasShopData() {
  return (db.dishes && db.dishes.length > 0) || (db.orders && db.orders.length > 0) || (db.tableLinks && db.tableLinks.length > 0);
}
// Find-or-create a tenant for a Google account. On the FIRST Google login
// ever, the legacy shop data migrates into that tenant's store and the
// legacy is marked claimed, so a second account can never claim it too.
// A brand-new tenant starts empty (no dishes, default settings, 20 tables).
function ensureTenant(sub, email, name) {
  let rec = tenants.tenants[sub];
  if (rec) return rec;
  const shopName = (name || '').trim() || email;
  rec = { sub, email, name: name || '', shopName, createdAt: new Date().toISOString() };
  tenants.tenants[sub] = rec;
  if (!tenants.legacyClaimedBy && legacyHasShopData()) {
    const store = JSON.parse(JSON.stringify(db));
    store.sub = sub;
    store.email = email;
    store.shopName = shopName;
    store.settings = Object.assign({}, db.settings, { shopName });
    tenantCache.set(sub, store);
    saveTenant(sub);
    tenants.legacyClaimedBy = sub;
  } else {
    const store = newEmptyTenantStore(sub, email, shopName);
    tenantCache.set(sub, store);
    saveTenant(sub);
  }
  saveTenants();
  return rec;
}
// Resolve a table token across tenants. Tokens are globally unique 128-bit
// random values, so a token belongs to exactly one store. Returns
// { tableNo, sub } or null; sub is null for the unclaimed legacy store.
function resolveTableToken(token) {
  if (!token || typeof token !== 'string') return null;
  for (const sub of Object.keys(tenants.tenants)) {
    let store;
    try { store = getTenant(sub); } catch (e) { continue; }
    const link = (store.tableLinks || []).find(l => l.token === token && l.active);
    if (link) return { tableNo: link.tableNo, sub };
  }
  if (!tenants.legacyClaimedBy) {
    const link = (db.tableLinks || []).find(l => l.token === token && l.active);
    if (link) return { tableNo: link.tableNo, sub: null };
  }
  return null;
}
function storeForSub(sub) {
  if (sub) return { data: getTenant(sub), save: () => saveTenant(sub) };
  return { data: db, save: saveDb };
}
// Store for a session: Google sessions bind to their tenant; PIN sessions
// bind to the tenant that claimed the legacy shop (or the legacy store
// itself while it is still unclaimed).
function storeForSession(sess) {
  return storeForSub(sess ? sess.tenantSub : null);
}
function shopNameFor(sub) {
  if (!sub) return 'Tandoor Tales';
  const rec = tenants.tenants[sub];
  if (rec && rec.shopName) return rec.shopName;
  try {
    const s = getTenant(sub);
    return (s.settings && s.settings.shopName) || s.shopName || 'Tandoor Tales';
  } catch (e) { return 'Tandoor Tales'; }
}
function publicSettings(s) {
  s = s || {};
  return {
    gstPercent: s.gstPercent != null ? s.gstPercent : 5,
    earnPerHundred: s.earnPerHundred != null ? s.earnPerHundred : 10,
    redeemBlockPoints: s.redeemBlockPoints != null ? s.redeemBlockPoints : 10,
    redeemBlockValue: s.redeemBlockValue != null ? s.redeemBlockValue : 5
  };
}

// Flood guard: key "scope|tableNo|mobile" -> array of epoch ms of recent orders
const orderAttempts = new Map();
function floodCheck(scope, mobile) {
  const key = scope + '|' + mobile;
  const now = Date.now();
  const arr = (orderAttempts.get(key) || []).filter(t => now - t < 5 * 60 * 1000);
  if (arr.length >= 5) return false;
  arr.push(now);
  orderAttempts.set(key, arr);
  return true;
}

function publicBase(req) {
  try {
    const u = fs.readFileSync(PUBLIC_URL_FILE, 'utf8').trim();
    if (u) return u.replace(/\/$/, '');
  } catch (e) { /* not written yet */ }
  const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORT);
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return proto + '://' + host;
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendText(res, code, text, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 200000) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

// ---- Owner sessions (PIN + Google) ----
// A successful login issues a random session token; only its SHA-256 hash is
// kept in memory (30-day expiry), together with the tenant it belongs to.
// Every owner endpoint resolves its tenant from the session — never from
// anything the client sends.
const OWNER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OWNER_MAX_FAILS = 5;
const OWNER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const ownerSessions = new Map(); // sha256(session token) -> { expiresAt, tenantSub, method, role, customerSub }
const ownerFails = new Map();    // client IP -> [epoch ms of failed PIN attempts]
const googleFails = new Map();   // client IP -> [epoch ms of failed Google verifications]

function ownerKeyConfigured() { return !!(process.env.OWNER_KEY || '').trim(); }
function ownerClientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function ownerKeyMatches(submitted) {
  const expected = (process.env.OWNER_KEY || '').trim();
  if (!expected) return false;
  const a = Buffer.from(String(submitted || ''));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
function issueOwnerSession(tenantSub, method, role, customerSub) {
  const token = crypto.randomBytes(32).toString('hex');
  ownerSessions.set(crypto.createHash('sha256').update(token).digest('hex'),
    { expiresAt: Date.now() + OWNER_SESSION_TTL_MS, tenantSub: tenantSub || null, method, role: role || 'owner', customerSub: customerSub || null });
  return token;
}
function ownerSessionValid(req) {
  const m = (req.headers.authorization || '').trim().match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const hash = crypto.createHash('sha256').update(m[1]).digest('hex');
  const sess = ownerSessions.get(hash);
  if (!sess) return null;
  if (Date.now() > sess.expiresAt) { ownerSessions.delete(hash); return null; }
  return sess;
}
function requireOwner(req, res) {
  const sess = ownerSessionValid(req);
  if (!sess || sess.role !== 'owner') { sendJson(res, 401, { error: 'owner login required' }); return null; }
  return sess;
}
function requireCustomer(req, res) {
  const sess = ownerSessionValid(req);
  if (!sess || sess.role !== 'customer') { sendJson(res, 401, { error: 'customer login required' }); return null; }
  return sess;
}
function failCount(map, ip) {
  const now = Date.now();
  const arr = (map.get(ip) || []).filter(t => now - t < OWNER_FAIL_WINDOW_MS);
  map.set(ip, arr);
  return arr.length;
}
function recordFail(map, ip) {
  map.set(ip, [...(map.get(ip) || []), Date.now()]);
}

// ---- Google ID-token verification (server-side, zero dependencies) ----
// The ID token is an RS256 JWT. Its signature is checked against Google's
// public keys (JWKS), and iss / aud / exp are validated. The Google Client
// ID is a public identifier (not a secret): env var first, else config.js.
function googleClientId() {
  const env = (process.env.GOOGLE_CLIENT_ID || '').trim();
  if (env) return env;
  try {
    const src = fs.readFileSync(path.join(DIR, 'config.js'), 'utf8');
    const m = src.match(/GOOGLE_CLIENT_ID:\s*'([^']*)'/);
    if (m) return m[1].trim();
  } catch (e) { /* no config file value */ }
  return '';
}
const GOOGLE_JWKS_URL = process.env.GOOGLE_JWKS_URL || 'https://www.googleapis.com/oauth2/v3/certs';
let jwksCache = { keys: new Map(), fetchedAt: 0 };
function fetchJson(urlStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, timeout: timeoutMs || 5000
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('JWKS fetch failed (' + res.statusCode + ')'));
        try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad JWKS json')); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('JWKS fetch timed out')); });
    req.on('error', reject);
  });
}
function b64urlDecode(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}
async function getJwk(kid) {
  const now = Date.now();
  if (jwksCache.keys.has(kid) && now - jwksCache.fetchedAt < 60 * 60 * 1000) return jwksCache.keys.get(kid);
  const jwks = await fetchJson(GOOGLE_JWKS_URL, 5000);
  jwksCache = { keys: new Map(), fetchedAt: now };
  for (const k of (jwks.keys || [])) if (k.kid) jwksCache.keys.set(k.kid, k);
  if (!jwksCache.keys.has(kid)) throw new Error('Unknown signing key');
  return jwksCache.keys.get(kid);
}
// Returns { sub, email, name, picture } or throws. Also used by the
// customer Google login (which verifies identity but issues no session).
async function verifyGoogleIdToken(idToken) {
  const cid = googleClientId();
  if (!cid) throw new Error('Google login not configured');
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid ID token');
  let header, payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch (e) { throw new Error('Invalid ID token'); }
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');
  if (!header.kid) throw new Error('Token has no key id');
  const jwk = await getJwk(header.kid);
  const keyObj = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const sigOk = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), keyObj, b64urlDecode(parts[2]));
  if (!sigOk) throw new Error('Invalid token signature');
  const now = Math.floor(Date.now() / 1000);
  if (payload.iss !== 'https://accounts.google.com' && payload.iss !== 'accounts.google.com') throw new Error('Invalid token issuer');
  if (payload.aud !== cid) throw new Error('Token was not issued for this app');
  if (typeof payload.exp !== 'number' || payload.exp <= now - 60) throw new Error('Token expired');
  if (typeof payload.iat === 'number' && payload.iat > now + 60) throw new Error('Token issued in the future');
  if (!payload.sub || !payload.email) throw new Error('Token is missing identity');
  return { sub: String(payload.sub), email: String(payload.email), name: String(payload.name || ''), picture: String(payload.picture || '') };
}

// ---- Mobile OTP helpers (zero dependencies; Node https only) ----
const OTP_TTL_MS = 10 * 60 * 1000;        // code valid 10 minutes
const OTP_RESEND_MS = 60 * 1000;          // at most 1 SMS per minute per mobile
const OTP_MAX_SENDS_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5;
const otpStore = new Map(); // mobile -> { codeHash, expiresAt, attempts, sends: [epoch ms], lastSentAt }

function otpProvider() {
  if (process.env.MSG91_API_KEY) return 'msg91';
  if (process.env.TWILIO_SID && process.env.TWILIO_TOKEN && process.env.TWILIO_FROM) return 'twilio';
  return null;
}
function normMobile(m) {
  const d = String(m || '').replace(/\D/g, '').slice(-10);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}
function postForm(urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: Object.assign({ 'Content-Length': Buffer.byteLength(body) }, headers)
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
async function sendOtpSms(provider, mobile, code) {
  if (provider === 'msg91') {
    const params = new URLSearchParams({ authkey: process.env.MSG91_API_KEY, mobile: '91' + mobile, otp: code });
    if (process.env.MSG91_TEMPLATE_ID) params.set('template_id', process.env.MSG91_TEMPLATE_ID);
    const r = await postForm('https://control.msg91.com/api/v5/otp?' + params.toString(), {}, '');
    return r.status >= 200 && r.status < 300;
  }
  // twilio
  const auth = Buffer.from(process.env.TWILIO_SID + ':' + process.env.TWILIO_TOKEN).toString('base64');
  const body = new URLSearchParams({
    To: '+91' + mobile,
    From: process.env.TWILIO_FROM,
    Body: 'Your Tandoor Tales login code is ' + code + '. It expires in 10 minutes.'
  }).toString();
  const r = await postForm(
    'https://api.twilio.com/2010-04-01/Accounts/' + encodeURIComponent(process.env.TWILIO_SID) + '/Messages.json',
    { 'Authorization': 'Basic ' + auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body);
  return r.status === 201;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const method = req.method;

    // ---- static frontend ----
    if (p === '/' || p === '/index.html') {
      const html = fs.readFileSync(INDEX_FILE, 'utf8');
      return sendText(res, 200, html, 'text/html; charset=utf-8');
    }
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }

    // ---- PWA + login static assets (whitelisted paths only, no traversal) ----
    const STATIC_FILES = {
      '/manifest.json': 'application/manifest+json; charset=utf-8',
      '/sw.js': 'application/javascript; charset=utf-8',
      '/menu.json': 'application/json; charset=utf-8',
      '/privacy.html': 'text/html; charset=utf-8'
    };
    if (p === '/config.js') {
      // Prefer the GOOGLE_CLIENT_ID env var over the file.
      const cid = (process.env.GOOGLE_CLIENT_ID || '').trim();
      if (cid) {
        return sendText(res, 200, 'window.APP_CONFIG = { GOOGLE_CLIENT_ID: ' + JSON.stringify(cid) + ' };\n', 'application/javascript; charset=utf-8');
      }
      return sendText(res, 200, fs.readFileSync(path.join(DIR, 'config.js'), 'utf8'), 'application/javascript; charset=utf-8');
    }
    if (STATIC_FILES[p]) {
      return sendText(res, 200, fs.readFileSync(path.join(DIR, p.slice(1)), 'utf8'), STATIC_FILES[p]);
    }
    const iconMatch = p.match(/^\/icons\/([a-z0-9\-]+\.png)$/);
    if (iconMatch) {
      const buf = fs.readFileSync(path.join(DIR, 'icons', iconMatch[1]));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    }
    const imgMatch = p.match(/^\/images\/([a-z0-9\-]+\.png)$/);
    if (imgMatch) {
      const buf = fs.readFileSync(path.join(DIR, 'images', imgMatch[1]));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(buf);
    }

    // ---- API ----
    if (p === '/api/config' && method === 'GET') {
      return sendJson(res, 200, { baseUrl: publicBase(req) });
    }
    // Menu: a valid owner session returns that tenant's menu; otherwise a
    // valid table token (?token=) returns that shop's menu. One shop's menu
    // can never be read through another shop's context.
    if (p === '/api/menu' && method === 'GET') {
      const sess = ownerSessionValid(req);
      if (sess && sess.role === 'owner') {
        const store = storeForSession(sess);
        return sendJson(res, 200, { dishes: store.data.dishes, shopName: shopNameFor(sess.tenantSub), settings: publicSettings(store.data.settings) });
      }
      const found = resolveTableToken(url.searchParams.get('token'));
      if (!found) return sendJson(res, 401, { error: 'A valid table link is required to view the menu.' });
      const store = storeForSub(found.sub);
      return sendJson(res, 200, { dishes: store.data.dishes, shopName: shopNameFor(found.sub), settings: publicSettings(store.data.settings) });
    }
    if (p === '/api/settings' && method === 'GET') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      return sendJson(res, 200, store.data.settings);
    }
    if (p === '/api/settings' && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const b = await readBody(req);
      if (b.shopName != null && String(b.shopName).trim()) {
        const name = String(b.shopName).trim().slice(0, 80);
        tdb.settings.shopName = name;
        if (sess.tenantSub && tenants.tenants[sess.tenantSub]) {
          tenants.tenants[sess.tenantSub].shopName = name;
          saveTenants();
        }
      }
      if (b.gstPercent != null) tdb.settings.gstPercent = Math.max(0, Math.min(28, Number(b.gstPercent) || 0));
      if (b.earnPerHundred != null) tdb.settings.earnPerHundred = Math.max(0, Number(b.earnPerHundred) || 0);
      if (b.redeemBlockPoints != null) tdb.settings.redeemBlockPoints = Math.max(1, Number(b.redeemBlockPoints) || 10);
      if (b.redeemBlockValue != null) tdb.settings.redeemBlockValue = Math.max(0, Number(b.redeemBlockValue) || 0);
      if (b.tableCount != null) {
        const n = Math.max(1, Math.min(100, Number(b.tableCount) || 20));
        tdb.settings.tableCount = n;
        // ensure a link exists for every table up to n
        for (let t = 1; t <= n; t++) {
          if (!tdb.tableLinks.find(l => l.tableNo === t)) {
            tdb.tableLinks.push({ tableNo: t, token: crypto.randomBytes(16).toString('hex'), active: true });
          }
        }
      }
      store.save();
      return sendJson(res, 200, tdb.settings);
    }
    if (p === '/api/resolve' && method === 'GET') {
      const found = resolveTableToken(url.searchParams.get('token'));
      return sendJson(res, 200, found ? { tableNo: found.tableNo, shopName: shopNameFor(found.sub) } : { tableNo: null });
    }
    if (p === '/api/table-links' && method === 'GET') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      return sendJson(res, 200, { links: store.data.tableLinks });
    }
    const regen = p.match(/^\/api\/table-links\/(\d+)\/regenerate$/);
    if (regen && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const tableNo = Number(regen[1]);
      const link = tdb.tableLinks.find(l => l.tableNo === tableNo);
      if (!link) return sendJson(res, 404, { error: 'table not found' });
      link.token = crypto.randomBytes(16).toString('hex');
      link.active = true;
      store.save();
      return sendJson(res, 200, { tableNo, token: link.token });
    }
    // ---- Owner PIN login (fallback; kept alongside Google login) ----
    // POST /api/auth/owner {key} -> {ok:true, token} on success. The PIN is
    // compared timing-safe against OWNER_KEY; failed attempts are rate-limited
    // (max 5 per 15 minutes per IP). Without OWNER_KEY configured this fails
    // closed with 503 — owner access is never granted without a key.
    // A PIN session binds to the tenant that claimed the legacy shop (or the
    // legacy store itself while it is still unclaimed).
    if (p === '/api/auth/owner' && method === 'POST') {
      if (!ownerKeyConfigured()) return sendJson(res, 503, { error: 'owner login not configured' });
      const ip = ownerClientIp(req);
      if (failCount(ownerFails, ip) >= OWNER_MAX_FAILS) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
      const b = await readBody(req);
      if (!ownerKeyMatches(b.key)) {
        recordFail(ownerFails, ip);
        return sendJson(res, 401, { error: 'Wrong owner PIN.' });
      }
      ownerFails.delete(ip);
      const token = issueOwnerSession(tenants.legacyClaimedBy, 'pin');
      return sendJson(res, 200, { ok: true, token });
    }
    if (p === '/api/auth/owner/check' && method === 'GET') {
      const sess = ownerSessionValid(req);
      if (!sess || sess.role !== 'owner') return sendJson(res, 401, { error: 'owner login required' });
      const sub = sess.tenantSub;
      const rec = sub ? tenants.tenants[sub] : null;
      return sendJson(res, 200, {
        ok: true,
        method: sess.method,
        role: sess.role,
        tenant: { shopName: shopNameFor(sub), email: rec ? rec.email : '' }
      });
    }
    // ---- Google login (owner + customer) ----
    // POST /api/auth/google {idToken, role} -> session token. The ID token
    // is verified server-side against Google's JWKS (RS256, iss, aud, exp).
    // role 'owner': the tenant is found-or-created (first login ever
    // migrates the legacy shop into that tenant) and an owner session is
    // issued. role 'customer': the request must also carry the table token
    // of the shop the customer is sitting at; the customer record is
    // found-or-created inside THAT tenant's store and a customer session is
    // issued — it can never open the owner console or touch owner data.
    // Without a Google Client ID this fails closed with 503.
    if (p === '/api/auth/google' && method === 'POST') {
      if (!googleClientId()) return sendJson(res, 503, { error: 'Google login not configured' });
      const ip = ownerClientIp(req);
      if (failCount(googleFails, ip) >= OWNER_MAX_FAILS) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
      const b = await readBody(req);
      if (b.role !== 'owner' && b.role !== 'customer') return sendJson(res, 400, { error: 'role must be owner or customer' });
      let claims;
      try {
        claims = await verifyGoogleIdToken(b.idToken);
      } catch (e) {
        recordFail(googleFails, ip);
        return sendJson(res, 401, { error: 'Google sign-in failed: ' + e.message });
      }
      googleFails.delete(ip);
      if (b.role === 'owner') {
        const rec = ensureTenant(claims.sub, claims.email, claims.name);
        const token = issueOwnerSession(claims.sub, 'google', 'owner');
        return sendJson(res, 200, { ok: true, token, tenant: { shopName: rec.shopName, email: rec.email, name: rec.name } });
      }
      // customer: bind to the shop of the table link they opened
      const found = resolveTableToken(b.token);
      if (!found || !found.sub) return sendJson(res, 400, { error: 'Open the menu from your table QR link first, then log in.' });
      const store = storeForSub(found.sub);
      const map = custMap(store.data);
      let cust = map[claims.sub];
      if (!cust) {
        cust = { name: claims.name || claims.email, email: claims.email, photo: claims.picture || '', points: 0, orders: [], createdAt: new Date().toISOString(), settings: { displayName: '', vegOnly: false } };
        map[claims.sub] = cust;
      } else {
        cust.name = claims.name || cust.name;
        cust.email = claims.email;
        cust.photo = claims.picture || cust.photo;
      }
      store.save();
      const token = issueOwnerSession(found.sub, 'google', 'customer', claims.sub);
      return sendJson(res, 200, {
        ok: true, token,
        tenant: { shopName: shopNameFor(found.sub) },
        customer: { name: cust.settings.displayName || cust.name, email: cust.email, photo: cust.photo, points: cust.points }
      });
    }
    // ---- Customer profile (role=customer only) ----
    if (p === '/api/customer/check' && method === 'GET') {
      const sess = requireCustomer(req, res); if (!sess) return;
      return sendJson(res, 200, { ok: true, tenant: { shopName: shopNameFor(sess.tenantSub) } });
    }
    if (p === '/api/customer/profile' && method === 'GET') {
      const sess = requireCustomer(req, res); if (!sess) return;
      const store = storeForSub(sess.tenantSub);
      const cust = custMap(store.data)[sess.customerSub];
      if (!cust) return sendJson(res, 404, { error: 'customer not found' });
      const byNo = new Map((store.data.orders || []).map(o => [o.orderNo, o]));
      const orders = (cust.orders || []).slice(0, 50).map(no => {
        const o = byNo.get(no);
        return o ? { orderNo: o.orderNo, total: o.total, status: o.status, date: o.createdAt } : { orderNo: no, total: null, status: 'unknown', date: null };
      });
      return sendJson(res, 200, {
        name: (cust.settings && cust.settings.displayName) || cust.name,
        email: cust.email, photo: cust.photo, points: cust.points || 0,
        orders, settings: cust.settings || { displayName: '', vegOnly: false }
      });
    }
    if (p === '/api/customer/settings' && method === 'POST') {
      const sess = requireCustomer(req, res); if (!sess) return;
      const store = storeForSub(sess.tenantSub);
      const cust = custMap(store.data)[sess.customerSub];
      if (!cust) return sendJson(res, 404, { error: 'customer not found' });
      const b = await readBody(req);
      if (!cust.settings) cust.settings = { displayName: '', vegOnly: false };
      if (b.displayName != null) cust.settings.displayName = String(b.displayName).trim().slice(0, 60);
      if (b.vegOnly != null) cust.settings.vegOnly = !!b.vegOnly;
      store.save();
      return sendJson(res, 200, { ok: true, settings: cust.settings, name: cust.settings.displayName || cust.name });
    }
    // ---- Google login (customer identity only) ----
    // POST /api/auth/customer/google {idToken} verifies the token
    // server-side and returns the verified identity. It issues NO session
    // token and creates NO tenant — a customer login must never grant
    // owner access or spawn a shop.
    if (p === '/api/auth/customer/google' && method === 'POST') {
      if (!googleClientId()) return sendJson(res, 503, { error: 'Google login not configured' });
      const b = await readBody(req);
      try {
        const claims = await verifyGoogleIdToken(b.idToken);
        return sendJson(res, 200, { ok: true, email: claims.email, name: claims.name, picture: claims.picture });
      } catch (e) {
        return sendJson(res, 401, { error: 'Google sign-in failed: ' + e.message });
      }
    }
    // ---- Login: mobile OTP (real SMS providers only — never a fake/demo OTP) ----
    // Provider selection (env vars; never committed):
    //   MSG91_API_KEY (+ optional MSG91_TEMPLATE_ID)  -> MSG91 OTP API
    //   TWILIO_SID + TWILIO_TOKEN + TWILIO_FROM       -> Twilio SMS API
    // With no provider configured, send-otp answers 503 "OTP service not
    // configured" and no code is ever generated or accepted.
    if (p === '/api/auth/config' && method === 'GET') {
      const provider = otpProvider();
      return sendJson(res, 200, {
        googleConfigured: !!googleClientId(),
        otpConfigured: !!provider,
        otpProvider: provider
      });
    }
    if (p === '/api/auth/send-otp' && method === 'POST') {
      const b = await readBody(req);
      const mobile = normMobile(b.mobile);
      if (!mobile) return sendJson(res, 400, { error: 'Please enter a valid 10-digit Indian mobile number.' });
      const provider = otpProvider();
      if (!provider) return sendJson(res, 503, { error: 'OTP service not configured', code: 'OTP_NOT_CONFIGURED' });
      const now = Date.now();
      const rec = otpStore.get(mobile) || { sends: [] };
      rec.sends = (rec.sends || []).filter(t => now - t < 60 * 60 * 1000);
      if (rec.sends.length >= OTP_MAX_SENDS_PER_HOUR) return sendJson(res, 429, { error: 'Too many OTP requests. Please try again later.' });
      if (rec.lastSentAt && now - rec.lastSentAt < OTP_RESEND_MS) return sendJson(res, 429, { error: 'Please wait a minute before requesting a new code.' });
      const code = String(crypto.randomInt(100000, 1000000));
      try {
        const ok = await sendOtpSms(provider, mobile, code);
        if (!ok) return sendJson(res, 502, { error: 'SMS provider failed. Please try again later.' });
      } catch (e) {
        return sendJson(res, 502, { error: 'SMS provider failed. Please try again later.' });
      }
      rec.codeHash = crypto.createHash('sha256').update(code).digest('hex');
      rec.expiresAt = now + OTP_TTL_MS;
      rec.attempts = 0;
      rec.lastSentAt = now;
      rec.sends.push(now);
      otpStore.set(mobile, rec);
      return sendJson(res, 200, { ok: true, mobile, expiresInSeconds: OTP_TTL_MS / 1000 });
    }
    if (p === '/api/auth/verify-otp' && method === 'POST') {
      const b = await readBody(req);
      const mobile = normMobile(b.mobile);
      const code = String(b.otp || '').replace(/\D/g, '');
      if (!mobile || code.length !== 6) return sendJson(res, 400, { error: 'Please enter the 6-digit code.' });
      const rec = otpStore.get(mobile);
      if (!rec || !rec.codeHash || Date.now() > rec.expiresAt) {
        otpStore.delete(mobile);
        return sendJson(res, 400, { error: 'OTP expired or not requested. Please request a new code.', code: 'OTP_EXPIRED' });
      }
      rec.attempts = (rec.attempts || 0) + 1;
      if (rec.attempts > OTP_MAX_ATTEMPTS) {
        otpStore.delete(mobile);
        return sendJson(res, 429, { error: 'Too many wrong attempts. Please request a new code.' });
      }
      const hash = crypto.createHash('sha256').update(code).digest('hex');
      const match = rec.codeHash.length === hash.length && crypto.timingSafeEqual(Buffer.from(rec.codeHash), Buffer.from(hash));
      if (!match) return sendJson(res, 400, { error: 'Wrong code. Please try again.' });
      otpStore.delete(mobile);
      return sendJson(res, 200, { ok: true, mobile, verifiedAt: new Date().toISOString() });
    }
    if (p === '/api/order' && method === 'POST') {
      const b = await readBody(req);
      const found = resolveTableToken(b.token);
      if (!found) return sendJson(res, 400, { error: 'Invalid or expired table link. Please scan the QR on your table again.' });
      const tableNo = found.tableNo;
      const store = storeForSub(found.sub);
      const tdb = store.data;
      const mobile = String(b.mobile || '').replace(/\D/g, '').slice(-10);
      if (mobile.length < 10) return sendJson(res, 400, { error: 'Please enter a valid 10-digit mobile number.' });
      if (!Array.isArray(b.items) || b.items.length === 0) return sendJson(res, 400, { error: 'Your cart is empty.' });
      if (!floodCheck((found.sub || 'legacy') + ':' + tableNo, mobile)) return sendJson(res, 429, { error: 'Too many orders from this table. Please wait a few minutes and try again.' });
      // Re-validate every item server-side; never trust client prices.
      const lines = [];
      let subtotal = 0;
      for (const it of b.items) {
        const dish = tdb.dishes.find(d => d.id === Number(it.id));
        if (!dish) return sendJson(res, 400, { error: 'Unknown dish in order.' });
        if (!dish.available) return sendJson(res, 400, { error: dish.name + ' is not available right now.' });
        const qty = Math.max(1, Math.min(20, Number(it.qty) || 1));
        lines.push({ id: dish.id, name: dish.name, price: dish.price, qty });
        subtotal += dish.price * qty;
      }
      const gst = Math.round(subtotal * tdb.settings.gstPercent / 100);
      const total = subtotal + gst;
      // Loyalty points are earned ONLY by a customer logged in with Google
      // at this shop (points live on their Google account, server-side).
      // Guests earn no points.
      const custSess = ownerSessionValid(req);
      let points = 0;
      let loyaltyBalance = 0;
      let custRec = null;
      if (custSess && custSess.role === 'customer' && custSess.tenantSub === found.sub && custSess.customerSub) {
        custRec = custMap(tdb)[custSess.customerSub];
      }
      if (custRec) {
        points = Math.floor(subtotal / 100) * tdb.settings.earnPerHundred;
      }
      const orderNo = tdb.nextOrderNo++;
      const order = {
        orderNo, tableNo, mobile,
        items: lines, subtotal, gst, total, points,
        status: 'new', createdAt: new Date().toISOString()
      };
      tdb.orders.unshift(order);
      if (custRec) {
        custRec.points = (custRec.points || 0) + points;
        custRec.orders = custRec.orders || [];
        custRec.orders.unshift(orderNo);
        loyaltyBalance = custRec.points;
      }
      store.save();
      return sendJson(res, 200, { order, loyaltyBalance });
    }
    if (p === '/api/orders' && method === 'GET') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      return sendJson(res, 200, { orders: store.data.orders });
    }
    const statusMatch = p.match(/^\/api\/orders\/(\d+)\/status$/);
    if (statusMatch && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const b = await readBody(req);
      const order = tdb.orders.find(o => o.orderNo === Number(statusMatch[1]));
      if (!order) return sendJson(res, 404, { error: 'order not found' });
      if (!['new', 'served', 'cancelled'].includes(b.status)) return sendJson(res, 400, { error: 'bad status' });
      order.status = b.status;
      store.save();
      return sendJson(res, 200, { order });
    }
    if (p === '/api/loyalty' && method === 'GET') {
      // Loyalty is per-shop: the table token picks the tenant.
      const found = resolveTableToken(url.searchParams.get('token'));
      if (!found) return sendJson(res, 400, { error: 'A valid table link is required.' });
      const store = storeForSub(found.sub);
      const mobile = String(url.searchParams.get('mobile') || '').replace(/\D/g, '').slice(-10);
      return sendJson(res, 200, { mobile, points: store.data.loyalty[mobile] || 0 });
    }
    if (p === '/api/dishes' && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const price = Number(b.price);
      if (!name || !(price > 0)) return sendJson(res, 400, { error: 'Dish name and a valid price are required.' });
      const dish = {
        id: tdb.nextDishId++, name, price: Math.round(price),
        category: String(b.category || 'Starters').trim() || 'Starters',
        description: String(b.description || '').trim(),
        emoji: String(b.emoji || '🍽️').trim() || '🍽️',
        veg: !!b.veg, available: true
      };
      tdb.dishes.push(dish);
      store.save();
      return sendJson(res, 200, { dish });
    }
    const dishMatch = p.match(/^\/api\/dishes\/(\d+)$/);
    if (dishMatch && method === 'PATCH') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const b = await readBody(req);
      const dish = tdb.dishes.find(d => d.id === Number(dishMatch[1]));
      if (!dish) return sendJson(res, 404, { error: 'dish not found' });
      if (b.name != null && String(b.name).trim()) dish.name = String(b.name).trim();
      if (b.price != null && Number(b.price) > 0) dish.price = Math.round(Number(b.price));
      if (b.category != null) dish.category = String(b.category).trim() || dish.category;
      if (b.description != null) dish.description = String(b.description);
      if (b.emoji != null) dish.emoji = String(b.emoji).trim() || dish.emoji;
      if (b.veg != null) dish.veg = !!b.veg;
      if (b.available != null) dish.available = !!b.available;
      store.save();
      return sendJson(res, 200, { dish });
    }
    if (dishMatch && method === 'DELETE') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const idx = tdb.dishes.findIndex(d => d.id === Number(dishMatch[1]));
      if (idx < 0) return sendJson(res, 404, { error: 'dish not found' });
      const removed = tdb.dishes.splice(idx, 1)[0];
      store.save();
      return sendJson(res, 200, { removed });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { error: 'server error: ' + e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Tandoor Tales public server listening on port ' + PORT);
});
