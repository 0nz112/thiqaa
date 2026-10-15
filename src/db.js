const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// على Railway تُحفظ البيانات في الـ Volume، ومحلياً في مجلد data
const dataDir = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });
const dbPath = path.join(dataDir, 'thiqa_v2.db');
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// مساحة الـ Volume (تظهر في /health وفي السجلات)
const MB = (n) => Math.round(n / 1048576);
function fileSize(f) { try { return fs.statSync(f).size; } catch (e) { return 0; } }
function diskInfo() {
  const out = { db_mb: MB(fileSize(dbPath) + fileSize(dbPath + '-wal')) };
  try {
    const bdir = path.join(dataDir, 'backups');
    out.backups_mb = MB(fs.readdirSync(bdir).reduce((a, f) => a + fileSize(path.join(bdir, f)), 0));
  } catch (e) { out.backups_mb = 0; }
  try {
    const s = fs.statfsSync(dataDir);
    out.total_mb = MB(s.blocks * s.bsize); out.free_mb = MB(s.bavail * s.bsize);
    out.used_pct = s.blocks ? Math.round(100 * (1 - s.bavail / s.blocks)) : null;
  } catch (e) {}
  return out;
}

// نسخة احتياطية تلقائية عند كل تشغيل، قبل أي ترقية للمخطط.
// تحفظ آخر BACKUP_KEEP نسخ (الافتراضي 3)، وتحذف الأقدم قبل الإنشاء، ولا تنسخ إن لم تكفِ المساحة.
try {
  db.pragma('wal_checkpoint(TRUNCATE)'); // يفرّغ ملف -wal المتضخم إلى القاعدة ويعيده للصفر
  const hasData = db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='users'").get().c;
  if (hasData) {
    const keep = Math.max(1, Math.min(7, parseInt(process.env.BACKUP_KEEP, 10) || 3));
    const bdir = path.join(dataDir, 'backups');
    fs.mkdirSync(bdir, { recursive: true });
    const old = fs.readdirSync(bdir).filter((f) => f.endsWith('.db')).sort();
    old.slice(0, Math.max(0, old.length - (keep - 1))).forEach((f) => fs.unlinkSync(path.join(bdir, f)));
    const d = diskInfo(); const need = fileSize(dbPath) * 1.2 + 20 * 1048576;
    const users = db.prepare('SELECT COUNT(*) c FROM users').get().c;
    if (d.free_mb != null && d.free_mb * 1048576 < need) {
      console.warn(`⚠ تخطّي النسخة الاحتياطية: المساحة الحرة ${d.free_mb}MB لا تكفي (القاعدة ${d.db_mb}MB). كبّر الـ Volume. (${users} مشترك)`);
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 23);
      const file = path.join(bdir, `thiqa-${stamp}.db`);
      db.prepare('VACUUM INTO ?').run(file);
      console.log(`✔ نسخة احتياطية: ${file} (${users} مشترك)`);
    }
    const d2 = diskInfo();
    console.log(`ℹ المساحة: القاعدة ${d2.db_mb}MB، النسخ ${d2.backups_mb}MB، الحر ${d2.free_mb}MB من ${d2.total_mb}MB (${d2.used_pct}%)`);
  }
} catch (e) {
  console.error('✖ فشل النسخ الاحتياطي:', e.message);
}

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,                 -- Telegram user id
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  tg_phone TEXT,                          -- رقم موثّق عبر زر مشاركة الهاتف في تيليغرام
  referrer_id INTEGER,
  kyc_level INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',  -- active | frozen
  hide_in_feed INTEGER NOT NULL DEFAULT 0,
  -- الملف الشخصي (يعبّئه العضو) — البيانات الحساسة مشفّرة
  full_name TEXT,
  phone_enc TEXT,
  account_type TEXT,                      -- zaincash | qicard | bank | other
  account_enc TEXT,
  account_masked TEXT,
  profile_updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS balances (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  available INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,     -- محجوز لطلب سحب قيد المراجعة
  invested INTEGER NOT NULL DEFAULT 0,
  realized_profit INTEGER NOT NULL DEFAULT 0,
  task_earnings INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('deposit','withdraw','liquidation','invest','invest_return','task_reward','profit_settlement','referral_bonus','activity_reward')),
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  meta TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- طلبات السحب وتصفية الحساب: تُراجع وتُحوَّل خارجياً ثم يسجّل المشرف بيانات التحويل
CREATE TABLE IF NOT EXISTS withdraw_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('profit','liquidation')),
  requested_amount INTEGER,
  held_amount INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | paid | rejected
  paid_amount INTEGER,
  receipt_ref TEXT,
  paid_at TEXT,
  reviewed_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, type TEXT, sector TEXT, description TEXT, business_model TEXT, risks TEXT,
  risk_level TEXT NOT NULL DEFAULT 'متوسطة',
  capital_required INTEGER NOT NULL,
  min_amount INTEGER NOT NULL DEFAULT 100000,
  duration_days INTEGER NOT NULL,
  return_method TEXT NOT NULL,
  expected_return TEXT NOT NULL DEFAULT 'حسب الأداء الفعلي',
  status TEXT NOT NULL DEFAULT 'study',
  start_date TEXT, end_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS investments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  amount INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',  -- active | settled | liquidated
  result_amount INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, client TEXT, description TEXT NOT NULL, requirements TEXT, proof_required TEXT,
  reward INTEGER NOT NULL,
  seats INTEGER NOT NULL DEFAULT 10,
  duration_hours INTEGER NOT NULL DEFAULT 24,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS task_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'in_progress',
  proof_text TEXT, proof_path TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  submitted_at TEXT,
  UNIQUE(task_id, user_id)
);

-- سحوبات منفّذة فعلاً على منصة أخرى (بإيصالات، بدون تواريخ مستقبلية)
CREATE TABLE IF NOT EXISTS external_payouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  display_name TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  receipt_ref TEXT NOT NULL UNIQUE,
  imported_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (paid_at <= created_at)
);
CREATE TRIGGER IF NOT EXISTS ext_no_update BEFORE UPDATE ON external_payouts
BEGIN SELECT RAISE(ABORT, 'external_payouts is append-only'); END;

CREATE TABLE IF NOT EXISTS admins (id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER, action TEXT NOT NULL, target_user_id INTEGER,
  before_value TEXT, after_value TEXT, ip TEXT, device TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
`);

function newRef(prefix = 'TX') {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function audit({ actor, action, target, before, after, ip, device }) {
  db.prepare(`INSERT INTO audit_log (actor_id, action, target_user_id, before_value, after_value, ip, device)
              VALUES (?,?,?,?,?,?,?)`).run(
    actor ?? null, action, target ?? null,
    before === undefined ? null : JSON.stringify(before),
    after === undefined ? null : JSON.stringify(after),
    ip ?? null, device ?? null
  );
}

function upsertUser(u, referrerId) {
  const exists = db.prepare('SELECT id FROM users WHERE id = ?').get(u.id);
  if (!exists) {
    const ref = referrerId && referrerId !== u.id &&
      db.prepare('SELECT id FROM users WHERE id = ?').get(referrerId) ? referrerId : null;
    db.prepare('INSERT INTO users (id, username, first_name, last_name, referrer_id) VALUES (?,?,?,?,?)')
      .run(u.id, u.username ?? null, u.first_name ?? null, u.last_name ?? null, ref);
    db.prepare('INSERT INTO balances (user_id) VALUES (?)').run(u.id);
    return { created: true, referrerId: ref };
  }
  db.prepare('UPDATE users SET username = ?, first_name = ?, last_name = ? WHERE id = ?')
    .run(u.username ?? null, u.first_name ?? null, u.last_name ?? null, u.id);
  return { created: false };
}

// ---------- ترقيات المخطط ----------
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
if (!cols('users').includes('vip')) db.exec('ALTER TABLE users ADD COLUMN vip INTEGER NOT NULL DEFAULT 0');
if (!cols('users').includes('referral_paid')) db.exec('ALTER TABLE users ADD COLUMN referral_paid INTEGER NOT NULL DEFAULT 0');
if (!cols('tasks').includes('audience')) db.exec("ALTER TABLE tasks ADD COLUMN audience TEXT NOT NULL DEFAULT 'all'");
// ---------- العقود الاستثمارية بمراحل (تحديث 3.4) ----------
if (!cols('projects').includes('plan_stages')) db.exec('ALTER TABLE projects ADD COLUMN plan_stages INTEGER');
if (!cols('projects').includes('plan_profit_pct')) db.exec('ALTER TABLE projects ADD COLUMN plan_profit_pct REAL');
db.exec(`
CREATE TABLE IF NOT EXISTS installments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  investment_id INTEGER NOT NULL REFERENCES investments(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  stage INTEGER NOT NULL,
  due_date TEXT NOT NULL,
  planned_profit INTEGER NOT NULL,
  planned_capital INTEGER NOT NULL,
  paid_profit INTEGER, paid_capital INTEGER,
  status TEXT NOT NULL DEFAULT 'upcoming',      -- upcoming | paid | partial | deferred | cancelled
  paid_at TEXT,
  UNIQUE(investment_id, stage)
);
-- كل توزيع أو تأجيل لمرحلة يُسجَّل هنا مع مصدره، ولا يُعدَّل ولا يُحذف
CREATE TABLE IF NOT EXISTS stage_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  stage INTEGER NOT NULL,
  action TEXT NOT NULL,                          -- paid | deferred
  ratio REAL,                                     -- المحقق من الربح المتوقع (1 = كامل)
  note TEXT NOT NULL,
  actor_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TRIGGER IF NOT EXISTS stage_runs_no_update BEFORE UPDATE ON stage_runs BEGIN SELECT RAISE(ABORT, 'stage_runs is append-only'); END;
CREATE TRIGGER IF NOT EXISTS stage_runs_no_delete BEFORE DELETE ON stage_runs BEGIN SELECT RAISE(ABORT, 'stage_runs is append-only'); END;
`);
// رابط المهمة وزرّه (تحديث 3.3)
if (!cols('tasks').includes('link')) db.exec('ALTER TABLE tasks ADD COLUMN link TEXT');
if (!cols('tasks').includes('link_label')) db.exec('ALTER TABLE tasks ADD COLUMN link_label TEXT');
// إضافة نوع «مكافأة إحالة» لجدول العمليات في القواعد القديمة
const txSql = db.prepare("SELECT sql FROM sqlite_master WHERE name='transactions'").get().sql;
if (!txSql.includes('activity_reward')) {
  db.exec(`BEGIN;
    CREATE TABLE transactions_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
      type TEXT NOT NULL CHECK (type IN ('deposit','withdraw','liquidation','invest','invest_return','task_reward','profit_settlement','referral_bonus','activity_reward')),
      amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'completed', meta TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO transactions_new SELECT id, ref, user_id, type, amount, status, meta, created_at FROM transactions;
    DROP TABLE transactions; ALTER TABLE transactions_new RENAME TO transactions; COMMIT;`);
}

// ---------- مكافآت النشاط (لعبة تحفيزية مجانية مرتبطة بالمهام) ----------
db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity_tiers (
  level INTEGER PRIMARY KEY, min_tasks INTEGER NOT NULL, daily_reward INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS activity_claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id),
  day TEXT NOT NULL, level INTEGER NOT NULL, amount INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(user_id, day));
`);
if (!db.prepare('SELECT COUNT(*) c FROM activity_tiers').get().c) {
  const ins = db.prepare('INSERT INTO activity_tiers (level, min_tasks, daily_reward) VALUES (?,?,?)');
  [[1, 3, 250], [2, 10, 500], [3, 25, 1000], [4, 60, 5000], [5, 120, 10000], [6, 250, 25000]].forEach((r) => ins.run(...r));
}
// المستوى يُحسب من إجمالي أرباح المهام (لا من الرصيد الكلي ولا الإيداع)
if (!db.prepare('PRAGMA table_info(activity_tiers)').all().some((c) => c.name === 'min_earnings')) {
  db.exec('ALTER TABLE activity_tiers ADD COLUMN min_earnings INTEGER');
  const up = db.prepare('UPDATE activity_tiers SET min_earnings=? WHERE level=?');
  [[1, 10000], [2, 25000], [3, 40000], [4, 200000], [5, 450000], [6, 1250000]].forEach(([l, v]) => up.run(v, l));
}
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('activity_budget', '500000')").run();
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('activity_enabled', '1')").run();
// تحديث 3.4: إيقاف مكافآت النشاط اليومية مرة واحدة (تُحفظ بياناتها السابقة كما هي)
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('activity_retired', '0')").run();
if (db.prepare("SELECT value FROM settings WHERE key='activity_retired'").get().value !== '1') {
  db.prepare("UPDATE settings SET value='0' WHERE key='activity_enabled'").run();
  db.prepare("UPDATE settings SET value='1' WHERE key='activity_retired'").run();
}
const getSetting = (k) => (db.prepare('SELECT value FROM settings WHERE key=?').get(k) || {}).value;
const setSetting = (k, v) => db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

const SETTINGS = {
  referralBonus: () => Number(process.env.REFERRAL_BONUS ?? 1000),
  vipTasks: () => Number(process.env.VIP_AUTO_TASKS ?? 20),
  minInvest: () => Number(process.env.MIN_INVEST ?? 125000),
  minWithdraw: () => Number(process.env.MIN_WITHDRAW ?? 125000),
};

const getBalance = (userId) => db.prepare('SELECT * FROM balances WHERE user_id = ?').get(userId);

// الاسم الأول + أول حرف من اسم العائلة
function maskName(first, last) {
  const parts = String([first, last].filter(Boolean).join(' ')).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'عضو';
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
}

// الاسم الظاهر للعضو في صفحة السحوبات
function publicName(u) {
  if (!u || u.hide_in_feed) return 'عضو';
  return u.full_name ? maskName(u.full_name) : maskName(u.first_name, u.last_name);
}

const ACCOUNT_TYPES = { zaincash: 'زين كاش', qicard: 'كي كارد', bank: 'حساب مصرفي', other: 'أخرى' };

module.exports = { diskInfo, dbPath,getSetting, setSetting, SETTINGS, db, dataDir, newRef, audit, upsertUser, getBalance, maskName, publicName, ACCOUNT_TYPES };
