'use strict';
/**
 * CCTV Service CRM - backend
 * Zero npm dependencies. Needs Node.js 22.5+ (uses the built-in node:sqlite).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const BUSINESS_NAME = process.env.BUSINESS_NAME || 'CCTV Service CRM';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_DAYS = 30;

fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'crm.db');
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','office','technician')),
  active INTEGER NOT NULL DEFAULT 1,
  must_change INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS customers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  phone_norm TEXT,
  alt_phone TEXT,
  address TEXT,
  notes TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tickets(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  type TEXT NOT NULL DEFAULT 'complaint',
  title TEXT NOT NULL,
  description TEXT,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'open',
  assigned_to INTEGER REFERENCES users(id),
  assigned_at TEXT,
  scheduled_date TEXT,
  scheduled_time TEXT,
  amount_due REAL,
  first_reached_at TEXT,
  completed_at TEXT,
  revisit_date TEXT,
  material_needed TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS visits(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  reached_at TEXT NOT NULL,
  ended_at TEXT,
  duration_sec INTEGER,
  outcome TEXT,
  note TEXT,
  lat REAL,
  lng REAL
);
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  amount REAL NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  reference TEXT,
  note TEXT,
  collected_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  deposited_at TEXT,
  deposited_by INTEGER REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS reminders(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  note TEXT,
  remind_at TEXT NOT NULL,
  ticket_id INTEGER REFERENCES tickets(id),
  customer_id INTEGER REFERENCES customers(id),
  assigned_to INTEGER REFERENCES users(id),
  done INTEGER NOT NULL DEFAULT 0,
  done_at TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_assigned ON tickets(assigned_to, status);
CREATE INDEX IF NOT EXISTS idx_tickets_customer ON tickets(customer_id);
CREATE INDEX IF NOT EXISTS idx_visits_ticket ON visits(ticket_id);
CREATE INDEX IF NOT EXISTS idx_payments_collector ON payments(collected_by, status);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(done, remind_at);
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers(phone_norm);
`);

/* ------------------------------------------------------------------ helpers */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (m) => new HttpError(400, m);
const nowISO = () => new Date().toISOString();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const isManager = (u) => u.role === 'admin' || u.role === 'office';
const normPhone = (s) => String(s || '').replace(/\D/g, '').slice(-10);
const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const str = (v, max = 500) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim().slice(0, max);
  return s === '' ? null : s;
};
const reqStr = (v, label, max = 500) => {
  const s = str(v, max);
  if (!s) throw bad(`${label} is required`);
  return s;
};
const validDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const validTime = (v) => (typeof v === 'string' && /^\d{2}:\d{2}$/.test(v) ? v : null);
const validISO = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [alg, salt, h] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !h) return false;
  const a = crypto.scryptSync(pw, salt, 64);
  const b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const publicUser = (u) => ({
  id: u.id, name: u.name, phone: u.phone, username: u.username,
  role: u.role, active: !!u.active, must_change: !!u.must_change,
});

/* login throttling (in memory) */
const attempts = new Map();
function checkRate(key) {
  const a = attempts.get(key);
  if (a && Date.now() - a.first < 10 * 60e3 && a.count >= 8) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');
}
function failRate(key) {
  const a = attempts.get(key);
  if (!a || Date.now() - a.first > 10 * 60e3) attempts.set(key, { count: 1, first: Date.now() });
  else a.count += 1;
}

/* ------------------------------------------------------------------ queries */
const TICKET_SELECT = `
SELECT t.*,
  c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
  u.name AS assignee_name,
  (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.ticket_id=t.id) AS paid,
  (SELECT COALESCE(SUM(v.duration_sec),0) FROM visits v WHERE v.ticket_id=t.id AND v.ended_at IS NOT NULL) AS seconds_on_site,
  (SELECT COUNT(*) FROM visits v WHERE v.ticket_id=t.id) AS visit_count,
  (SELECT v.reached_at FROM visits v WHERE v.ticket_id=t.id AND v.ended_at IS NULL ORDER BY v.id DESC LIMIT 1) AS open_visit_at
FROM tickets t
JOIN customers c ON c.id=t.customer_id
LEFT JOIN users u ON u.id=t.assigned_to`;

function getTicket(id, user) {
  const t = db.prepare(`${TICKET_SELECT} WHERE t.id=?`).get(Number(id));
  if (!t) throw new HttpError(404, 'Task not found');
  if (!isManager(user) && t.assigned_to !== user.id) throw new HttpError(403, 'This task is not assigned to you');
  return t;
}
function addEvent(ticketId, userId, action, note) {
  db.prepare('INSERT INTO events(ticket_id,user_id,action,note,created_at) VALUES(?,?,?,?,?)')
    .run(ticketId, userId, action, note || null, nowISO());
}
function touch(ticketId) {
  db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(nowISO(), ticketId);
}

const PAY_MODES = { cash: 'to_deposit', cheque: 'to_deposit', upi: 'paid_online', online: 'paid_online' };
function addPayment(ticketId, user, p) {
  const amount = Number(p && p.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw bad('Enter a valid payment amount');
  if (amount > 10000000) throw bad('Payment amount is too large');
  const mode = String(p.mode || '').toLowerCase();
  if (!PAY_MODES[mode]) throw bad('Choose how the payment was received (cash, UPI, online or cheque)');
  let status = PAY_MODES[mode];
  const ts = nowISO();
  let depositedAt = null, depositedBy = null;
  // money taken by office staff is already at the office
  if (isManager(user) && status === 'to_deposit') { status = 'deposited'; depositedAt = ts; depositedBy = user.id; }
  const r = db.prepare(`INSERT INTO payments(ticket_id,amount,mode,status,reference,note,collected_by,created_at,deposited_at,deposited_by)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(ticketId, amount, mode, status, str(p.reference, 100), str(p.note, 300), user.id, ts, depositedAt, depositedBy);
  const label = { cash: 'cash', cheque: 'cheque', upi: 'UPI', online: 'online' }[mode];
  addEvent(ticketId, user.id, 'payment', `Rs ${amount} received by ${label}${status === 'to_deposit' ? ' (to deposit at office)' : ''}`);
  touch(ticketId);
  return Number(r.lastInsertRowid);
}

function findOrCreateCustomer(c) {
  const phone = str(c.phone, 30);
  const pn = normPhone(phone);
  if (pn.length >= 6) {
    const ex = db.prepare('SELECT * FROM customers WHERE phone_norm=?').get(pn);
    if (ex) return ex.id;
  }
  const name = reqStr(c.name, 'Customer name', 120);
  const r = db.prepare('INSERT INTO customers(name,phone,phone_norm,alt_phone,address,notes,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(name, phone, pn || null, str(c.alt_phone, 30), str(c.address, 400), str(c.notes, 600), nowISO());
  return Number(r.lastInsertRowid);
}

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s; // avoid spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const toCSV = (rows, cols) =>
  [cols.map((c) => c[0]).join(','), ...rows.map((r) => cols.map((c) => csvEscape(r[c[1]])).join(','))].join('\n');

/* ------------------------------------------------------------------ router */
const routes = [];
function route(method, pattern, handler, auth = 'user') {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, auth });
}

/* ---- auth ---- */
route('GET', '/api/config', () => ({ business: BUSINESS_NAME }), 'public');
route('GET', '/api/health', () => ({ ok: true }), 'public');

route('POST', '/api/login', (ctx) => {
  const username = str(ctx.body.username, 60) || '';
  const password = String(ctx.body.password || '');
  const key = `${ctx.ip}|${username.toLowerCase()}`;
  checkRate(key);
  const u = db.prepare('SELECT * FROM users WHERE username=? AND active=1').get(username);
  if (!u || !verifyPassword(password, u.password_hash)) {
    failRate(key);
    throw new HttpError(401, 'Wrong username or password');
  }
  attempts.delete(key);
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token,user_id,created_at) VALUES(?,?,?)').run(sha(token), u.id, nowISO());
  return { token, user: publicUser(u) };
}, 'public');

route('POST', '/api/logout', (ctx) => {
  db.prepare('DELETE FROM sessions WHERE token=?').run(ctx.tokenHash);
  return { ok: true };
});
route('GET', '/api/me', (ctx) => ({ user: publicUser(ctx.user) }));
route('PUT', '/api/me', (ctx) => {
  db.prepare('UPDATE users SET name=?, phone=? WHERE id=?')
    .run(reqStr(ctx.body.name, 'Name', 80), str(ctx.body.phone, 30), ctx.user.id);
  return { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(ctx.user.id)) };
});
route('POST', '/api/me/password', (ctx) => {
  const cur = String(ctx.body.current || '');
  const next = String(ctx.body.password || '');
  if (!verifyPassword(cur, ctx.user.password_hash)) throw bad('Current password is wrong');
  if (next.length < 6) throw bad('New password must be at least 6 characters');
  db.prepare('UPDATE users SET password_hash=?, must_change=0 WHERE id=?').run(hashPassword(next), ctx.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id=? AND token<>?').run(ctx.user.id, ctx.tokenHash);
  return { ok: true };
});

/* ---- users (team) ---- */
route('GET', '/api/users', (ctx) => {
  const where = [];
  const params = [];
  if (ctx.query.role) { where.push('role=?'); params.push(ctx.query.role); }
  if (ctx.query.active === '1') where.push('active=1');
  const rows = db.prepare(`SELECT * FROM users ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY active DESC, name`).all(...params);
  return { users: rows.map(publicUser) };
}, 'manager');

route('POST', '/api/users', (ctx) => {
  const b = ctx.body;
  const username = reqStr(b.username, 'Username', 30);
  if (!/^[a-z0-9._-]{3,30}$/i.test(username)) throw bad('Username: 3-30 letters, numbers, dot, dash or underscore');
  const password = String(b.password || '');
  if (password.length < 6) throw bad('Password must be at least 6 characters');
  const role = ['admin', 'office', 'technician'].includes(b.role) ? b.role : 'technician';
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) throw bad('That username is already taken');
  const r = db.prepare('INSERT INTO users(name,phone,username,password_hash,role,active,must_change,created_at) VALUES(?,?,?,?,?,1,1,?)')
    .run(reqStr(b.name, 'Name', 80), str(b.phone, 30), username, hashPassword(password), role, nowISO());
  return { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(Number(r.lastInsertRowid))) };
}, 'admin');

route('PUT', '/api/users/:id', (ctx) => {
  const id = Number(ctx.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(id);
  if (!u) throw new HttpError(404, 'User not found');
  const b = ctx.body;
  const role = ['admin', 'office', 'technician'].includes(b.role) ? b.role : u.role;
  const active = b.active === undefined ? u.active : (b.active ? 1 : 0);
  if (id === ctx.user.id && (role !== u.role || !active)) throw bad('You cannot change your own role or deactivate yourself');
  tx(() => {
    db.prepare('UPDATE users SET name=?, phone=?, role=?, active=? WHERE id=?')
      .run(b.name ? reqStr(b.name, 'Name', 80) : u.name, b.phone === undefined ? u.phone : str(b.phone, 30), role, active, id);
    if (b.password) {
      if (String(b.password).length < 6) throw bad('Password must be at least 6 characters');
      db.prepare('UPDATE users SET password_hash=?, must_change=1 WHERE id=?').run(hashPassword(String(b.password)), id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    }
    if (!active) db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
    if (!db.prepare("SELECT 1 FROM users WHERE role='admin' AND active=1").get()) throw bad('At least one active admin is required');
  });
  return { user: publicUser(db.prepare('SELECT * FROM users WHERE id=?').get(id)) };
}, 'admin');

/* ---- customers ---- */
route('GET', '/api/customers', (ctx) => {
  const q = str(ctx.query.q, 80);
  const params = [];
  let where = '';
  if (q) {
    const digits = q.replace(/\D/g, '');
    const like = `%${q.replace(/[%_]/g, '')}%`;
    if (digits.length >= 3) { where = 'WHERE c.phone_norm LIKE ? OR c.name LIKE ? OR c.address LIKE ?'; params.push(`%${digits}%`, like, like); }
    else { where = 'WHERE c.name LIKE ? OR c.address LIKE ? OR c.phone LIKE ?'; params.push(like, like, like); }
  }
  const rows = db.prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM tickets t WHERE t.customer_id=c.id) AS tickets_count,
      (SELECT COUNT(*) FROM tickets t WHERE t.customer_id=c.id AND t.status NOT IN ('done','cancelled')) AS open_count
    FROM customers c ${where} ORDER BY c.name LIMIT 100`).all(...params);
  return { customers: rows };
}, 'manager');

route('POST', '/api/customers', (ctx) => {
  const b = ctx.body;
  const pn = normPhone(b.phone);
  if (pn.length >= 6 && db.prepare('SELECT 1 FROM customers WHERE phone_norm=?').get(pn)) throw bad('A customer with this phone number already exists');
  const r = db.prepare('INSERT INTO customers(name,phone,phone_norm,alt_phone,address,notes,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(reqStr(b.name, 'Customer name', 120), str(b.phone, 30), pn || null, str(b.alt_phone, 30), str(b.address, 400), str(b.notes, 600), nowISO());
  return { customer: db.prepare('SELECT * FROM customers WHERE id=?').get(Number(r.lastInsertRowid)) };
}, 'manager');

route('GET', '/api/customers/:id', (ctx) => {
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(Number(ctx.params.id));
  if (!c) throw new HttpError(404, 'Customer not found');
  const tickets = db.prepare(`${TICKET_SELECT} WHERE t.customer_id=? ORDER BY t.id DESC`).all(c.id);
  return { customer: c, tickets };
}, 'manager');

route('PUT', '/api/customers/:id', (ctx) => {
  const id = Number(ctx.params.id);
  const c = db.prepare('SELECT * FROM customers WHERE id=?').get(id);
  if (!c) throw new HttpError(404, 'Customer not found');
  const b = ctx.body;
  const phone = b.phone === undefined ? c.phone : str(b.phone, 30);
  const pn = normPhone(phone);
  if (pn.length >= 6 && db.prepare('SELECT 1 FROM customers WHERE phone_norm=? AND id<>?').get(pn, id)) throw bad('Another customer already has this phone number');
  db.prepare('UPDATE customers SET name=?, phone=?, phone_norm=?, alt_phone=?, address=?, notes=? WHERE id=?')
    .run(b.name ? reqStr(b.name, 'Customer name', 120) : c.name, phone, pn || null,
      b.alt_phone === undefined ? c.alt_phone : str(b.alt_phone, 30),
      b.address === undefined ? c.address : str(b.address, 400),
      b.notes === undefined ? c.notes : str(b.notes, 600), id);
  return { customer: db.prepare('SELECT * FROM customers WHERE id=?').get(id) };
}, 'manager');

/* ---- tickets ---- */
const TYPES = ['complaint', 'requirement', 'installation', 'service', 'other'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STATUSES = ['open', 'assigned', 'on_site', 'pending', 'material', 'revisit', 'done', 'cancelled'];

route('GET', '/api/tickets', (ctx) => {
  const u = ctx.user;
  const q = ctx.query;
  const where = [];
  const params = [];
  if (!isManager(u)) { where.push('t.assigned_to=?'); params.push(u.id); }
  else if (q.assigned === 'none') where.push('t.assigned_to IS NULL');
  else if (q.assigned) { where.push('t.assigned_to=?'); params.push(Number(q.assigned)); }
  if (q.status === 'active') where.push("t.status NOT IN ('done','cancelled')");
  else if (q.status === 'closed') where.push("t.status IN ('done','cancelled')");
  else if (STATUSES.includes(q.status)) { where.push('t.status=?'); params.push(q.status); }
  if (TYPES.includes(q.type)) { where.push('t.type=?'); params.push(q.type); }
  if (q.customer) { where.push('t.customer_id=?'); params.push(Number(q.customer)); }
  const from = validDate(q.from), to = validDate(q.to);
  if (from) { where.push('t.scheduled_date>=?'); params.push(from); }
  if (to) { where.push('t.scheduled_date<=?'); params.push(to); }
  const s = str(q.q, 80);
  if (s) {
    const like = `%${s.replace(/[%_]/g, '')}%`;
    where.push('(t.code LIKE ? OR t.title LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR c.address LIKE ?)');
    params.push(like, like, like, like, like);
  }
  const limit = Math.min(Number(q.limit) || 200, 500);
  const rows = db.prepare(`${TICKET_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY CASE WHEN t.status IN ('done','cancelled') THEN 1 ELSE 0 END,
      CASE WHEN t.status IN ('done','cancelled') THEN NULL ELSE COALESCE(t.scheduled_date,'9999-99-99') END ASC,
      CASE WHEN t.status IN ('done','cancelled') THEN t.updated_at END DESC,
      CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
      t.id DESC LIMIT ${limit}`).all(...params);
  return { tickets: rows };
});

route('POST', '/api/tickets', (ctx) => {
  const b = ctx.body;
  const title = reqStr(b.title, 'Title / short summary', 200);
  const type = TYPES.includes(b.type) ? b.type : 'complaint';
  const priority = PRIORITIES.includes(b.priority) ? b.priority : 'normal';
  let assignee = null;
  if (b.assigned_to) {
    assignee = db.prepare("SELECT * FROM users WHERE id=? AND active=1 AND role='technician'").get(Number(b.assigned_to));
    if (!assignee) throw bad('Choose a valid, active technician');
  }
  const id = tx(() => {
    let customerId = Number(b.customer_id) || null;
    if (customerId) {
      if (!db.prepare('SELECT 1 FROM customers WHERE id=?').get(customerId)) throw bad('Customer not found');
    } else {
      if (!b.customer) throw bad('Customer details are required');
      customerId = findOrCreateCustomer(b.customer);
    }
    const ts = nowISO();
    const r = db.prepare(`INSERT INTO tickets(customer_id,type,title,description,priority,status,assigned_to,assigned_at,scheduled_date,scheduled_time,amount_due,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(customerId, type, title, str(b.description, 3000), priority,
      assignee ? 'assigned' : 'open', assignee ? assignee.id : null, assignee ? ts : null,
      validDate(b.scheduled_date), validTime(b.scheduled_time), num(b.amount_due), ctx.user.id, ts, ts);
    const tid = Number(r.lastInsertRowid);
    db.prepare('UPDATE tickets SET code=? WHERE id=?').run('T-' + String(tid).padStart(4, '0'), tid);
    addEvent(tid, ctx.user.id, 'created', 'Task created');
    if (assignee) addEvent(tid, ctx.user.id, 'assigned', `Assigned to ${assignee.name}`);
    const rem = b.reminder;
    if (rem && validISO(rem.remind_at)) {
      db.prepare('INSERT INTO reminders(title,note,remind_at,ticket_id,customer_id,assigned_to,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(str(rem.title, 200) || `Call customer: ${title}`, str(rem.note, 500), validISO(rem.remind_at), tid, customerId,
          Number(rem.assigned_to) || ctx.user.id, ctx.user.id, ts);
    }
    return tid;
  });
  return { ticket: db.prepare(`${TICKET_SELECT} WHERE t.id=?`).get(id) };
}, 'manager');

route('GET', '/api/tickets/:id', (ctx) => {
  const t = getTicket(ctx.params.id, ctx.user);
  const visits = db.prepare(`SELECT v.*, u.name AS user_name FROM visits v JOIN users u ON u.id=v.user_id WHERE v.ticket_id=? ORDER BY v.id`).all(t.id);
  const events = db.prepare(`SELECT e.*, u.name AS user_name FROM events e LEFT JOIN users u ON u.id=e.user_id WHERE e.ticket_id=? ORDER BY e.id DESC`).all(t.id);
  const payments = db.prepare(`SELECT p.*, u.name AS collector_name FROM payments p JOIN users u ON u.id=p.collected_by WHERE p.ticket_id=? ORDER BY p.id DESC`).all(t.id);
  const remWhere = isManager(ctx.user) ? '' : 'AND r.assigned_to=?';
  const reminders = db.prepare(`SELECT r.*, u.name AS assignee_name FROM reminders r LEFT JOIN users u ON u.id=r.assigned_to
    WHERE r.ticket_id=? ${remWhere} ORDER BY r.done, r.remind_at`).all(...(isManager(ctx.user) ? [t.id] : [t.id, ctx.user.id]));
  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(t.customer_id);
  return { ticket: t, customer, visits, events, payments, reminders };
});

route('PUT', '/api/tickets/:id', (ctx) => {
  const t = getTicket(ctx.params.id, ctx.user);
  const b = ctx.body;
  tx(() => {
    const ts = nowISO();
    const fields = {
      type: TYPES.includes(b.type) ? b.type : t.type,
      priority: PRIORITIES.includes(b.priority) ? b.priority : t.priority,
      title: b.title !== undefined ? reqStr(b.title, 'Title', 200) : t.title,
      description: b.description !== undefined ? str(b.description, 3000) : t.description,
      scheduled_date: b.scheduled_date !== undefined ? validDate(b.scheduled_date) : t.scheduled_date,
      scheduled_time: b.scheduled_time !== undefined ? validTime(b.scheduled_time) : t.scheduled_time,
      amount_due: b.amount_due !== undefined ? num(b.amount_due) : t.amount_due,
    };
    let status = t.status, assignedTo = t.assigned_to, assignedAt = t.assigned_at;
    if (b.assigned_to !== undefined) {
      const newId = b.assigned_to ? Number(b.assigned_to) : null;
      if (newId !== t.assigned_to) {
        if (t.open_visit_at) throw bad('The technician is currently at the site. Wait until they finish the visit.');
        if (['done', 'cancelled'].includes(t.status)) throw bad('Reopen the task before changing the technician');
        if (newId) {
          const tech = db.prepare("SELECT * FROM users WHERE id=? AND active=1 AND role='technician'").get(newId);
          if (!tech) throw bad('Choose a valid, active technician');
          assignedTo = newId; assignedAt = ts;
          if (status === 'open') status = 'assigned';
          addEvent(t.id, ctx.user.id, 'assigned', `Assigned to ${tech.name}`);
        } else {
          assignedTo = null; assignedAt = null;
          if (status === 'assigned') status = 'open';
          addEvent(t.id, ctx.user.id, 'unassigned', 'Technician removed');
        }
      }
    }
    db.prepare(`UPDATE tickets SET type=?,priority=?,title=?,description=?,scheduled_date=?,scheduled_time=?,amount_due=?,status=?,assigned_to=?,assigned_at=?,updated_at=? WHERE id=?`)
      .run(fields.type, fields.priority, fields.title, fields.description, fields.scheduled_date, fields.scheduled_time, fields.amount_due, status, assignedTo, assignedAt, ts, t.id);
    if (fields.scheduled_date !== t.scheduled_date || fields.scheduled_time !== t.scheduled_time) {
      addEvent(t.id, ctx.user.id, 'rescheduled', `Scheduled for ${fields.scheduled_date || 'no date'}${fields.scheduled_time ? ' ' + fields.scheduled_time : ''}`);
    }
  });
  return { ticket: db.prepare(`${TICKET_SELECT} WHERE t.id=?`).get(t.id) };
}, 'manager');

route('POST', '/api/tickets/:id/action', (ctx) => {
  const t = getTicket(ctx.params.id, ctx.user);
  const b = ctx.body;
  const action = String(b.action || '');
  const note = str(b.note, 1000);
  const u = ctx.user;
  const mgr = isManager(u);
  const closed = ['done', 'cancelled'].includes(t.status);
  const openVisit = db.prepare('SELECT * FROM visits WHERE ticket_id=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(t.id);
  const ts = nowISO();

  tx(() => {
    if (action === 'reach') {
      if (mgr) throw bad('Only the assigned technician can mark "Reached site"');
      if (closed) throw bad('This task is already closed');
      if (openVisit) throw bad('You have already marked this site as reached');
      const lat = num(b.lat), lng = num(b.lng);
      db.prepare('INSERT INTO visits(ticket_id,user_id,reached_at,lat,lng) VALUES(?,?,?,?,?)')
        .run(t.id, u.id, ts, Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null);
      db.prepare("UPDATE tickets SET status='on_site', first_reached_at=COALESCE(first_reached_at,?), updated_at=? WHERE id=?").run(ts, ts, t.id);
      addEvent(t.id, u.id, 'reached', 'Reached client site');
    } else if (['done', 'pending', 'material', 'revisit'].includes(action)) {
      if (closed) throw bad('This task is already closed');
      if (!openVisit && !mgr) throw bad('Mark "Reached site" first, so the time spent at the client is recorded');
      let material = null, revisitDate = null;
      if (action === 'pending' && !note) throw bad('Write why the task is pending');
      if (action === 'material') { material = reqStr(b.material, 'List the material required', 1000); }
      if (action === 'revisit') {
        revisitDate = validDate(b.date);
        if (!revisitDate) throw bad('Choose the revisit date');
      }
      if (openVisit) {
        const dur = Math.max(0, Math.round((Date.parse(ts) - Date.parse(openVisit.reached_at)) / 1000));
        db.prepare('UPDATE visits SET ended_at=?, duration_sec=?, outcome=?, note=? WHERE id=?').run(ts, dur, action, note || material, openVisit.id);
      }
      if (action === 'done') {
        db.prepare("UPDATE tickets SET status='done', completed_at=?, updated_at=? WHERE id=?").run(ts, ts, t.id);
        addEvent(t.id, u.id, 'done', note || 'Work completed');
      } else if (action === 'pending') {
        db.prepare("UPDATE tickets SET status='pending', updated_at=? WHERE id=?").run(ts, t.id);
        addEvent(t.id, u.id, 'pending', note);
      } else if (action === 'material') {
        db.prepare("UPDATE tickets SET status='material', material_needed=?, updated_at=? WHERE id=?").run(material, ts, t.id);
        addEvent(t.id, u.id, 'material', `Material required: ${material}${note ? ' - ' + note : ''}`);
      } else {
        db.prepare("UPDATE tickets SET status='revisit', revisit_date=?, scheduled_date=?, updated_at=? WHERE id=?").run(revisitDate, revisitDate, ts, t.id);
        addEvent(t.id, u.id, 'revisit', `Revisit on ${revisitDate}${note ? ' - ' + note : ''}`);
      }
      if (b.payment && Number(b.payment.amount) > 0) addPayment(t.id, u, b.payment);
    } else if (action === 'cancel') {
      if (!mgr) throw new HttpError(403, 'Only office staff can cancel a task');
      if (closed) throw bad('This task is already closed');
      if (openVisit) {
        const dur = Math.max(0, Math.round((Date.parse(ts) - Date.parse(openVisit.reached_at)) / 1000));
        db.prepare("UPDATE visits SET ended_at=?, duration_sec=?, outcome='cancelled' WHERE id=?").run(ts, dur, openVisit.id);
      }
      db.prepare("UPDATE tickets SET status='cancelled', updated_at=? WHERE id=?").run(ts, t.id);
      addEvent(t.id, u.id, 'cancelled', note || 'Task cancelled');
    } else if (action === 'reopen') {
      if (!mgr) throw new HttpError(403, 'Only office staff can reopen a task');
      if (!closed) throw bad('Task is not closed');
      db.prepare("UPDATE tickets SET status=?, completed_at=NULL, updated_at=? WHERE id=?").run(t.assigned_to ? 'assigned' : 'open', ts, t.id);
      addEvent(t.id, u.id, 'reopened', note || 'Task reopened');
    } else {
      throw bad('Unknown action');
    }
  });
  return { ticket: db.prepare(`${TICKET_SELECT} WHERE t.id=?`).get(t.id) };
});

/* ---- payments ---- */
route('POST', '/api/tickets/:id/payments', (ctx) => {
  const t = getTicket(ctx.params.id, ctx.user);
  if (t.status === 'cancelled') throw bad('Cannot add a payment to a cancelled task');
  const id = tx(() => addPayment(t.id, ctx.user, ctx.body));
  return { payment: db.prepare('SELECT * FROM payments WHERE id=?').get(id) };
});

route('DELETE', '/api/payments/:id', (ctx) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(Number(ctx.params.id));
  if (!p) throw new HttpError(404, 'Payment not found');
  const mgr = isManager(ctx.user);
  if (!mgr && (p.collected_by !== ctx.user.id || p.status === 'deposited')) throw new HttpError(403, 'You cannot remove this payment');
  if (p.status === 'deposited' && ctx.user.role !== 'admin') throw new HttpError(403, 'Only an admin can remove a deposited payment');
  tx(() => {
    db.prepare('DELETE FROM payments WHERE id=?').run(p.id);
    addEvent(p.ticket_id, ctx.user.id, 'payment_removed', `Payment of Rs ${p.amount} (${p.mode}) removed`);
  });
  return { ok: true };
});

route('GET', '/api/payments', (ctx) => {
  const q = ctx.query;
  const where = [];
  const params = [];
  if (!isManager(ctx.user)) { where.push('p.collected_by=?'); params.push(ctx.user.id); }
  else if (q.collector) { where.push('p.collected_by=?'); params.push(Number(q.collector)); }
  if (['to_deposit', 'paid_online', 'deposited'].includes(q.status)) { where.push('p.status=?'); params.push(q.status); }
  const from = validISO(q.from), to = validISO(q.to);
  if (from) { where.push('p.created_at>=?'); params.push(from); }
  if (to) { where.push('p.created_at<=?'); params.push(to); }
  const rows = db.prepare(`SELECT p.*, t.code AS ticket_code, t.title AS ticket_title, c.name AS customer_name, u.name AS collector_name, d.name AS deposited_by_name
    FROM payments p JOIN tickets t ON t.id=p.ticket_id JOIN customers c ON c.id=t.customer_id
    JOIN users u ON u.id=p.collected_by LEFT JOIN users d ON d.id=p.deposited_by
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.id DESC LIMIT 500`).all(...params);
  return { payments: rows };
});

route('GET', '/api/cash-summary', (ctx) => {
  const mgr = isManager(ctx.user);
  const rows = db.prepare(`SELECT u.id, u.name, u.active,
      COALESCE(SUM(CASE WHEN p.status='to_deposit' THEN p.amount END),0) AS to_deposit,
      COALESCE(SUM(CASE WHEN p.status='deposited' THEN p.amount END),0) AS deposited,
      COALESCE(SUM(CASE WHEN p.status='paid_online' THEN p.amount END),0) AS online,
      COUNT(CASE WHEN p.status='to_deposit' THEN 1 END) AS pending_count
    FROM users u LEFT JOIN payments p ON p.collected_by=u.id
    WHERE u.role='technician' ${mgr ? '' : 'AND u.id=?'}
    GROUP BY u.id ORDER BY to_deposit DESC, u.name`).all(...(mgr ? [] : [ctx.user.id]));
  return { summary: mgr ? rows.filter((r) => r.active || r.to_deposit > 0) : rows };
});

route('POST', '/api/payments/deposit', (ctx) => {
  const ids = Array.isArray(ctx.body.ids) ? ctx.body.ids.map(Number).filter(Boolean) : [];
  if (!ids.length) throw bad('Select at least one payment');
  let count = 0, total = 0;
  tx(() => {
    const ts = nowISO();
    for (const id of ids) {
      const p = db.prepare("SELECT * FROM payments WHERE id=? AND status='to_deposit'").get(id);
      if (!p) continue;
      db.prepare("UPDATE payments SET status='deposited', deposited_at=?, deposited_by=? WHERE id=?").run(ts, ctx.user.id, id);
      addEvent(p.ticket_id, ctx.user.id, 'deposited', `Rs ${p.amount} (${p.mode}) deposited at office`);
      count += 1; total += p.amount;
    }
  });
  return { count, total };
}, 'manager');

/* ---- reminders ---- */
const REMINDER_SELECT = `SELECT r.*, t.code AS ticket_code, t.title AS ticket_title,
    COALESCE(c.name, tc.name) AS customer_name, COALESCE(c.phone, tc.phone) AS customer_phone,
    u.name AS assignee_name
  FROM reminders r
  LEFT JOIN tickets t ON t.id=r.ticket_id
  LEFT JOIN customers tc ON tc.id=t.customer_id
  LEFT JOIN customers c ON c.id=r.customer_id
  LEFT JOIN users u ON u.id=r.assigned_to`;

route('GET', '/api/reminders', (ctx) => {
  const q = ctx.query;
  const where = [];
  const params = [];
  if (!isManager(ctx.user)) { where.push('r.assigned_to=?'); params.push(ctx.user.id); }
  else if (q.assigned) { where.push('r.assigned_to=?'); params.push(Number(q.assigned)); }
  if (q.status === 'done') where.push('r.done=1'); else if (q.status !== 'all') where.push('r.done=0');
  if (q.due === '1') { where.push('r.remind_at<=?'); params.push(nowISO()); }
  const rows = db.prepare(`${REMINDER_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY r.done, ${q.status === 'done' ? 'r.done_at DESC' : 'r.remind_at ASC'} LIMIT 300`).all(...params);
  return { reminders: rows, now: nowISO() };
});

route('POST', '/api/reminders', (ctx) => {
  const b = ctx.body;
  const when = validISO(b.remind_at);
  if (!when) throw bad('Choose the reminder date and time');
  let ticketId = Number(b.ticket_id) || null, customerId = Number(b.customer_id) || null;
  if (ticketId) getTicket(ticketId, ctx.user);
  let assignee = isManager(ctx.user) ? (Number(b.assigned_to) || ctx.user.id) : ctx.user.id;
  const r = db.prepare('INSERT INTO reminders(title,note,remind_at,ticket_id,customer_id,assigned_to,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(reqStr(b.title, 'Reminder title', 200), str(b.note, 500), when, ticketId, customerId, assignee, ctx.user.id, nowISO());
  return { reminder: db.prepare(`${REMINDER_SELECT} WHERE r.id=?`).get(Number(r.lastInsertRowid)) };
});

function ownReminder(ctx) {
  const r = db.prepare('SELECT * FROM reminders WHERE id=?').get(Number(ctx.params.id));
  if (!r) throw new HttpError(404, 'Reminder not found');
  if (!isManager(ctx.user) && r.assigned_to !== ctx.user.id) throw new HttpError(403, 'Not your reminder');
  return r;
}
route('POST', '/api/reminders/:id/done', (ctx) => {
  const r = ownReminder(ctx);
  const done = ctx.body.done === false ? 0 : 1;
  db.prepare('UPDATE reminders SET done=?, done_at=? WHERE id=?').run(done, done ? nowISO() : null, r.id);
  return { ok: true };
});
route('PUT', '/api/reminders/:id', (ctx) => {
  const r = ownReminder(ctx);
  const when = ctx.body.remind_at ? validISO(ctx.body.remind_at) : r.remind_at;
  if (!when) throw bad('Invalid date');
  db.prepare('UPDATE reminders SET remind_at=?, title=?, note=? WHERE id=?')
    .run(when, ctx.body.title ? reqStr(ctx.body.title, 'Title', 200) : r.title, ctx.body.note === undefined ? r.note : str(ctx.body.note, 500), r.id);
  return { ok: true };
});
route('DELETE', '/api/reminders/:id', (ctx) => {
  const r = ownReminder(ctx);
  db.prepare('DELETE FROM reminders WHERE id=?').run(r.id);
  return { ok: true };
});

/* ---- dashboard ---- */
route('GET', '/api/dashboard', (ctx) => {
  const u = ctx.user;
  const mgr = isManager(u);
  const q = ctx.query;
  const today = validDate(q.today) || nowISO().slice(0, 10);
  const dayStart = validISO(q.dayStart) || `${today}T00:00:00.000Z`;
  const dayEnd = validISO(q.dayEnd) || `${today}T23:59:59.999Z`;
  const scopeSql = mgr ? '' : 'AND t.assigned_to=?';
  const scopeParams = mgr ? [] : [u.id];

  const active = db.prepare(`${TICKET_SELECT} WHERE t.status NOT IN ('done','cancelled') ${scopeSql}
    ORDER BY COALESCE(t.scheduled_date,'9999-99-99'), t.scheduled_time, t.id`).all(...scopeParams);
  const counts = { open: 0, assigned: 0, on_site: 0, pending: 0, material: 0, revisit: 0 };
  for (const t of active) counts[t.status] = (counts[t.status] || 0) + 1;
  const doneToday = db.prepare(`SELECT COUNT(*) AS n FROM tickets t WHERE t.status='done' AND t.completed_at>=? ${scopeSql}`).get(dayStart, ...scopeParams).n;

  const todayList = active.filter((t) => t.scheduled_date === today);
  const overdue = active.filter((t) => t.scheduled_date && t.scheduled_date < today);
  const unassigned = active.filter((t) => !t.assigned_to);
  const attention = active.filter((t) => ['pending', 'material', 'revisit'].includes(t.status));
  const upcoming = active.filter((t) => t.scheduled_date && t.scheduled_date > today).slice(0, 8);

  const remParams = mgr ? [dayEnd] : [u.id, dayEnd];
  const reminders = db.prepare(`${REMINDER_SELECT} WHERE r.done=0 ${mgr ? '' : 'AND r.assigned_to=?'} AND r.remind_at<=? ORDER BY r.remind_at LIMIT 50`).all(...remParams);

  const cashRows = db.prepare(`SELECT u.id, u.name, COALESCE(SUM(p.amount),0) AS to_deposit, COUNT(p.id) AS n
    FROM payments p JOIN users u ON u.id=p.collected_by WHERE p.status='to_deposit' ${mgr ? '' : 'AND u.id=?'}
    GROUP BY u.id ORDER BY to_deposit DESC`).all(...(mgr ? [] : [u.id]));
  const cashTotal = cashRows.reduce((s, r) => s + r.to_deposit, 0);

  return {
    today, now: nowISO(), counts, done_today: doneToday,
    lists: { today: todayList, overdue, unassigned, attention, upcoming },
    total_active: active.length, reminders,
    cash: { total: cashTotal, by_user: cashRows },
  };
});

/* ---- reports ---- */
route('GET', '/api/reports/technicians', (ctx) => {
  const from = validISO(ctx.query.from) || '1970-01-01T00:00:00.000Z';
  const to = validISO(ctx.query.to) || '2999-01-01T00:00:00.000Z';
  const rows = db.prepare(`SELECT u.id, u.name, u.active,
      (SELECT COUNT(*) FROM tickets t WHERE t.assigned_to=u.id AND t.status='done' AND t.completed_at BETWEEN ?1 AND ?2) AS done,
      (SELECT COUNT(*) FROM tickets t WHERE t.assigned_to=u.id AND t.status NOT IN ('done','cancelled')) AS open_now,
      (SELECT COUNT(*) FROM visits v WHERE v.user_id=u.id AND v.reached_at BETWEEN ?1 AND ?2) AS visits,
      (SELECT COUNT(*) FROM visits v WHERE v.user_id=u.id AND v.outcome='revisit' AND v.reached_at BETWEEN ?1 AND ?2) AS revisits,
      (SELECT COALESCE(SUM(v.duration_sec),0) FROM visits v WHERE v.user_id=u.id AND v.ended_at IS NOT NULL AND v.reached_at BETWEEN ?1 AND ?2) AS seconds_on_site,
      (SELECT COALESCE(SUM(v.duration_sec),0) FROM visits v JOIN tickets t ON t.id=v.ticket_id
         WHERE t.assigned_to=u.id AND t.status='done' AND t.completed_at BETWEEN ?1 AND ?2 AND v.ended_at IS NOT NULL) AS seconds_on_done,
      (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.collected_by=u.id AND p.created_at BETWEEN ?1 AND ?2) AS collected,
      (SELECT COALESCE(SUM(p.amount),0) FROM payments p WHERE p.collected_by=u.id AND p.status='to_deposit') AS cash_in_hand
    FROM users u WHERE u.role='technician' ORDER BY u.active DESC, u.name`).all(from, to);
  const slowest = db.prepare(`SELECT t.id, t.code, t.title, c.name AS customer_name, u.name AS assignee_name,
      (SELECT COALESCE(SUM(v.duration_sec),0) FROM visits v WHERE v.ticket_id=t.id AND v.ended_at IS NOT NULL) AS seconds_on_site,
      (SELECT COUNT(*) FROM visits v WHERE v.ticket_id=t.id) AS visit_count, t.completed_at
    FROM tickets t JOIN customers c ON c.id=t.customer_id LEFT JOIN users u ON u.id=t.assigned_to
    WHERE t.status='done' AND t.completed_at BETWEEN ? AND ? ORDER BY t.completed_at DESC LIMIT 100`).all(from, to);
  return { technicians: rows, completed: slowest };
}, 'manager');

/* ---- export & backup ---- */
route('GET', '/api/export/:what', (ctx) => {
  const what = ctx.params.what.replace(/\.csv$/, '');
  const from = validISO(ctx.query.from) || '1970-01-01T00:00:00.000Z';
  const to = validISO(ctx.query.to) || '2999-01-01T00:00:00.000Z';
  let csv;
  if (what === 'tickets') {
    const rows = db.prepare(`${TICKET_SELECT} WHERE t.created_at BETWEEN ? AND ? ORDER BY t.id`).all(from, to)
      .map((r) => ({ ...r, minutes: Math.round(r.seconds_on_site / 60) }));
    csv = toCSV(rows, [['Task', 'code'], ['Type', 'type'], ['Status', 'status'], ['Priority', 'priority'], ['Customer', 'customer_name'],
      ['Phone', 'customer_phone'], ['Address', 'customer_address'], ['Title', 'title'], ['Technician', 'assignee_name'],
      ['Scheduled', 'scheduled_date'], ['Created', 'created_at'], ['First reached', 'first_reached_at'], ['Completed', 'completed_at'],
      ['Visits', 'visit_count'], ['Minutes on site', 'minutes'], ['Amount due', 'amount_due'], ['Paid', 'paid']]);
  } else if (what === 'payments') {
    const rows = db.prepare(`SELECT p.*, t.code AS ticket_code, c.name AS customer_name, u.name AS collector_name, d.name AS deposited_by_name
      FROM payments p JOIN tickets t ON t.id=p.ticket_id JOIN customers c ON c.id=t.customer_id JOIN users u ON u.id=p.collected_by
      LEFT JOIN users d ON d.id=p.deposited_by WHERE p.created_at BETWEEN ? AND ? ORDER BY p.id`).all(from, to);
    csv = toCSV(rows, [['Date', 'created_at'], ['Task', 'ticket_code'], ['Customer', 'customer_name'], ['Amount', 'amount'], ['Mode', 'mode'],
      ['Status', 'status'], ['Reference', 'reference'], ['Collected by', 'collector_name'], ['Deposited at', 'deposited_at'], ['Received by', 'deposited_by_name']]);
  } else throw new HttpError(404, 'Unknown export');
  return { __raw: csv, type: 'text/csv; charset=utf-8', filename: `${what}-${nowISO().slice(0, 10)}.csv` };
}, 'manager');

route('GET', '/api/backup', () => {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return { __raw: fs.readFileSync(DB_FILE), type: 'application/octet-stream', filename: `crm-backup-${nowISO().slice(0, 10)}.db` };
}, 'admin');

/* ---- dynamic manifest ---- */
route('GET', '/manifest.webmanifest', () => ({
  __raw: JSON.stringify({
    name: BUSINESS_NAME, short_name: BUSINESS_NAME.length > 14 ? 'Service CRM' : BUSINESS_NAME,
    description: 'Complaints, tasks, technicians and payments in one place',
    start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
    background_color: '#0b2a33', theme_color: '#0b2a33',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }), type: 'application/manifest+json',
}), 'public');

/* ------------------------------------------------------------------ server */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
  'Permissions-Policy': 'geolocation=(self)',
};

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1e6) { reject(new HttpError(413, 'Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(bad('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (path.extname(rel)) { res.writeHead(404, SEC_HEADERS); return res.end('Not found'); }
      return serveStatic(req, res, '/'); // SPA fallback
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      ...SEC_HEADERS, 'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size, 'Cache-Control': ext === '.png' ? 'public, max-age=86400' : 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  try {
    const r = routes.find((x) => x.method === req.method && x.re.test(pathname));
    if (!r) {
      if (pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return serveStatic(req, res, pathname);
    }
    const m = r.re.exec(pathname);
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const ctx = {
      req, res, params, query: Object.fromEntries(url.searchParams), user: null, tokenHash: null,
      ip: req.socket.remoteAddress || '', body: {},
    };
    if (r.auth !== 'public') {
      const h = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      if (!h) throw new HttpError(401, 'Please sign in');
      const th = sha(h[1]);
      const row = db.prepare('SELECT u.*, s.created_at AS s_created FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND u.active=1').get(th);
      if (!row || Date.now() - Date.parse(row.s_created) > SESSION_DAYS * 864e5) {
        if (row) db.prepare('DELETE FROM sessions WHERE token=?').run(th);
        throw new HttpError(401, 'Session expired. Please sign in again.');
      }
      ctx.user = row; ctx.tokenHash = th;
      if (r.auth === 'manager' && !isManager(row)) throw new HttpError(403, 'Not allowed');
      if (r.auth === 'admin' && row.role !== 'admin') throw new HttpError(403, 'Admin only');
    }
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') ctx.body = await readBody(req);
    const out = r.handler(ctx);
    if (out && out.__raw !== undefined) {
      const headers = { ...SEC_HEADERS, 'Content-Type': out.type, 'Cache-Control': 'no-store' };
      if (out.filename) headers['Content-Disposition'] = `attachment; filename="${out.filename}"`;
      res.writeHead(200, headers);
      return res.end(out.__raw);
    }
    sendJSON(res, 200, out);
  } catch (e) {
    if (e instanceof HttpError) return sendJSON(res, e.status, { error: e.message });
    console.error(e);
    sendJSON(res, 500, { error: 'Something went wrong on the server' });
  }
});

/* ------------------------------------------------------------------ first run */
function ensureAdmin() {
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return;
  db.prepare("INSERT INTO users(name,username,password_hash,role,active,must_change,created_at) VALUES('Owner','admin',?,'admin',1,1,?)")
    .run(hashPassword('admin123'), nowISO());
  console.log('\n  First run: created admin login -> username: admin   password: admin123');
  console.log('  You will be asked to change this password when you sign in.\n');
}
ensureAdmin();
if (process.env.DEMO === '1') require('./demo-seed')(db, { hashPassword, nowISO });

// clean expired sessions once a day
setInterval(() => {
  db.prepare('DELETE FROM sessions WHERE created_at < ?').run(new Date(Date.now() - SESSION_DAYS * 864e5).toISOString());
}, 864e5).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`${BUSINESS_NAME} running on http://localhost:${PORT}`);
});

process.on('SIGTERM', () => { server.close(() => { db.close(); process.exit(0); }); });
process.on('SIGINT', () => { server.close(() => { db.close(); process.exit(0); }); });
