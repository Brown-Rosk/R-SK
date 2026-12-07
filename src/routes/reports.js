'use strict';
// Monthly report, quarterly report and quarterly forecast.
// Everything here is read from the same place: the month-end cost reviews (cost_reviews) that PMs record per job,
// plus claims, variations and approved timesheets. A month with no review for a job falls back to the latest review
// before it, and the current month falls back to the live figures — both are flagged so finance can see what is firm.
const A = require('../auth');
const { HttpError } = require('../http');
const { projectSummary } = require('./projects');

const pad = (n) => String(n).padStart(2, '0');
function monthEnd(period) { const [y, m] = period.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); }
function addMonths(period, k) { const [y, m] = period.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + k, 1)); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; }
function monthsBetween(a, b) { const [ay, am] = a.split('-').map(Number); const [by, bm] = b.split('-').map(Number); return (by - ay) * 12 + (bm - am); }
function quarterOf(period) { const [y, m] = period.split('-').map(Number); return `${y}-Q${Math.ceil(m / 3)}`; }
function quarterMonths(q) { const m = q.match(/^(\d{4})-Q([1-4])$/); if (!m) throw new HttpError(400, 'Quarter must look like 2026-Q4'); const y = +m[1], s = (+m[2] - 1) * 3 + 1; return [0, 1, 2].map(i => `${y}-${pad(s + i)}`); }
const thisPeriod = () => new Date().toISOString().slice(0, 7);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Scope: company-wide for directors (optionally one branch), else the current branch (BM / finance).
function scopeProjects(ctx, includeCompleted) {
  const st = includeCompleted ? "p.status IN ('live','completed')" : "p.status = 'live'";
  if (ctx.user.is_group_admin || ctx.user.is_platform_admin) {
    if (!ctx.company) throw new HttpError(403, 'Choose a company first');
    return ctx.db.prepare(`SELECT p.*, u.name lead_pm_name, b.code branch_code, b.name branch_name, b.currency FROM projects p JOIN branches b ON b.id = p.branch_id
      LEFT JOIN users u ON u.id = p.lead_pm_id WHERE b.company_id = ? AND ${st} ${ctx.query.branch_id ? 'AND b.id = ?' : ''} ORDER BY b.id, p.number`).all(ctx.company.id, ...(ctx.query.branch_id ? [Number(ctx.query.branch_id)] : []));
  }
  A.requireRole('branch_manager', 'finance')(ctx);
  return ctx.db.prepare(`SELECT p.*, u.name lead_pm_name, b.code branch_code, b.name branch_name, b.currency FROM projects p JOIN branches b ON b.id = p.branch_id
    LEFT JOIN users u ON u.id = p.lead_pm_id WHERE p.branch_id = ? AND ${st} ORDER BY p.number`).all(ctx.branch.id);
}

// Position of a job at the end of a period: {contract_total, actual, forecast, earned, claimed, wip, margin, source}
function positionAt(db, p, period, live) {
  const rv = db.prepare('SELECT * FROM cost_reviews WHERE project_id = ? AND period <= ? ORDER BY period DESC LIMIT 1').get(p.id, period);
  if (rv && rv.period === period) return { contract_total: rv.contract_total, actual: rv.actual, forecast: rv.forecast, earned: rv.earned, claimed: rv.claimed, wip: rv.wip, margin: rv.forecast_margin_pct, source: 'review', period: rv.period };
  if (period >= thisPeriod()) {
    const s = live || projectSummary(db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0; const earned = s.contract_total * pct;
    return { contract_total: s.contract_total, actual: s.cost.actual, forecast: f, earned, claimed: s.claimed, wip: earned - s.claimed, margin: s.forecast_margin_pct, source: 'live', period };
  }
  if (rv) return { contract_total: rv.contract_total, actual: rv.actual, forecast: rv.forecast, earned: rv.earned, claimed: rv.claimed, wip: rv.wip, margin: rv.forecast_margin_pct, source: 'carried', period: rv.period };
  // Before the job's first review: nothing recognised yet (a job that started before RōSK needs an opening review).
  const started = p.start_date && p.start_date.slice(0, 7) <= period;
  return { contract_total: p.contract_value, actual: 0, forecast: 0, earned: 0, claimed: 0, wip: 0, margin: p.tender_margin_pct, source: started ? 'none' : 'not-started', period };
}

function activityIn(db, p, from, to) { // from/to = YYYY-MM-DD inclusive
  const claims = db.prepare(`SELECT COALESCE(SUM(CASE WHEN c.status IN ('served','certified') THEN l.this_claim END),0) served, COUNT(DISTINCT CASE WHEN c.status IN ('served','certified') THEN c.id END) served_n
    FROM claims c JOIN claim_lines l ON l.claim_id = c.id WHERE c.project_id = ? AND c.period_end BETWEEN ? AND ?`).get(p.id, from, to);
  const cert = db.prepare(`SELECT COALESCE(SUM(certified_amt),0) amt, COUNT(*) n FROM claims WHERE project_id = ? AND status = 'certified' AND certified_at BETWEEN ? AND ?`).get(p.id, from, to);
  const vo = db.prepare(`SELECT COALESCE(SUM(CASE WHEN status = 'approved' AND approved_at BETWEEN ? AND ? THEN approved_amt END),0) approved,
    SUM(CASE WHEN status = 'approved' AND approved_at BETWEEN ? AND ? THEN 1 ELSE 0 END) approved_n,
    COALESCE(SUM(CASE WHEN submitted_at BETWEEN ? AND ? THEN submitted_amt END),0) submitted, SUM(CASE WHEN submitted_at BETWEEN ? AND ? THEN 1 ELSE 0 END) submitted_n FROM variations WHERE project_id = ?`).get(from, to, from, to, from, to, from, to, p.id);
  const lab = db.prepare(`SELECT COALESCE(SUM(hours),0) hours, COALESCE(SUM(cost),0) cost, COUNT(DISTINCT user_id) people FROM timesheet_entries WHERE project_id = ? AND status = 'approved' AND work_date BETWEEN ? AND ?`).get(p.id, from, to);
  return { claimed: claims.served, claims_n: claims.served_n, certified: cert.amt, certified_n: cert.n, vo_approved: vo.approved, vo_approved_n: vo.approved_n, vo_submitted: vo.submitted, vo_submitted_n: vo.submitted_n, labour_hours: lab.hours, labour_cost: lab.cost, labour_people: lab.people };
}

function monthRow(db, p, period) {
  const open = positionAt(db, p, addMonths(period, -1)); const close = positionAt(db, p, period);
  const act = activityIn(db, p, period + '-01', monthEnd(period));
  const revenue = close.earned - open.earned; const cost = close.actual - open.actual;
  return { id: p.id, number: p.number, name: p.name, branch_code: p.branch_code, branch_name: p.branch_name, discipline: p.discipline, pm: p.lead_pm_name, status: p.status,
    open, close, revenue: r2(revenue), cost: r2(cost), gp: r2(r2(revenue) - r2(cost)), gp_pct: revenue ? (revenue - cost) / revenue : null,
    margin_move: close.margin != null && open.margin != null ? close.margin - open.margin : null, ...act, source: close.source };
}

function sum(rows) {
  const t = { revenue: 0, cost: 0, gp: 0, claimed: 0, certified: 0, vo_approved: 0, vo_approved_n: 0, vo_submitted: 0, vo_submitted_n: 0, labour_hours: 0, labour_cost: 0, contract_total: 0, earned: 0, actual: 0, forecast: 0, claimed_cum: 0, wip: 0, underclaimed: 0, unearned: 0, forecast_profit: 0, open_forecast_profit: 0, open_contract: 0, jobs: 0, reviewed: 0, live: 0, carried: 0 };
  for (const r of rows) { t.jobs++; t.revenue += r.revenue; t.cost += r.cost; t.gp += r.gp; t.claimed += r.claimed; t.certified += r.certified; t.vo_approved += r.vo_approved; t.vo_approved_n += r.vo_approved_n; t.vo_submitted += r.vo_submitted; t.vo_submitted_n += r.vo_submitted_n; t.labour_hours += r.labour_hours; t.labour_cost += r.labour_cost;
    const c = r.close; t.contract_total += c.contract_total; t.earned += c.earned; t.actual += c.actual; t.forecast += c.forecast; t.claimed_cum += c.claimed; t.wip += c.wip; t.underclaimed += Math.max(0, c.wip); t.unearned += Math.max(0, -c.wip); t.forecast_profit += c.contract_total - c.forecast;
    t.open_forecast_profit += r.open.contract_total - r.open.forecast; t.open_contract += r.open.contract_total;
    if (c.source === 'review') t.reviewed++; else if (c.source === 'live') t.live++; else if (c.source === 'carried') t.carried++; }
  t.gp_pct = t.revenue ? t.gp / t.revenue : null; t.forecast_margin_pct = t.contract_total ? t.forecast_profit / t.contract_total : null;
  t.open_margin_pct = t.open_contract ? t.open_forecast_profit / t.open_contract : null; t.margin_move = t.forecast_margin_pct != null && t.open_margin_pct != null ? t.forecast_margin_pct - t.open_margin_pct : null;
  t.pct_complete = t.forecast ? t.actual / t.forecast : 0;
  return t;
}
function groupByBranch(rows) { const g = {}; rows.forEach(r => { (g[r.branch_code] = g[r.branch_code] || { branch_code: r.branch_code, branch_name: r.branch_name, rows: [] }).rows.push(r); }); return Object.values(g).map(b => ({ ...b, totals: sum(b.rows) })); }

function monthly(ctx, period) {
  const projects = scopeProjects(ctx, true).filter(p => p.status === 'live' || (p.pc_date && p.pc_date.slice(0, 7) >= addMonths(period, -1)));
  const rows = projects.map(p => monthRow(ctx.db, p, period)).filter(r => r.close.source !== 'not-started');
  const movers = [...rows].filter(r => r.margin_move != null).sort((a, b) => a.margin_move - b.margin_move);
  return { period, period_label: new Date(period + '-15').toLocaleString('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' }), as_at: monthEnd(period), rows, branches: groupByBranch(rows), totals: sum(rows),
    movers: { down: movers.slice(0, 5).filter(r => r.margin_move < -0.001), up: movers.slice(-5).reverse().filter(r => r.margin_move > 0.001) },
    notes: ctx.db.prepare(`SELECT r.note, r.period, p.number, p.name FROM cost_reviews r JOIN projects p ON p.id = r.project_id WHERE r.period = ? AND r.note IS NOT NULL AND r.note <> '' AND p.id IN (${rows.map(() => '?').join(',') || '0'})`).all(period, ...rows.map(r => r.id)) };
}

function quarterly(ctx, q) {
  const months = quarterMonths(q); const reports = months.map(m => monthly(ctx, m));
  // per job over the quarter: open at start, close at end, activity summed
  const byId = new Map();
  reports.forEach((rep, i) => rep.rows.forEach(r => { const o = byId.get(r.id) || { ...r, revenue: 0, cost: 0, gp: 0, claimed: 0, certified: 0, vo_approved: 0, vo_approved_n: 0, vo_submitted: 0, vo_submitted_n: 0, labour_hours: 0, labour_cost: 0, months: [] }; if (i === 0 || !byId.has(r.id)) o.open = r.open; o.close = r.close; o.source = r.source;
    for (const k of ['revenue', 'cost', 'gp', 'claimed', 'certified', 'vo_approved', 'vo_approved_n', 'vo_submitted', 'vo_submitted_n', 'labour_hours', 'labour_cost']) o[k] += r[k]; o.months.push({ period: r.period || rep.period, revenue: r.revenue, cost: r.cost, gp: r.gp }); byId.set(r.id, o); }));
  const rows = [...byId.values()].map(r => ({ ...r, gp_pct: r.revenue ? r.gp / r.revenue : null, margin_move: r.close.margin != null && r.open.margin != null ? r.close.margin - r.open.margin : null }));
  return { quarter: q, months: reports.map(r => ({ period: r.period, label: r.period_label, totals: r.totals })), rows, branches: groupByBranch(rows), totals: sum(rows), as_at: monthEnd(months[2]) };
}

// How a job's remaining revenue lands month by month.
//  - profile: the PM typed amounts per month (cost follows the same shape)
//  - s-curve: cumulative S(x) = x − sin(2πx)/2π over the job's life; we find where the job sits on the curve from its
//             real % complete (not elapsed time) and lay the rest of the curve over the calendar months to PC
//  - even:    flat spread (no PC date, or PC already passed)
const S = (x) => x - Math.sin(2 * Math.PI * x) / (2 * Math.PI);
function invS(y) { let lo = 0, hi = 1; for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (S(mid) < y) lo = mid; else hi = mid; } return (lo + hi) / 2; }
function spread(p, remRev, remCost, pctComplete, fromPeriod, horizon) {
  const months = Array.from({ length: horizon }, (_, i) => addMonths(fromPeriod, i));
  let prof = null; try { prof = p.revenue_profile ? JSON.parse(p.revenue_profile) : null; } catch (e) { prof = null; }
  const pc = p.pc_date ? p.pc_date.slice(0, 7) : null; let left = pc ? monthsBetween(fromPeriod, pc) + 1 : 1; if (left < 1) left = 1;
  const allMonths = Array.from({ length: Math.max(left, horizon) }, (_, i) => addMonths(fromPeriod, i));
  const startP = p.start_date ? p.start_date.slice(0, 7) : null;
  let weights, method;
  if (startP && startP > fromPeriod && pc && pc >= startP && remRev > 0 && !(prof && Object.keys(prof).length)) {
    // not started yet: nothing until the start month, then a full S-curve from start to PC
    method = 's-curve'; const n = monthsBetween(startP, pc) + 1; const lead = monthsBetween(fromPeriod, startP);
    left = lead + n; const steps = []; for (let i = 1; i <= n; i++) steps.push(S(i / n) - S((i - 1) / n));
    const all = Array.from({ length: Math.max(left, horizon) }, (_, i) => addMonths(fromPeriod, i));
    weights = all.map((m, i) => i < lead ? 0 : (steps[i - lead] || 0));
    const months2 = months; const byMonth2 = months2.map((m, i) => ({ period: m, revenue: r2(remRev * (weights[i] || 0)), cost: r2(remCost * (weights[i] || 0)), gp: r2((remRev - remCost) * (weights[i] || 0)) }));
    return { method, by_month: byMonth2, months_left: left, all: all.map((m, i) => ({ period: m, weight: weights[i] || 0, revenue: r2(remRev * (weights[i] || 0)) })) };
  }
  if (prof && Object.keys(prof).length && remRev > 0) {
    method = 'profile'; const tot = Object.values(prof).reduce((t, v) => t + (Number(v) || 0), 0) || 1;
    weights = allMonths.map(m => (Number(prof[m]) || 0) / tot);
    const beyondProfile = Object.entries(prof).filter(([m]) => !allMonths.includes(m) && m > fromPeriod).reduce((t, [, v]) => t + (Number(v) || 0), 0) / tot;
    weights.beyond = beyondProfile;
  } else if (pc && left > 1 && pctComplete > 0 && pctComplete < 1) {
    method = 's-curve'; const x0 = invS(pctComplete); const steps = []; const base0 = S(x0);
    for (let i = 1; i <= left; i++) steps.push(S(x0 + (1 - x0) * i / left) - S(x0 + (1 - x0) * (i - 1) / left));
    const tot = 1 - base0; weights = allMonths.map((m, i) => i < left ? steps[i] / tot : 0);
  } else { method = 'even'; weights = allMonths.map((m, i) => i < left ? 1 / left : 0); }
  const byMonth = months.map((m, i) => ({ period: m, revenue: r2(remRev * (weights[i] || 0)), cost: r2(remCost * (weights[i] || 0)), gp: r2((remRev - remCost) * (weights[i] || 0)) }));
  return { method, by_month: byMonth, months_left: left, all: allMonths.map((m, i) => ({ period: m, weight: weights[i] || 0, revenue: r2(remRev * (weights[i] || 0)) })) };
}
module.exports.spread = spread;

// Forward view: remaining revenue and cost on secured work, laid over the months to each job's practical completion.
function forecast(ctx, fromPeriod, n = 3) {
  const projects = scopeProjects(ctx, false); const months = Array.from({ length: n }, (_, i) => addMonths(fromPeriod, i));
  const rows = projects.map(p => {
    const s = projectSummary(ctx.db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0; const earned = s.contract_total * pct;
    const remRev = Math.max(0, s.contract_total - earned); const remCost = Math.max(0, f - s.cost.actual);
    const sp = spread(p, remRev, remCost, pct, fromPeriod, n); const left = sp.months_left; const byMonth = sp.by_month;
    const inWindow = byMonth.reduce((t, x) => ({ revenue: t.revenue + x.revenue, cost: t.cost + x.cost }), { revenue: 0, cost: 0 });
    const retention = Math.min(p.retention_cap_pct * s.contract_total, p.retention_pct * s.contract_total);
    return { id: p.id, number: p.number, name: p.name, branch_code: p.branch_code, branch_name: p.branch_name, discipline: p.discipline, pm: p.lead_pm_name, pc_date: p.pc_date, months_left: left, method: sp.method,
      contract_total: s.contract_total, earned, remaining_revenue: remRev, remaining_cost: remCost, remaining_gp: remRev - remCost, forecast_margin_pct: s.forecast_margin_pct, unreviewed: s.cost.unreviewed, last_review: s.last_review ? s.last_review.period : null,
      by_month: byMonth, window_revenue: r2(inWindow.revenue), window_cost: r2(inWindow.cost), window_gp: r2(inWindow.revenue - inWindow.cost), beyond_revenue: r2(remRev - inWindow.revenue), beyond_cost: r2(remCost - inWindow.cost),
      completes_in_window: left <= n, retention_release: left <= n ? retention : 0, open_vo_amt: s.open_vo_amt, open_vo_n: s.open_vo_n };
  });
  const monthTotals = months.map((m, i) => rows.reduce((t, r) => ({ period: m, revenue: t.revenue + r.by_month[i].revenue, cost: t.cost + r.by_month[i].cost, gp: t.gp + r.by_month[i].gp, jobs: t.jobs + (r.by_month[i].revenue > 0 ? 1 : 0) }), { period: m, revenue: 0, cost: 0, gp: 0, jobs: 0 }));
  const tot = rows.reduce((t, r) => ({ revenue: t.revenue + r.window_revenue, cost: t.cost + r.window_cost, gp: t.gp + r.window_gp, beyond_revenue: t.beyond_revenue + r.beyond_revenue, beyond_cost: t.beyond_cost + r.beyond_cost, remaining_revenue: t.remaining_revenue + r.remaining_revenue, open_vo: t.open_vo + r.open_vo_amt, open_vo_n: t.open_vo_n + r.open_vo_n, completing: t.completing + (r.completes_in_window ? 1 : 0), retention_release: t.retention_release + r.retention_release, unreviewed_jobs: t.unreviewed_jobs + (r.unreviewed ? 1 : 0) }), { revenue: 0, cost: 0, gp: 0, beyond_revenue: 0, beyond_cost: 0, remaining_revenue: 0, open_vo: 0, open_vo_n: 0, completing: 0, retention_release: 0, unreviewed_jobs: 0 });
  tot.gp_pct = tot.revenue ? tot.gp / tot.revenue : null;
  const byBranch = {}; rows.forEach(r => { (byBranch[r.branch_code] = byBranch[r.branch_code] || { branch_code: r.branch_code, branch_name: r.branch_name, rows: [] }).rows.push(r); });
  return { from: fromPeriod, months, quarter: quarterOf(fromPeriod), rows, month_totals: monthTotals, totals: tot,
    branches: Object.values(byBranch).map(b => ({ ...b, totals: b.rows.reduce((t, r) => ({ revenue: t.revenue + r.window_revenue, cost: t.cost + r.window_cost, gp: t.gp + r.window_gp }), { revenue: 0, cost: 0, gp: 0 }) })),
    method: 'Secured work only. Remaining revenue = contract (incl. approved VOs) − earned to date; remaining cost = forecast final − actual to date. Each job is laid over the months to its practical completion on an S-curve positioned at its real % complete, unless the PM has typed a monthly profile (tagged "PM profile"); jobs with no PC date or already past it spread evenly / land next month. Open variations and tenders are listed but not counted.' };
}

module.exports = (r) => {
  const guard = (ctx) => { A.requireUser(ctx); if (!ctx.company) throw new HttpError(403, 'Choose a company first'); };
  r.get('/api/reports/monthly', (ctx) => { guard(ctx); const period = /^\d{4}-\d{2}$/.test(ctx.query.period || '') ? ctx.query.period : addMonths(thisPeriod(), -1); return monthly(ctx, period); });
  // Financial snapshot for the dashboards: revenue / expense / profit to date and at completion, unearned revenue,
  // and each job's start → finish with its forecast laid over the next 12 months. Scoped to what the user can see:
  // a PM gets their jobs, a Branch Manager the branch, a director in Company view the whole company.
  r.get('/api/fin', (ctx) => {
    A.requireUser(ctx); if (!ctx.company) throw new HttpError(403, 'Choose a company first');
    let projects;
    if (ctx.branch) { const sc = A.projectScope(ctx); projects = ctx.db.prepare(`SELECT p.*, u.name lead_pm_name, b.code branch_code, b.name branch_name FROM projects p JOIN branches b ON b.id = p.branch_id LEFT JOIN users u ON u.id = p.lead_pm_id WHERE ${sc.sql} AND p.status = 'live' ORDER BY p.start_date, p.number`).all(...sc.params); }
    else if (ctx.user.is_group_admin || ctx.user.is_platform_admin) projects = ctx.db.prepare(`SELECT p.*, u.name lead_pm_name, b.code branch_code, b.name branch_name FROM projects p JOIN branches b ON b.id = p.branch_id LEFT JOIN users u ON u.id = p.lead_pm_id WHERE b.company_id = ? AND p.status = 'live' ORDER BY p.start_date, p.number`).all(ctx.company.id);
    else throw new HttpError(403, 'Choose a branch first');
    const from = addMonths(thisPeriod(), 1); const N = 12; const months = Array.from({ length: N }, (_, i) => addMonths(from, i)); const today = new Date().toISOString().slice(0, 10);
    const monthTot = months.map(m => ({ period: m, revenue: 0, cost: 0, gp: 0 })); let beyond = { revenue: 0, cost: 0, gp: 0 };
    const rows = projects.map(p => {
      const s = projectSummary(ctx.db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0; const earned = s.contract_total * pct;
      const remRev = Math.max(0, s.contract_total - earned), remCost = Math.max(0, f - s.cost.actual);
      const sp = spread(p, remRev, remCost, pct, from, N); let inWin = { revenue: 0, cost: 0 };
      sp.by_month.forEach((x, i) => { monthTot[i].revenue += x.revenue; monthTot[i].cost += x.cost; monthTot[i].gp += x.gp; inWin.revenue += x.revenue; inWin.cost += x.cost; });
      beyond.revenue += remRev - inWin.revenue; beyond.cost += remCost - inWin.cost; beyond.gp += (remRev - inWin.revenue) - (remCost - inWin.cost);
      const t0 = p.start_date ? Date.parse(p.start_date) : null, t1 = p.pc_date ? Date.parse(p.pc_date) : null; const now = Date.now();
      const timePct = t0 && t1 && t1 > t0 ? Math.max(0, Math.min(1, (now - t0) / (t1 - t0))) : null;
      return { id: p.id, number: p.number, name: p.name, branch_code: p.branch_code, pm: p.lead_pm_name, start_date: p.start_date, pc_date: p.pc_date, pct_complete: pct, time_pct: timePct,
        contract: s.contract_total, earned, claimed: s.claimed, actual: s.cost.actual, forecast_cost: f, unearned: remRev, cost_to_go: remCost, profit_to_go: remRev - remCost, profit_to_date: earned - s.cost.actual,
        forecast_margin_pct: s.forecast_margin_pct, months_left: sp.months_left, method: sp.method, overdue: !!(t1 && t1 < now && pct < 1), behind: timePct != null && timePct - pct > 0.2 };
    });
    const sum = (k) => rows.reduce((t, r) => t + (r[k] || 0), 0);
    const toDate = { revenue: sum('earned'), cost: sum('actual'), claimed: sum('claimed') }; toDate.profit = toDate.revenue - toDate.cost;
    const atPC = { revenue: sum('contract'), cost: sum('forecast_cost') }; atPC.profit = atPC.revenue - atPC.cost;
    const starts = rows.map(r => r.start_date).filter(Boolean).sort(); const ends = rows.map(r => r.pc_date).filter(Boolean).sort();
    return { today, from, months: monthTot.map(m => ({ ...m, revenue: r2(m.revenue), cost: r2(m.cost), gp: r2(m.gp) })), beyond: { revenue: r2(beyond.revenue), cost: r2(beyond.cost), gp: r2(beyond.gp) },
      to_date: toDate, at_completion: atPC, unearned: sum('unearned'), cost_to_go: sum('cost_to_go'), profit_to_go: sum('profit_to_go'), wip: toDate.revenue - toDate.claimed,
      range: { start: starts[0] || today, end: ends[ends.length - 1] || today }, jobs: rows.length, behind: rows.filter(r => r.behind || r.overdue).length, projects: rows,
      scope: ctx.branch ? (A.seesWholeBranch(ctx) ? 'branch' : 'mine') : 'company' };
  });
  r.get('/api/reports/quarterly', (ctx) => { guard(ctx); const q = ctx.query.q || quarterOf(addMonths(thisPeriod(), -1)); return quarterly(ctx, q); });
  r.get('/api/reports/forecast', (ctx) => { guard(ctx); const from = /^\d{4}-\d{2}$/.test(ctx.query.from || '') ? ctx.query.from : addMonths(thisPeriod(), 1); const n = Math.min(12, Math.max(1, Number(ctx.query.months) || 3)); return forecast(ctx, from, n); });
  // Per-job revenue profile: what the S-curve proposes for the months to PC, and the PM's override if any.
  r.get('/api/projects/:id/revenue-profile', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); const s = projectSummary(ctx.db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0; const earned = s.contract_total * pct;
    const remRev = Math.max(0, s.contract_total - earned), remCost = Math.max(0, f - s.cost.actual); const from = addMonths(thisPeriod(), 1);
    const auto = spread({ ...p, revenue_profile: null }, remRev, remCost, pct, from, 1); const cur = spread(p, remRev, remCost, pct, from, 1);
    // history for the chart: earned at each month-end review (cumulative), then the current month live
    const history = ctx.db.prepare('SELECT period, earned, claimed, actual FROM cost_reviews WHERE project_id = ? ORDER BY period').all(p.id).map(r => ({ period: r.period, earned: r.earned, claimed: r.claimed, actual: r.actual, source: 'review' }));
    history.push({ period: thisPeriod(), earned, claimed: s.claimed, actual: s.cost.actual, source: 'live' });
    return { from, remaining_revenue: remRev, remaining_cost: remCost, pct_complete: pct, pc_date: p.pc_date, start_date: p.start_date, contract_total: s.contract_total, earned, claimed: s.claimed, method: cur.method, auto_method: auto.method, months: auto.all.map((m, i) => ({ period: m.period, auto: m.revenue, current: cur.all[i] ? cur.all[i].revenue : 0, cost: remRev > 0 ? remCost * (cur.all[i] ? cur.all[i].revenue : 0) / remRev : 0 })), actual: s.cost.actual, forecast_cost: f, profile: p.revenue_profile ? JSON.parse(p.revenue_profile) : null, history };
  });
  r.put('/api/projects/:id/revenue-profile', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    if (ctx.body.profile == null) { ctx.db.prepare('UPDATE projects SET revenue_profile = NULL WHERE id = ?').run(p.id); A.audit(ctx, 'project.profile', 'project', p.id, { reset: true }); return { ok: true, method: 'auto' }; }
    const clean = {}; for (const [k, v] of Object.entries(ctx.body.profile)) if (/^\d{4}-\d{2}$/.test(k) && Number(v) > 0) clean[k] = Math.round(Number(v));
    if (!Object.keys(clean).length) throw new HttpError(400, 'Enter at least one month');
    ctx.db.prepare('UPDATE projects SET revenue_profile = ? WHERE id = ?').run(JSON.stringify(clean), p.id);
    A.audit(ctx, 'project.profile', 'project', p.id, { months: Object.keys(clean).length, total: Object.values(clean).reduce((a, b) => a + b, 0) });
    return { ok: true, method: 'profile' };
  });

  // Reviews still outstanding for a period — the "chase list" before a report is final.
  r.get('/api/reports/review-status', (ctx) => { guard(ctx); const period = /^\d{4}-\d{2}$/.test(ctx.query.period || '') ? ctx.query.period : thisPeriod();
    return scopeProjects(ctx, false).map(p => { const rv = ctx.db.prepare('SELECT period, reviewed_at, u.name reviewed_by_name FROM cost_reviews r LEFT JOIN users u ON u.id = r.reviewed_by WHERE r.project_id = ? AND r.period = ?').get(p.id, period); return { id: p.id, number: p.number, name: p.name, branch_code: p.branch_code, pm: p.lead_pm_name, reviewed: !!rv, reviewed_at: rv?.reviewed_at, reviewed_by: rv?.reviewed_by_name }; }); });
};
module.exports.monthly = monthly; module.exports.quarterly = quarterly; module.exports.forecast = forecast; module.exports.addMonths = addMonths;
