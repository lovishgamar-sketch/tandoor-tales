// Tandoor Tales — standalone public ordering server (zero dependencies, Node built-ins only)
// Serves the single-file frontend + JSON API. Data persists in data.json.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const DIR = __dirname;
const DATA_FILE = path.join(process.env.DATA_DIR || DIR, 'data.json');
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

// Flood guard: key "tableNo|mobile" -> array of epoch ms of recent orders
const orderAttempts = new Map();
function floodCheck(tableNo, mobile) {
  const key = tableNo + '|' + mobile;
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
function resolveToken(token) {
  if (!token || typeof token !== 'string') return null;
  const link = db.tableLinks.find(l => l.token === token && l.active);
  return link ? link.tableNo : null;
}

// ---- Owner PIN auth (server-side) ----
// The owner console is locked behind a 6-digit owner PIN (OWNER_KEY env var).
// A successful login issues a random session token; only its SHA-256 hash is
// kept in memory (30-day expiry). Without OWNER_KEY set, owner login is
// refused outright (fail closed) — the console can never open without a key.
const OWNER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OWNER_MAX_FAILS = 5;
const OWNER_FAIL_WINDOW_MS = 15 * 60 * 1000;
const ownerSessions = new Map(); // sha256(session token) -> expiresAt (epoch ms)
const ownerFails = new Map();    // client IP -> [epoch ms of failed attempts]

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
function ownerSessionValid(req) {
  const m = (req.headers.authorization || '').trim().match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const hash = crypto.createHash('sha256').update(m[1]).digest('hex');
  const exp = ownerSessions.get(hash);
  if (!exp) return false;
  if (Date.now() > exp) { ownerSessions.delete(hash); return false; }
  return true;
}
function requireOwner(req, res) {
  if (!ownerSessionValid(req)) { sendJson(res, 401, { error: 'owner login required' }); return false; }
  return true;
}
function ownerFailCount(ip) {
  const now = Date.now();
  const arr = (ownerFails.get(ip) || []).filter(t => now - t < OWNER_FAIL_WINDOW_MS);
  ownerFails.set(ip, arr);
  return arr.length;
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
      '/menu.json': 'application/json; charset=utf-8'
    };
    if (p === '/config.js') {
      // Prefer the GOOGLE_CLIENT_ID env var (set on Render) over the file.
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
    if (p === '/api/menu' && method === 'GET') {
      return sendJson(res, 200, { dishes: db.dishes });
    }
    if (p === '/api/settings' && method === 'GET') {
      if (!requireOwner(req, res)) return;
      return sendJson(res, 200, db.settings);
    }
    if (p === '/api/settings' && method === 'POST') {
      if (!requireOwner(req, res)) return;
      const b = await readBody(req);
      if (b.gstPercent != null) db.settings.gstPercent = Math.max(0, Math.min(28, Number(b.gstPercent) || 0));
      if (b.earnPerHundred != null) db.settings.earnPerHundred = Math.max(0, Number(b.earnPerHundred) || 0);
      if (b.redeemBlockPoints != null) db.settings.redeemBlockPoints = Math.max(1, Number(b.redeemBlockPoints) || 10);
      if (b.redeemBlockValue != null) db.settings.redeemBlockValue = Math.max(0, Number(b.redeemBlockValue) || 0);
      if (b.tableCount != null) {
        const n = Math.max(1, Math.min(100, Number(b.tableCount) || 20));
        db.settings.tableCount = n;
        // ensure a link exists for every table up to n
        for (let t = 1; t <= n; t++) {
          if (!db.tableLinks.find(l => l.tableNo === t)) {
            db.tableLinks.push({ tableNo: t, token: crypto.randomBytes(16).toString('hex'), active: true });
          }
        }
      }
      saveDb();
      return sendJson(res, 200, db.settings);
    }
    if (p === '/api/resolve' && method === 'GET') {
      const tableNo = resolveToken(url.searchParams.get('token'));
      return sendJson(res, 200, { tableNo });
    }
    if (p === '/api/table-links' && method === 'GET') {
      if (!requireOwner(req, res)) return;
      return sendJson(res, 200, { links: db.tableLinks });
    }
    const regen = p.match(/^\/api\/table-links\/(\d+)\/regenerate$/);
    if (regen && method === 'POST') {
      if (!requireOwner(req, res)) return;
      const tableNo = Number(regen[1]);
      const link = db.tableLinks.find(l => l.tableNo === tableNo);
      if (!link) return sendJson(res, 404, { error: 'table not found' });
      link.token = crypto.randomBytes(16).toString('hex');
      link.active = true;
      saveDb();
      return sendJson(res, 200, { tableNo, token: link.token });
    }
    // ---- Owner PIN login ----
    // POST /api/auth/owner {key} -> {ok:true, token} on success. The PIN is
    // compared timing-safe against OWNER_KEY; failed attempts are rate-limited
    // (max 5 per 15 minutes per IP). Without OWNER_KEY configured this fails
    // closed with 503 — owner access is never granted without a key.
    if (p === '/api/auth/owner' && method === 'POST') {
      if (!ownerKeyConfigured()) return sendJson(res, 503, { error: 'owner login not configured' });
      const ip = ownerClientIp(req);
      if (ownerFailCount(ip) >= OWNER_MAX_FAILS) return sendJson(res, 429, { error: 'Too many attempts. Try again later.' });
      const b = await readBody(req);
      if (!ownerKeyMatches(b.key)) {
        ownerFails.set(ip, [...(ownerFails.get(ip) || []), Date.now()]);
        return sendJson(res, 401, { error: 'Wrong owner PIN.' });
      }
      ownerFails.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      ownerSessions.set(crypto.createHash('sha256').update(token).digest('hex'), Date.now() + OWNER_SESSION_TTL_MS);
      return sendJson(res, 200, { ok: true, token });
    }
    if (p === '/api/auth/owner/check' && method === 'GET') {
      if (!ownerSessionValid(req)) return sendJson(res, 401, { error: 'owner login required' });
      return sendJson(res, 200, { ok: true });
    }
    // ---- Login: mobile OTP (real SMS providers only — never a fake/demo OTP) ----
    // Provider selection (env vars, set on Render dashboard; never committed):
    //   MSG91_API_KEY (+ optional MSG91_TEMPLATE_ID)  -> MSG91 OTP API
    //   TWILIO_SID + TWILIO_TOKEN + TWILIO_FROM       -> Twilio SMS API
    // With no provider configured, send-otp answers 503 "OTP service not
    // configured" and no code is ever generated or accepted.
    if (p === '/api/auth/config' && method === 'GET') {
      const provider = otpProvider();
      return sendJson(res, 200, {
        googleConfigured: !!(process.env.GOOGLE_CLIENT_ID || '').trim(),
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
      const tableNo = resolveToken(b.token);
      if (!tableNo) return sendJson(res, 400, { error: 'Invalid or expired table link. Please scan the QR on your table again.' });
      const mobile = String(b.mobile || '').replace(/\D/g, '').slice(-10);
      if (mobile.length < 10) return sendJson(res, 400, { error: 'Please enter a valid 10-digit mobile number.' });
      if (!Array.isArray(b.items) || b.items.length === 0) return sendJson(res, 400, { error: 'Your cart is empty.' });
      if (!floodCheck(tableNo, mobile)) return sendJson(res, 429, { error: 'Too many orders from this table. Please wait a few minutes and try again.' });
      // Re-validate every item server-side; never trust client prices.
      const lines = [];
      let subtotal = 0;
      for (const it of b.items) {
        const dish = db.dishes.find(d => d.id === Number(it.id));
        if (!dish) return sendJson(res, 400, { error: 'Unknown dish in order.' });
        if (!dish.available) return sendJson(res, 400, { error: dish.name + ' is not available right now.' });
        const qty = Math.max(1, Math.min(20, Number(it.qty) || 1));
        lines.push({ id: dish.id, name: dish.name, price: dish.price, qty });
        subtotal += dish.price * qty;
      }
      const gst = Math.round(subtotal * db.settings.gstPercent / 100);
      const total = subtotal + gst;
      const points = Math.floor(subtotal / 100) * db.settings.earnPerHundred;
      const orderNo = db.nextOrderNo++;
      const order = {
        orderNo, tableNo, mobile,
        items: lines, subtotal, gst, total, points,
        status: 'new', createdAt: new Date().toISOString()
      };
      db.orders.unshift(order);
      db.loyalty[mobile] = (db.loyalty[mobile] || 0) + points;
      saveDb();
      return sendJson(res, 200, { order, loyaltyBalance: db.loyalty[mobile] });
    }
    if (p === '/api/orders' && method === 'GET') {
      if (!requireOwner(req, res)) return;
      return sendJson(res, 200, { orders: db.orders });
    }
    const statusMatch = p.match(/^\/api\/orders\/(\d+)\/status$/);
    if (statusMatch && method === 'POST') {
      if (!requireOwner(req, res)) return;
      const b = await readBody(req);
      const order = db.orders.find(o => o.orderNo === Number(statusMatch[1]));
      if (!order) return sendJson(res, 404, { error: 'order not found' });
      if (!['new', 'served', 'cancelled'].includes(b.status)) return sendJson(res, 400, { error: 'bad status' });
      order.status = b.status;
      saveDb();
      return sendJson(res, 200, { order });
    }
    if (p === '/api/loyalty' && method === 'GET') {
      const mobile = String(url.searchParams.get('mobile') || '').replace(/\D/g, '').slice(-10);
      return sendJson(res, 200, { mobile, points: db.loyalty[mobile] || 0 });
    }
    if (p === '/api/dishes' && method === 'POST') {
      if (!requireOwner(req, res)) return;
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const price = Number(b.price);
      if (!name || !(price > 0)) return sendJson(res, 400, { error: 'Dish name and a valid price are required.' });
      const dish = {
        id: db.nextDishId++, name, price: Math.round(price),
        category: String(b.category || 'Starters').trim() || 'Starters',
        description: String(b.description || '').trim(),
        emoji: String(b.emoji || '🍽️').trim() || '🍽️',
        veg: !!b.veg, available: true
      };
      db.dishes.push(dish);
      saveDb();
      return sendJson(res, 200, { dish });
    }
    const dishMatch = p.match(/^\/api\/dishes\/(\d+)$/);
    if (dishMatch && method === 'PATCH') {
      if (!requireOwner(req, res)) return;
      const b = await readBody(req);
      const dish = db.dishes.find(d => d.id === Number(dishMatch[1]));
      if (!dish) return sendJson(res, 404, { error: 'dish not found' });
      if (b.name != null && String(b.name).trim()) dish.name = String(b.name).trim();
      if (b.price != null && Number(b.price) > 0) dish.price = Math.round(Number(b.price));
      if (b.category != null) dish.category = String(b.category).trim() || dish.category;
      if (b.description != null) dish.description = String(b.description);
      if (b.emoji != null) dish.emoji = String(b.emoji).trim() || dish.emoji;
      if (b.veg != null) dish.veg = !!b.veg;
      if (b.available != null) dish.available = !!b.available;
      saveDb();
      return sendJson(res, 200, { dish });
    }
    if (dishMatch && method === 'DELETE') {
      if (!requireOwner(req, res)) return;
      const idx = db.dishes.findIndex(d => d.id === Number(dishMatch[1]));
      if (idx < 0) return sendJson(res, 404, { error: 'dish not found' });
      const removed = db.dishes.splice(idx, 1)[0];
      saveDb();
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
