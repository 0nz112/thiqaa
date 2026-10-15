// واجهة الإدارة: كل ما كان أوامر نصية أصبح أزراراً ونماذج في لوحة الإدارة داخل المنصة.
const express = require('express');
const multer = require('multer');
const { db, audit, getBalance, ACCOUNT_TYPES, SETTINGS } = require('./db');
const fin = require('./finance');
const imp = require('./importPayouts');
const activity = require('./activity');
const contracts = require('./contracts');
const { decrypt } = require('./security');

const fmt = (n) => Number(n || 0).toLocaleString('en-US');

function adminRouter(bot, wrap, bad) {
  const r = express.Router();
  r.use((req, res, next) => (bot.isAdmin(req.user.id) ? next() : res.status(403).json({ error: 'هذه الصفحة للإدارة فقط' })));
  const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });
  const int = (v) => Math.floor(Number(String(v ?? '').replace(/[^\d-]/g, '')));

  // ---------- الإحصائيات ----------
  r.get('/stats', wrap(() => {
    const q = (sql) => db.prepare(sql).get();
    const b = q('SELECT COALESCE(SUM(available),0) a, COALESCE(SUM(pending),0) p, COALESCE(SUM(invested),0) i, COALESCE(SUM(realized_profit),0) pr FROM balances');
    return {
      users: q('SELECT COUNT(*) c FROM users').c,
      newWeek: q("SELECT COUNT(*) c FROM users WHERE created_at >= datetime('now','-7 days')").c,
      available: b.a, pending: b.p, invested: b.i, profits: b.pr,
      deposits: q("SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE type='deposit'").s,
      pendingRequests: q("SELECT COUNT(*) c FROM withdraw_requests WHERE status='pending'").c,
      paid: q("SELECT COUNT(*) c, COALESCE(SUM(paid_amount),0) s FROM withdraw_requests WHERE status='paid'"),
      reviewTasks: q("SELECT COUNT(*) c FROM task_submissions WHERE status='review'").c,
      openProjects: q("SELECT COUNT(*) c FROM projects WHERE status IN ('open','active')").c,
      vip: q('SELECT COUNT(*) c FROM users WHERE vip=1').c,
      referralPaid: q("SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE type='referral_bonus'").s,
    };
  }));

  // ---------- الأعضاء ----------
  r.get('/users', wrap((req) => {
    const q = String(req.query.q || '').trim();
    const rows = q
      ? db.prepare(`SELECT u.id, u.full_name, u.first_name, u.username, u.status, u.kyc_level, b.available, b.invested
          FROM users u JOIN balances b ON b.user_id=u.id
          WHERE CAST(u.id AS TEXT)=? OR u.full_name LIKE ? OR u.first_name LIKE ? OR u.username LIKE ?
          ORDER BY u.created_at DESC LIMIT 50`).all(q, `%${q}%`, `%${q}%`, `%${q}%`)
      : db.prepare(`SELECT u.id, u.full_name, u.first_name, u.username, u.status, u.kyc_level, b.available, b.invested
          FROM users u JOIN balances b ON b.user_id=u.id ORDER BY u.created_at DESC LIMIT 50`).all();
    return rows;
  }));

  r.get('/users/:id', wrap((req) => {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
    if (!u) bad('العضو غير موجود');
    return {
      id: u.id, full_name: u.full_name, first_name: u.first_name, username: u.username,
      phone: decrypt(u.phone_enc), account_type: ACCOUNT_TYPES[u.account_type] || null, account: decrypt(u.account_enc),
      status: u.status, kyc_level: u.kyc_level, created_at: u.created_at, is_admin: bot.isAdmin(u.id), vip: !!u.vip,
      accepted: db.prepare("SELECT COUNT(*) c FROM task_submissions WHERE user_id=? AND status='accepted'").get(u.id).c,
      referrals: db.prepare('SELECT COUNT(*) c FROM users WHERE referrer_id=?').get(u.id).c,
      balance: getBalance(u.id),
      tx: db.prepare('SELECT ref, type, amount, meta, created_at FROM transactions WHERE user_id=? ORDER BY id DESC LIMIT 30').all(u.id),
      investments: db.prepare(`SELECT i.amount, i.status, p.name FROM investments i JOIN projects p ON p.id=i.project_id WHERE i.user_id=? ORDER BY i.id DESC`).all(u.id),
    };
  }));

  // إيداع تم خارجياً (أو تصحيح بالسالب)
  r.post('/users/:id/deposit', wrap((req) => {
    const amount = int(req.body.amount);
    const note = String(req.body.note || '').slice(0, 200);
    const ref = fin.creditDeposit(Number(req.params.id), amount, note, req.user.id);
    bot.notifyUser(Number(req.params.id), amount > 0
      ? `تم إضافة إيداع بمبلغ ${fmt(amount)} د.ع إلى محفظتك.`
      : `تم تصحيح رصيدك بمبلغ ${fmt(amount)} د.ع${note ? ` (${note})` : ''}.`);
    return { ok: true, ref };
  }));

  r.post('/users/:id/profit', wrap((req) => {
    const amount = int(req.body.amount);
    const note = String(req.body.note || '').slice(0, 200);
    const ref = fin.creditProfit(Number(req.params.id), amount, note, req.user.id);
    bot.notifyUser(Number(req.params.id), `أُضيف ربح بمبلغ ${fmt(amount)} د.ع إلى محفظتك${note ? ` (${note})` : ''}.`);
    return { ok: true, ref };
  }));

  r.post('/users/:id/status', wrap((req) => {
    const status = req.body.status === 'frozen' ? 'frozen' : 'active';
    const id = Number(req.params.id);
    db.prepare('UPDATE users SET status=? WHERE id=?').run(status, id);
    audit({ actor: req.user.id, action: `user_${status}`, target: id });
    bot.notifyUser(id, status === 'frozen' ? 'تم تجميد حسابك مؤقتاً. للاستفسار تواصل مع الدعم.' : 'تم تفعيل حسابك.');
    return { ok: true, status };
  }));

  r.post('/users/:id/kyc', wrap((req) => {
    const level = Math.max(0, Math.min(2, int(req.body.level)));
    db.prepare('UPDATE users SET kyc_level=? WHERE id=?').run(level, Number(req.params.id));
    audit({ actor: req.user.id, action: 'kyc_level', target: Number(req.params.id), after: { level } });
    if (level === 2) bot.notifyUser(Number(req.params.id), 'تم توثيق حسابك ✅ يمكنك الآن الاستثمار في المشاريع.', '/invest');
    return { ok: true, level };
  }));

  r.post('/users/:id/vip', wrap((req) => {
    const id = Number(req.params.id); const vip = req.body.vip ? 1 : 0;
    db.prepare('UPDATE users SET vip=? WHERE id=?').run(vip, id);
    audit({ actor: req.user.id, action: vip ? 'vip_granted' : 'vip_removed', target: id });
    bot.notifyUser(id, vip ? 'أصبحت عضواً مميزاً (VIP) ⭐ وأصبحت مهام VIP متاحة لك.' : 'تم تغيير حالة عضويتك إلى عضو عادي.', '/tasks');
    return { ok: true, vip: !!vip };
  }));

  r.post('/users/:id/admin', wrap((req) => {
    const id = Number(req.params.id);
    if (req.body.make) db.prepare('INSERT OR IGNORE INTO admins (id) VALUES (?)').run(id);
    else {
      if (id === req.user.id) bad('لا يمكنك إزالة نفسك');
      db.prepare('DELETE FROM admins WHERE id=?').run(id);
    }
    audit({ actor: req.user.id, action: req.body.make ? 'admin_added' : 'admin_removed', target: id });
    return { ok: true };
  }));

  // ---------- طلبات السحب والتصفية ----------
  r.get('/requests', wrap((req) => {
    const status = ['pending', 'paid', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
    return db.prepare(`SELECT w.*, u.full_name, u.first_name, u.account_type, u.account_enc, u.phone_enc, b.available, b.invested
      FROM withdraw_requests w JOIN users u ON u.id=w.user_id JOIN balances b ON b.user_id=w.user_id
      WHERE w.status=? ORDER BY w.id DESC LIMIT 100`).all(status).map((w) => ({
      ...w, account_type: ACCOUNT_TYPES[w.account_type] || '—', account: decrypt(w.account_enc), phone: decrypt(w.phone_enc),
      account_enc: undefined, phone_enc: undefined,
    }));
  }));

  r.post('/requests/:id/paid', wrap(async (req) => {
    const w = fin.markPaid(Number(req.params.id), req.body.amount, req.body.receipt, req.user.id);
    await bot.afterPaid(w);
    return { ok: true };
  }));

  r.post('/requests/:id/reject', wrap((req) => {
    const w = fin.rejectWithdrawal(Number(req.params.id), req.user.id);
    bot.notifyUser(w.user_id, `لم تتم الموافقة على طلبك #${w.id}، وأُعيد المبلغ المحجوز إلى رصيدك. للاستفسار تواصل مع الدعم.`);
    return { ok: true };
  }));

  // ---------- المشاريع الاستثمارية ----------
  const projectFields = (b) => ({
    name: String(b.name || '').trim(), type: b.type || null, sector: b.sector || null,
    description: b.description || null, business_model: b.business_model || null, risks: b.risks || null,
    risk_level: ['منخفضة', 'متوسطة', 'مرتفعة'].includes(b.risk_level) ? b.risk_level : 'متوسطة',
    capital_required: int(b.capital_required), min_amount: int(b.min_amount) || SETTINGS.minInvest(),
    duration_days: int(b.duration_days), return_method: String(b.return_method || '').trim(),
    expected_return: String(b.expected_return || 'حسب الأداء الفعلي').trim(),
    plan_stages: b.contract ? int(b.plan_stages) : null,
    plan_profit_pct: b.contract ? Number(String(b.plan_profit_pct ?? '').replace(',', '.')) : null,
  });
  const checkProject = (p) => {
    if (!p.name) bad('اسم المشروع مطلوب');
    if (!p.capital_required || p.capital_required <= 0) bad('رأس المال المطلوب غير صالح');
    if (!p.duration_days || p.duration_days <= 0) bad('المدة غير صالحة');
    contracts.validatePlan(p);
    if (p.plan_stages) {
      // نصوص العقد تُكتب تلقائياً من الخطة حتى تطابق ما سيُعرض في الجدول
      p.expected_return = `متوقع ${p.plan_profit_pct}% على ${p.plan_stages} مراحل`;
      if (!p.return_method) p.return_method = `توزيع على ${p.plan_stages} مراحل: في كل مرحلة جزء من الربح المحقق + جزء من رأس المال`;
    }
    if (!p.return_method) bad('طريقة احتساب العائد مطلوبة');
    if (/مضمون|بدون مخاطر|100\s*%/.test(p.expected_return + p.return_method)) bad('لا يمكن وصف العائد بأنه مضمون');
  };

  r.get('/projects', wrap(() => db.prepare(`SELECT p.*, (SELECT COALESCE(SUM(amount),0) FROM investments i WHERE i.project_id=p.id AND i.status!='liquidated') raised,
    (SELECT COUNT(*) FROM investments i WHERE i.project_id=p.id) investors FROM projects p ORDER BY p.id DESC`).all()));

  r.post('/projects', wrap(async (req) => {
    const p = projectFields(req.body); checkProject(p);
    const status = req.body.publish ? 'open' : 'study';
    const res = db.prepare(`INSERT INTO projects (name,type,sector,description,business_model,risks,risk_level,capital_required,min_amount,duration_days,return_method,expected_return,plan_stages,plan_profit_pct,status)
      VALUES (@name,@type,@sector,@description,@business_model,@risks,@risk_level,@capital_required,@min_amount,@duration_days,@return_method,@expected_return,@plan_stages,@plan_profit_pct,'${status}')`).run(p);
    audit({ actor: req.user.id, action: 'project_created', after: { id: res.lastInsertRowid, name: p.name, status } });
    let sent = 0;
    if (req.body.publish && req.body.notify) {
      sent = await bot.broadcast(`📢 فرصة استثمار جديدة: ${p.name}\nالمدة: ${p.duration_days} يوماً · المخاطر: ${p.risk_level}\nالعائد: ${p.expected_return}\n\nالاستثمار ينطوي على مخاطر؛ اطّلع على التفاصيل قبل القرار.`, `/invest/${res.lastInsertRowid}`);
    }
    return { ok: true, id: res.lastInsertRowid, sent };
  }));

  r.put('/projects/:id', wrap((req) => {
    const p = projectFields(req.body); checkProject(p);
    const before = db.prepare('SELECT * FROM projects WHERE id=?').get(req.params.id);
    if (!before) bad('المشروع غير موجود');
    // بعد بدء العقد لا تتغير شروطه المالية على من استثمر
    if (['active', 'completed'].includes(before.status) &&
      (before.plan_stages !== p.plan_stages || before.plan_profit_pct !== p.plan_profit_pct || before.duration_days !== p.duration_days)) {
      bad('لا يمكن تغيير المدة أو المراحل أو النسبة بعد بدء المشروع');
    }
    if (before.status === 'open' && (before.plan_stages !== p.plan_stages || before.plan_profit_pct !== p.plan_profit_pct) &&
      db.prepare("SELECT 1 FROM investments WHERE project_id=? AND status='active'").get(before.id)) {
      bad('يوجد مستثمرون في هذا العرض، لا يمكن تغيير شروط العقد. أنشئ عرضاً جديداً');
    }
    db.prepare(`UPDATE projects SET name=@name,type=@type,sector=@sector,description=@description,business_model=@business_model,risks=@risks,
      risk_level=@risk_level,capital_required=@capital_required,min_amount=@min_amount,duration_days=@duration_days,return_method=@return_method,expected_return=@expected_return,
      plan_stages=@plan_stages,plan_profit_pct=@plan_profit_pct
      WHERE id=${Number(req.params.id)}`).run(p);
    audit({ actor: req.user.id, action: 'project_updated', before, after: p });
    return { ok: true };
  }));

  r.post('/projects/:id/status', wrap((req) => {
    const status = req.body.status;
    if (!['study', 'open', 'active', 'closed'].includes(status)) bad('حالة غير صحيحة');
    const before = db.prepare('SELECT status FROM projects WHERE id=?').get(req.params.id);
    if (!before) bad('المشروع غير موجود');
    const dates = status === 'active' ? ", start_date=date('now'), end_date=date('now', '+' || duration_days || ' days')" : '';
    db.prepare(`UPDATE projects SET status=?${dates} WHERE id=?`).run(status, Number(req.params.id));
    audit({ actor: req.user.id, action: 'project_status', before, after: { status } });
    let scheduled = 0;
    if (status === 'active') {
      scheduled = contracts.generate(Number(req.params.id));
      if (scheduled) {
        const p = db.prepare('SELECT * FROM projects WHERE id=?').get(req.params.id);
        const users = db.prepare("SELECT DISTINCT user_id FROM installments WHERE project_id=?").all(p.id);
        for (const u of users) bot.notifyUser(u.user_id, `بدأ عقد «${p.name}» ✅\nتصلك الأرباح المحققة مع جزء من رأس مالك على ${p.plan_stages} مراحل، كل ${contracts.stageDays(p)} يوماً تقريباً. تابع جدولك من صفحة الاستثمار.`, '/invest');
      }
    }
    return { ok: true, scheduled };
  }));

  // ---------- مراحل العقود ----------
  r.get('/projects/:id/stages', wrap((req) => {
    const s = contracts.stagesOf(Number(req.params.id));
    if (!s) bad('هذا المشروع ليس عقداً بمراحل');
    return s;
  }));

  r.post('/projects/:id/stages/:stage/pay', wrap((req) => {
    const pct = Number(String(req.body.percent ?? '').replace(',', '.'));
    const res = contracts.distribute(Number(req.params.id), Number(req.params.stage), pct / 100, req.body.note, req.user.id);
    const p = res.project;
    for (const x of res.results) {
      const pr = x.profit < x.planned ? `ربح محقق ${fmt(x.profit)} د.ع (المتوقع ${fmt(x.planned)})` : `ربح ${fmt(x.profit)} د.ع`;
      bot.notifyUser(x.userId, `تم توزيع المرحلة ${res.stage} من ${p.plan_stages} لعقد «${p.name}»\n${pr}\nاسترداد من رأس المال: ${fmt(x.capital)} د.ع\nأُضيف ${fmt(x.profit + x.capital)} د.ع إلى رصيدك.${res.last ? '\n\nاكتمل العقد ✅' : ''}`, '/invest');
    }
    return { ok: true, investors: res.results.length, last: res.last };
  }));

  r.post('/projects/:id/stages/:stage/defer', wrap((req) => {
    const res = contracts.defer(Number(req.params.id), Number(req.params.stage), req.body.note, req.user.id);
    for (const u of res.users) bot.notifyUser(u, `تأجيل المرحلة ${res.stage} لعقد «${res.project.name}»\nالسبب: ${res.note}\nرصيدك المستثمر لم يتغير، وسيصلك إشعار عند التوزيع.`, '/invest');
    return { ok: true, investors: res.users.length };
  }));

  r.post('/projects/:id/settle', wrap((req) => {
    const pct = Number(req.body.percent);
    if (!Number.isFinite(pct) || pct < -100 || pct > 1000) bad('نسبة غير صالحة');
    const { project, results } = fin.settleProject(Number(req.params.id), pct, req.user.id);
    for (const x of results) {
      const word = x.pnl >= 0 ? `ربح ${fmt(x.pnl)}` : `خسارة ${fmt(-x.pnl)}`;
      bot.notifyUser(x.userId, `تمت تسوية مشروع «${project.name}».\nالمستثمر: ${fmt(x.amount)} د.ع\nالنتيجة: ${word} د.ع\nأُضيف ${fmt(x.result)} د.ع إلى رصيدك.`);
    }
    return { ok: true, investors: results.length };
  }));

  // ---------- المهام ----------
  r.get('/tasks', wrap(() => db.prepare(`SELECT t.*,
    (SELECT COUNT(*) FROM task_submissions s WHERE s.task_id=t.id AND s.status!='rejected') taken,
    (SELECT COUNT(*) FROM task_submissions s WHERE s.task_id=t.id AND s.status='review') in_review
    FROM tasks t ORDER BY t.id DESC`).all()));

  r.post('/tasks', wrap(async (req) => {
    const b = req.body;
    const t = { title: String(b.title || '').trim(), client: b.client || null, description: String(b.description || '').trim(),
      requirements: b.requirements || null, proof_required: b.proof_required || null,
      reward: int(b.reward), seats: int(b.seats) || 10, duration_hours: int(b.duration_hours) || 24,
      audience: b.audience === 'vip' ? 'vip' : 'all',
      link: String(b.link || '').trim() || null,
      link_label: String(b.link_label || '').trim().slice(0, 40) || null };
    if (!t.title || !t.description) bad('العنوان والوصف مطلوبان');
    if (!t.reward || t.reward <= 0) bad('المكافأة غير صالحة');
    if (t.link) {
      if (t.link.length > 500) bad('الرابط طويل جداً');
      try { const u = new URL(t.link); if (u.protocol !== 'https:') throw 0; } catch (e) { bad('الرابط يجب أن يبدأ بـ https://'); }
    }
    if (!t.link) t.link_label = null;
    const res = db.prepare(`INSERT INTO tasks (title,client,description,requirements,proof_required,reward,seats,duration_hours,audience,link,link_label)
      VALUES (@title,@client,@description,@requirements,@proof_required,@reward,@seats,@duration_hours,@audience,@link,@link_label)`).run(t);
    audit({ actor: req.user.id, action: 'task_created', after: { id: res.lastInsertRowid, title: t.title, reward: t.reward, link: t.link } });
    let sent = 0;
    if (b.notify) sent = await bot.broadcast(`🆕 مهمة ${t.audience === 'vip' ? 'VIP ' : ''}جديدة: ${t.title}\nالمكافأة: ${fmt(t.reward)} د.ع · المقاعد: ${t.seats}`, `/tasks/${res.lastInsertRowid}`, t.audience === 'vip',
      t.link ? { text: t.link_label || 'فتح رابط المهمة', url: t.link } : null);
    return { ok: true, id: res.lastInsertRowid, sent };
  }));

  // تعديل رابط مهمة منشورة (أو حذفه بإرسال قيمة فارغة)
  r.post('/tasks/:id/link', wrap((req) => {
    const id = Number(req.params.id);
    const t = db.prepare('SELECT id, link FROM tasks WHERE id=?').get(id);
    if (!t) bad('المهمة غير موجودة');
    const link = String(req.body.link || '').trim() || null;
    const label = link ? (String(req.body.link_label || '').trim().slice(0, 40) || null) : null;
    if (link) { try { const u = new URL(link); if (u.protocol !== 'https:') throw 0; } catch (e) { bad('الرابط يجب أن يبدأ بـ https://'); } }
    db.prepare('UPDATE tasks SET link=?, link_label=? WHERE id=?').run(link, label, id);
    audit({ actor: req.user.id, action: 'task_link', before: { link: t.link }, after: { id, link } });
    return { ok: true };
  }));

  r.post('/tasks/:id/status', wrap((req) => {
    const status = req.body.status === 'closed' ? 'closed' : 'open';
    db.prepare('UPDATE tasks SET status=? WHERE id=?').run(status, Number(req.params.id));
    audit({ actor: req.user.id, action: 'task_status', after: { id: Number(req.params.id), status } });
    return { ok: true };
  }));

  r.get('/submissions', wrap(() => db.prepare(`SELECT s.id, s.proof_text, s.proof_path IS NOT NULL has_file, s.submitted_at, t.title, t.reward,
    u.id user_id, u.full_name, u.first_name FROM task_submissions s JOIN tasks t ON t.id=s.task_id JOIN users u ON u.id=s.user_id
    WHERE s.status='review' ORDER BY s.submitted_at`).all()));

  r.get('/submissions/:id/file', (req, res) => {
    const s = db.prepare('SELECT proof_path FROM task_submissions WHERE id=?').get(req.params.id);
    if (!s?.proof_path) return res.status(404).end();
    res.sendFile(s.proof_path);
  });

  r.post('/submissions/:id/:decision', wrap((req) => {
    const ok = req.params.decision === 'accept';
    const s = ok ? fin.acceptTask(Number(req.params.id), req.user.id) : fin.rejectTask(Number(req.params.id), req.user.id);
    bot.afterTask(s, ok);
    return { ok: true };
  }));

  // ---------- سحوبات المنصة السابقة ----------
  const SOURCE = () => process.env.EXTERNAL_SOURCE_NAME || 'المنصة السابقة';
  r.post('/external-payouts', wrap(async (req) => {
    const b = req.body;
    const row = imp.insertOne({ name: b.name, amount: b.amount, method: b.method, receipt: b.receipt,
      paidAt: b.time ? imp.parseBaghdadDate(b.time) : imp.nowSql() }, req.user.id, SOURCE());
    await bot.publishPayouts([row], `سحب منفّذ — ${SOURCE()}`);
    return { ok: true };
  }));

  r.post('/external-payouts/csv', csvUpload.single('file'), wrap(async (req) => {
    if (!req.file) bad('اختر ملف CSV');
    const res = imp.importCsv(req.file.buffer.toString('utf8'), req.user.id, SOURCE());
    const today = new Date().toLocaleDateString('ar-IQ', { timeZone: 'Asia/Baghdad', day: 'numeric', month: 'long', year: 'numeric' });
    await bot.publishPayouts(res.rows, `سحوبات الأعضاء المنفّذة — ${SOURCE()}\nتاريخ النشر: ${today}`);
    return { imported: res.imported, errors: res.errors };
  }));

  // ---------- مكافآت النشاط ----------
  r.get('/activity', wrap(() => activity.adminView()));
  r.put('/activity', wrap(() => bad('مكافآت النشاط اليومية متوقفة منذ الإصدار 3.4، واستُبدلت بالعقود الاستثمارية')));

  // ---------- سجل التدقيق ----------
  r.get('/audit', wrap(() => db.prepare(`SELECT a.id, a.actor_id, a.action, a.target_user_id, a.created_at, u.first_name actor_name
    FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 100`).all()));

  return r;
}

module.exports = { adminRouter };
