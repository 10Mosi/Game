'use strict';
// Game Center FIFA: local server with a SQLite database.
// Needs Node.js 22.13 or newer (SQLite is built in). No npm packages.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); }
catch (e) {
  console.error('Node.js is too old. Install Node.js 24 LTS (or at least 22.13) from nodejs.org');
  process.exit(1);
}

const PORT = Number(process.env.PORT) || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(path.join(DATA, 'backups'), { recursive: true });
const DB_FILE = path.join(DATA, 'gamenet.db');
const db = new DatabaseSync(DB_FILE);

db.exec(`
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS consoles(name TEXT PRIMARY KEY, p1 INTEGER NOT NULL, p2 INTEGER NOT NULL, p3 INTEGER NOT NULL, p4 INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS systems(num INTEGER PRIMARY KEY, console TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, price INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bills(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day TEXT NOT NULL, created TEXT NOT NULL,
  system INTEGER NOT NULL, console TEXT NOT NULL, players INTEGER NOT NULL,
  t_start TEXT NOT NULL, t_end TEXT NOT NULL,
  minutes INTEGER NOT NULL, billed INTEGER NOT NULL, rate INTEGER NOT NULL,
  play INTEGER NOT NULL, items TEXT NOT NULL, extra INTEGER NOT NULL,
  total INTEGER NOT NULL, pay TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS bills_day ON bills(day);
`);

// ---------- first-run defaults ----------
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
function setSetting(k, v) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
}
function getSettings() {
  const o = {};
  for (const r of db.prepare('SELECT key,value FROM settings').all()) o[r.key] = r.value;
  return o;
}
if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('round_to')) {
  const salt = crypto.randomBytes(16).toString('hex');
  const defaults = {
    title: 'Game Center FIFA', round_to: 10000, min_minutes: 60, day_start_hour: 6,
    lock: '1', pin_salt: salt, pin_hash: hashPin('1234', salt), pin_changed: '0'
  };
  for (const [k, v] of Object.entries(defaults)) setSetting(k, v);
  const c = db.prepare('INSERT INTO consoles(name,p1,p2,p3,p4) VALUES(?,?,?,?,?)');
  c.run('PS4', 80000, 110000, 140000, 170000);
  c.run('PS5', 150000, 180000, 210000, 240000);
  const s = db.prepare('INSERT INTO systems(num,console) VALUES(?,?)');
  for (let n = 1; n <= 8; n++) s.run(n, n === 4 || n === 5 ? 'PS5' : 'PS4');
  const i = db.prepare('INSERT INTO items(name,price) VALUES(?,?)');
  i.run('نوشابه', 50000);
  i.run('آبمیوه', 60000);
  i.run('آب‌معدنی', 25000);
  i.run('کیک', 60000);
  i.run('های‌بای', 40000);
  i.run('شیرکاکائو', 70000);
}

// ---------- helpers ----------
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const stamp = d => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
function businessDay(d, startHour) {
  const x = new Date(d);
  if (x.getHours() < startHour) x.setDate(x.getDate() - 1);
  return ymd(x);
}
const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const isDay = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const parseTime = t => {
  const m = /^(\d{2}):(\d{2})$/.exec(String(t));
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  return h < 24 && mi < 60 ? h * 60 + mi : null;
};
const roundUp = (x, step) => step > 0 ? Math.ceil(x / step - 1e-9) * step : Math.ceil(x - 1e-9);

function getConfig(admin) {
  const s = getSettings();
  const cfg = {
    title: s.title,
    today: businessDay(new Date(), +s.day_start_hour),
    lock: s.lock === '1',
    round_to: +s.round_to,
    min_minutes: +s.min_minutes,
    day_start_hour: +s.day_start_hour,
    consoles: db.prepare('SELECT * FROM consoles ORDER BY rowid').all().map(c => ({ name: c.name, p: [c.p1, c.p2, c.p3, c.p4] })),
    systems: db.prepare('SELECT num,console FROM systems ORDER BY num').all().map(x => ({ num: x.num, console: x.console })),
    items: db.prepare('SELECT id,name,price FROM items ORDER BY id').all().map(x => ({ id: x.id, name: x.name, price: x.price }))
  };
  if (admin) cfg.pin_default = s.lock === '1' && s.pin_changed !== '1';
  return cfg;
}

// ---------- auth ----------
const sessions = new Map(); // token -> expiry
const fails = new Map();    // ip -> {n, until}
const SESSION_MS = 12 * 3600 * 1000;
function isAdmin(req) {
  if (getSettings().lock !== '1') return true;
  const t = req.headers['x-token'];
  const e = t && sessions.get(t);
  if (!e) return false;
  if (e < Date.now()) { sessions.delete(t); return false; }
  return true;
}
function checkPin(pin) {
  const s = getSettings();
  const a = Buffer.from(hashPin(pin, s.pin_salt), 'hex');
  const b = Buffer.from(s.pin_hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- billing math (same formula as the page) ----------
function calcBill(cfg, { start, end, rate, extra }) {
  const a = parseTime(start), b = parseTime(end);
  let minutes = b - a;
  if (minutes < 0) minutes += 1440;
  const billed = Math.max(minutes, cfg.min_minutes);
  const play = roundUp(billed * rate / 60, cfg.round_to);
  const total = roundUp(play + extra, cfg.round_to);
  return { minutes, billed, play, total };
}

// ---------- backups ----------
function backupTo(file) {
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
}
function dailyBackup() {
  try {
    const f = path.join(DATA, 'backups', `backup-${ymd(new Date())}.db`);
    if (!fs.existsSync(f)) backupTo(f);
    const all = fs.readdirSync(path.join(DATA, 'backups')).filter(n => /^backup-.*\.db$/.test(n)).sort();
    for (const n of all.slice(0, Math.max(0, all.length - 30))) fs.unlinkSync(path.join(DATA, 'backups', n));
  } catch (e) { console.error('backup failed:', e.message); }
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function send(res, code, body, headers = {}) {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(code, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers
  });
  res.end(isObj ? JSON.stringify(body) : body);
}
const fail = (res, code, msg) => send(res, code, { error: msg });

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 1e6) { reject(new Error('big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('json')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let p = decodeURIComponent(pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUB, p));
  if (!file.startsWith(PUB + path.sep) && file !== PUB) return fail(res, 403, 'forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return fail(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(buf);
  });
}

function csvCell(v) {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

async function api(req, res, url) {
  const m = req.method, p = url.pathname;
  const q = url.searchParams;

  if (m === 'GET' && p === '/api/config') return send(res, 200, getConfig(isAdmin(req)));

  if (m === 'POST' && p === '/api/login') {
    const ip = req.socket.remoteAddress;
    const f = fails.get(ip);
    if (f && f.until > Date.now()) return fail(res, 429, 'تعداد تلاش زیاد است. چند دقیقه بعد دوباره امتحان کنید.');
    const body = await readBody(req);
    if (getSettings().lock !== '1' || checkPin(body.pin ?? '')) {
      fails.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      sessions.set(token, Date.now() + SESSION_MS);
      return send(res, 200, { token });
    }
    const n = (f ? f.n : 0) + 1;
    fails.set(ip, { n, until: n >= 5 ? Date.now() + 5 * 60000 : 0 });
    return fail(res, 401, 'رمز اشتباه است.');
  }

  if (m === 'POST' && p === '/api/bills') {
    const b = await readBody(req);
    const cfg = getConfig(false);
    const sys = cfg.systems.find(s => s.num === b.system);
    if (!sys) return fail(res, 400, 'شماره سیستم نامعتبر است.');
    if (!isInt(b.players, 1, 4)) return fail(res, 400, 'تعداد نفرات نامعتبر است.');
    const a = parseTime(b.start), z = parseTime(b.end);
    if (a === null || z === null) return fail(res, 400, 'ساعت نامعتبر است.');
    if (a === z) return fail(res, 400, 'ساعت شروع و پایان یکسان است.');
    if (!['cash', 'card'].includes(b.pay)) return fail(res, 400, 'روش پرداخت نامعتبر است.');
    const con = cfg.consoles.find(c => c.name === sys.console);
    const rate = con ? con.p[b.players - 1] : 0;
    if (!rate) return fail(res, 400, 'برای این حالت نرخی ثبت نشده است.');
    const items = [];
    let extra = 0;
    const qty = b.qty && typeof b.qty === 'object' ? b.qty : {};
    for (const it of cfg.items) {
      const n = qty[it.id] === undefined ? 0 : qty[it.id];
      if (!isInt(n, 0, 99)) return fail(res, 400, 'تعداد خوراکی نامعتبر است.');
      if (n > 0) { items.push({ name: it.name, qty: n, price: it.price }); extra += n * it.price; }
    }
    const r = calcBill(cfg, { start: b.start, end: b.end, rate, extra });
    const now = new Date();
    const day = businessDay(now, cfg.day_start_hour);
    const info = db.prepare(`INSERT INTO bills(day,created,system,console,players,t_start,t_end,minutes,billed,rate,play,items,extra,total,pay)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(day, stamp(now), sys.num, sys.console, b.players, b.start, b.end, r.minutes, r.billed, rate, r.play, JSON.stringify(items), extra, r.total, b.pay);
    return send(res, 201, { id: Number(info.lastInsertRowid), day, total: r.total });
  }

  // ---- everything below needs the admin PIN ----
  if (!isAdmin(req)) return fail(res, 401, 'برای این بخش رمز مدیر لازم است.');

  if (m === 'GET' && p === '/api/bills') {
    const day = q.get('day');
    if (!isDay(day)) return fail(res, 400, 'تاریخ نامعتبر است.');
    const rows = db.prepare('SELECT * FROM bills WHERE day=? ORDER BY id DESC').all(day)
      .map(r => ({ ...r, items: JSON.parse(r.items) }));
    return send(res, 200, rows);
  }

  const del = /^\/api\/bills\/(\d+)$/.exec(p);
  if (m === 'DELETE' && del) {
    db.prepare('DELETE FROM bills WHERE id=?').run(Number(del[1]));
    return send(res, 200, { ok: true });
  }

  if (m === 'GET' && p === '/api/summary') {
    const from = q.get('from'), to = q.get('to');
    if (!isDay(from) || !isDay(to)) return fail(res, 400, 'بازه نامعتبر است.');
    const rows = db.prepare(`SELECT day, COUNT(*) AS count, SUM(total) AS total,
      SUM(CASE WHEN pay='cash' THEN total ELSE 0 END) AS cash,
      SUM(CASE WHEN pay='card' THEN total ELSE 0 END) AS card
      FROM bills WHERE day>=? AND day<=? GROUP BY day ORDER BY day`).all(from, to);
    return send(res, 200, rows.map(r => ({ ...r })));
  }

  if (m === 'GET' && p === '/api/report') {
    const from = q.get('from'), to = q.get('to');
    if (!isDay(from) || !isDay(to)) return fail(res, 400, 'بازه نامعتبر است.');
    const rows = db.prepare('SELECT * FROM bills WHERE day>=? AND day<=? ORDER BY id').all(from, to);
    const out = { count: rows.length, total: 0, cash: 0, card: 0, perSystem: {}, perConsole: {}, items: {}, perDay: {} };
    const add = (o, k, r) => {
      const x = o[k] || (o[k] = { count: 0, minutes: 0, total: 0 });
      x.count++; x.minutes += r.minutes; x.total += r.total;
    };
    for (const r of rows) {
      out.total += r.total;
      out[r.pay === 'card' ? 'card' : 'cash'] += r.total;
      add(out.perSystem, r.system, r);
      add(out.perConsole, r.console, r);
      add(out.perDay, r.day, r);
      for (const it of JSON.parse(r.items)) {
        const x = out.items[it.name] || (out.items[it.name] = { qty: 0, amount: 0 });
        x.qty += it.qty; x.amount += it.qty * it.price;
      }
    }
    return send(res, 200, out);
  }

  if (m === 'GET' && p === '/api/export') {
    const from = q.get('from') || '1900-01-01', to = q.get('to') || '2999-12-31';
    if (!isDay(from) || !isDay(to)) return fail(res, 400, 'بازه نامعتبر است.');
    const rows = db.prepare('SELECT * FROM bills WHERE day>=? AND day<=? ORDER BY id').all(from, to);
    const head = ['روز', 'زمان ثبت', 'سیستم', 'کنسول', 'نفرات', 'شروع', 'پایان', 'دقیقه', 'دقیقه محاسبه‌شده', 'نرخ ساعتی', 'هزینه بازی', 'خوراکی', 'مبلغ کل', 'پرداخت'];
    const lines = [head.map(csvCell).join(',')];
    for (const r of rows) {
      const items = JSON.parse(r.items).map(i => `${i.name} x${i.qty}`).join(' + ');
      lines.push([r.day, r.created, r.system, r.console, r.players, r.t_start, r.t_end, r.minutes, r.billed, r.rate, r.play, items, r.total, r.pay === 'card' ? 'کارتخوان' : 'نقدی'].map(csvCell).join(','));
    }
    return send(res, 200, '﻿' + lines.join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8' });
  }

  if (m === 'GET' && p === '/api/backup') {
    const tmp = path.join(DATA, `download-${Date.now()}.db`);
    backupTo(tmp);
    const buf = fs.readFileSync(tmp);
    fs.unlinkSync(tmp);
    return send(res, 200, buf, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="gamenet-${ymd(new Date())}.db"` });
  }

  if (m === 'PUT' && p === '/api/config') {
    const b = await readBody(req);
    const cs = b.consoles, ss = b.systems, its = b.items;
    if (!Array.isArray(cs) || !cs.length || cs.length > 20) return fail(res, 400, 'حداقل یک کنسول لازم است.');
    const names = new Set();
    for (const c of cs) {
      if (typeof c.name !== 'string' || !c.name.trim() || c.name.length > 20) return fail(res, 400, 'نام کنسول نامعتبر است.');
      if (names.has(c.name.trim())) return fail(res, 400, 'نام کنسول‌ها نباید تکراری باشد.');
      names.add(c.name.trim());
      if (!Array.isArray(c.p) || c.p.length !== 4 || !c.p.every(v => isInt(v, 0, 1e8))) return fail(res, 400, `نرخ کنسول ${c.name} نامعتبر است.`);
    }
    if (!Array.isArray(ss) || !ss.length || ss.length > 40) return fail(res, 400, 'حداقل یک سیستم لازم است.');
    const nums = new Set();
    for (const s of ss) {
      if (!isInt(s.num, 1, 99) || nums.has(s.num)) return fail(res, 400, 'شماره سیستم‌ها باید بین 1 تا 99 و بدون تکرار باشد.');
      nums.add(s.num);
      if (!names.has(s.console)) return fail(res, 400, `کنسول سیستم ${s.num} وجود ندارد.`);
    }
    if (!Array.isArray(its) || its.length > 30) return fail(res, 400, 'لیست خوراکی نامعتبر است.');
    for (const i of its) {
      if (typeof i.name !== 'string' || !i.name.trim() || i.name.length > 30) return fail(res, 400, 'نام خوراکی نامعتبر است.');
      if (!isInt(i.price, 0, 1e8)) return fail(res, 400, `قیمت ${i.name} نامعتبر است.`);
    }
    const st = b.settings || {};
    if (!isInt(st.round_to, 0, 1e7) || !isInt(st.min_minutes, 0, 600) || !isInt(st.day_start_hour, 0, 12)) return fail(res, 400, 'تنظیمات عمومی نامعتبر است.');
    if (typeof st.title !== 'string' || !st.title.trim() || st.title.length > 40) return fail(res, 400, 'عنوان نامعتبر است.');
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM consoles; DELETE FROM systems; DELETE FROM items;');
      const ic = db.prepare('INSERT INTO consoles(name,p1,p2,p3,p4) VALUES(?,?,?,?,?)');
      for (const c of cs) ic.run(c.name.trim(), ...c.p);
      const is = db.prepare('INSERT INTO systems(num,console) VALUES(?,?)');
      for (const s of ss) is.run(s.num, s.console);
      const ii = db.prepare('INSERT INTO items(name,price) VALUES(?,?)');
      for (const i of its) ii.run(i.name.trim(), i.price);
      setSetting('round_to', st.round_to);
      setSetting('min_minutes', st.min_minutes);
      setSetting('day_start_hour', st.day_start_hour);
      setSetting('title', st.title.trim());
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, getConfig(true));
  }

  if (m === 'POST' && p === '/api/pin') {
    const b = await readBody(req);
    if (b.lock === false) {
      setSetting('lock', '0');
      return send(res, 200, { ok: true });
    }
    if (typeof b.pin !== 'string' || !/^\d{4,12}$/.test(b.pin)) return fail(res, 400, 'رمز باید 4 تا 12 رقم عدد باشد.');
    const salt = crypto.randomBytes(16).toString('hex');
    setSetting('pin_salt', salt);
    setSetting('pin_hash', hashPin(b.pin, salt));
    setSetting('pin_changed', '1');
    setSetting('lock', '1');
    return send(res, 200, { ok: true });
  }

  return fail(res, 404, 'not found');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed');
    serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e.message === 'json' || e.message === 'big') return fail(res, 400, 'درخواست نامعتبر است.');
    console.error(e);
    fail(res, 500, 'خطای داخلی سرور.');
  }
});

dailyBackup();
setInterval(dailyBackup, 3600 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  Game Center FIFA is running\n');
  console.log(`  This computer:   http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const n of list || [])
      if (n.family === 'IPv4' && !n.internal) console.log(`  Phones (same Wi-Fi): http://${n.address}:${PORT}`);
  console.log(`\n  Data: ${DB_FILE}\n  Close this window to stop the server.\n`);
});

process.on('SIGINT', () => { try { db.close(); } catch {} process.exit(0); });
