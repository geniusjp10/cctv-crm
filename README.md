# CCTV Service CRM

One system for you, your office staff and your technicians. It runs as a website and installs on Android phones like a normal app.

## What it does

**Office / owner**
- Customer calls in: create a task in about 20 seconds. Typing the phone number finds returning customers and shows their history.
- Set the complaint or visit date and time, priority and type (complaint, new requirement, installation, AMC).
- Assign to a technician, or leave unassigned and assign later.
- Call reminders ("call Mehta on Monday 10 am"). They show on the dashboard and as an alert when due.
- Dashboard: unassigned, today, overdue, pending / material / revisit, cash still with technicians.
- Cash book: how much each technician holds, then "Receive cash" when they hand it over.
- Technician report: tasks done, visits, revisits, time on site, average time per task, money collected. CSV export.
- Team: add staff, reset passwords, deactivate.

**Technician (phone or web)**
- Sees only their own tasks: today, overdue, pending.
- Tap **I have reached the site**. This starts the timer, and GPS is saved if allowed.
- Then choose one:
  - **Done**
  - **Pending** (reason required)
  - **Material needed** (list required)
  - **Revisit** (date required)
- The timer stops at that point, so the time at the customer is recorded for every visit.
- Done cannot be marked before "reached", so time tracking cannot be skipped.
- Payment: amount plus Cash / UPI / Online / Cheque.
  - Cash and cheque go to "to deposit at office".
  - UPI and Online are marked "paid online" and need no deposit.
- One-tap Call, WhatsApp and Navigate for the customer.

## Run it

Needs Node.js 22.5 or newer. There is nothing else to install.

```
cd cctv-crm
node server.js
```

Open http://localhost:3000. First login: **admin / admin123**. You are forced to change the password at once.

Try it with sample data first: `DEMO=1 node server.js` (logins: ravi/tech123, amit/tech123, priya/office123). Use a fresh data folder for real use.

Settings (environment variables): `PORT` (default 3000), `BUSINESS_NAME` (shown in the app), `DATA_DIR` (where the database lives, default `./data`).

## Put it online so staff can use it from anywhere

Run it on any small server or VPS and put HTTPS in front of it (Caddy or nginx with a free Let's Encrypt certificate). **HTTPS is required** for Android to offer "Install app", GPS and notifications.

Example with Caddy (automatic HTTPS):
```
crm.yourdomain.com {
  reverse_proxy localhost:3000
}
```
Keep it running with `pm2 start server.js --name crm` or a systemd service.

## Android app

1. On the phone, open your CRM address in Chrome and sign in.
2. Tap **Install app** (banner or Account page), or Chrome menu, then "Add to Home screen".
3. It now opens full screen from the home screen with its own icon.

To publish on the Play Store later, the same site can be wrapped with Bubblewrap (a Trusted Web Activity). That needs your domain and an Android build setup.

## Data and backup

Everything is in one file: `data/crm.db`. Admin can download a backup from Account, then Backup. Do this regularly.

## Roles

| Role | Can do |
|---|---|
| Admin | Everything, including team management and backup |
| Office | Tasks, customers, reminders, cash, reports |
| Technician | Only own tasks, own reminders, own collections |

## Tests

`node test.js` runs 44 checks of the workflow rules (time tracking, payments, permissions).
