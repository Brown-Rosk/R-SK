'use strict';
// Field portal (phone browser): weekly timesheet grid, SWMS sign-off per job, licences with expiry.
// Managers: SWMS upload per job and sign-off matrix, licence register with verification, expiry warnings.
const A = require('../auth');
const { HttpError } = require('../http');
const TZ = require('../tz');
const { costEntry, costRow, weekStart, LEAVE } = require('./people');

const LICENCE_TYPES = ['White Card (CPCCWHS1001)', 'Electrical licence', 'Plumbing / fire protection licence', 'Working at heights', 'EWP (yellow card / HRWL WP)', 'Confined space', 'Forklift (HRWL LF)', 'First aid', 'Driver licence', 'Asbestos awareness', 'Test & tag', 'Other'];
const WARN_DAYS = 60;
const todayFor = (ctx) => TZ.todayIn(TZ.tzFor(ctx.branch));
const r2 = (n) => Math.round(n * 100) / 100;

function licenceStatus(expires, today) { if (!expires) return 'valid'; if (expires < today) return 'expired'; const d = Math.round((Date.parse(expires) - Date.parse(today)) / 86400000); return d <= WARN_DAYS ? 'expiring' : 'valid'; }
function daysTo(expires, today) { return expires ? Math.round((Date.parse(expires) - Date.parse(today)) / 86400000) : null; }

// SWMS a user still has to sign before working on a job (required, active, latest version not signed)
function unsignedFor(db, userId, projectId) {
  return db.prepare(`SELECT s.id, s.title, s.version FROM swms s WHERE s.project_id = ? AND s.active = 1 AND s.required = 1
    AND NOT EXISTS (SELECT 1 FROM swms_signoffs g WHERE g.swms_id = s.id AND g.user_id = ? AND g.version = s.version)`).all(projectId, userId);
}

module.exports = (r) => {
  const { saveFile, filesFor } = require('./site');
  r.get('/api/meta/licences', (ctx) => ({ types: LICENCE_TYPES, warn_days: WARN_DAYS }));

  // ---------- Weekly timesheet grid ----------
  // Rows = job; cells = hours per day. Only "manual" entries (no start time) are managed here; signed-in entries are shown read-only.
  r.get('/api/timesheets/week', A.requireBranch, (ctx) => {
    const ws = ctx.query.week || weekStart(todayFor(ctx));
    const s = A.projectScope(ctx);
    const jobs = ctx.db.prepare(`SELECT p.id, p.number, p.name FROM projects p WHERE ${s.sql} AND p.status = 'live' ORDER BY p.number`).all(...s.params);
    const entries = ctx.db.prepare(`SELECT t.*, p.number project_number FROM timesheet_entries t LEFT JOIN projects p ON p.id = t.project_id WHERE t.user_id = ? AND t.work_date >= ? AND t.work_date < date(?, '+7 days') ORDER BY t.work_date`).all(ctx.user.id, ws, ws);
    const days = [...Array(7)].map((_, i) => { const d = new Date(ws + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + i); return d.toISOString().slice(0, 10); });
    const manual = entries.filter(e => !e.start_time); const clocked = entries.filter(e => e.start_time).map(e => { const { rate_used, cost, ...rest } = e; return rest; }); // no rates to the worker
    const rows = {}; for (const e of manual) { const key = `${e.entry_type || 'work'}|${e.project_id || 0}|${e.pay_class || 'nt'}`; const row = rows[key] = rows[key] || { key, entry_type: e.entry_type || 'work', project_id: e.project_id, project_number: e.project_number, pay_class: e.pay_class || 'nt', hours: {}, status: {}, ids: {} }; row.hours[e.work_date] = (row.hours[e.work_date] || 0) + e.hours; row.status[e.work_date] = e.status; row.ids[e.work_date] = e.id; }
    const attachments = ctx.db.prepare('SELECT a.*, f.id file_id, f.name file_name FROM timesheet_attachments a LEFT JOIN files f ON f.entity = ? AND f.entity_id = a.id WHERE a.user_id = ? AND a.week_start = ? ORDER BY a.id').all('tscert', ctx.user.id, ws);
    const locked = entries.some(e => ['submitted', 'approved'].includes(e.status));
    const unsigned = {}; for (const j of jobs) { const u = unsignedFor(ctx.db, ctx.user.id, j.id); if (u.length) unsigned[j.id] = u; }
    return { week_start: ws, days, jobs, rows: Object.values(rows), clocked, locked, submitted: entries.filter(e => e.status === 'submitted').length, approved: entries.filter(e => e.status === 'approved').length,
      totals: days.map(d => entries.filter(e => e.work_date === d).reduce((t, e) => t + e.hours, 0)), week_hours: entries.reduce((t, e) => t + e.hours, 0), unsigned_swms: unsigned, today: todayFor(ctx), leave_types: LEAVE, pay_classes: { nt: 'Normal time', t15: 'Time and a half', dt: 'Double time' }, attachments };
  });
  // Save the grid: body { week, rows: [{ project_id, hours: { 'YYYY-MM-DD': h } }] }. Replaces this week's open manual entries.
  r.put('/api/timesheets/week', A.requireBranch, (ctx) => {
    const ws = ctx.body.week || weekStart(todayFor(ctx)); const db = ctx.db;
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id);
    const s = A.projectScope(ctx); const allowed = new Set(db.prepare(`SELECT p.id FROM projects p WHERE ${s.sql}`).all(...s.params).map(p => p.id));
    const rows = (ctx.body.rows || []).map(x => ({ ...x, entry_type: LEAVE[x.entry_type] ? x.entry_type : 'work', pay_class: ['nt', 't15', 'dt'].includes(x.pay_class) ? x.pay_class : 'nt' })).filter(x => x.entry_type !== 'work' || allowed.has(Number(x.project_id)));
    const blocked = []; for (const x of rows) { if (x.entry_type === 'work' && Object.values(x.hours || {}).some(h => +h > 0) && unsignedFor(db, ctx.user.id, Number(x.project_id)).length) blocked.push(Number(x.project_id)); }
    if (blocked.length) throw new HttpError(409, 'Sign the SWMS for each job before recording hours on it');
    db.exec('BEGIN');
    try {
      db.prepare("DELETE FROM timesheet_entries WHERE user_id = ? AND start_time IS NULL AND status IN ('open','rejected') AND work_date >= ? AND work_date < date(?, '+7 days')").run(ctx.user.id, ws, ws);
      const ins = db.prepare('INSERT INTO timesheet_entries (user_id, project_id, work_date, start_time, end_time, break_min, hours, ordinary_hours, ot1_hours, ot2_hours, rate_used, cost, status, entry_type, pay_class) VALUES (?,?,?,NULL,NULL,0,?,?,?,?,?,?,?,?,?)');
      let n = 0;
      for (const x of rows) for (const [date, h] of Object.entries(x.hours || {})) { const hours = Math.min(24, Math.max(0, +h || 0)); if (!hours || date < ws || date >= addDays(ws, 7)) continue;
        const pid = x.entry_type === 'work' ? Number(x.project_id) : null;
        if (db.prepare("SELECT 1 FROM timesheet_entries WHERE user_id = ? AND project_id IS ? AND work_date = ? AND start_time IS NULL AND status IN ('submitted','approved') AND entry_type = ? AND COALESCE(pay_class,'nt') = ?").get(ctx.user.id, pid, date, x.entry_type, x.pay_class)) continue; // locked cell stays
        const c = costRow(db, ctx, user, { work_date: date, hours, entry_type: x.entry_type, pay_class: x.entry_type === 'work' ? x.pay_class : null }); ins.run(ctx.user.id, pid, date, hours, c.ordinary_hours, c.ot1_hours, c.ot2_hours, c.rate_used, c.cost, 'open', x.entry_type, x.entry_type === 'work' ? x.pay_class : null); n++; }
      db.exec('COMMIT'); A.audit(ctx, 'timesheet.week', 'user', ctx.user.id, { week: ws, cells: n }); return { ok: true, saved: n };
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  });
  // Medical certificate (or other evidence) for the week. Body { week, kind: 'sick', work_date?, note?, file }
  r.post('/api/timesheets/attachments', A.requireBranch, (ctx) => {
    const b = ctx.body; const ws = b.week || weekStart(todayFor(ctx)); if (!b.file || !b.file.data) throw new HttpError(400, 'Attach a photo or PDF');
    const info = ctx.db.prepare('INSERT INTO timesheet_attachments (user_id, week_start, kind, work_date, note) VALUES (?,?,?,?,?)').run(ctx.user.id, ws, b.kind || 'sick', b.work_date || null, String(b.note || '').trim() || null);
    const id = Number(info.lastInsertRowid); saveFile(ctx, 'tscert', id, b.file); A.audit(ctx, 'timesheet.attachment', 'user', ctx.user.id, { week: ws, kind: b.kind }); ctx.status = 201; return { id };
  });
  r.delete('/api/timesheets/attachments/:id', A.requireBranch, (ctx) => { const a = ctx.db.prepare('SELECT * FROM timesheet_attachments WHERE id = ? AND user_id = ?').get(Number(ctx.params.id), ctx.user.id); if (!a) throw new HttpError(404, 'Not found'); ctx.db.prepare('DELETE FROM timesheet_attachments WHERE id = ?').run(a.id); return { ok: true }; });
  function addDays(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

  // ---------- SWMS ----------
  // Manager: SWMS per job. Body { title, version, summary, required, file: {name, mime, data} }
  r.get('/api/projects/:id/swms', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id);
    const list = ctx.db.prepare('SELECT s.*, u.name created_by_name, (SELECT COUNT(*) FROM swms_signoffs g WHERE g.swms_id = s.id AND g.version = s.version) signed_n FROM swms s LEFT JOIN users u ON u.id = s.created_by WHERE s.project_id = ? ORDER BY s.active DESC, s.title').all(p.id)
      .map(s => ({ ...s, files: filesFor(ctx.db, 'swms', s.id), my_signoff: ctx.db.prepare('SELECT signed_at, signed_name FROM swms_signoffs WHERE swms_id = ? AND user_id = ? AND version = ?').get(s.id, ctx.user.id, s.version) || null }));
    const crew = ['branch_manager', 'pm', 'supervisor', 'finance'].includes(ctx.role) || ctx.user.is_group_admin ? ctx.db.prepare(`SELECT DISTINCT u.id, u.name, u.initials, u.trade, bm.role FROM project_access pa JOIN users u ON u.id = pa.user_id JOIN branch_members bm ON bm.user_id = u.id AND bm.branch_id = ? WHERE pa.project_id = ? AND u.active = 1 ORDER BY u.name`).all(ctx.branch.id, p.id) : [];
    const matrix = crew.length ? ctx.db.prepare('SELECT g.swms_id, g.user_id, g.version, g.signed_at FROM swms_signoffs g JOIN swms s ON s.id = g.swms_id WHERE s.project_id = ?').all(p.id) : [];
    return { swms: list, crew, signoffs: matrix };
  });
  r.post('/api/projects/:id/swms', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    if (!['branch_manager', 'pm', 'supervisor'].includes(ctx.role) && !ctx.user.is_group_admin) throw new HttpError(403, 'Supervisors, PMs and Branch Managers manage SWMS');
    const b = ctx.body; const title = String(b.title || '').trim(); if (!title) throw new HttpError(400, 'Title required');
    const info = ctx.db.prepare('INSERT INTO swms (project_id, title, version, summary, required, active, created_by) VALUES (?,?,?,?,?,1,?)').run(p.id, title, String(b.version || '1').trim(), String(b.summary || '').trim() || null, b.required === false ? 0 : 1, ctx.user.id);
    const id = Number(info.lastInsertRowid);
    if (b.file && b.file.data) saveFile(ctx, 'swms', id, b.file);
    A.audit(ctx, 'swms.create', 'swms', id, { project: p.number, title }); ctx.status = 201; return { id };
  });
  // New version (re-sign required) or deactivate. Body { version?, summary?, active?, file? }
  r.patch('/api/swms/:id', A.requireBranch, (ctx) => {
    const s = ctx.db.prepare('SELECT * FROM swms WHERE id = ?').get(Number(ctx.params.id)); if (!s) throw new HttpError(404, 'Not found');
    const p = A.loadProject(ctx, s.project_id); A.requireWrite(ctx, p);
    if (!['branch_manager', 'pm', 'supervisor'].includes(ctx.role) && !ctx.user.is_group_admin) throw new HttpError(403, 'Supervisors, PMs and Branch Managers manage SWMS');
    const b = ctx.body; const sets = []; const vals = [];
    if (b.version != null && String(b.version).trim() !== s.version) { sets.push('version = ?'); vals.push(String(b.version).trim()); }
    if ('summary' in b) { sets.push('summary = ?'); vals.push(String(b.summary || '').trim() || null); }
    if ('active' in b) { sets.push('active = ?'); vals.push(b.active ? 1 : 0); }
    if ('required' in b) { sets.push('required = ?'); vals.push(b.required ? 1 : 0); }
    if (sets.length) ctx.db.prepare(`UPDATE swms SET ${sets.join(', ')} WHERE id = ?`).run(...vals, s.id);
    if (b.file && b.file.data) saveFile(ctx, 'swms', s.id, b.file);
    A.audit(ctx, 'swms.update', 'swms', s.id, b.version ? { version: b.version } : {}); return { ok: true };
  });
  // Worker: everything I need to sign across my jobs
  r.get('/api/me/swms', A.requireBranch, (ctx) => {
    const s = A.projectScope(ctx);
    const rows = ctx.db.prepare(`SELECT s.*, p.number project_number, p.name project_name, g.signed_at, g.signed_name FROM swms s JOIN projects p ON p.id = s.project_id
      LEFT JOIN swms_signoffs g ON g.swms_id = s.id AND g.user_id = ? AND g.version = s.version WHERE ${s.sql} AND p.status = 'live' AND s.active = 1 ORDER BY p.number, s.title`).all(ctx.user.id, ...s.params)
      .map(x => ({ ...x, files: filesFor(ctx.db, 'swms', x.id) }));
    return { swms: rows, outstanding: rows.filter(x => x.required && !x.signed_at).length };
  });
  // Sign: body { signed_name, acknowledged: true }
  r.post('/api/swms/:id/sign', A.requireBranch, (ctx) => {
    const s = ctx.db.prepare('SELECT * FROM swms WHERE id = ? AND active = 1').get(Number(ctx.params.id)); if (!s) throw new HttpError(404, 'Not found');
    A.loadProject(ctx, s.project_id);
    const name = String(ctx.body.signed_name || '').trim(); if (!ctx.body.acknowledged || name.length < 3) throw new HttpError(400, 'Tick the acknowledgement and type your full name');
    if (name.toLowerCase().replace(/\s+/g, ' ') !== ctx.user.name.toLowerCase().replace(/\s+/g, ' ')) throw new HttpError(400, `Type your name exactly as it appears on your account: ${ctx.user.name}`);
    ctx.db.prepare('INSERT INTO swms_signoffs (swms_id, user_id, version, signed_name, signed_at, user_agent) VALUES (?,?,?,?,?,?) ON CONFLICT(swms_id, user_id, version) DO NOTHING').run(s.id, ctx.user.id, s.version, name, new Date().toISOString().slice(0, 19).replace('T', ' '), String(ctx.req.headers['user-agent'] || '').slice(0, 200));
    A.audit(ctx, 'swms.sign', 'swms', s.id, { version: s.version }); return { ok: true };
  });

  // ---------- Licences ----------
  const withStatus = (ctx, l) => ({ ...l, status: licenceStatus(l.expires_on, todayFor(ctx)), days_to_expiry: daysTo(l.expires_on, todayFor(ctx)), files: filesFor(ctx.db, 'licence', l.id) });
  r.get('/api/me/licences', A.requireUser, (ctx) => ctx.db.prepare('SELECT l.*, v.name verified_by_name FROM licences l LEFT JOIN users v ON v.id = l.verified_by WHERE l.user_id = ? ORDER BY l.expires_on IS NULL, l.expires_on').all(ctx.user.id).map(l => withStatus(ctx, l)));
  // Body { type, number, issuer, issued_on, expires_on, file: {name, mime, data} } — on own behalf, or a manager for a staff member (user_id)
  r.post('/api/licences', A.requireUser, (ctx) => {
    const b = ctx.body; let uid = ctx.user.id;
    if (b.user_id && Number(b.user_id) !== ctx.user.id) { if (!(ctx.user.is_group_admin || ['branch_manager', 'pm', 'supervisor', 'finance'].includes(ctx.role))) throw new HttpError(403, 'Only managers can add licences for others'); uid = Number(b.user_id); const u = ctx.db.prepare('SELECT 1 FROM users WHERE id = ? AND company_id = ?').get(uid, ctx.company.id); if (!u) throw new HttpError(404, 'Person not found'); }
    const type = String(b.type || '').trim(); if (!type) throw new HttpError(400, 'Licence type required');
    if (b.expires_on && !/^\d{4}-\d{2}-\d{2}$/.test(b.expires_on)) throw new HttpError(400, 'Expiry date must be YYYY-MM-DD');
    const info = ctx.db.prepare('INSERT INTO licences (company_id, user_id, type, number, issuer, issued_on, expires_on, notes) VALUES (?,?,?,?,?,?,?,?)').run(ctx.company.id, uid, type, String(b.number || '').trim() || null, String(b.issuer || '').trim() || null, b.issued_on || null, b.expires_on || null, String(b.notes || '').trim() || null);
    const id = Number(info.lastInsertRowid); if (b.file && b.file.data) saveFile(ctx, 'licence', id, b.file);
    A.audit(ctx, 'licence.add', 'licence', id, { type, user_id: uid }); ctx.status = 201; return withStatus(ctx, ctx.db.prepare('SELECT * FROM licences WHERE id = ?').get(id));
  });
  r.patch('/api/licences/:id', A.requireUser, (ctx) => {
    const l = ctx.db.prepare('SELECT * FROM licences WHERE id = ? AND company_id = ?').get(Number(ctx.params.id), ctx.company.id); if (!l) throw new HttpError(404, 'Not found');
    const mgr = ctx.user.is_group_admin || ['branch_manager', 'pm', 'supervisor', 'finance'].includes(ctx.role); const b = ctx.body;
    if (l.user_id !== ctx.user.id && !mgr) throw new HttpError(403, 'Not yours');
    if ('verified' in b) { if (!mgr) throw new HttpError(403, 'Only managers verify licences'); ctx.db.prepare('UPDATE licences SET verified_by = ?, verified_at = ? WHERE id = ?').run(b.verified ? ctx.user.id : null, b.verified ? new Date().toISOString().slice(0, 10) : null, l.id); }
    const sets = []; const vals = []; for (const k of ['type', 'number', 'issuer', 'issued_on', 'expires_on', 'notes']) if (k in b) { sets.push(`${k} = ?`); vals.push(b[k] || null); }
    if (sets.length) { if (l.verified_at && !mgr) throw new HttpError(409, 'Verified — ask your manager to change it'); ctx.db.prepare(`UPDATE licences SET ${sets.join(', ')}, verified_by = CASE WHEN ? THEN verified_by ELSE NULL END, verified_at = CASE WHEN ? THEN verified_at ELSE NULL END WHERE id = ?`).run(mgr ? 1 : 0, mgr ? 1 : 0, ...vals, l.id); }
    if (b.file && b.file.data) saveFile(ctx, 'licence', l.id, b.file);
    A.audit(ctx, 'licence.update', 'licence', l.id, b.verified != null ? { verified: !!b.verified } : {}); return withStatus(ctx, ctx.db.prepare('SELECT * FROM licences WHERE id = ?').get(l.id));
  });
  r.delete('/api/licences/:id', A.requireUser, (ctx) => {
    const l = ctx.db.prepare('SELECT * FROM licences WHERE id = ? AND company_id = ?').get(Number(ctx.params.id), ctx.company.id); if (!l) throw new HttpError(404, 'Not found');
    const mgr = ctx.user.is_group_admin || ['branch_manager', 'finance'].includes(ctx.role);
    if (!(mgr || (l.user_id === ctx.user.id && !l.verified_at))) throw new HttpError(403, 'Cannot delete a verified licence');
    ctx.db.prepare('DELETE FROM licences WHERE id = ?').run(l.id); return { ok: true };
  });
  // Register: managers see licences for people on their jobs (PM/supervisor) or the branch/company (BM/finance/directors)
  r.get('/api/licences', A.requireUser, (ctx) => {
    if (!ctx.company) throw new HttpError(403, 'Choose a company first');
    let rows;
    if (ctx.user.is_group_admin && !ctx.branch) rows = ctx.db.prepare('SELECT l.*, u.name user_name, u.initials, u.trade, v.name verified_by_name FROM licences l JOIN users u ON u.id = l.user_id LEFT JOIN users v ON v.id = l.verified_by WHERE l.company_id = ? AND u.active = 1 ORDER BY l.expires_on IS NULL, l.expires_on').all(ctx.company.id);
    else if (['branch_manager', 'finance'].includes(ctx.role) || ctx.user.is_group_admin) rows = ctx.db.prepare('SELECT l.*, u.name user_name, u.initials, u.trade, v.name verified_by_name FROM licences l JOIN users u ON u.id = l.user_id LEFT JOIN users v ON v.id = l.verified_by WHERE l.company_id = ? AND u.active = 1 AND u.id IN (SELECT user_id FROM branch_members WHERE branch_id = ?) ORDER BY l.expires_on IS NULL, l.expires_on').all(ctx.company.id, ctx.branch.id);
    else if (['pm', 'supervisor'].includes(ctx.role)) { const s = A.projectScope(ctx); rows = ctx.db.prepare(`SELECT DISTINCT l.*, u.name user_name, u.initials, u.trade, v.name verified_by_name FROM licences l JOIN users u ON u.id = l.user_id LEFT JOIN users v ON v.id = l.verified_by JOIN project_access pa ON pa.user_id = u.id JOIN projects p ON p.id = pa.project_id WHERE l.company_id = ? AND u.active = 1 AND ${s.sql} ORDER BY l.expires_on IS NULL, l.expires_on`).all(ctx.company.id, ...s.params); }
    else throw new HttpError(403, 'Managers only');
    const out = rows.map(l => withStatus(ctx, l));
    return { licences: out, warn_days: WARN_DAYS, summary: { expired: out.filter(l => l.status === 'expired').length, expiring: out.filter(l => l.status === 'expiring').length, unverified: out.filter(l => !l.verified_at).length, total: out.length } };
  });
  // Notifications feed for the signed-in person: their own expiring licences and, for managers, their crews'
  r.get('/api/me/alerts', A.requireUser, (ctx) => {
    if (!ctx.company) return { alerts: [] };
    const today = todayFor(ctx); const alerts = [];
    for (const l of ctx.db.prepare("SELECT * FROM licences WHERE user_id = ? AND expires_on IS NOT NULL AND expires_on <= date(?, '+60 days')").all(ctx.user.id, today)) { const d = daysTo(l.expires_on, today); alerts.push({ kind: 'licence', severity: d < 0 ? 'high' : d <= 14 ? 'high' : 'warn', text: d < 0 ? `Your ${l.type} expired ${-d} day${d === -1 ? '' : 's'} ago` : `Your ${l.type} expires in ${d} day${d === 1 ? '' : 's'} (${l.expires_on})`, link: '#/me/licences' }); }
    if (ctx.branch) { const out = ctx.db.prepare("SELECT COUNT(*) n FROM swms s JOIN projects p ON p.id = s.project_id JOIN project_access pa ON pa.project_id = p.id AND pa.user_id = ? WHERE s.active = 1 AND s.required = 1 AND p.status = 'live' AND NOT EXISTS (SELECT 1 FROM swms_signoffs g WHERE g.swms_id = s.id AND g.user_id = ? AND g.version = s.version)").get(ctx.user.id, ctx.user.id).n; if (out) alerts.push({ kind: 'swms', severity: 'warn', text: `${out} SWMS to sign before your next shift`, link: '#/me/safety' }); }
    return { alerts };
  });
};
module.exports.unsignedFor = unsignedFor; module.exports.licenceStatus = licenceStatus; module.exports.WARN_DAYS = WARN_DAYS;
