'use strict';
// End-to-end API test. Starts the server on a temp database and walks through the real workflows.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-test-'));
let passed = 0, failed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  ok   ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra ? '  -> ' + JSON.stringify(extra) : '')); }
}

(async () => {
  const srv = spawn(process.execPath, ['--no-warnings', 'server.js'], {
    cwd: __dirname, env: { ...process.env, PORT: String(PORT), DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', (d) => process.stderr.write(d));
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + '/api/health'); break; } catch { await sleep(100); } }

  try {
    console.log('Auth & team');
    let r = await call('POST', '/api/login', { username: 'admin', password: 'wrong' });
    check('wrong password rejected', r.status === 401);
    r = await call('POST', '/api/login', { username: 'admin', password: 'admin123' });
    check('default admin can log in, must change password', r.status === 200 && r.data.user.must_change === true);
    const admin = r.data.token;
    r = await call('POST', '/api/me/password', { current: 'admin123', password: 'secret99' }, admin);
    check('admin changes password', r.status === 200);
    r = await call('POST', '/api/users', { name: 'Ravi', username: 'ravi', password: 'ravi123', role: 'technician', phone: '9810000001' }, admin);
    check('create technician', r.status === 200); const ravi = r.data.user.id;
    r = await call('POST', '/api/users', { name: 'Amit', username: 'amit', password: 'amit123', role: 'technician' }, admin);
    const amit = r.data.user.id;
    r = await call('POST', '/api/users', { name: 'Priya', username: 'priya', password: 'priya123', role: 'office' }, admin);
    check('create office user', r.status === 200);
    r = await call('POST', '/api/users', { name: 'X', username: 'ravi', password: 'abcdef' }, admin);
    check('duplicate username rejected', r.status === 400);
    const raviTok = (await call('POST', '/api/login', { username: 'ravi', password: 'ravi123' })).data.token;
    const amitTok = (await call('POST', '/api/login', { username: 'amit', password: 'amit123' })).data.token;
    const priyaTok = (await call('POST', '/api/login', { username: 'priya', password: 'priya123' })).data.token;
    r = await call('GET', '/api/users', null, raviTok);
    check('technician cannot list team', r.status === 403);

    console.log('Customer call -> task');
    r = await call('POST', '/api/tickets', {
      customer: { name: 'Sharma Jewellers', phone: '+91 98990 00101', address: 'Karol Bagh' },
      type: 'complaint', title: 'Camera 3 not working', description: 'No video', priority: 'high',
      scheduled_date: '2026-11-28', assigned_to: ravi, amount_due: 1500,
      reminder: { remind_at: new Date(Date.now() - 60000).toISOString(), title: 'Call to confirm visit' },
    }, priyaTok);
    check('office creates + assigns task, with call reminder', r.status === 200 && r.data.ticket.status === 'assigned' && r.data.ticket.code === 'T-0001', r.data);
    const t1 = r.data.ticket.id;
    r = await call('POST', '/api/tickets', { customer: { name: 'Sharma (dup)', phone: '9899000101' }, title: 'Second issue' }, priyaTok);
    check('same phone number reuses the customer', r.data.ticket.customer_name === 'Sharma Jewellers');
    const t2 = r.data.ticket.id; check('unassigned task starts as open', r.data.ticket.status === 'open');
    r = await call('GET', '/api/customers?q=98990', null, priyaTok);
    check('customer lookup by phone digits', r.data.customers.length === 1 && r.data.customers[0].tickets_count === 2);

    console.log('Technician visibility');
    r = await call('GET', '/api/tickets?status=active', null, raviTok);
    check('technician sees only own tasks', r.data.tickets.length === 1 && r.data.tickets[0].id === t1);
    r = await call('GET', '/api/tickets/' + t1, null, amitTok);
    check("other technician cannot open someone else's task", r.status === 403);

    console.log('Reached -> time tracking -> done + payment');
    r = await call('POST', `/api/tickets/${t1}/action`, { action: 'done' }, raviTok);
    check('cannot mark done before "reached site"', r.status === 400, r.data);
    r = await call('POST', `/api/tickets/${t1}/action`, { action: 'reach', lat: 28.64, lng: 77.19 }, raviTok);
    check('reached site', r.status === 200 && r.data.ticket.status === 'on_site');
    r = await call('POST', `/api/tickets/${t1}/action`, { action: 'reach' }, raviTok);
    check('cannot reach twice', r.status === 400);
    await sleep(1500);
    r = await call('POST', `/api/tickets/${t1}/action`, { action: 'done', note: 'Replaced BNC connector', payment: { amount: 1500, mode: 'cash' } }, raviTok);
    check('done with cash payment', r.status === 200 && r.data.ticket.status === 'done' && r.data.ticket.paid === 1500, r.data);
    check('time on site recorded', r.data.ticket.seconds_on_site >= 1, r.data.ticket.seconds_on_site);

    console.log('Pending / material / revisit rules');
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'reach' }, raviTok);
    check('technician cannot act on unassigned task', r.status === 403);
    r = await call('PUT', '/api/tickets/' + t2, { assigned_to: amit }, priyaTok);
    check('office assigns later', r.status === 200 && r.data.ticket.status === 'assigned');
    await call('POST', `/api/tickets/${t2}/action`, { action: 'reach' }, amitTok);
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'pending' }, amitTok);
    check('pending needs a reason', r.status === 400);
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'material' }, amitTok);
    check('material needs a list', r.status === 400);
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'material', material: '1 x 2TB HDD' }, amitTok);
    check('material required status', r.data.ticket.status === 'material' && r.data.ticket.material_needed === '1 x 2TB HDD');
    await call('POST', `/api/tickets/${t2}/action`, { action: 'reach' }, amitTok);
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'revisit' }, amitTok);
    check('revisit needs a date', r.status === 400);
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'revisit', date: '2026-12-02', note: 'Part arrives Monday' }, amitTok);
    check('revisit with date reschedules task', r.data.ticket.status === 'revisit' && r.data.ticket.scheduled_date === '2026-12-02' && r.data.ticket.visit_count === 2, r.data);
    await call('POST', `/api/tickets/${t2}/action`, { action: 'reach' }, amitTok);
    r = await call('POST', `/api/tickets/${t2}/action`, { action: 'done', payment: { amount: 3000, mode: 'upi', reference: 'UPI123' } }, amitTok);
    check('multi-visit task completes, online payment', r.data.ticket.status === 'done' && r.data.ticket.visit_count === 3);

    console.log('Payments & deposits');
    r = await call('GET', '/api/cash-summary', null, raviTok);
    check('technician sees cash in hand', r.data.summary[0].to_deposit === 1500, r.data);
    r = await call('GET', '/api/cash-summary', null, priyaTok);
    const rrow = r.data.summary.find((x) => x.id === ravi), arow = r.data.summary.find((x) => x.id === amit);
    check('manager sees per-technician summary', rrow.to_deposit === 1500 && arow.online === 3000 && arow.to_deposit === 0, r.data);
    r = await call('GET', '/api/payments?status=to_deposit', null, priyaTok);
    const pid = r.data.payments[0].id;
    r = await call('POST', '/api/payments/deposit', { ids: [pid] }, raviTok);
    check('technician cannot mark deposit', r.status === 403);
    r = await call('POST', '/api/payments/deposit', { ids: [pid] }, priyaTok);
    check('office receives deposit', r.data.count === 1 && r.data.total === 1500);
    r = await call('GET', '/api/cash-summary', null, raviTok);
    check('cash in hand now zero', r.data.summary[0].to_deposit === 0 && r.data.summary[0].deposited === 1500);
    r = await call('POST', `/api/tickets/${t1}/payments`, { amount: -5, mode: 'cash' }, raviTok);
    check('invalid payment rejected', r.status === 400);

    console.log('Reminders, dashboard, reports');
    r = await call('GET', '/api/reminders?due=1', null, priyaTok);
    check('due reminder appears', r.data.reminders.length === 1);
    r = await call('POST', `/api/reminders/${r.data.reminders[0].id}/done`, {}, priyaTok);
    check('reminder marked done', r.status === 200);
    r = await call('POST', '/api/reminders', { title: 'Callback', remind_at: new Date(Date.now() + 3600e3).toISOString(), ticket_id: t1 }, raviTok);
    check('technician creates own reminder', r.status === 200 && r.data.reminder.assignee_name === 'Ravi');
    r = await call('GET', '/api/dashboard?today=2026-11-28', null, priyaTok);
    check('manager dashboard', r.status === 200 && r.data.counts && Array.isArray(r.data.lists.today), r.data.counts);
    r = await call('GET', '/api/dashboard', null, raviTok);
    check('technician dashboard', r.status === 200 && r.data.total_active === 0);
    r = await call('GET', '/api/reports/technicians', null, priyaTok);
    const rep = r.data.technicians.find((x) => x.id === amit);
    check('report: visits, revisits, collected', rep.visits === 3 && rep.revisits === 1 && rep.done === 1 && rep.collected === 3000, rep);
    r = await call('GET', '/api/export/tickets.csv', null, priyaTok);
    check('CSV export', typeof r.data === 'string' && r.data.startsWith('Task,Type'));
    r = await call('GET', '/api/backup', null, priyaTok);
    check('backup is admin-only', r.status === 403);
    r = await fetch(BASE + '/api/backup', { headers: { Authorization: 'Bearer ' + admin } });
    const buf = Buffer.from(await r.arrayBuffer());
    check('admin downloads DB backup', r.status === 200 && buf.slice(0, 15).toString() === 'SQLite format 3');

    console.log('Static & PWA');
    r = await fetch(BASE + '/manifest.webmanifest');
    check('manifest served', r.status === 200 && (await r.json()).display === 'standalone');
    r = await fetch(BASE + '/../server.js');
    check('no path traversal', r.status !== 200 || !(await r.text()).includes('node:sqlite'));
    r = await fetch(BASE + '/%2e%2e/server.js');
    check('encoded traversal blocked', r.status === 403 || r.status === 404 || !(await r.text()).includes('node:sqlite'));
  } catch (e) {
    failed++; console.log('  CRASH', e);
  } finally {
    srv.kill('SIGTERM');
    await sleep(200);
    fs.rmSync(dir, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
