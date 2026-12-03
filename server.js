// Tandoor Tales — standalone public ordering server (zero dependencies, Node built-ins only)
// Serves the single-file frontend + JSON API. Data persists in data.json.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const DATA_FILE = path.join(DIR, 'data.json');
const INDEX_FILE = path.join(DIR, 'index.html');
const PUBLIC_URL_FILE = path.join(DIR, 'public-url.txt');
const PORT = Number(process.env.PORT || 3000);

let db;
function loadDb() {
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

    // ---- API ----
    if (p === '/api/config' && method === 'GET') {
      return sendJson(res, 200, { baseUrl: publicBase(req) });
    }
    if (p === '/api/menu' && method === 'GET') {
      return sendJson(res, 200, { dishes: db.dishes });
    }
    if (p === '/api/settings' && method === 'GET') {
      return sendJson(res, 200, db.settings);
    }
    if (p === '/api/settings' && method === 'POST') {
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
      return sendJson(res, 200, { links: db.tableLinks });
    }
    const regen = p.match(/^\/api\/table-links\/(\d+)\/regenerate$/);
    if (regen && method === 'POST') {
      const tableNo = Number(regen[1]);
      const link = db.tableLinks.find(l => l.tableNo === tableNo);
      if (!link) return sendJson(res, 404, { error: 'table not found' });
      link.token = crypto.randomBytes(16).toString('hex');
      link.active = true;
      saveDb();
      return sendJson(res, 200, { tableNo, token: link.token });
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
      return sendJson(res, 200, { orders: db.orders });
    }
    const statusMatch = p.match(/^\/api\/orders\/(\d+)\/status$/);
    if (statusMatch && method === 'POST') {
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
