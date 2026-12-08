const express = require('express'), Database = require('better-sqlite3'), bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken'), multer = require('multer'), path = require('path'), fs = require('fs');
try { process.loadEnvFile(); } catch {}
const SECRET = process.env.JWT_SECRET || 'change-me-in-env';
const BASE = process.env.BASE_URL || 'http://localhost:3000';
const stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null;
const mailer = process.env.SMTP_HOST ? require('nodemailer').createTransport({ host: process.env.SMTP_HOST, port: +process.env.SMTP_PORT || 587,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } }) : null;
const sms = process.env.TWILIO_SID ? require('twilio')(process.env.TWILIO_SID, process.env.TWILIO_TOKEN) : null;
let sentimentLib = null; try { sentimentLib = new (require('sentiment'))(); } catch {}
const db = new Database('portal.db');
fs.mkdirSync('uploads', { recursive: true });
const upload = multer({ dest: 'uploads/', limits: { fileSize: 5 * 1024 * 1024 } });
const app = express();
app.use((req, res, next) => req.originalUrl === '/api/stripe/webhook' ? next() : express.json()(req, res, next));
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

db.exec(`
CREATE TABLE IF NOT EXISTS departments(id INTEGER PRIMARY KEY, name TEXT UNIQUE, email TEXT);
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT UNIQUE, department_id INT, sla_hours INT);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, password_hash TEXT, role TEXT, department_id INT);
CREATE TABLE IF NOT EXISTS complaints(id INTEGER PRIMARY KEY, tracking_id TEXT UNIQUE, user_id INT, contact_email TEXT,
  category_id INT, department_id INT, description TEXT, status TEXT DEFAULT 'Submitted', priority TEXT, sentiment REAL,
  lat REAL, lng REAL, channel TEXT, created_at TEXT, due_at TEXT, resolved_at TEXT, escalated INT DEFAULT 0, attachment TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, complaint_id INT, actor TEXT, action TEXT, note TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS feedback(id INTEGER PRIMARY KEY, complaint_id INT UNIQUE, rating INT, comment TEXT);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, complaint_id INT, type TEXT, amount INT, status TEXT, session_id TEXT, payment_intent TEXT, url TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY, complaint_id INT, to_addr TEXT, message TEXT, at TEXT);
`);

// ---- seed data ----
if (!db.prepare('SELECT 1 FROM departments').get()) {
  const depts = [['Water Supply', 'water@city.gov', 48], ['Roads & Transport', 'roads@city.gov', 96],
    ['Electricity', 'power@city.gov', 24], ['Sanitation', 'sanitation@city.gov', 72], ['General', 'help@city.gov', 120]];
  const hash = bcrypt.hashSync('password123', 10);
  depts.forEach(([n, e, h], i) => {
    const id = db.prepare('INSERT INTO departments(name,email) VALUES(?,?)').run(n, e).lastInsertRowid;
    db.prepare('INSERT INTO categories(name,department_id,sla_hours) VALUES(?,?,?)').run(n === 'General' ? 'Other' : n, id, h);
    db.prepare('INSERT INTO users(name,email,password_hash,role,department_id) VALUES(?,?,?,?,?)')
      .run(n + ' Officer', `officer${i + 1}@city.gov`, hash, 'officer', id);
  });
  db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)').run('Administrator', 'admin@city.gov', hash, 'admin');
}

// ---- helpers ----
const now = () => new Date().toISOString();
const log = (cid, actor, action, note = '') => db.prepare('INSERT INTO events(complaint_id,actor,action,note,at) VALUES(?,?,?,?,?)').run(cid, actor, action, note, now());
const notify = (cid, to, msg) => {
  if (!to) return;
  db.prepare('INSERT INTO notifications(complaint_id,to_addr,message,at) VALUES(?,?,?,?)').run(cid, to, msg, now());
  console.log(`[notify] ${to}: ${msg}`);
  if (to.startsWith('+')) { // phone number -> SMS
    if (sms && process.env.TWILIO_FROM) sms.messages.create({ to, from: process.env.TWILIO_FROM, body: msg }).catch(e => console.error('SMS failed:', e.message));
  } else if (mailer) {
    mailer.sendMail({ from: process.env.MAIL_FROM || 'Complaint Portal <portal@city.gov>', to, subject: 'Complaint update', text: msg }).catch(e => console.error('Email failed:', e.message));
  }
};
const NEG = ['danger', 'urgent', 'dangerous', 'emergency', 'accident', 'broken', 'fire', 'unsafe', 'angry', 'worst', 'terrible', 'disease', 'flood', 'shock', 'leak', 'overflow'];
const POS = ['thanks', 'thank', 'please', 'minor', 'suggest'];
function analyse(text) {
  const t = text.toLowerCase(); let s = 0;
  NEG.forEach(w => { if (t.includes(w)) s -= 1; }); POS.forEach(w => { if (t.includes(w)) s += 1; });
  if (sentimentLib) s += Math.max(-2, Math.min(2, Math.round(sentimentLib.analyze(text).score / 3)));
  if ((text.match(/!/g) || []).length > 2) s -= 1;
  return { sentiment: s, priority: s <= -2 ? 'High' : s === -1 ? 'Medium' : 'Low' };
}
function auth(roles) {
  return (req, res, next) => {
    try { req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET); } catch { return res.status(401).json({ error: 'Please log in.' }); }
    if (roles && !roles.includes(req.user.role)) return res.status(403).json({ error: 'Not allowed.' });
    next();
  };
}
function optionalAuth(req, _res, next) { try { req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET); } catch {} next(); }

function createComplaint({ categoryId, description, email, lat, lng, channel, userId, attachment }) {
  const cat = db.prepare('SELECT * FROM categories WHERE id=?').get(categoryId) || db.prepare("SELECT * FROM categories WHERE name='Other'").get();
  const { sentiment, priority } = analyse(description);
  const created = new Date(), due = new Date(created.getTime() + cat.sla_hours * 3600e3 * (priority === 'High' ? 0.5 : 1));
  const info = db.prepare(`INSERT INTO complaints(tracking_id,user_id,contact_email,category_id,department_id,description,priority,sentiment,lat,lng,channel,created_at,due_at,attachment)
    VALUES('TMP',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(userId || null, email || null, cat.id, cat.department_id, description, priority, sentiment,
    lat || null, lng || null, channel || 'web', created.toISOString(), due.toISOString(), attachment || null);
  const tid = `CMP-${created.getFullYear()}-${String(info.lastInsertRowid).padStart(6, '0')}`;
  db.prepare('UPDATE complaints SET tracking_id=? WHERE id=?').run(tid, info.lastInsertRowid);
  const dept = db.prepare('SELECT * FROM departments WHERE id=?').get(cat.department_id);
  log(info.lastInsertRowid, userId ? 'citizen' : 'anonymous', 'Submitted', `Via ${channel || 'web'}`);
  log(info.lastInsertRowid, 'system', 'Auto-routed', `Assigned to ${dept.name}; priority ${priority}`);
  notify(info.lastInsertRowid, email, `Complaint ${tid} received. Track it on the portal.`);
  notify(info.lastInsertRowid, dept.email, `New ${priority} priority complaint ${tid}.`);
  return tid;
}

// ---- public API ----
app.get('/api/categories', (_q, r) => r.json(db.prepare('SELECT id,name FROM categories').all()));

app.post('/api/register', (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 6) return res.status(400).json({ error: 'Enter a name, valid email and a password of 6+ characters.' });
  try { db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)').run(name, email, bcrypt.hashSync(password, 10), 'citizen'); res.json({ ok: true }); }
  catch { res.status(400).json({ error: 'That email is already registered.' }); }
});
app.post('/api/login', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(req.body.email || '');
  if (!u || !bcrypt.compareSync(req.body.password || '', u.password_hash)) return res.status(401).json({ error: 'Wrong email or password.' });
  res.json({ token: jwt.sign({ id: u.id, role: u.role, dept: u.department_id, name: u.name }, SECRET, { expiresIn: '8h' }), role: u.role, name: u.name });
});

app.post('/api/complaints', optionalAuth, upload.single('media'), (req, res) => {
  const b = req.body;
  if (!b.description || b.description.trim().length < 15) return res.status(400).json({ error: 'Describe the problem in at least 15 characters.' });
  const anon = b.anonymous === 'true';
  const tid = createComplaint({ categoryId: +b.category_id, description: b.description.trim(), email: anon ? null : b.email,
    lat: parseFloat(b.lat) || null, lng: parseFloat(b.lng) || null, channel: 'web', userId: anon ? null : req.user && req.user.id,
    attachment: req.file ? req.file.filename : null });
  res.json({ tracking_id: tid });
});

app.get('/api/track/:tid', (req, res) => {
  const c = db.prepare(`SELECT c.id,c.tracking_id,c.status,c.priority,c.created_at,c.due_at,c.escalated,cat.name category,d.name department
    FROM complaints c JOIN categories cat ON cat.id=c.category_id JOIN departments d ON d.id=c.department_id WHERE tracking_id=?`).get(req.params.tid.trim().toUpperCase());
  if (!c) return res.status(404).json({ error: 'No complaint found with that ID.' });
  c.events = db.prepare('SELECT action,note,at FROM events WHERE complaint_id=? ORDER BY id').all(c.id);
  c.feedback = db.prepare('SELECT rating FROM feedback WHERE complaint_id=?').get(c.id) || null;
  c.payments = db.prepare("SELECT type,amount,status,CASE WHEN status='pending' THEN url END url FROM payments WHERE complaint_id=? ORDER BY id").all(c.id);
  c.fee_amount = FEE;
  delete c.id; res.json(c);
});
app.post('/api/track/:tid/feedback', (req, res) => {
  const c = db.prepare('SELECT * FROM complaints WHERE tracking_id=?').get(req.params.tid);
  const r = +req.body.rating;
  if (!c || !['Resolved', 'Closed'].includes(c.status)) return res.status(400).json({ error: 'Feedback opens once a complaint is resolved.' });
  if (!(r >= 1 && r <= 5)) return res.status(400).json({ error: 'Choose a rating from 1 to 5.' });
  try { db.prepare('INSERT INTO feedback(complaint_id,rating,comment) VALUES(?,?,?)').run(c.id, r, req.body.comment || ''); log(c.id, 'citizen', 'Feedback', `${r}/5`); res.json({ ok: true }); }
  catch { res.status(400).json({ error: 'Feedback already received.' }); }
});

// ---- multi-channel inbound (point an SMS gateway / email parser webhook here) ----
app.post('/api/inbound/:channel(sms|email)', (req, res) => {
  const text = req.body.text || req.body.body || ''; if (text.length < 5) return res.status(400).json({ error: 'Empty message.' });
  const guess = db.prepare('SELECT * FROM categories').all().find(c => text.toLowerCase().includes(c.name.split(' ')[0].toLowerCase()));
  res.json({ tracking_id: createComplaint({ categoryId: guess && guess.id, description: text, email: req.body.from, channel: req.params.channel }) });
});

// ---- staff API ----
app.get('/api/staff/complaints', auth(['officer', 'admin']), (req, res) => {
  const where = [], args = [];
  if (req.user.role === 'officer') { where.push('c.department_id=?'); args.push(req.user.dept); }
  if (req.query.status) { where.push('c.status=?'); args.push(req.query.status); }
  res.json(db.prepare(`SELECT c.*,cat.name category,d.name department FROM complaints c JOIN categories cat ON cat.id=c.category_id
    JOIN departments d ON d.id=c.department_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY c.escalated DESC, CASE c.priority WHEN 'High' THEN 0 WHEN 'Medium' THEN 1 ELSE 2 END, c.due_at LIMIT 300`).all(...args));
});
app.patch('/api/staff/complaints/:id', auth(['officer', 'admin']), (req, res) => {
  const c = db.prepare('SELECT * FROM complaints WHERE id=?').get(req.params.id);
  if (!c || (req.user.role === 'officer' && c.department_id !== req.user.dept)) return res.status(404).json({ error: 'Complaint not found.' });
  const { status, note } = req.body;
  if (!['In Progress', 'Resolved', 'Closed', 'Rejected'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
  db.prepare('UPDATE complaints SET status=?, resolved_at=? WHERE id=?').run(status, ['Resolved', 'Closed'].includes(status) ? now() : null, c.id);
  log(c.id, req.user.name, `Status: ${status}`, note || '');
  notify(c.id, c.contact_email, `Complaint ${c.tracking_id} is now ${status}.${status === 'Resolved' ? ' Please rate your experience.' : ''}`);
  if (status === 'Resolved' && req.body.in_favor) {
    return refundFees(c).then(n => res.json({ ok: true, refunded: n }))
      .catch(e => res.status(502).json({ error: 'Status saved, but the refund failed: ' + e.message }));
  }
  res.json({ ok: true });
});
app.get('/api/staff/analytics', auth(['officer', 'admin']), (req, res) => {
  const f = req.user.role === 'officer' ? `WHERE c.department_id=${+req.user.dept}` : '';
  const q = sql => db.prepare(sql).all();
  res.json({
    byStatus: q(`SELECT status label, COUNT(*) n FROM complaints c ${f} GROUP BY status`),
    byCategory: q(`SELECT cat.name label, COUNT(*) n FROM complaints c JOIN categories cat ON cat.id=c.category_id ${f} GROUP BY cat.name`),
    byMonth: q(`SELECT substr(created_at,1,7) label, COUNT(*) n FROM complaints c ${f} GROUP BY 1 ORDER BY 1`),
    dept: q(`SELECT d.name label, COUNT(*) total, SUM(c.status IN ('Resolved','Closed')) resolved, SUM(c.escalated) breached,
      ROUND(AVG(CASE WHEN c.resolved_at IS NOT NULL THEN (julianday(c.resolved_at)-julianday(c.created_at))*24 END),1) avg_hours,
      ROUND((SELECT AVG(rating) FROM feedback f JOIN complaints x ON x.id=f.complaint_id WHERE x.department_id=d.id),1) rating
      FROM complaints c JOIN departments d ON d.id=c.department_id ${f} GROUP BY d.name`),
    points: q(`SELECT tracking_id,lat,lng,priority FROM complaints c ${f ? f + ' AND' : 'WHERE'} lat IS NOT NULL`)
  });
});

// ---- citizen account ----
app.get('/api/my/complaints', auth(['citizen']), (req, res) => res.json(db.prepare(
  `SELECT c.tracking_id,c.status,c.created_at,substr(c.description,1,90) description,cat.name category FROM complaints c
   JOIN categories cat ON cat.id=c.category_id WHERE c.user_id=? ORDER BY c.id DESC`).all(req.user.id)));

// ---- payments (Stripe, use test keys) ----
const FEE = +process.env.EXPEDITE_FEE || 50000; // in paise (Rs 500)
async function checkout(c, type, amount, label) {
  if (!stripe) throw new Error('Online payments are not configured on this server.');
  const s = await stripe.checkout.sessions.create({ mode: 'payment', metadata: { complaint_id: String(c.id), type },
    line_items: [{ quantity: 1, price_data: { currency: 'inr', unit_amount: amount, product_data: { name: `${label} (${c.tracking_id})` } } }],
    success_url: `${BASE}/?paid=${c.tracking_id}`, cancel_url: `${BASE}/?track=${c.tracking_id}` });
  db.prepare('INSERT INTO payments(complaint_id,type,amount,status,session_id,url,created_at) VALUES(?,?,?,?,?,?,?)').run(c.id, type, amount, 'pending', s.id, s.url, now());
  return s.url;
}
async function refundFees(c) {
  if (!stripe) return 0;
  const paid = db.prepare("SELECT * FROM payments WHERE complaint_id=? AND type='fee' AND status='paid' AND payment_intent IS NOT NULL").all(c.id);
  for (const p of paid) {
    await stripe.refunds.create({ payment_intent: p.payment_intent });
    db.prepare("UPDATE payments SET status='refunded' WHERE id=?").run(p.id);
    log(c.id, 'system', 'Fee refunded', `Rs ${(p.amount / 100).toFixed(2)} returned: resolved in the citizen's favor`);
    notify(c.id, c.contact_email, `Your fee of Rs ${(p.amount / 100).toFixed(2)} for ${c.tracking_id} has been refunded.`);
  }
  return paid.length;
}
app.post('/api/track/:tid/expedite', async (req, res) => {
  const c = db.prepare('SELECT * FROM complaints WHERE tracking_id=?').get(req.params.tid);
  if (!c || ['Resolved', 'Closed', 'Rejected'].includes(c.status)) return res.status(400).json({ error: 'This complaint cannot be expedited.' });
  if (db.prepare("SELECT 1 FROM payments WHERE complaint_id=? AND type='fee' AND status='paid'").get(c.id)) return res.status(400).json({ error: 'The priority fee is already paid.' });
  try { res.json({ url: await checkout(c, 'fee', FEE, 'Priority complaint handling') }); } catch (e) { res.status(503).json({ error: e.message }); }
});
app.post('/api/staff/complaints/:id/fine', auth(['officer', 'admin']), async (req, res) => {
  const c = db.prepare('SELECT * FROM complaints WHERE id=?').get(req.params.id);
  if (!c || (req.user.role === 'officer' && c.department_id !== req.user.dept)) return res.status(404).json({ error: 'Complaint not found.' });
  const rupees = +req.body.amount, reason = (req.body.reason || '').trim();
  if (!(rupees > 0 && rupees <= 100000) || !reason) return res.status(400).json({ error: 'Enter an amount up to Rs 1,00,000 and a reason.' });
  try {
    const url = await checkout(c, 'fine', Math.round(rupees * 100), 'Penalty');
    log(c.id, req.user.name, 'Fine issued', `Rs ${rupees}: ${reason}`);
    notify(c.id, c.contact_email, `A fine of Rs ${rupees} was issued on ${c.tracking_id}: ${reason}. Pay here: ${url}`);
    res.json({ url });
  } catch (e) { res.status(503).json({ error: e.message }); }
});
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  let ev;
  try { ev = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
  catch { return res.status(400).send('Invalid webhook'); }
  if (ev.type === 'checkout.session.completed') {
    const s = ev.data.object, p = db.prepare('SELECT * FROM payments WHERE session_id=?').get(s.id);
    if (p && p.status !== 'paid') {
      db.prepare("UPDATE payments SET status='paid', payment_intent=? WHERE id=?").run(s.payment_intent, p.id);
      const c = db.prepare('SELECT * FROM complaints WHERE id=?').get(p.complaint_id);
      log(c.id, 'system', p.type === 'fee' ? 'Fee paid' : 'Fine paid', `Rs ${(p.amount / 100).toFixed(2)}`);
      if (p.type === 'fee') {
        const due = new Date(Math.min(new Date(c.due_at).getTime(), Date.now() + 12 * 3600e3)).toISOString();
        db.prepare("UPDATE complaints SET priority='High', due_at=? WHERE id=?").run(due, c.id);
        log(c.id, 'system', 'Expedited', 'Priority handling activated; deadline shortened');
      }
      notify(c.id, c.contact_email, `Payment received for ${c.tracking_id}. Thank you.`);
    }
  }
  res.json({ received: true });
});

// ---- SLA monitor: every minute, escalate overdue complaints ----
function slaCheck() {
  db.prepare(`SELECT * FROM complaints WHERE escalated=0 AND status IN ('Submitted','In Progress') AND due_at < ?`).all(now()).forEach(c => {
    db.prepare("UPDATE complaints SET escalated=1, status='Escalated', priority='High' WHERE id=?").run(c.id);
    log(c.id, 'system', 'SLA breached', 'Escalated to department head and admin');
    notify(c.id, 'admin@city.gov', `SLA breached for ${c.tracking_id}. Escalated.`);
    notify(c.id, c.contact_email, `Complaint ${c.tracking_id} has been escalated for faster action.`);
  });
}
setInterval(slaCheck, 60e3); slaCheck();

app.listen(process.env.PORT || 3000, () => console.log('Portal running on http://localhost:3000'));
