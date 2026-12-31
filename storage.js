// تنظيف مساحة الـ Volume دون المساس بالأرصدة أو بيانات الأعضاء.
// ما يُحذف فقط:
//  1) صور إثبات المهام التي راجعها المشرف (مقبولة أو مرفوضة) وأقدم من عدد أيام محدد.
//     المكافأة أُضيفت للرصيد عند القبول، ونسخة من الصورة وصلت للمشرفين في تيليغرام.
//  2) ملفات في مجلد uploads لا تشير إليها أي مهمة (بقايا رفع فاشل).
//  3) بقايا نسخ /backup اليدوية التي لم تُحذف.
// ثم يُفرَّغ ملف -wal المؤقت إلى القاعدة.
const fs = require('fs');
const path = require('path');
const { db, dataDir, diskInfo, audit } = require('./db');

const uploadDir = path.join(dataDir, 'uploads');
const size = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };
const MB = (n) => Math.round((n / 1048576) * 10) / 10;

function report() {
  let uploads = 0, files = 0;
  try { for (const f of fs.readdirSync(uploadDir)) { uploads += size(path.join(uploadDir, f)); files++; } } catch (e) {}
  const pending = db.prepare("SELECT COUNT(*) c FROM task_submissions WHERE status='review' AND proof_path IS NOT NULL").get().c;
  return { ...diskInfo(), uploads_mb: MB(uploads), upload_files: files, pending_proofs: pending };
}

function cleanup({ days = 7, actor = null } = {}) {
  let freed = 0, proofs = 0, orphans = 0;
  const rows = db.prepare(`SELECT id, proof_path FROM task_submissions
    WHERE proof_path IS NOT NULL AND status IN ('accepted','rejected')
      AND COALESCE(submitted_at, started_at) <= datetime('now', ?)`).all(`-${Math.max(0, days)} days`);
  const clear = db.prepare('UPDATE task_submissions SET proof_path=NULL WHERE id=?');
  for (const r of rows) {
    freed += size(r.proof_path);
    try { fs.unlinkSync(r.proof_path); } catch (e) {}
    clear.run(r.id); proofs++;
  }
  // ملفات لا تخص أي مهمة، وعمرها أكثر من ساعة (حتى لا نلمس رفعاً جارياً)
  const used = new Set(db.prepare('SELECT proof_path p FROM task_submissions WHERE proof_path IS NOT NULL').all().map((r) => path.resolve(r.p)));
  try {
    for (const f of fs.readdirSync(uploadDir)) {
      const full = path.resolve(uploadDir, f);
      if (used.has(full)) continue;
      const st = fs.statSync(full);
      if (st.isFile() && Date.now() - st.mtimeMs > 3600e3) { freed += st.size; fs.unlinkSync(full); orphans++; }
    }
  } catch (e) {}
  try {
    const bdir = path.join(dataDir, 'backups');
    for (const f of fs.readdirSync(bdir)) if (f.startsWith('manual-')) { freed += size(path.join(bdir, f)); fs.unlinkSync(path.join(bdir, f)); }
  } catch (e) {}
  const walBefore = size(path.join(dataDir, 'thiqa_v2.db-wal'));
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) {}
  freed += Math.max(0, walBefore - size(path.join(dataDir, 'thiqa_v2.db-wal')));
  const out = { freed_mb: MB(freed), proofs, orphans };
  if (actor || proofs || orphans) audit({ actor, action: 'storage_cleanup', after: out });
  return out;
}

// تنظيف تلقائي عند التشغيل ثم كل 24 ساعة
function schedule() {
  const days = Math.max(0, parseInt(process.env.PROOF_KEEP_DAYS, 10) || 7);
  const run = () => {
    try {
      const r = cleanup({ days });
      if (r.proofs || r.orphans || r.freed_mb) console.log(`🧹 تنظيف المساحة: ${r.freed_mb}MB (${r.proofs} صورة إثبات، ${r.orphans} ملف زائد)`);
    } catch (e) { console.error('✖ التنظيف:', e.message); }
  };
  run();
  setInterval(run, 24 * 3600e3).unref();
}

module.exports = { report, cleanup, schedule };
