'use strict';
const { HttpError } = require('../http');
const A = require('../auth');
const { settings } = require('../company');
const { projectSummary } = require('./projects');

// Labour schedule: planned heads per trade per week on each job. From it: planned hours and cost to go (the labour
// forecast), and for the branch, demand per week against the field headcount it actually has.
const HOURS_WEEK = 38;
const pad = (n) => String(n).padStart(2, '0');
function mondayOf(d) { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); const dow = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - dow); return x; }
function iso(d) { return d.toISOString().slice(0, 10); }
function weeksFrom(start, n) { const out = []; const d = mondayOf(start); for (let i = 0; i < n; i++) { out.push(iso(d)); d.setUTCDate(d.getUTCDate() + 7); } return out; }
// Loaded hourly cost per trade for a branch: the cheapest classification's base rate with on-costs, or a fallback
function tradeRates(db, ctx) {
  const state = ctx.branch ? ctx.branch.code : null; const out = {};
  for (const t of settings(ctx.company).trades) {
    // the trade's main classification: the dearest non-apprentice row (a registered fitter / licensed electrician), at today's EBA step
    const r = state ? db.prepare("SELECT * FROM wage_rates WHERE company_id = ? AND state = ? AND trade = ? AND classification NOT LIKE '%pprentice%' ORDER BY base_hourly DESC LIMIT 1").get(ctx.company.id, state, t) : null;
    out[t] = r ? Math.round(((require('../eba').currentBase(r) + (r.allowance_per_hour || 0) + r.daily_allowances / r.ordinary_hours) * (1 + r.oncost_pct)) * 100) / 100 : 85;
  }
  return out;
}
function capacity(db, ctx) {
  // active field staff in the branch by trade
  const rows = db.prepare("SELECT COALESCE(u.trade, 'Wet fire') trade, COUNT(*) n FROM branch_members bm JOIN users u ON u.id = bm.user_id WHERE bm.branch_id = ? AND bm.role = 'field' AND u.active = 1 GROUP BY COALESCE(u.trade, 'Wet fire')").all(ctx.branch.id);
  return Object.fromEntries(rows.map(r => [r.trade, r.n]));
}
function planFor(db, p, weeks, trades, rates) {
  const rows = db.prepare('SELECT * FROM labour_plan WHERE project_id = ?').all(p.id);
  const cells = {}; rows.forEach(r => { cells[`${r.week_start}|${r.trade}`] = r; });
  const grid = trades.map(t => ({ trade: t, rate: rates[t] || 85, weeks: weeks.map(w => { const c = cells[`${w}|${t}`]; return { week: w, heads: c ? c.heads : 0, hours: c ? c.heads * c.hours_per_head : 0, note: c ? c.note : null }; }) }));
  const beyond = rows.filter(r => r.week_start > weeks[weeks.length - 1]);
  const planHours = (t) => rows.filter(r => r.trade === t && r.week_start >= weeks[0]).reduce((s, r) => s + r.heads * r.hours_per_head, 0);
  const totals = trades.map(t => ({ trade: t, hours: planHours(t), cost: planHours(t) * (rates[t] || 85) }));
  return { grid, totals, plan_hours: totals.reduce((s, t) => s + t.hours, 0), plan_cost: totals.reduce((s, t) => s + t.cost, 0), beyond_weeks: new Set(beyond.map(r => r.week_start)).size, last_week: rows.length ? rows.map(r => r.week_start).sort().pop() : null };
}

module.exports = (r) => {
  r.get('/api/projects/:id/labour-plan', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); const n = Math.min(52, Math.max(4, +ctx.query.weeks || 16));
    const from = ctx.query.from ? mondayOf(ctx.query.from + 'T00:00:00Z') : mondayOf(new Date()); const weeks = weeksFrom(from, n);
    const trades = settings(ctx.company).trades.filter(t => t !== 'Office'); const rates = tradeRates(ctx.db, ctx);
    const plan = planFor(ctx.db, p, weeks, trades, rates);
    // actual hours by trade for the past 8 weeks, so the plan can be read against what the crew has been doing
    const past = weeksFrom(new Date(from.getTime() - 8 * 7 * 86400000), 8);
    const act = ctx.db.prepare(`SELECT COALESCE(u.trade,'Wet fire') trade, date(work_date, '-' || ((strftime('%w', work_date) + 6) % 7) || ' days') week, SUM(hours) hours, COUNT(DISTINCT user_id) people
      FROM timesheet_entries e JOIN users u ON u.id = e.user_id WHERE e.project_id = ? AND e.work_date >= ? AND e.work_date < ? AND (e.entry_type IS NULL OR e.entry_type = 'work') GROUP BY 1, 2`).all(p.id, past[0], weeks[0]);
    const s = projectSummary(ctx.db, p);
    const labourCtc = ctx.db.prepare("SELECT COALESCE(SUM(CASE WHEN ctc IS NOT NULL THEN ctc ELSE MAX(0, CASE WHEN forecast > 0 THEN forecast ELSE budget END - actual) END),0) ctc, COALESCE(SUM(budget),0) budget, COALESCE(SUM(actual),0) actual FROM cost_codes WHERE project_id = ? AND category = 'labour'").get(p.id);
    const crew = ctx.db.prepare("SELECT COALESCE(u.trade,'Wet fire') trade, COUNT(*) n FROM project_access pa JOIN users u ON u.id = pa.user_id JOIN branch_members bm ON bm.user_id = u.id AND bm.branch_id = ? AND bm.role = 'field' WHERE pa.project_id = ? AND u.active = 1 GROUP BY 1").all(p.branch_id, p.id);
    return { weeks, past_weeks: past, trades, rates, hours_week: HOURS_WEEK, ...plan, actual: act, crew: Object.fromEntries(crew.map(c => [c.trade, c.n])),
      labour: { budget: labourCtc.budget, actual: labourCtc.actual, ctc: labourCtc.ctc, forecast: labourCtc.actual + labourCtc.ctc }, pct_complete: s.cost.forecast ? Math.min(1, s.cost.actual / s.cost.forecast) : 0, start_date: p.start_date, pc_date: p.pc_date, can_edit: p.access_level !== 'readonly' && !['field', 'finance'].includes(ctx.role) };
  });
  r.put('/api/projects/:id/labour-plan', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p); const cells = (ctx.body || {}).cells || [];
    const up = ctx.db.prepare(`INSERT INTO labour_plan (project_id, week_start, trade, heads, hours_per_head, note, updated_by, updated_at) VALUES (?,?,?,?,?,?,?,datetime('now'))
      ON CONFLICT(project_id, week_start, trade) DO UPDATE SET heads = excluded.heads, hours_per_head = excluded.hours_per_head, note = excluded.note, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    const del = ctx.db.prepare('DELETE FROM labour_plan WHERE project_id = ? AND week_start = ? AND trade = ?');
    let n = 0; for (const c of cells) { if (!/^\d{4}-\d{2}-\d{2}$/.test(c.week || '') || !c.trade) continue; const heads = Math.max(0, +c.heads || 0); if (heads) up.run(p.id, c.week, c.trade, heads, +c.hours_per_head || HOURS_WEEK, c.note || null, ctx.user.id); else del.run(p.id, c.week, c.trade); n++; }
    A.audit(ctx, 'labour_plan.update', 'project', p.id, { cells: n });
    return { saved: n };
  });
  // Push the plan into the labour cost-to-complete (one number across the job's labour codes, spread by budget)
  r.post('/api/projects/:id/labour-plan/apply-ctc', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    const trades = settings(ctx.company).trades.filter(t => t !== 'Office'); const rates = tradeRates(ctx.db, ctx);
    const rows = ctx.db.prepare('SELECT * FROM labour_plan WHERE project_id = ? AND week_start >= ?').all(p.id, iso(mondayOf(new Date())));
    const planCost = rows.reduce((s, r) => s + r.heads * r.hours_per_head * (rates[r.trade] || 85), 0);
    const codes = ctx.db.prepare("SELECT id, budget FROM cost_codes WHERE project_id = ? AND category = 'labour'").all(p.id); if (!codes.length) throw new HttpError(400, 'No labour cost code on this job');
    const totB = codes.reduce((s, c) => s + c.budget, 0) || codes.length; const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    codes.forEach(c => ctx.db.prepare("UPDATE cost_codes SET ctc = ?, reviewed_at = ?, reviewed_by = ?, note = COALESCE(note, 'CTC from labour schedule') WHERE id = ?").run(Math.round(planCost * (codes.length === 1 ? 1 : (c.budget || 1) / totB)), now, ctx.user.id, c.id));
    A.audit(ctx, 'labour_plan.apply_ctc', 'project', p.id, { plan_cost: planCost }); return { ctc: planCost, codes: codes.length };
  });

  // Branch view: every job's heads per week, demand vs capacity by trade
  r.get('/api/labour-schedule', A.requireBranch, (ctx) => {
    const n = Math.min(52, Math.max(4, +ctx.query.weeks || 16)); const from = ctx.query.from ? mondayOf(ctx.query.from + 'T00:00:00Z') : mondayOf(new Date()); const weeks = weeksFrom(from, n);
    const trades = settings(ctx.company).trades.filter(t => t !== 'Office'); const rates = tradeRates(ctx.db, ctx); const cap = capacity(ctx.db, ctx);
    const sc = A.projectScope(ctx);
    const jobs = ctx.db.prepare(`SELECT p.id, p.number, p.name, p.start_date, p.pc_date, p.discipline, u.name pm FROM projects p LEFT JOIN users u ON u.id = p.lead_pm_id WHERE ${sc.sql} AND p.status = 'live' ORDER BY p.number`).all(...sc.params);
    const ids = jobs.map(j => j.id); if (!ids.length) return { weeks, trades, jobs: [], demand: [], capacity: cap, rates };
    const rows = ctx.db.prepare(`SELECT project_id, week_start, trade, heads, hours_per_head FROM labour_plan WHERE project_id IN (${ids.map(() => '?').join(',')}) AND week_start >= ? AND week_start <= ?`).all(...ids, weeks[0], weeks[weeks.length - 1]);
    const byJob = {}; rows.forEach(r => { const j = byJob[r.project_id] = byJob[r.project_id] || {}; j[r.week_start] = (j[r.week_start] || 0) + r.heads; });
    const demand = weeks.map(w => { const d = { week: w, total: 0, cost: 0, by_trade: {} }; trades.forEach(t => { d.by_trade[t] = 0; }); rows.filter(r => r.week_start === w).forEach(r => { d.by_trade[r.trade] = (d.by_trade[r.trade] || 0) + r.heads; d.total += r.heads; d.cost += r.heads * r.hours_per_head * (rates[r.trade] || 85); }); return d; });
    const capTotal = Object.values(cap).reduce((s, v) => s + v, 0);
    const jobRows = jobs.map(j => ({ ...j, weeks: weeks.map(w => (byJob[j.id] || {})[w] || 0), total_hours: rows.filter(r => r.project_id === j.id).reduce((s, r) => s + r.heads * r.hours_per_head, 0) })).map(j => ({ ...j, planned: j.weeks.some(h => h > 0) }));
    const over = demand.filter(d => d.total > capTotal).map(d => d.week); const under = demand.filter(d => d.total < capTotal * 0.8).map(d => d.week);
    const unplanned = jobRows.filter(j => !j.planned && (!j.start_date || j.start_date <= weeks[weeks.length - 1]));
    return { weeks, trades, rates, capacity: cap, capacity_total: capTotal, jobs: jobRows, demand, over_weeks: over, under_weeks: under, unplanned: unplanned.map(j => ({ id: j.id, number: j.number, name: j.name })), hours_week: HOURS_WEEK };
  });
};
module.exports.mondayOf = mondayOf; module.exports.weeksFrom = weeksFrom; module.exports.HOURS_WEEK = HOURS_WEEK;
