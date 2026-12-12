'use strict';
// Staff records, wage-rate tables (per state × trade × classification), timesheets with clock in/out,
// weekly approval, and labour cost flowing into each job's labour cost codes.
const { HttpError } = require('../http');
const A = require('../auth');

const TRADES = ['Wet fire', 'Dry fire', 'Mechanical', 'Electrical', 'Hydraulic', 'Office'];
const EBA = require('../eba');
const EMPLOYMENT = ['wages', 'salary', 'contractor'];
const LABOUR_CODE = { fire: '20', mechanical: '20', electrical: '20', hydraulic: '20' }; // labour cost code per discipline (branch templates use 20/30)

function stateOf(ctx, branchId) { return ctx.db.prepare('SELECT code FROM branches WHERE id = ?').get(branchId)?.code; }

function upsertRate(db) {
  return db.prepare(`INSERT INTO wage_rates (company_id, state, trade, classification, base_hourly, ot_1, ot_2, sat_mult, sun_mult, daily_allowances, oncost_pct, ordinary_hours, source, effective_from, steps, allowance_per_hour, notes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(company_id, state, trade, classification) DO UPDATE SET base_hourly=excluded.base_hourly, ot_1=excluded.ot_1, ot_2=excluded.ot_2, sat_mult=excluded.sat_mult,
    sun_mult=excluded.sun_mult, daily_allowances=excluded.daily_allowances, oncost_pct=excluded.oncost_pct, ordinary_hours=excluded.ordinary_hours, source=excluded.source, effective_from=excluded.effective_from, steps=excluded.steps, allowance_per_hour=excluded.allowance_per_hour, notes=excluded.notes`);
}
function withSteps(row) { const today = new Date().toISOString().slice(0, 10); let steps = null; try { steps = row.steps ? JSON.parse(row.steps) : null; } catch (e) { steps = null; }
  const cur = EBA.currentBase(row, today); const next = steps ? EBA.nextStep(steps, today) : null; const loaded = (cur * (1 + row.oncost_pct)) + (row.allowance_per_hour || 0) + (row.daily_allowances || 0) / (row.ordinary_hours || 7.6) * (1 + row.oncost_pct);
  return { ...row, steps_list: steps, current_base: cur, next_step: next, loaded_hourly: Math.round(loaded * 100) / 100, indicative: /indicative/i.test(row.source || '') }; }
function rateFor(db, companyId, state, trade, classification, date) {
  const row = db.prepare('SELECT * FROM wage_rates WHERE company_id = ? AND state = ? AND trade = ? AND classification = ?').get(companyId, state, trade, classification)
    || db.prepare('SELECT * FROM wage_rates WHERE company_id = ? AND state = ? AND trade = ? ORDER BY base_hourly LIMIT 1').get(companyId, state, trade)
    || null;
  if (row) row.base_hourly = EBA.currentBase(row, date); // the EBA step in force on the day
  return row;
}

// Split a day's hours into ordinary / OT1 / OT2 and cost them. Salaried staff: hourly equivalent of salary (52 wks × 38 h), no OT loading.
function costEntry(db, ctx, user, e) {
  const dow = new Date(e.work_date + 'T00:00:00Z').getUTCDay();
  const state = stateOf(ctx, user.home_branch_id || ctx.branch?.id) || ctx.branch?.code;
  const rate = rateFor(db, ctx.company.id, state, user.trade || 'Wet fire', user.classification || '', e.work_date);
  const ordHours = rate ? rate.ordinary_hours : 7.6;
  let ordinary = 0, ot1 = 0, ot2 = 0;
  const h = e.hours;
  if (user.employment_type === 'salary') { ordinary = h; }
  else if (dow === 0) { ot2 = h; }
  else if (dow === 6) { ot1 = Math.min(h, 2); ot2 = Math.max(0, h - 2); } // first 2h Saturday at 1.5, then 2.0 (configurable in rate table later)
  else { ordinary = Math.min(h, ordHours); ot1 = Math.min(Math.max(0, h - ordHours), 2); ot2 = Math.max(0, h - ordHours - 2); }
  let base;
  if (user.hourly_rate_override) base = user.hourly_rate_override;
  else if (user.employment_type === 'salary' && user.annual_salary) base = user.annual_salary / (52 * 38);
  else base = rate ? rate.base_hourly : 0;
  const oncost = rate ? rate.oncost_pct : 0.32;
  const allowances = rate && user.employment_type !== 'salary' && h > 0 ? rate.daily_allowances : 0;
  const m1 = rate ? rate.ot_1 : 1.5, m2 = rate ? rate.ot_2 : 2.0;
  const siteAllow = rate && user.employment_type !== 'salary' ? h * (rate.allowance_per_hour || 0) : 0; // service / testing / site allowance per hour worked
  const wages = ordinary * base + ot1 * base * m1 + ot2 * base * m2 + allowances + siteAllow;
  const cost = wages * (1 + oncost);
  return { ordinary_hours: r2(ordinary), ot1_hours: r2(ot1), ot2_hours: r2(ot2), rate_used: r2(base), cost: r2(cost), rate_found: !!rate };
}
const r2 = (x) => Math.round(x * 100) / 100;
// Explicit rows from the weekly grid: a pay class the worker chose, or a leave type. Leave is paid at base (ordinary) except LWOP.
const LEAVE = { rdo: { label: 'RDO', paid: true }, annual: { label: 'Annual leave', paid: true }, sick: { label: 'Sick / carer\'s leave', paid: true, cert: true }, lwop: { label: 'Leave without pay', paid: false }, standdown: { label: 'Stand down (inclement weather / no work)', paid: true } };
function costRow(db, ctx, user, e) {
  const state = stateOf(ctx, user.home_branch_id || ctx.branch?.id) || ctx.branch?.code;
  const rate = rateFor(db, ctx.company.id, state, user.trade || 'Wet fire', user.classification || '');
  let base; if (user.hourly_rate_override) base = user.hourly_rate_override; else if (user.employment_type === 'salary' && user.annual_salary) base = user.annual_salary / (52 * 38); else base = rate ? rate.base_hourly : 0;
  const oncost = rate ? rate.oncost_pct : 0.32; const m1 = rate ? rate.ot_1 : 1.5, m2 = rate ? rate.ot_2 : 2.0; const h = e.hours;
  if (e.entry_type && e.entry_type !== 'work') { const paid = LEAVE[e.entry_type]?.paid; return { ordinary_hours: r2(h), ot1_hours: 0, ot2_hours: 0, rate_used: r2(base), cost: paid ? r2(h * base * (1 + oncost)) : 0, rate_found: !!rate }; }
  if (!e.pay_class) return costEntry(db, ctx, user, e);
  const allowances = rate && user.employment_type !== 'salary' && h > 0 && e.pay_class === 'nt' ? rate.daily_allowances : 0;
  const ordinary = e.pay_class === 'nt' ? h : 0, ot1 = e.pay_class === 't15' ? h : 0, ot2 = e.pay_class === 'dt' ? h : 0;
  return { ordinary_hours: r2(ordinary), ot1_hours: r2(ot1), ot2_hours: r2(ot2), rate_used: r2(base), cost: r2((ordinary * base + ot1 * base * m1 + ot2 * base * m2 + allowances) * (1 + oncost)), rate_found: !!rate };
}

function hoursBetween(start, end, breakMin) {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(':').map(Number); const [eh, em] = end.split(':').map(Number);
  let mins = (eh * 60 + em) - (sh * 60 + sm); if (mins < 0) mins += 24 * 60;
  return Math.max(0, r2((mins - (breakMin || 0)) / 60));
}

function weekStart(d) { const x = new Date(d + 'T00:00:00Z'); const day = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - day); return x.toISOString().slice(0, 10); }
const TZ = require('../tz');
function today(ctx) { return TZ.todayIn(TZ.tzFor(ctx && ctx.branch)); }
function nowHM(ctx) { return TZ.nowHMIn(TZ.tzFor(ctx && ctx.branch)); }

// Recompute labour actuals on a project's labour cost code from approved timesheets (plus open ones as "uncosted" is not included).
function syncLabour(db, projectId) {
  const p = db.prepare('SELECT id, discipline FROM projects WHERE id = ?').get(projectId); if (!p) return;
  const total = db.prepare("SELECT COALESCE(SUM(cost),0) c FROM timesheet_entries WHERE project_id = ? AND status = 'approved'").get(projectId).c;
  // Put timesheet labour into the first '*labour*' cost code; if none, create one.
  const cc = db.prepare("SELECT id FROM cost_codes WHERE project_id = ? AND name LIKE '%labour%' ORDER BY code LIMIT 1").get(projectId);
  if (cc) db.prepare('UPDATE cost_codes SET actual = ROUND(?, 2) WHERE id = ?').run(total, cc.id); // NOTE: replaces seeded placeholder actuals once real timesheets exist
  else db.prepare("INSERT INTO cost_codes (project_id, code, name, budget, committed, actual, forecast, category) VALUES (?, '20', 'Labour (timesheets)', 0, 0, ?, 0, 'labour')").run(projectId, total);
}

module.exports = (r) => {
  r.get('/api/meta/people', (ctx) => ({ trades: ctx.company ? require('../company').settings(ctx.company).trades : TRADES, employment: EMPLOYMENT }));

  // ---- staff (company-wide list for BM/finance/directors; employment fields) ----
  r.get('/api/staff', A.requireUser, (ctx) => {
    if (!ctx.company) throw new HttpError(403, 'Choose a company first');
    if (!(ctx.user.is_group_admin || ['branch_manager', 'finance'].includes(ctx.role))) throw new HttpError(403, 'Branch Manager or Finance');
    const where = ctx.user.is_group_admin && !ctx.query.branch_id ? 'u.company_id = ?' : 'u.company_id = ? AND (u.home_branch_id = ? OR u.id IN (SELECT user_id FROM branch_members WHERE branch_id = ?))';
    const params = ctx.user.is_group_admin && !ctx.query.branch_id ? [ctx.company.id] : [ctx.company.id, Number(ctx.query.branch_id || ctx.branch.id), Number(ctx.query.branch_id || ctx.branch.id)];
    return ctx.db.prepare(`SELECT u.id, u.name, u.email, u.initials, u.active, u.employment_type, u.trade, u.classification, u.home_branch_id, u.annual_salary, u.hourly_rate_override, u.mobile, u.start_date,
        b.code home_branch, (SELECT GROUP_CONCAT(role) FROM branch_members m WHERE m.user_id = u.id) roles,
        (SELECT COALESCE(SUM(hours),0) FROM timesheet_entries t WHERE t.user_id = u.id AND t.work_date >= date('now','-28 days')) hours_4w
      FROM users u LEFT JOIN branches b ON b.id = u.home_branch_id WHERE ${where} AND u.is_platform_admin = 0 ORDER BY b.code, u.name`).all(...params);
  });
  r.patch('/api/staff/:id', A.requireUser, (ctx) => {
    if (!(ctx.user.is_group_admin || ctx.role === 'branch_manager')) throw new HttpError(403, 'Branch Manager only');
    const u = ctx.db.prepare('SELECT id FROM users WHERE id = ? AND company_id = ?').get(Number(ctx.params.id), ctx.company.id); if (!u) throw new HttpError(404, 'Not found');
    const allowed = ['employment_type', 'trade', 'classification', 'home_branch_id', 'annual_salary', 'hourly_rate_override', 'mobile', 'start_date'];
    const sets = []; const vals = [];
    for (const k of allowed) if (k in ctx.body) { sets.push(`${k} = ?`); vals.push(ctx.body[k] === '' ? null : ctx.body[k]); }
    if (!sets.length) throw new HttpError(400, 'Nothing to update');
    ctx.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, u.id);
    A.audit(ctx, 'staff.update', 'user', u.id, Object.fromEntries(Object.entries(ctx.body).filter(([k]) => k !== 'annual_salary')));
    return { ok: true };
  });

  // ---- wage rates ----
  r.get('/api/rates', A.requireUser, (ctx) => {
    if (!ctx.company) throw new HttpError(403, 'Choose a company first');
    if (!(ctx.user.is_group_admin || ['branch_manager', 'finance', 'pm', 'supervisor', 'estimator'].includes(ctx.role))) throw new HttpError(403, 'Wage rates are visible to managers only');
    return ctx.db.prepare('SELECT * FROM wage_rates WHERE company_id = ? ORDER BY state, trade, base_hourly').all(ctx.company.id).map(withSteps);
  });
  r.post('/api/rates/load-eba', A.requireUser, (ctx) => {
    if (!(ctx.user.is_group_admin || ctx.role === 'branch_manager')) throw new HttpError(403, 'Directors or Branch Managers');
    const state = String((ctx.body || {}).state || 'VIC').toUpperCase(); if (state !== 'VIC') throw new HttpError(400, 'Built-in EBA tables are available for VIC only — import a CSV for other states');
    const rows = EBA.vicFireRows(); const up = upsertRate(ctx.db); let n = 0;
    for (const x of rows) { up.run(ctx.company.id, x.state, x.trade, x.classification, x.base_hourly, x.ot_1, x.ot_2, x.sat_mult, x.sun_mult, x.daily_allowances, x.oncost_pct, x.ordinary_hours, x.source, x.effective_from, x.steps, x.allowance_per_hour, x.notes); n++; }
    A.audit(ctx, 'rates.load_eba', 'company', ctx.company.id, { state, n }); return { loaded: n };
  });
  // CSV: state, trade, classification, base_hourly, effective_from [, ot_1, ot_2, sat_mult, sun_mult, daily_allowances, allowance_per_hour, oncost_pct, ordinary_hours, source]
  // Several rows for one classification with different effective_from dates become that classification's dated steps.
  r.post('/api/rates/import', A.requireUser, (ctx) => {
    if (!(ctx.user.is_group_admin || ctx.role === 'branch_manager')) throw new HttpError(403, 'Directors or Branch Managers');
    const { parseCsv, headerMap, num } = require('./projects'); const all = parseCsv(String((ctx.body || {}).csv || '')); if (all.length < 2) throw new HttpError(400, 'CSV needs a header row and at least one line'); const headers = all[0], rows = all.slice(1);
    const hm = headerMap(headers, { state: ['state', 'branch'], trade: ['trade'], classification: ['classification', 'class', 'grade', 'level'], base_hourly: ['basehourly', 'base', 'hourly', 'rate', 'hourlyrate'], effective_from: ['effectivefrom', 'from', 'date', 'effective'], ot_1: ['ot1', 'overtime1', 'timeandahalf'], ot_2: ['ot2', 'overtime2', 'doubletime'], sat_mult: ['sat', 'saturday'], sun_mult: ['sun', 'sunday'], daily_allowances: ['dailyallowances', 'allowances', 'faresandtravel', 'fares'], allowance_per_hour: ['allowanceperhour', 'siteallowance', 'perhour'], oncost_pct: ['oncost', 'oncostpct', 'oncosts'], ordinary_hours: ['ordinaryhours', 'ordhours', 'hoursperday'], source: ['source', 'agreement', 'eba'] });
    for (const k of ['state', 'trade', 'classification', 'base_hourly']) if (hm[k] == null) throw new HttpError(400, `Could not find a ${k.replace('_', ' ')} column`);
    const groups = new Map(); const problems = [];
    rows.forEach((r, i) => { const key = [String(r[hm.state]).trim().toUpperCase(), String(r[hm.trade]).trim(), String(r[hm.classification]).trim()].join('|'); const base = num(r[hm.base_hourly]); if (!(base > 0)) { problems.push(`Row ${i + 2}: base rate "${r[hm.base_hourly]}" is not a number`); return; }
      const g = groups.get(key) || { steps: [], row: r }; g.steps.push({ from: hm.effective_from != null && r[hm.effective_from] ? String(r[hm.effective_from]).trim().slice(0, 10) : '2000-01-01', base }); if (hm.effective_from == null || !r[hm.effective_from] || g.steps.length === 1) g.row = r; groups.set(key, g); });
    if (problems.length) throw new HttpError(400, problems.slice(0, 5).join('; '));
    if ((ctx.body || {}).dry_run) return { imported: groups.size, classifications: [...groups.keys()], dry_run: true };
    const up = upsertRate(ctx.db); let n = 0; const today = new Date().toISOString().slice(0, 10);
    for (const [key, g] of groups) { const [state, trade, cls] = key.split('|'); g.steps.sort((a, b) => a.from < b.from ? -1 : 1); const r = g.row; const g2 = (k, d) => hm[k] != null && r[hm[k]] !== '' && r[hm[k]] != null ? num(r[hm[k]]) : d;
      let cur = g.steps[0]; for (const st of g.steps) if (st.from <= today) cur = st;
      up.run(ctx.company.id, state, trade, cls, cur.base, g2('ot_1', 1.5), g2('ot_2', 2), g2('sat_mult', 1.5), g2('sun_mult', 2), g2('daily_allowances', 0), g2('oncost_pct', 0.32), g2('ordinary_hours', 7.6), hm.source != null && r[hm.source] ? String(r[hm.source]) : `Imported by ${ctx.user.name}`, cur.from, JSON.stringify(g.steps), g2('allowance_per_hour', 0), null); n++; }
    A.audit(ctx, 'rates.import', 'company', ctx.company.id, { n }); return { imported: n, classifications: [...groups.keys()] };
  });
  r.put('/api/rates', A.requireUser, (ctx) => {
    if (!(ctx.user.is_group_admin || ctx.role === 'branch_manager')) throw new HttpError(403, 'Directors or Branch Managers');
    const up = upsertRate(ctx.db);
    for (const x of ctx.body.rates || []) { if (!x.state || !x.trade || !x.classification) continue; const old = ctx.db.prepare('SELECT * FROM wage_rates WHERE company_id = ? AND state = ? AND trade = ? AND classification = ?').get(ctx.company.id, x.state.toUpperCase(), x.trade, x.classification);
      const keepSteps = old && old.steps && Math.abs(EBA.currentBase(old) - (+x.base_hourly || 0)) < 0.005; // base untouched: keep the dated steps and source
      up.run(ctx.company.id, x.state.toUpperCase(), x.trade, x.classification, +x.base_hourly || 0, +x.ot_1 || 1.5, +x.ot_2 || 2, +x.sat_mult || 1.5, +x.sun_mult || 2, +x.daily_allowances || 0, +x.oncost_pct || 0.32, +x.ordinary_hours || 7.6, keepSteps ? old.source : (x.source || null), keepSteps ? old.effective_from : (x.effective_from || null), keepSteps ? old.steps : null, x.allowance_per_hour != null ? +x.allowance_per_hour || 0 : (old ? old.allowance_per_hour : 0), old ? old.notes : null); }
    if (ctx.body.delete_ids?.length) ctx.db.prepare(`DELETE FROM wage_rates WHERE company_id = ? AND id IN (${ctx.body.delete_ids.map(() => '?').join(',')})`).run(ctx.company.id, ...ctx.body.delete_ids);
    A.audit(ctx, 'rates.update', 'company', ctx.company.id, { n: (ctx.body.rates || []).length });
    return ctx.db.prepare('SELECT * FROM wage_rates WHERE company_id = ? ORDER BY state, trade, base_hourly').all(ctx.company.id).map(withSteps);
  });

  // ---- my timesheet: today + this week, clock in/out ----
  function myJobs(ctx) { const s = A.projectScope(ctx); return ctx.db.prepare(`SELECT p.id, p.number, p.name FROM projects p WHERE ${s.sql} AND p.status = 'live' ORDER BY p.number`).all(...s.params); }
  function week(ctx, userId, ws) {
    return ctx.db.prepare(`SELECT t.*, p.number project_number, p.name project_name FROM timesheet_entries t LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.user_id = ? AND t.work_date >= ? AND t.work_date < date(?, '+7 days') ORDER BY t.work_date, t.start_time`).all(userId, ws, ws);
  }
  r.get('/api/timesheets/me', A.requireBranch, (ctx) => {
    const ws = ctx.query.week || weekStart(today(ctx));
    const open = ctx.db.prepare("SELECT t.*, p.number project_number FROM timesheet_entries t JOIN projects p ON p.id = t.project_id WHERE t.user_id = ? AND t.start_time IS NOT NULL AND t.end_time IS NULL AND t.status = 'open' ORDER BY t.id DESC LIMIT 1").get(ctx.user.id);
    const me = ctx.db.prepare('SELECT employment_type, trade, classification FROM users WHERE id = ?').get(ctx.user.id);
    // Workers never receive their rate or the costed value of their time — that is payroll's and the PM's view, not the timesheet's.
    const strip = (e) => { const { rate_used, cost, ...rest } = e; return rest; };
    return { week_start: ws, jobs: myJobs(ctx), entries: week(ctx, ctx.user.id, ws).map(strip), clocked_in: open ? strip(open) : null, me, today: today(ctx), now: nowHM(ctx) };
  });
  r.post('/api/timesheets/clock-in', A.requireBranch, (ctx) => {
    const pid = Number(ctx.body.project_id);
    A.loadProject(ctx, pid); // must be a job they can see
    if (ctx.db.prepare("SELECT 1 FROM timesheet_entries WHERE user_id = ? AND start_time IS NOT NULL AND end_time IS NULL AND status = 'open'").get(ctx.user.id)) throw new HttpError(409, 'Already signed in — sign out first');
    const unsigned = require('./field').unsignedFor(ctx.db, ctx.user.id, pid); if (unsigned.length) { const e = new HttpError(409, `Sign the SWMS first: ${unsigned.map(u => u.title).join(', ')}`); e.data = { swms: unsigned }; throw e; }
    const info = ctx.db.prepare('INSERT INTO timesheet_entries (user_id, project_id, cost_code, work_date, start_time, notes) VALUES (?,?,?,?,?,?)').run(ctx.user.id, pid, ctx.body.cost_code || null, ctx.body.date || today(ctx), ctx.body.time || nowHM(ctx), ctx.body.notes || null);
    A.audit(ctx, 'timesheet.clock_in', 'timesheet', Number(info.lastInsertRowid), { project_id: pid });
    return { ok: true, id: Number(info.lastInsertRowid) };
  });
  r.post('/api/timesheets/clock-out', A.requireBranch, (ctx) => {
    const e = ctx.db.prepare("SELECT * FROM timesheet_entries WHERE user_id = ? AND start_time IS NOT NULL AND end_time IS NULL AND status = 'open' ORDER BY id DESC LIMIT 1").get(ctx.user.id);
    if (!e) throw new HttpError(409, 'Not signed in');
    const user = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id);
    const end = ctx.body.time || nowHM(ctx); const brk = ctx.body.break_min ?? 30;
    const hours = hoursBetween(e.start_time, end, brk);
    const c = costEntry(ctx.db, ctx, user, { ...e, hours });
    ctx.db.prepare('UPDATE timesheet_entries SET end_time = ?, break_min = ?, hours = ?, ordinary_hours = ?, ot1_hours = ?, ot2_hours = ?, rate_used = ?, cost = ?, notes = COALESCE(?, notes) WHERE id = ?')
      .run(end, brk, hours, c.ordinary_hours, c.ot1_hours, c.ot2_hours, c.rate_used, c.cost, ctx.body.notes || null, e.id);
    A.audit(ctx, 'timesheet.clock_out', 'timesheet', e.id, { hours });
    return { ok: true, hours, rate_found: c.rate_found }; // no cost in the reply
  });
  // Manual entry / edit (own, while open or rejected). Body: project_id, work_date, start_time, end_time, break_min, notes
  r.post('/api/timesheets/entries', A.requireBranch, (ctx) => {
    const b = ctx.body; const pid = Number(b.project_id); A.loadProject(ctx, pid);
    const user = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(ctx.user.id);
    const hours = b.hours != null ? +b.hours : hoursBetween(b.start_time, b.end_time, b.break_min ?? 30);
    const c = costEntry(ctx.db, ctx, user, { work_date: b.work_date, hours });
    const info = ctx.db.prepare('INSERT INTO timesheet_entries (user_id, project_id, cost_code, work_date, start_time, end_time, break_min, hours, ordinary_hours, ot1_hours, ot2_hours, rate_used, cost, notes, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(ctx.user.id, pid, b.cost_code || null, b.work_date, b.start_time || null, b.end_time || null, b.break_min ?? 30, hours, c.ordinary_hours, c.ot1_hours, c.ot2_hours, c.rate_used, c.cost, b.notes || null, 'open');
    return { ok: true, id: Number(info.lastInsertRowid), hours };
  });
  r.delete('/api/timesheets/entries/:id', A.requireBranch, (ctx) => {
    const e = ctx.db.prepare('SELECT * FROM timesheet_entries WHERE id = ?').get(Number(ctx.params.id)); if (!e) throw new HttpError(404, 'Not found');
    const mine = e.user_id === ctx.user.id; const mgr = ['branch_manager', 'pm', 'supervisor', 'group_admin'].includes(ctx.role);
    if (!(mine || mgr) || e.status === 'approved') throw new HttpError(403, 'Cannot delete');
    ctx.db.prepare('DELETE FROM timesheet_entries WHERE id = ?').run(e.id); return { ok: true };
  });
  r.post('/api/timesheets/submit', A.requireBranch, (ctx) => {
    const ws = ctx.body.week || weekStart(today(ctx));
    const n = ctx.db.prepare("UPDATE timesheet_entries SET status = 'submitted' WHERE user_id = ? AND status = 'open' AND NOT (start_time IS NOT NULL AND end_time IS NULL) AND work_date >= ? AND work_date < date(?, '+7 days')").run(ctx.user.id, ws, ws).changes;
    A.audit(ctx, 'timesheet.submit', 'user', ctx.user.id, { week: ws, entries: n });
    return { ok: true, submitted: n };
  });

  // ---- approvals (PM / supervisor on their jobs; BM on all) ----
  r.get('/api/timesheets/approvals', A.requireRole('branch_manager', 'pm', 'supervisor', 'finance'), (ctx) => {
    const s = A.projectScope(ctx);
    const ws = ctx.query.week || weekStart(today(ctx));
    const peopleSql = A.seesWholeBranch(ctx) ? 'SELECT user_id FROM branch_members WHERE branch_id = ?' : `SELECT pa.user_id FROM project_access pa JOIN projects p ON p.id = pa.project_id WHERE ${s.sql}`;
    const peopleParams = A.seesWholeBranch(ctx) ? [ctx.branch.id] : s.params;
    const rows = ctx.db.prepare(`SELECT t.*, u.name user_name, u.initials, u.employment_type, u.trade, p.number project_number, p.name project_name FROM timesheet_entries t
      JOIN users u ON u.id = t.user_id LEFT JOIN projects p ON p.id = t.project_id
      WHERE ((t.project_id IS NOT NULL AND ${s.sql}) OR (t.project_id IS NULL AND t.user_id IN (${peopleSql}))) AND t.work_date >= ? AND t.work_date < date(?, '+7 days') AND NOT (t.start_time IS NOT NULL AND t.end_time IS NULL)
      ORDER BY u.name, t.work_date, t.start_time`).all(...s.params, ...peopleParams, ws, ws);
    const certs = ctx.db.prepare('SELECT a.*, f.id file_id, f.name file_name FROM timesheet_attachments a LEFT JOIN files f ON f.entity = ? AND f.entity_id = a.id WHERE a.week_start = ?').all('tscert', ws);
    const byUser = {}; rows.forEach(t => { const g = byUser[t.user_id] = byUser[t.user_id] || { user_id: t.user_id, user_name: t.user_name, initials: t.initials, trade: t.trade, employment_type: t.employment_type, entries: [], hours: 0, ot: 0, cost: 0, submitted: 0, approved: 0, open: 0 }; g.entries.push(t); g.hours += t.hours; g.ot += t.ot1_hours + t.ot2_hours; g.cost += t.cost; g[t.status === 'submitted' ? 'submitted' : t.status === 'approved' ? 'approved' : 'open']++; });
    Object.values(byUser).forEach(g => g.attachments = certs.filter(c => c.user_id === g.user_id));
    return { week_start: ws, people: Object.values(byUser), leave_types: LEAVE };
  });
  r.post('/api/timesheets/approve', A.requireRole('branch_manager', 'pm', 'supervisor'), (ctx) => {
    const ids = (ctx.body.ids || []).map(Number); if (!ids.length) throw new HttpError(400, 'ids required');
    const s = A.projectScope(ctx);
    const peopleSql = A.seesWholeBranch(ctx) ? 'SELECT user_id FROM branch_members WHERE branch_id = ?' : `SELECT pa.user_id FROM project_access pa JOIN projects p ON p.id = pa.project_id WHERE ${s.sql}`;
    const peopleParams = A.seesWholeBranch(ctx) ? [ctx.branch.id] : s.params;
    const ok = ctx.db.prepare(`SELECT t.id, t.project_id FROM timesheet_entries t LEFT JOIN projects p ON p.id = t.project_id WHERE ((t.project_id IS NOT NULL AND ${s.sql}) OR (t.project_id IS NULL AND t.user_id IN (${peopleSql}))) AND t.id IN (${ids.map(() => '?').join(',')}) AND t.status IN ('submitted','open') AND NOT (t.start_time IS NOT NULL AND t.end_time IS NULL)`).all(...s.params, ...peopleParams, ...ids);
    const act = ctx.body.action === 'reject' ? 'rejected' : 'approved';
    const upd = ctx.db.prepare("UPDATE timesheet_entries SET status = ?, approved_by = ?, approved_at = datetime('now') WHERE id = ?");
    ok.forEach(t => upd.run(act, ctx.user.id, t.id));
    new Set(ok.map(t => t.project_id)).forEach(pid => syncLabour(ctx.db, pid));
    A.audit(ctx, `timesheet.${act}`, 'timesheet', null, { ids: ok.map(t => t.id) });
    return { ok: true, [act]: ok.length };
  });

  // ---- attendance: per job, who was expected (crew granted to the job, wages/field staff) vs who signed in on a given day ----
  r.get('/api/attendance', A.requireRole('supervisor', 'pm', 'branch_manager', 'finance'), (ctx) => {
    const tz = TZ.tzFor(ctx.branch); const date = ctx.query.date || today(ctx); const dow = new Date(date + 'T00:00:00Z').getUTCDay();
    const s = A.projectScope(ctx);
    const projects = ctx.db.prepare(`SELECT p.id, p.number, p.name, p.discipline, u.name lead_pm_name FROM projects p LEFT JOIN users u ON u.id = p.lead_pm_id WHERE ${s.sql} AND p.status = 'live' ORDER BY p.number`).all(...s.params);
    const crewQ = ctx.db.prepare(`SELECT u.id, u.name, u.initials, u.trade, u.mobile FROM project_access pa JOIN users u ON u.id = pa.user_id JOIN branch_members bm ON bm.user_id = u.id AND bm.branch_id = ? AND bm.role = 'field' WHERE pa.project_id = ? AND u.active = 1 AND u.employment_type = 'wages' ORDER BY u.name`);
    const inQ = ctx.db.prepare(`SELECT t.user_id, MIN(t.start_time) start_time, MAX(COALESCE(t.end_time, '')) end_time, SUM(t.hours) hours FROM timesheet_entries t WHERE t.project_id = ? AND t.work_date = ? GROUP BY t.user_id`);
    // someone signed in elsewhere today counts as "on another job", not absent
    const elsewhereQ = ctx.db.prepare(`SELECT p.number FROM timesheet_entries t JOIN projects p ON p.id = t.project_id WHERE t.user_id = ? AND t.work_date = ? AND t.project_id != ? LIMIT 1`);
    const out = projects.map(p => {
      const crew = crewQ.all(ctx.branch.id, p.id); const ins = new Map(inQ.all(p.id, date).map(x => [x.user_id, x]));
      const people = crew.map(u => { const i = ins.get(u.id); if (i) return { ...u, status: i.end_time ? 'signed_out' : 'present', start_time: i.start_time, end_time: i.end_time || null, hours: i.hours }; const e = elsewhereQ.get(u.id, date, p.id); return { ...u, status: e ? 'elsewhere' : 'away', elsewhere: e?.number || null }; });
      // people who signed in but aren't on the crew list (e.g. borrowed from another job)
      ctx.db.prepare(`SELECT u.id, u.name, u.initials, u.trade, MIN(t.start_time) start_time, MAX(COALESCE(t.end_time,'')) end_time, SUM(t.hours) hours FROM timesheet_entries t JOIN users u ON u.id = t.user_id WHERE t.project_id = ? AND t.work_date = ? AND u.id NOT IN (${crew.map(() => '?').join(',') || '0'}) GROUP BY u.id`).all(p.id, date, ...crew.map(c => c.id))
        .forEach(x => people.push({ ...x, status: x.end_time ? 'signed_out' : 'present', end_time: x.end_time || null, visitor: true }));
      const present = people.filter(x => ['present', 'signed_out'].includes(x.status)).length; const away = people.filter(x => x.status === 'away').length; const elsewhere = people.filter(x => x.status === 'elsewhere').length;
      return { ...p, expected: crew.length, present, away, elsewhere, people };
    });
    const t = out.reduce((a, p) => ({ expected: a.expected + p.expected, present: a.present + p.present, away: a.away + p.away, elsewhere: a.elsewhere + p.elsewhere }), { expected: 0, present: 0, away: 0, elsewhere: 0 });
    const isToday = date === today(ctx);
    return { date, is_weekend: dow === 0 || dow === 6, is_today: isToday, local_hour: isToday ? TZ.hourIn(tz) : null, timezone: tz, projects: out, totals: t };
  });

  // Labour summary for a job (hours and cost by person, by week) — shown on the project page
  r.get('/api/projects/:id/labour', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id);
    const byUser = ctx.db.prepare(`SELECT u.id, u.name, u.trade, u.employment_type, SUM(t.hours) hours, SUM(t.ot1_hours + t.ot2_hours) ot, SUM(t.cost) cost, SUM(CASE WHEN t.status='approved' THEN t.cost ELSE 0 END) approved_cost
      FROM timesheet_entries t JOIN users u ON u.id = t.user_id WHERE t.project_id = ? GROUP BY u.id ORDER BY hours DESC`).all(p.id);
    const byWeek = ctx.db.prepare(`SELECT date(work_date, '-' || ((strftime('%w', work_date) + 6) % 7) || ' days') week, SUM(hours) hours, SUM(cost) cost FROM timesheet_entries WHERE project_id = ? GROUP BY week ORDER BY week`).all(p.id);
    const tot = ctx.db.prepare("SELECT COALESCE(SUM(hours),0) hours, COALESCE(SUM(cost),0) cost, COALESCE(SUM(CASE WHEN status='approved' THEN cost ELSE 0 END),0) approved_cost, COALESCE(SUM(CASE WHEN status IN ('open','submitted') THEN cost ELSE 0 END),0) pending_cost FROM timesheet_entries WHERE project_id = ?").get(p.id);
    return { by_user: byUser, by_week: byWeek, totals: tot };
  });
};
module.exports.costEntry = costEntry; module.exports.costRow = costRow; module.exports.LEAVE = LEAVE; module.exports.hoursBetween = hoursBetween; module.exports.weekStart = weekStart; module.exports.syncLabour = syncLabour;
