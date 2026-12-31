// العقود الاستثمارية بمراحل توزيع (تحديث 3.4)
// - المشرف يحدد: رأس المال، المدة، عدد المراحل، ونسبة الربح المتوقعة لكامل المدة.
// - عند بدء المشروع يُنشأ لكل مستثمر جدول: في كل مرحلة جزء متساوٍ من الربح المتوقع + جزء متساوٍ من رأس ماله.
// - لا شيء يُصرف تلقائياً: المشرف ينفّذ كل مرحلة بنسبة المحقق فعلاً من الربح المتوقع ومصدره (ملاحظة إلزامية)،
//   أو يؤجلها. رأس المال المستحق للمرحلة يُعاد كاملاً عند التنفيذ.
const { db, audit } = require('./db');
const { setBalance, addTx, fail } = require('./finance');

const MAX_ANNUAL = () => Number(process.env.MAX_ANNUAL_RETURN ?? 36); // سقف العائد السنوي المتوقع %
const MAX_STAGES = 24;
const MIN_STAGE_DAYS = 7;

const stageDays = (p) => Math.floor(p.duration_days / p.plan_stages);
const annualized = (p) => Math.round((p.plan_profit_pct * 365 / p.duration_days) * 10) / 10;

// يتحقق من خطة العقد قبل حفظ المشروع
function validatePlan(p) {
  if (!p.plan_stages) { p.plan_stages = null; p.plan_profit_pct = null; return; }
  const n = Math.floor(Number(p.plan_stages));
  const pct = Math.round(Number(p.plan_profit_pct) * 100) / 100;
  if (!(n >= 1 && n <= MAX_STAGES)) fail(`عدد المراحل من 1 إلى ${MAX_STAGES}`);
  if (!(pct > 0 && pct <= 100)) fail('نسبة الربح المتوقعة يجب أن تكون أكبر من صفر');
  if (Math.floor(p.duration_days / n) < MIN_STAGE_DAYS) fail(`المدة قصيرة على هذا العدد من المراحل (أقل مرحلة ${MIN_STAGE_DAYS} أيام)`);
  p.plan_stages = n; p.plan_profit_pct = pct;
  const yr = annualized(p);
  if (yr > MAX_ANNUAL()) fail(`العائد السنوي المكافئ ${yr}% أعلى من السقف المسموح ${MAX_ANNUAL()}%. خفّض النسبة أو أطِل المدة.`);
}

// جدول عقد لمبلغ معيّن: أجزاء متساوية، وآخر مرحلة تأخذ باقي القسمة
function schedule(amount, stages, pct) {
  const totalProfit = Math.floor(amount * pct / 100);
  const pp = Math.floor(totalProfit / stages), pc = Math.floor(amount / stages);
  return Array.from({ length: stages }, (_, i) => ({
    stage: i + 1,
    profit: i === stages - 1 ? totalProfit - pp * (stages - 1) : pp,
    capital: i === stages - 1 ? amount - pc * (stages - 1) : pc,
  }));
}

const addDays = (d, n) => db.prepare("SELECT date(?, '+' || ? || ' days') d").get(d, n).d;

// عند بدء المشروع: إنشاء جداول المستثمرين
const generate = db.transaction((projectId) => {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  if (!p?.plan_stages || !p.start_date) return 0;
  const sd = stageDays(p);
  const ins = db.prepare(`INSERT OR IGNORE INTO installments (investment_id, project_id, user_id, stage, due_date, planned_profit, planned_capital)
    VALUES (?,?,?,?,?,?,?)`);
  const invs = db.prepare("SELECT * FROM investments WHERE project_id=? AND status='active'").all(projectId);
  for (const inv of invs) {
    for (const s of schedule(inv.amount, p.plan_stages, p.plan_profit_pct)) {
      const due = s.stage === p.plan_stages ? p.end_date : addDays(p.start_date, sd * s.stage);
      ins.run(inv.id, projectId, inv.user_id, s.stage, due, s.profit, s.capital);
    }
  }
  return invs.length;
});

// المرحلة التالية المستحقة للتنفيذ (أول مرحلة لم تُصرف)
function nextStage(projectId) {
  const r = db.prepare(`SELECT MIN(stage) s FROM installments WHERE project_id=? AND status IN ('upcoming','deferred')`).get(projectId);
  return r.s || null;
}

// تنفيذ مرحلة: ratio = المحقق من الربح المتوقع (0 إلى 2)، note = المصدر/التفاصيل (إلزامي)
const distribute = db.transaction((projectId, stage, ratio, note, adminId) => {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  if (!p || !p.plan_stages) fail('هذا المشروع ليس عقداً بمراحل');
  if (p.status !== 'active') fail('يجب أن يكون المشروع بحالة «نشط»');
  stage = Math.floor(Number(stage)); ratio = Number(ratio);
  if (stage !== nextStage(projectId)) fail('نفّذ المراحل بالترتيب: هذه ليست المرحلة التالية');
  if (!(ratio >= 0 && ratio <= 2)) fail('نسبة المحقق من الربح المتوقع بين 0% و 200%');
  note = String(note || '').trim();
  if (note.length < 5) fail('اكتب مصدر الأرباح المحققة (مثل: مبيعات الشحنة الأولى، فاتورة رقم…)');
  const rows = db.prepare(`SELECT i.*, v.amount inv_amount FROM installments i JOIN investments v ON v.id=i.investment_id
    WHERE i.project_id=? AND i.stage=? AND i.status IN ('upcoming','deferred') AND v.status='active'`).all(projectId, stage);
  const out = [];
  for (const it of rows) {
    const profit = Math.round(it.planned_profit * ratio);
    const capital = it.planned_capital;
    setBalance(it.user_id, { available: profit + capital, invested: -capital, realized_profit: profit }, adminId, 'contract_stage_paid');
    if (capital) addTx(it.user_id, 'invest_return', capital, { project: projectId, stage });
    if (profit) addTx(it.user_id, 'profit_settlement', profit, { project: projectId, stage, ratio });
    db.prepare("UPDATE installments SET paid_profit=?, paid_capital=?, status=?, paid_at=datetime('now') WHERE id=?")
      .run(profit, capital, ratio >= 1 ? 'paid' : 'partial', it.id);
    if (stage === p.plan_stages) {
      const got = db.prepare('SELECT COALESCE(SUM(paid_profit),0) s FROM installments WHERE investment_id=?').get(it.investment_id).s;
      db.prepare("UPDATE investments SET status='settled', result_amount=? WHERE id=?").run(it.inv_amount + got, it.investment_id);
    }
    out.push({ userId: it.user_id, profit, capital, planned: it.planned_profit });
  }
  db.prepare('INSERT INTO stage_runs (project_id, stage, action, ratio, note, actor_id) VALUES (?,?,?,?,?,?)')
    .run(projectId, stage, 'paid', ratio, note, adminId);
  const last = stage === p.plan_stages;
  if (last) db.prepare("UPDATE projects SET status='completed' WHERE id=?").run(projectId);
  audit({ actor: adminId, action: 'contract_stage_paid', after: { projectId, stage, ratio, investors: out.length, note } });
  return { project: p, stage, ratio, results: out, last };
});

// تأجيل مرحلة مع سبب (يُبلَّغ المستثمرون)، وتبقى قابلة للتنفيذ لاحقاً
const defer = db.transaction((projectId, stage, note, adminId) => {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  if (!p || !p.plan_stages || p.status !== 'active') fail('المشروع ليس عقداً نشطاً');
  stage = Math.floor(Number(stage));
  if (stage !== nextStage(projectId)) fail('يمكن تأجيل المرحلة التالية فقط');
  note = String(note || '').trim();
  if (note.length < 5) fail('اكتب سبب التأجيل والموعد المتوقع');
  db.prepare("UPDATE installments SET status='deferred' WHERE project_id=? AND stage=? AND status='upcoming'").run(projectId, stage);
  db.prepare('INSERT INTO stage_runs (project_id, stage, action, ratio, note, actor_id) VALUES (?,?,?,?,?,?)')
    .run(projectId, stage, 'deferred', null, note, adminId);
  audit({ actor: adminId, action: 'contract_stage_deferred', after: { projectId, stage, note } });
  const users = db.prepare("SELECT DISTINCT user_id FROM installments WHERE project_id=? AND stage=? AND status='deferred'").all(projectId, stage).map((r) => r.user_id);
  return { project: p, stage, users, note };
});

// حالة مراحل مشروع (للعرض العام والإدارة)
function stagesOf(projectId) {
  const p = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  if (!p?.plan_stages) return null;
  const agg = db.prepare(`SELECT stage, MIN(due_date) due_date, SUM(planned_profit) planned_profit, SUM(planned_capital) planned_capital,
      SUM(COALESCE(paid_profit,0)) paid_profit, SUM(COALESCE(paid_capital,0)) paid_capital,
      SUM(status='upcoming') upcoming, SUM(status='deferred') deferred, SUM(status='paid') paid, SUM(status='partial') partial
    FROM installments WHERE project_id=? AND status!='cancelled' GROUP BY stage ORDER BY stage`).all(projectId);
  const runs = db.prepare('SELECT stage, action, ratio, note, created_at FROM stage_runs WHERE project_id=? ORDER BY id').all(projectId);
  const next = nextStage(projectId);
  const list = Array.from({ length: p.plan_stages }, (_, i) => {
    const s = i + 1; const a = agg.find((x) => x.stage === s);
    const lastRun = [...runs].reverse().find((r) => r.stage === s);
    let status = 'upcoming';
    if (a) status = a.upcoming || a.deferred ? (a.deferred ? 'deferred' : 'upcoming') : (a.partial ? 'partial' : 'paid');
    return { stage: s, due_date: a?.due_date || null, status, current: s === next, planned_profit: a?.planned_profit || 0,
      planned_capital: a?.planned_capital || 0, paid_profit: a?.paid_profit || 0, paid_capital: a?.paid_capital || 0,
      ratio: lastRun?.action === 'paid' ? lastRun.ratio : null, note: lastRun?.note || null, at: lastRun?.created_at || null };
  });
  return { stages: list, next, stage_days: stageDays(p), annualized: annualized(p) };
}

// جدول عضو في استثمار معيّن
const memberSchedule = (investmentId) => db.prepare(`SELECT stage, due_date, planned_profit, planned_capital, paid_profit, paid_capital, status, paid_at
  FROM installments WHERE investment_id=? ORDER BY stage`).all(investmentId);

module.exports = { validatePlan, schedule, generate, distribute, defer, stagesOf, memberSchedule, annualized, stageDays, MAX_ANNUAL };
