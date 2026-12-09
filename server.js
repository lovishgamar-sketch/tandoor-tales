// Lavish — standalone public ordering server (zero dependencies, Node built-ins only)
// Serves the single-file frontend + JSON API.
//
// MULTI-TENANT: every Google account is one restaurant (tenant) with its own
// completely separate store — its own menu, tables, table links, orders and
// loyalty. Data lives in one file per tenant under DATA_DIR/users/<sub>.json,
// plus a small tenants index (DATA_DIR/tenants.json). The old single global
// data.json is kept only as the legacy store: on the FIRST Google login ever
// it is migrated into that tenant's store (and marked claimed so no second
// account can claim it). Customers need no login: a table QR link opens that
// shop's menu. Owner login is Google-only: a Google account's session binds
// to its own tenant. There is no PIN login and no mobile/OTP login.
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
// A customer record lives per (tenant, customer) inside that tenant's store.
// The customer session carries only the Google identity, so records are
// created lazily from the session identity the first time a customer does
// something at a shop (profile, settings, order). Points are never shared
// across shops.
function ensureCustomerRecord(store, sess) {
  const map = custMap(store.data);
  let cust = map[sess.customerSub];
  if (!cust) {
    cust = { name: sess.name || sess.email || '', email: sess.email || '', photo: sess.photo || '', points: 0, orders: [], createdAt: new Date().toISOString(), settings: { displayName: '', vegOnly: false } };
    map[sess.customerSub] = cust;
    store.save();
  } else if (sess.name || sess.email || sess.photo) {
    // Keep the stored identity fresh from the latest Google sign-in.
    let changed = false;
    if (sess.name && sess.name !== cust.name) { cust.name = sess.name; changed = true; }
    if (sess.email && sess.email !== cust.email) { cust.email = sess.email; changed = true; }
    if (sess.photo && sess.photo !== cust.photo) { cust.photo = sess.photo; changed = true; }
    if (changed) store.save();
  }
  return cust;
}
function legacyHasShopData() {
  return (db.dishes && db.dishes.length > 0) || (db.orders && db.orders.length > 0) || (db.tableLinks && db.tableLinks.length > 0);
}
// Find-or-create a tenant for a Google account. On the FIRST Google login
// ever, the legacy shop data migrates into that tenant's store and the
// legacy is marked claimed, so a second account can never claim it too.
// A brand-new tenant starts empty (no dishes, default settings, 20 tables)
// and is flagged setupPending: the owner completes a short setup screen
// (shop name + table count) on first login before the console opens.
function ensureTenant(sub, email, name) {
  let rec = tenants.tenants[sub];
  if (rec) return rec;
  const shopName = (name || '').trim() || email;
  rec = { sub, email, name: name || '', shopName, createdAt: new Date().toISOString(), setupPending: false };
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
    rec.setupPending = true;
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
// Store for a session: a Google session binds to its own tenant.
function storeForSession(sess) {
  return storeForSub(sess ? sess.tenantSub : null);
}
function shopNameFor(sub) {
  if (!sub) return 'Lavish';
  const rec = tenants.tenants[sub];
  if (rec && rec.shopName) return rec.shopName;
  try {
    const s = getTenant(sub);
    return (s.settings && s.settings.shopName) || s.shopName || 'Lavish';
  } catch (e) { return 'Lavish'; }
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

// Per-IP rate limits (sliding windows, in-memory). A restaurant's customers
// share one public IP (the shop Wi-Fi), so the order limit is generous:
// it only stops a bot hammering the endpoint, never a busy restaurant.
const ipRate = new Map(); // key -> [epoch ms]
function ipRateCheck(key, max, windowMs) {
  const now = Date.now();
  const arr = (ipRate.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) return false;
  arr.push(now);
  ipRate.set(key, arr);
  return true;
}
const ORDER_IP_MAX = 100, ORDER_IP_WINDOW_MS = 10 * 60 * 1000; // 100 orders / 10 min / IP
const GOOGLE_IP_MAX = 30, GOOGLE_IP_WINDOW_MS = 15 * 60 * 1000; // 30 login attempts / 15 min / IP

function publicBase(req) {
  try {
    const u = fs.readFileSync(PUBLIC_URL_FILE, 'utf8').trim();
    if (u) return u.replace(/\/$/, '');
  } catch (e) { /* not written yet */ }
  // Prefer the Host the request actually arrived on. x-forwarded-host is
  // client-settable, so trusting it first would let a spoofed header put
  // an attacker's domain into the table links the owner console shows.
  const host = req.headers.host || req.headers['x-forwarded-host'] || ('localhost:' + PORT);
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return proto + '://' + host;
}

// ---- Security response headers (all responses) ----
// CSP still allows the Google Sign-In button (accounts.google.com script +
// button iframe), the app's own inline scripts/styles, dish photos from
// any https: URL, and Google profile photos. It blocks framing by other
// sites, plugins, and scripts from any other origin.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://accounts.google.com 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'self' https://accounts.google.com",
  "frame-src https://accounts.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'"
].join('; ');
function securityHeaders(extra) {
  return Object.assign({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY
  }, extra || {});
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, securityHeaders()));
  res.end(body);
}
function sendText(res, code, text, type) {
  res.writeHead(code, Object.assign({ 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, securityHeaders()));
  res.end(text);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      // 3 MB cap: dish photo uploads (base64) need the room; every other
      // body this server accepts is a few hundred bytes.
      if (data.length > 3000000) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

// ---- Sessions (Google login only) ----
// A successful Google login issues a random session token; only its SHA-256
// hash is kept in memory (30-day expiry), together with the tenant it
// belongs to. Every owner endpoint resolves its tenant from the session —
// never from anything the client sends.
const OWNER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OWNER_MAX_FAILS = 5;
const OWNER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const ownerSessions = new Map(); // sha256(session token) -> { expiresAt, tenantSub, method, role, customerSub, name, email, photo }
const googleFails = new Map();   // client IP -> [epoch ms of failed Google verifications]

function ownerClientIp(req) {
  const fwd = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
}
// Customer sessions are identity-only: they carry the Google identity
// (customerSub + name/email/photo) and NO tenant. The shop always comes
// from the table token the customer scanned.
function issueOwnerSession(tenantSub, method, role, customerSub, identity) {
  const token = crypto.randomBytes(32).toString('hex');
  const id = identity || {};
  ownerSessions.set(crypto.createHash('sha256').update(token).digest('hex'),
    { expiresAt: Date.now() + OWNER_SESSION_TTL_MS, tenantSub: tenantSub || null, method, role: role || 'owner', customerSub: customerSub || null, name: id.name || '', email: id.email || '', photo: id.photo || '' });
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

// ---- Mobile login: not available ----
// Mobile/OTP login has been removed — login is Google-only. The OTP
// endpoints below always answer 503. (The mobile number a guest types at
// checkout is just the order contact number, not a login; it is validated
// by normMobile, which stays.)
function normMobile(m) {
  const d = String(m || '').replace(/\D/g, '').slice(-10);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

// ---- Dish photos ----
// Uploaded dish photos live in the persistent data dir (DATA_DIR/images)
// so they survive redeploys; the repo images/ dir is the fallback for the
// bundled dish photos. A dish's `image` is either a full http(s) URL or a
// plain filename served from /images/.
const IMAGES_DIR = path.join(DATA_DIR, 'images');
function validImageUrl(u) { return typeof u === 'string' && /^https?:\/\/[^\s"'<>]{4,2000}$/.test(u.trim()); }
function looksLikeImage(buf, ext) {
  if (ext === 'png') return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
  if (ext === 'jpg') return buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  if (ext === 'webp') return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return false;
}
// Delete a previously uploaded photo file (never a URL, never a repo photo).
function deleteUploadedPhoto(image) {
  if (!image || typeof image !== 'string' || /^https?:\/\//.test(image)) return;
  try { fs.unlinkSync(path.join(IMAGES_DIR, path.basename(image))); } catch (e) { /* already gone */ }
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
    // ---- clean table links: /t/<token> (no # in shared links) ----
    // Serves the SPA; the client reads the token from the pathname. The
    // legacy #t-<token> hash links still work (client fallback), so already
    // printed QR codes keep working — tokens never change, only the URL.
    const tMatch = p.match(/^\/t\/([0-9a-f]{32})$/i);
    if (tMatch && method === 'GET') {
      const html = fs.readFileSync(INDEX_FILE, 'utf8');
      return sendText(res, 200, html, 'text/html; charset=utf-8');
    }
    if (p === '/favicon.ico') { res.writeHead(204, securityHeaders()); return res.end(); }
    // ---- Digital Asset Links (TWA verification) ----
    // Chrome fetches this to verify the Android app (com.lavish.app) is
    // allowed to open this site without the URL bar. Served by an explicit
    // route (not a static file) so the path is exact and the content type
    // is application/json. The fingerprint is the SHA-256 of the signing
    // key that signed the published APK — a public value by design.
    if (p === '/.well-known/assetlinks.json' && method === 'GET') {
      const ASSETLINKS = '[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"android_app","package_name":"com.lavish.app","sha256_cert_fingerprints":["EB:FA:16:EC:84:82:1F:09:26:AE:C3:6A:1B:DD:F4:7A:8A:7A:AE:F1:C2:A2:2D:D8:32:C1:13:62:FA:6C:06:01"]}}]';
      return sendText(res, 200, ASSETLINKS, 'application/json; charset=utf-8');
    }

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
      res.writeHead(200, Object.assign({ 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }, securityHeaders()));
      return res.end(buf);
    }
    // Dish photos: uploaded files live in DATA_DIR/images (checked first),
    // the bundled repo photos live in images/ (fallback). A missing photo
    // is a 404, never a 500 — the client falls back to the dish emoji.
    const imgMatch = p.match(/^\/images\/([a-z0-9\-]+\.(png|jpe?g|webp))$/);
    if (imgMatch) {
      const file = imgMatch[1];
      const ext = imgMatch[2];
      const type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      let buf = null;
      try { buf = fs.readFileSync(path.join(IMAGES_DIR, file)); } catch (e) {}
      if (!buf) { try { buf = fs.readFileSync(path.join(DIR, 'images', file)); } catch (e) {} }
      if (!buf) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, Object.assign({ 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' }, securityHeaders()));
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
    if (p === '/api/auth/owner/check' && method === 'GET') {
      const sess = ownerSessionValid(req);
      if (!sess || sess.role !== 'owner') return sendJson(res, 401, { error: 'owner login required' });
      const sub = sess.tenantSub;
      const rec = sub ? tenants.tenants[sub] : null;
      return sendJson(res, 200, {
        ok: true,
        method: sess.method,
        role: sess.role,
        tenant: { shopName: shopNameFor(sub), email: rec ? rec.email : '' },
        needsSetup: !!(rec && rec.setupPending)
      });
    }
    // ---- Owner onboarding: first-login shop setup ----
    // A brand-new shop (setupPending) has an empty menu and 20 placeholder
    // tables. The owner completes this once: shop/company name + table
    // count. It (re)creates exactly that many fresh table links — the links
    // were never shared yet, so nothing breaks. After setup the flag clears
    // and this endpoint refuses (use Settings afterwards).
    if (p === '/api/owner/setup' && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const rec = sess.tenantSub ? tenants.tenants[sess.tenantSub] : null;
      if (!rec || !rec.setupPending) return sendJson(res, 400, { error: 'Shop setup is already complete. Change the name and table count in Settings.' });
      const b = await readBody(req);
      const shopName = String(b.shopName || '').trim().slice(0, 80);
      const tableCount = Number(b.tableCount);
      if (!shopName) return sendJson(res, 400, { error: 'Please enter your shop name.' });
      if (!(tableCount >= 1 && tableCount <= 100)) return sendJson(res, 400, { error: 'Tables must be between 1 and 100.' });
      const store = storeForSession(sess);
      const tdb = store.data;
      tdb.settings.shopName = shopName;
      tdb.shopName = shopName;
      tdb.settings.tableCount = tableCount;
      tdb.tableLinks = freshLinks(tableCount);
      store.save();
      rec.shopName = shopName;
      rec.setupPending = false;
      saveTenants();
      return sendJson(res, 200, { ok: true, tenant: { shopName, email: rec.email } });
    }
    // ---- Google login (owner + customer) ----
    // POST /api/auth/google {idToken, role} -> session token. The ID token
    // is verified server-side against Google's JWKS (RS256, iss, aud, exp).
    // role 'owner': the tenant is found-or-created (first login ever
    // migrates the legacy shop into that tenant) and an owner session is
    // issued. role 'customer': an identity-only session is issued (Google
    // sub + name/email/photo, NO tenant). The shop always comes from the
    // table token the customer scanned — one login works at every shop, and
    // points are stored per (shop, customer), never shared across shops.
    // A customer session can never open the owner console or touch owner
    // data. Without a Google Client ID this fails closed with 503.
    if (p === '/api/auth/google' && method === 'POST') {
      if (!googleClientId()) return sendJson(res, 503, { error: 'Google login not configured' });
      const ip = ownerClientIp(req);
      if (failCount(googleFails, ip) >= OWNER_MAX_FAILS) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
      // Total-attempt cap (valid or not): token verification is CPU-heavy
      // (JWKS fetch + RSA verify), so a bot hammering this endpoint is
      // throttled even before its tokens start failing.
      if (!ipRateCheck('google:' + ip, GOOGLE_IP_MAX, GOOGLE_IP_WINDOW_MS)) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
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
        return sendJson(res, 200, { ok: true, token, tenant: { shopName: rec.shopName, email: rec.email, name: rec.name }, needsSetup: !!rec.setupPending });
      }
      // customer: identity-only session (no tenant). The shop always comes
      // from the table token the customer scanned — one login works at every
      // shop, and points stay per (shop, customer). If a table token is
      // given, it must be valid; the customer record at that shop is primed
      // so their points are ready. Without a token the login still works —
      // the customer just needs a table QR to see a shop's points.
      let found = null;
      if (b.token) {
        found = resolveTableToken(b.token);
        if (!found) return sendJson(res, 400, { error: 'That table link is not valid. Please scan the QR on your table again.' });
      }
      let points = 0;
      if (found) {
        const store = storeForSub(found.sub);
        const cust = ensureCustomerRecord(store, { customerSub: claims.sub, name: claims.name, email: claims.email, photo: claims.picture });
        points = cust.points || 0;
      }
      const token = issueOwnerSession(null, 'google', 'customer', claims.sub, { name: claims.name, email: claims.email, photo: claims.picture });
      return sendJson(res, 200, {
        ok: true, token,
        tenant: found ? { shopName: shopNameFor(found.sub) } : null,
        customer: { name: claims.name || claims.email, email: claims.email, photo: claims.picture || '', points }
      });
    }
    // ---- Customer profile (role=customer only) ----
    if (p === '/api/customer/check' && method === 'GET') {
      const sess = requireCustomer(req, res); if (!sess) return;
      // The session is identity-only; the shop (if any) comes from the
      // table token in the query. No token yet = valid session, no shop.
      const found = resolveTableToken(url.searchParams.get('token'));
      return sendJson(res, 200, { ok: true, tenant: found ? { shopName: shopNameFor(found.sub) } : null });
    }
    if (p === '/api/customer/profile' && method === 'GET') {
      const sess = requireCustomer(req, res); if (!sess) return;
      const found = resolveTableToken(url.searchParams.get('token'));
      if (!found) return sendJson(res, 400, { error: 'Open the menu from your table QR link first — your points and orders belong to that restaurant.' });
      const store = storeForSub(found.sub);
      const cust = ensureCustomerRecord(store, sess);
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
      const b = await readBody(req);
      const found = resolveTableToken(b.token);
      if (!found) return sendJson(res, 400, { error: 'Open the menu from your table QR link first — your settings belong to that restaurant.' });
      const store = storeForSub(found.sub);
      const cust = ensureCustomerRecord(store, sess);
      if (!cust.settings) cust.settings = { displayName: '', vegOnly: false };
      if (b.displayName != null) cust.settings.displayName = String(b.displayName).trim().slice(0, 60);
      if (b.vegOnly != null) cust.settings.vegOnly = !!b.vegOnly;
      store.save();
      return sendJson(res, 200, { ok: true, settings: cust.settings, name: cust.settings.displayName || cust.name });
    }
    // ---- Login config + disabled mobile login ----
    // Login is Google-only. The old mobile/OTP endpoints are kept as stubs
    // that always answer 503, so nothing can (re)activate them by accident.
    // (The old verify-only /api/auth/customer/google endpoint and the
    // legacy mobile-loyalty /api/loyalty endpoint were removed: neither is
    // used by the client, and /api/loyalty leaked any phone number's points
    // to anyone holding a table token.)
    if (p === '/api/auth/config' && method === 'GET') {
      return sendJson(res, 200, { googleConfigured: !!googleClientId() });
    }
    if ((p === '/api/auth/send-otp' || p === '/api/auth/verify-otp') && method === 'POST') {
      return sendJson(res, 503, { error: 'Mobile login is not available. Please sign in with Google.', code: 'OTP_NOT_AVAILABLE' });
    }
    if (p === '/api/order' && method === 'POST') {
      // Per-IP brake on order placement (on top of the per-table+mobile
      // flood guard below): stops a bot spamming orders from one address.
      if (!ipRateCheck('order:' + ownerClientIp(req), ORDER_IP_MAX, ORDER_IP_WINDOW_MS)) return sendJson(res, 429, { error: 'Too many orders. Please wait a few minutes and try again.' });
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
      // Customer sessions are identity-only: any valid customer session earns
      // points at the shop of the table link in this order.
      if (custSess && custSess.role === 'customer' && custSess.customerSub) {
        custRec = ensureCustomerRecord(store, custSess);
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
    if (p === '/api/dishes' && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const price = Number(b.price);
      if (!name || !(price > 0)) return sendJson(res, 400, { error: 'Dish name and a valid price are required.' });
      let image = '';
      if (b.image != null && String(b.image).trim()) {
        if (!validImageUrl(b.image)) return sendJson(res, 400, { error: 'Please enter a valid image URL (http or https).' });
        image = String(b.image).trim();
      }
      const dish = {
        id: tdb.nextDishId++, name, price: Math.round(price),
        category: String(b.category || 'Starters').trim() || 'Starters',
        description: String(b.description || '').trim(),
        emoji: String(b.emoji || '🍽️').trim() || '🍽️',
        veg: !!b.veg, available: true, image
      };
      tdb.dishes.push(dish);
      store.save();
      return sendJson(res, 200, { dish });
    }
    // Dish photo: upload a file (base64 data URL, PNG/JPG/WebP, under 2 MB),
    // set an image URL, or remove the photo. Uploaded files are stored in
    // DATA_DIR/images and served from /images/ (data dir first).
    const photoMatch = p.match(/^\/api\/dishes\/(\d+)\/photo$/);
    if (photoMatch && method === 'POST') {
      const sess = requireOwner(req, res); if (!sess) return;
      const store = storeForSession(sess);
      const tdb = store.data;
      const dish = tdb.dishes.find(d => d.id === Number(photoMatch[1]));
      if (!dish) return sendJson(res, 404, { error: 'dish not found' });
      const b = await readBody(req);
      if (b.remove) {
        deleteUploadedPhoto(dish.image);
        dish.image = '';
        store.save();
        return sendJson(res, 200, { dish });
      }
      if (typeof b.url === 'string' && b.url.trim()) {
        if (!validImageUrl(b.url)) return sendJson(res, 400, { error: 'Please enter a valid image URL (http or https).' });
        deleteUploadedPhoto(dish.image);
        dish.image = b.url.trim();
        store.save();
        return sendJson(res, 200, { dish });
      }
      if (typeof b.dataUrl === 'string' && b.dataUrl) {
        const m = b.dataUrl.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/);
        if (!m) return sendJson(res, 400, { error: 'Please choose a PNG, JPG or WebP photo.' });
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length === 0 || buf.length > 2 * 1024 * 1024) return sendJson(res, 400, { error: 'Photo must be under 2 MB.' });
        const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
        if (!looksLikeImage(buf, ext)) return sendJson(res, 400, { error: 'That file does not look like a photo.' });
        const name = 'dish-' + dish.id + '-' + crypto.randomBytes(4).toString('hex') + '.' + ext;
        fs.mkdirSync(IMAGES_DIR, { recursive: true });
        fs.writeFileSync(path.join(IMAGES_DIR, name), buf);
        deleteUploadedPhoto(dish.image);
        dish.image = name;
        store.save();
        return sendJson(res, 200, { dish });
      }
      return sendJson(res, 400, { error: 'Send a photo file, an image URL, or remove: true.' });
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
      if (b.image != null) {
        const u = String(b.image).trim();
        if (u && !validImageUrl(u)) return sendJson(res, 400, { error: 'Please enter a valid image URL (http or https).' });
        deleteUploadedPhoto(dish.image);
        dish.image = u;
      }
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
    // Never leak internals (stack traces, paths, messages) to the client.
    return sendJson(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Lavish public server listening on port ' + PORT);
});
