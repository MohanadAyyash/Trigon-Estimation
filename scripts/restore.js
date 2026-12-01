// Restore the database from a backup. STOP THE APP FIRST (Estimation-Restore.bat does it for you).
//   node --no-warnings scripts/restore.js                                  list the backups
//   node --no-warnings scripts/restore.js estimation-20261130.db           restore that one (a file name in data/backups, or a full path)
// The backup must be a healthy Trigon Estimation database, otherwise nothing is changed. The current database is kept next
// to it as estimation-before-restore-<time>.db, so a restore can itself be undone. Drawings missing from data/drawings are
// copied back from the mirror data/backups/drawings (files are content-addressed: nothing is overwritten or deleted).
const fs = require('node:fs'), path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const dir = process.env.DATA_DIR || path.join(__dirname, '..', 'data'), bk = path.join(dir, 'backups'), live = path.join(dir, 'estimation.db');
const files = fs.existsSync(bk) ? fs.readdirSync(bk).filter(f => /^estimation-\d{8}\.db$/.test(f)).sort().reverse() : [];
const arg = process.argv[2];
if (!arg) { console.log(files.length ? 'Backups (newest first):\n  ' + files.join('\n  ') : 'No backups found in ' + bk); process.exit(0); }
const src = fs.existsSync(arg) ? arg : path.join(bk, arg);
if (!fs.existsSync(src)) { console.error('Backup not found: ' + src); process.exit(1); }
try {   // the backup must be a healthy Estimation database before it replaces anything
  const d = new DatabaseSync(src, { readOnly: true });
  let okay = false, info = null;
  try {
    okay = d.prepare('PRAGMA integrity_check').get().integrity_check === 'ok'
      && d.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN ('users','tenders','settings')").get().n === 3;
    if (okay) info = { users: d.prepare('SELECT COUNT(*) n FROM users').get().n, tenders: d.prepare('SELECT COUNT(*) n FROM tenders').get().n };
  } finally { d.close(); }
  if (!okay) throw new Error('integrity check failed or not a Trigon Estimation database');
  console.log(`Backup is healthy: ${info.users} users, ${info.tenders} tenders.`);
} catch (e) { console.error('This backup cannot be used: ' + e.message); process.exit(1); }
// the app must be stopped: a write lock fails while it runs; fold the WAL in so the kept copy is complete
try { const t = new DatabaseSync(live); t.exec('BEGIN IMMEDIATE'); t.exec('ROLLBACK'); t.exec('PRAGMA wal_checkpoint(TRUNCATE)'); t.close(); }
catch (e) { if (fs.existsSync(live)) { console.error('The database is in use — stop Trigon Estimation first. (' + e.message + ')'); process.exit(1); } }
const keep = path.join(dir, `estimation-before-restore-${new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)}.db`);
if (fs.existsSync(live)) fs.copyFileSync(live, keep);
for (const x of ['-wal', '-shm']) fs.rmSync(live + x, { force: true });   // never replay an old WAL onto the restored file
fs.copyFileSync(src, live);
let back = 0;
const mirror = path.join(bk, 'drawings'), drawings = path.join(dir, 'drawings');
if (fs.existsSync(mirror)) {
  fs.mkdirSync(drawings, { recursive: true });
  for (const f of fs.readdirSync(mirror).filter(f => /^[0-9a-f]{64}\.(dxf|pdf|png|jpg)$/.test(f))) {
    if (fs.existsSync(path.join(drawings, f))) continue;
    fs.copyFileSync(path.join(mirror, f), path.join(drawings, f)); back++;
  }
}
console.log('Restored ' + path.basename(src) + (fs.existsSync(keep) ? '\nThe previous database was kept as ' + keep : '')
  + (back ? `\n${back} drawing file(s) copied back from the backup mirror.` : '') + '\nStart Trigon Estimation again.');
