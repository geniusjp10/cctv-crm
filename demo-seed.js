'use strict';
/**
 * Optional demo data. Runs only when you start the server with DEMO=1 and the
 * database has no tasks yet. Gives you sample technicians, customers, tasks and
 * payments so you can click around before entering real data.
 *   Demo logins:  ravi / tech123   amit / tech123   priya / office123
 */
module.exports = function seed(db, { hashPassword, nowISO }) {
  if (db.prepare('SELECT COUNT(*) AS n FROM tickets').get().n > 0) return;
  const day = (offset) => {
    const d = new Date(Date.now() + offset * 864e5);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
  const addUser = (name, username, pw, role, phone) => Number(db.prepare(
    'INSERT INTO users(name,phone,username,password_hash,role,active,must_change,created_at) VALUES(?,?,?,?,?,1,0,?)')
    .run(name, phone, username, hashPassword(pw), role, nowISO()).lastInsertRowid);
  const ravi = addUser('Ravi Kumar', 'ravi', 'tech123', 'technician', '9810000001');
  const amit = addUser('Amit Sharma', 'amit', 'tech123', 'technician', '9810000002');
  const priya = addUser('Priya Singh', 'priya', 'office123', 'office', '9810000003');
  void priya;

  const addCust = (name, phone, address) => Number(db.prepare(
    'INSERT INTO customers(name,phone,phone_norm,address,created_at) VALUES(?,?,?,?,?)').run(name, phone, phone.slice(-10), address, nowISO()).lastInsertRowid);
  const c1 = addCust('Sharma Jewellers', '9899000101', 'Shop 12, Karol Bagh, New Delhi');
  const c2 = addCust('Green Valley School', '9899000102', 'Sector 21, Dwarka, New Delhi');
  const c3 = addCust('Mehta Residence', '9899000103', 'B-45, Vasant Kunj, New Delhi');
  const c4 = addCust('Singh Medical Store', '9899000104', 'Main Market, Rohini, New Delhi');

  const addTicket = (cust, type, title, desc, prio, status, tech, date, time, due) => {
    const ts = ago(600);
    const id = Number(db.prepare(`INSERT INTO tickets(customer_id,type,title,description,priority,status,assigned_to,assigned_at,scheduled_date,scheduled_time,amount_due,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(cust, type, title, desc, prio, status, tech, tech ? ts : null, date, time, due, ts, ts).lastInsertRowid);
    db.prepare('UPDATE tickets SET code=? WHERE id=?').run('T-' + String(id).padStart(4, '0'), id);
    db.prepare('INSERT INTO events(ticket_id,user_id,action,note,created_at) VALUES(?,?,?,?,?)').run(id, 1, 'created', 'Task created', ts);
    return id;
  };
  addTicket(c1, 'complaint', '2 cameras not showing video', 'Camera 3 and 4 went black since last night. DVR beeping.', 'urgent', 'assigned', ravi, day(0), '11:00', 1500);
  addTicket(c2, 'installation', 'Install 16 camera system in new block', 'New block B corridors and playground. Site visit done last week.', 'high', 'assigned', amit, day(0), '10:00', 185000);
  addTicket(c3, 'requirement', 'Wants quote for 4 camera home setup', 'Enquiry from phone call. Villa, 2 floors.', 'normal', 'open', null, day(1), null, null);
  addTicket(c4, 'service', 'Yearly maintenance (AMC visit)', 'Clean cameras, check DVR HDD, update firmware.', 'low', 'assigned', ravi, day(-1), null, 2500);
  const t5 = addTicket(c1, 'complaint', 'DVR hard disk failure', 'Recording stopped. HDD clicking sound.', 'high', 'material', amit, day(2), null, 4200);
  db.prepare("UPDATE tickets SET material_needed='2TB surveillance HDD x1', first_reached_at=? WHERE id=?").run(ago(300), t5);
  db.prepare('INSERT INTO visits(ticket_id,user_id,reached_at,ended_at,duration_sec,outcome,note) VALUES(?,?,?,?,?,?,?)').run(t5, amit, ago(300), ago(255), 2700, 'material', '2TB surveillance HDD x1');
  const t6 = addTicket(c3, 'complaint', 'Night vision weak on gate camera', '', 'normal', 'done', ravi, day(-2), null, 800);
  db.prepare('UPDATE tickets SET status=?, completed_at=?, first_reached_at=? WHERE id=?').run('done', ago(1500), ago(1560), t6);
  db.prepare('INSERT INTO visits(ticket_id,user_id,reached_at,ended_at,duration_sec,outcome,note) VALUES(?,?,?,?,?,?,?)').run(t6, ravi, ago(1560), ago(1500), 3600, 'done', 'Cleaned lens, changed IR power adapter');
  db.prepare("INSERT INTO payments(ticket_id,amount,mode,status,collected_by,created_at) VALUES(?,?,?,?,?,?)").run(t6, 800, 'cash', 'to_deposit', ravi, ago(1500));
  db.prepare("INSERT INTO payments(ticket_id,amount,mode,status,collected_by,created_at) VALUES(?,?,?,?,?,?)").run(t5, 1000, 'upi', 'paid_online', amit, ago(250));
  db.prepare('INSERT INTO reminders(title,note,remind_at,ticket_id,assigned_to,created_by,created_at) VALUES(?,?,?,?,?,1,?)')
    .run('Call Mehta about quote', 'Share 4 camera package price', new Date(Date.now() + 2 * 3600e3).toISOString(), 3, 1, nowISO());
  db.prepare('INSERT INTO reminders(title,note,remind_at,ticket_id,assigned_to,created_by,created_at) VALUES(?,?,?,?,?,1,?)')
    .run('Follow up: HDD arrived?', null, ago(30), t5, 1, nowISO());
  console.log('  Demo data loaded. Logins: ravi/tech123, amit/tech123, priya/office123');
};
