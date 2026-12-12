'use strict';
const Cats = require('../costcats');
const { HttpError } = require('../http');
const A = require('../auth');

// Roll-up figures for one project: contract (incl. approved VOs), claimed, cost, forecast margin, open VOs.
function projectSummary(db, p) {
  const vo = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN status='approved' THEN approved_amt END),0) approved,
      COALESCE(SUM(CASE WHEN status IN ('submitted','priced') THEN submitted_amt END),0) open_amt,
      SUM(CASE WHEN status IN ('submitted','priced') THEN 1 ELSE 0 END) open_n,
      SUM(CASE WHEN status='disputed' THEN 1 ELSE 0 END) disputed_n,
      SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) approved_n
    FROM variations WHERE project_id = ?`).get(p.id);
  const cl = db.prepare(`SELECT COALESCE(SUM(l.this_claim),0) claimed, COUNT(DISTINCT CASE WHEN c.status='certified' THEN c.id END) certified_n
    FROM claims c JOIN claim_lines l ON l.claim_id = c.id WHERE c.project_id = ? AND c.status IN ('served','certified')`).get(p.id);
  // Forecast final cost per code = actual + cost to complete once reviewed; until then the manual forecast (or budget) stands.
  const cc = db.prepare(`SELECT COALESCE(SUM(budget),0) budget, COALESCE(SUM(committed),0) + COALESCE(SUM(${PO_OPEN_SQL}),0) committed, COALESCE(SUM(${PO_OPEN_SQL}),0) po_open, COALESCE(SUM(actual),0) actual,
    COALESCE(SUM(${FORECAST_SQL}),0) forecast, COALESCE(SUM(CASE WHEN ctc IS NOT NULL THEN ctc ELSE MAX(0, ${FORECAST_SQL} - actual) END),0) ctc,
    SUM(CASE WHEN ctc IS NULL THEN 1 ELSE 0 END) unreviewed, MAX(reviewed_at) reviewed_at FROM cost_codes WHERE project_id = ?`).get(p.id);
  const contract_total = p.contract_value + vo.approved;
  const forecast_margin_pct = contract_total ? (contract_total - cc.forecast) / contract_total : null;
  const last = db.prepare('SELECT period, forecast_margin_pct, forecast FROM cost_reviews WHERE project_id = ? ORDER BY period DESC LIMIT 1').get(p.id);
  return { contract_total, approved_vo: vo.approved, approved_vo_n: vo.approved_n, open_vo_amt: vo.open_amt, open_vo_n: vo.open_n,
    disputed_vo_n: vo.disputed_n, claimed: cl.claimed, claimed_pct: contract_total ? cl.claimed / contract_total : 0,
    certified_claims: cl.certified_n, cost: cc, forecast_margin_pct, tender_margin_pct: p.tender_margin_pct,
    last_review: last ? { period: last.period, forecast_margin_pct: last.forecast_margin_pct, forecast: last.forecast, margin_move: forecast_margin_pct != null && last.forecast_margin_pct != null ? forecast_margin_pct - last.forecast_margin_pct : null } : null };
}
// Forecast final cost for one cost code (SQL fragment).
// Open commitments on purchase orders against the code (approved or issued, less what has been invoiced)
const PO_OPEN_SQL = "(SELECT COALESCE(SUM(MAX(0, po.amount - po.invoiced)),0) FROM purchase_orders po WHERE po.cost_code_id = cost_codes.id AND po.status IN ('approved','issued'))";
const FORECAST_SQL = 'CASE WHEN ctc IS NOT NULL THEN actual + ctc WHEN forecast > 0 THEN forecast ELSE budget END';
function money0(n) { n = Number(n) || 0; return n >= 1e6 ? '$' + (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? '$' + Math.round(n / 1e3) + 'k' : '$' + Math.round(n); }
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) { const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; } else cell += ch; }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}
const num = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1')); return Number.isFinite(n) ? n : null; };
// Map a header row to known fields; tolerant of case, spaces and common synonyms.
function headerMap(hdr, fields) {
  const norm = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9%]/g, '');
  const names = hdr.map(norm); const m = {}; const used = new Set();
  // exact matches first, then prefix matches; each column serves one field, in the order the fields are listed
  for (const pass of ['exact', 'prefix']) for (const [f, alts] of Object.entries(fields)) { if (m[f] != null) continue;
    for (const a of alts) { const i = names.findIndex((n, idx) => !used.has(idx) && (pass === 'exact' ? n === a : (a.length > 3 && n.startsWith(a)))); if (i >= 0) { m[f] = i; used.add(i); break; } } }
  return m;
}
module.exports = (r) => {
  // List projects visible to this user in the current branch.
  r.get('/api/projects', A.requireBranch, (ctx) => {
    const s = A.projectScope(ctx);
    const rows = ctx.db.prepare(`SELECT p.*, u.name lead_pm_name,
        ${A.seesWholeBranch(ctx) ? "'lead'" : '(SELECT level FROM project_access WHERE project_id = p.id AND user_id = ?)'} access_level
        FROM projects p LEFT JOIN users u ON u.id = p.lead_pm_id
        WHERE ${s.sql} ORDER BY p.status = 'live' DESC, p.number DESC`).all(...(A.seesWholeBranch(ctx) ? [] : [ctx.user.id]), ...s.params);
    return rows.map(p => ({ ...p, summary: projectSummary(ctx.db, p) }));
  });

  r.post('/api/projects', A.requireRole('branch_manager', 'pm', 'estimator'), (ctx) => {
    const b = ctx.body;
    if (!b.number || !b.name) throw new HttpError(400, 'number and name are required');
    const info = ctx.db.prepare(`INSERT INTO projects (branch_id, number, name, client, head_contractor, lead_pm_id, contract_value,
        retention_pct, retention_cap_pct, claim_day, start_date, pc_date, tender_margin_pct)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.branch.id, b.number, b.name, b.client || null, b.head_contractor || null,
      b.lead_pm_id || ctx.user.id, Number(b.contract_value || 0), b.retention_pct ?? 0.05, b.retention_cap_pct ?? 0.05,
      b.claim_day ?? 5, b.start_date || null, b.pc_date || null, b.tender_margin_pct ?? null);
    const id = Number(info.lastInsertRowid);
    // creator (or named lead PM) gets lead access; branch managers already see everything
    const lead = b.lead_pm_id || ctx.user.id;
    ctx.db.prepare('INSERT OR REPLACE INTO project_access (project_id, user_id, level, granted_by) VALUES (?,?,?,?)').run(id, lead, 'lead', ctx.user.id);
    A.audit(ctx, 'project.create', 'project', id, { number: b.number, name: b.name });
    ctx.status = 201;
    return A.loadProject(ctx, id);
  });

  r.get('/api/projects/:id', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id);
    const db = ctx.db;
    return { ...p, summary: projectSummary(db, p),
      cost_codes: db.prepare(`SELECT *, ${FORECAST_SQL} forecast_final FROM cost_codes WHERE project_id = ? ORDER BY code`).all(p.id),
      programme: db.prepare('SELECT * FROM programme_stages WHERE project_id = ? ORDER BY sort').all(p.id),
      sov: db.prepare('SELECT * FROM sov_items WHERE project_id = ? ORDER BY sort').all(p.id),
      attention: db.prepare('SELECT * FROM attention_items WHERE project_id = ? AND resolved = 0 ORDER BY severity DESC, created_at').all(p.id),
      team: db.prepare(`SELECT pa.user_id, pa.level, pa.granted_at, u.name, u.initials, g.name granted_by_name FROM project_access pa
                        JOIN users u ON u.id = pa.user_id LEFT JOIN users g ON g.id = pa.granted_by WHERE pa.project_id = ?`).all(p.id) };
  });

  r.patch('/api/projects/:id', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    const allowed = ['name', 'client', 'head_contractor', 'contract_value', 'retention_pct', 'retention_cap_pct', 'claim_day', 'start_date', 'pc_date', 'status', 'tender_margin_pct', 'lead_pm_id'];
    const sets = []; const vals = [];
    for (const k of allowed) if (k in ctx.body) { sets.push(`${k} = ?`); vals.push(ctx.body[k]); }
    if (!sets.length) throw new HttpError(400, 'Nothing to update');
    ctx.db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...vals, p.id);
    A.audit(ctx, 'project.update', 'project', p.id, ctx.body);
    return A.loadProject(ctx, p.id);
  });

  // Cost codes (budget vs committed vs actual vs forecast). Actuals will come from Sage; editable for now.
  r.put('/api/projects/:id/cost-codes', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    const up = ctx.db.prepare(`INSERT INTO cost_codes (project_id, code, name, budget, committed, actual, forecast, ctc, note, reviewed_at, reviewed_by, category) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id, code) DO UPDATE SET name=excluded.name, category=excluded.category, budget=excluded.budget, committed=excluded.committed,
      actual=excluded.actual, forecast=excluded.forecast, ctc=excluded.ctc, note=excluded.note,
      reviewed_at=CASE WHEN excluded.ctc IS NOT cost_codes.ctc THEN excluded.reviewed_at ELSE cost_codes.reviewed_at END,
      reviewed_by=CASE WHEN excluded.ctc IS NOT cost_codes.ctc THEN excluded.reviewed_by ELSE cost_codes.reviewed_by END`);
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const keep = [];
    for (const c of ctx.body.cost_codes || []) { if (!c.code) continue; const ctc = c.ctc === '' || c.ctc == null ? null : Math.max(0, +c.ctc || 0); up.run(p.id, String(c.code).trim(), c.name || '', +c.budget || 0, +c.committed || 0, +c.actual || 0, +c.forecast || 0, ctc, c.note || null, now, ctx.user.id, Cats.normCategory(c.category, c.name, c.code)); keep.push(String(c.code).trim()); }
    if (ctx.body.replace && keep.length) ctx.db.prepare(`DELETE FROM cost_codes WHERE project_id = ? AND code NOT IN (${keep.map(() => '?').join(',')})`).run(p.id, ...keep);
    A.audit(ctx, 'project.cost_codes', 'project', p.id);
    return costCodes(ctx.db, p.id);
  });
  function costCodes(db, pid) { return db.prepare(`SELECT *, ${FORECAST_SQL} forecast_final, ${PO_OPEN_SQL} po_open, committed + ${PO_OPEN_SQL} committed_total FROM cost_codes WHERE project_id = ? ORDER BY code`).all(pid); }

  // Cost report: codes with forecast final, plus review history and the margin bridge.
  r.get('/api/projects/:id/cost-report', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); const s = projectSummary(ctx.db, p);
    const codes = costCodes(ctx.db, p.id);
    const reviews = ctx.db.prepare('SELECT r.*, u.name reviewed_by_name FROM cost_reviews r LEFT JOIN users u ON u.id = r.reviewed_by WHERE r.project_id = ? ORDER BY r.period DESC').all(p.id).map(r => ({ ...r, lines: undefined }));
    const labour = ctx.db.prepare("SELECT COALESCE(SUM(cost),0) approved, COALESCE(SUM(CASE WHEN status IN ('open','submitted') THEN cost END),0) pending FROM timesheet_entries WHERE project_id = ? AND status = 'approved'").get(p.id);
    const tenderCost = p.tender_margin_pct != null ? p.contract_value * (1 - p.tender_margin_pct) : null;
    const mix = Cats.CATS.map(([k, label]) => { const cs = codes.filter(c => (c.category || 'other') === k); const t = cs.reduce((t, c) => { t.budget += c.budget; t.committed += c.committed; t.actual += c.actual; t.forecast += c.forecast_final; return t; }, { budget: 0, committed: 0, actual: 0, forecast: 0 }); return { category: k, label, codes: cs.length, ...t, ctc: Math.max(0, t.forecast - t.actual) }; }).filter(m => m.codes);
    const labourMix = mix.find(m => m.category === 'labour'); if (labourMix) labourMix.timesheets = labour.approved;
    return { project: { id: p.id, number: p.number, name: p.name, contract_value: p.contract_value, tender_margin_pct: p.tender_margin_pct }, summary: s, codes, reviews, labour, mix, categories: Cats.CATS,
      bridge: { tender_revenue: p.contract_value, approved_vo: s.approved_vo, revenue: s.contract_total, tender_cost: tenderCost, budget: s.cost.budget, forecast_cost: s.cost.forecast,
        tender_profit: tenderCost != null ? p.contract_value - tenderCost : null, forecast_profit: s.contract_total - s.cost.forecast } };
  });

  // Month-end cost review: freezes this period's forecast, earned value and WIP for the job. Re-running a period overwrites it.
  r.post('/api/projects/:id/cost-review', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    if (!['pm', 'branch_manager', 'finance'].includes(ctx.role) && !ctx.user.is_group_admin) throw new HttpError(403, 'Cost reviews are done by the PM, Branch Manager or Finance');
    const period = /^\d{4}-\d{2}$/.test(ctx.body.period || '') ? ctx.body.period : new Date().toISOString().slice(0, 7);
    const unreviewed = ctx.db.prepare('SELECT COUNT(*) n FROM cost_codes WHERE project_id = ? AND ctc IS NULL AND budget > 0').get(p.id).n;
    if (unreviewed && !ctx.body.force) throw new HttpError(409, `${unreviewed} cost code${unreviewed === 1 ? ' has' : 's have'} no cost to complete yet — enter one for each, or confirm to use the current forecast`);
    const s = projectSummary(ctx.db, p);
    const forecast = s.cost.forecast, actual = s.cost.actual; const pct = forecast > 0 ? Math.min(1, actual / forecast) : 0; const earned = s.contract_total * pct;
    const lines = JSON.stringify(costCodes(ctx.db, p.id).map(c => ({ code: c.code, budget: c.budget, committed: c.committed, actual: c.actual, ctc: c.ctc, forecast: c.forecast_final })));
    ctx.db.prepare(`INSERT INTO cost_reviews (project_id, period, contract_total, budget, committed, actual, forecast, claimed, earned, wip, forecast_margin_pct, note, reviewed_by, lines)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id, period) DO UPDATE SET contract_total=excluded.contract_total, budget=excluded.budget, committed=excluded.committed, actual=excluded.actual,
      forecast=excluded.forecast, claimed=excluded.claimed, earned=excluded.earned, wip=excluded.wip, forecast_margin_pct=excluded.forecast_margin_pct, note=excluded.note, reviewed_by=excluded.reviewed_by, reviewed_at=datetime('now'), lines=excluded.lines`)
      .run(p.id, period, s.contract_total, s.cost.budget, s.cost.committed, actual, forecast, s.claimed, earned, earned - s.claimed, s.forecast_margin_pct, ctx.body.note || null, ctx.user.id, lines);
    A.audit(ctx, 'project.cost_review', 'project', p.id, { period, forecast, margin: s.forecast_margin_pct });
    return { ok: true, period };
  });

  // CSV import of the schedule of values. Body: { csv, mode: 'replace' | 'append', dry_run }. Columns: code/item, description, amount (synonyms accepted).
  r.post('/api/projects/:id/sov/import', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    const rows = parseCsv(String(ctx.body.csv || '')); if (rows.length < 2) throw new HttpError(400, 'CSV needs a header row and at least one line');
    const hm = headerMap(rows[0], { description: ['description', 'desc', 'scope', 'activity', 'name', 'itemdescription'], code: ['code', 'item', 'itemno', 'itemcode', 'ref', 'no', 'line'], amount: ['amount', 'contractsum', 'contract', 'value', 'total', 'price', 'sum'] });
    if (hm.amount == null) throw new HttpError(400, 'Could not find an amount column (try headings: code, description, amount)');
    if (hm.description == null) throw new HttpError(400, 'Could not find a description column');
    const items = []; const problems = [];
    rows.slice(1).forEach((r, i) => { const amount = num(r[hm.amount]); const description = String(r[hm.description] || '').trim(); const code = hm.code != null && hm.code !== hm.description ? String(r[hm.code] || '').trim() : String(i + 1);
      if (!description) return; if (amount == null) { problems.push(`Row ${i + 2}: amount "${r[hm.amount]}" is not a number`); return; } items.push({ code: code || String(items.length + 1), description, amount }); });
    const total = items.reduce((t, i) => t + i.amount, 0);
    const existing = ctx.db.prepare('SELECT COALESCE(SUM(amount),0) t, COUNT(*) n FROM sov_items WHERE project_id = ?').get(p.id);
    const result = { items, problems, total, contract_value: p.contract_value, difference: (ctx.body.mode === 'append' ? existing.t : 0) + total - p.contract_value, existing: existing.n };
    if (ctx.body.dry_run) return result;
    if (!items.length) throw new HttpError(400, 'Nothing to import');
    const db = ctx.db; const has = db.prepare('SELECT 1 FROM claim_lines l JOIN claims c ON c.id = l.claim_id WHERE c.project_id = ? AND l.kind = ? LIMIT 1').get(p.id, 'base');
    if (ctx.body.mode !== 'append' && has) throw new HttpError(409, 'Claims already reference this schedule — append new lines instead of replacing');
    db.exec('BEGIN');
    try {
      if (ctx.body.mode !== 'append') db.prepare('DELETE FROM sov_items WHERE project_id = ?').run(p.id);
      const start = ctx.body.mode === 'append' ? (db.prepare('SELECT COALESCE(MAX(sort),0) s FROM sov_items WHERE project_id = ?').get(p.id).s + 1) : 0;
      const ins = db.prepare('INSERT INTO sov_items (project_id, code, description, amount, sort) VALUES (?,?,?,?,?)');
      items.forEach((it, i) => ins.run(p.id, it.code, it.description, it.amount, start + i));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    A.audit(ctx, 'project.sov_import', 'project', p.id, { lines: items.length, total, mode: ctx.body.mode || 'replace' });
    return { ...result, imported: items.length };
  });

  // CSV import of cost codes (budget / committed / actual / cost to complete). Same tolerant headings.
  r.post('/api/projects/:id/cost-codes/import', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    const rows = parseCsv(String(ctx.body.csv || '')); if (rows.length < 2) throw new HttpError(400, 'CSV needs a header row and at least one line');
    const hm = headerMap(rows[0], { code: ['code', 'costcode', 'cc', 'account', 'ref'], name: ['name', 'description', 'desc', 'costcodename', 'activity'], budget: ['budget', 'estimate', 'tender', 'original'], committed: ['committed', 'commitments', 'po', 'orders'], actual: ['actual', 'costtodate', 'spent', 'todate', 'incurred'], ctc: ['ctc', 'costtocomplete', 'tocomplete', 'remaining', 'etc'], forecast: ['forecast', 'eac', 'finalcost', 'forecastfinal', 'fcc'], category: ['category', 'type', 'costtype', 'class', 'group', 'kind'] });
    if (hm.code == null) throw new HttpError(400, 'Could not find a cost code column');
    const codes = []; const problems = [];
    rows.slice(1).forEach((r, i) => { const code = String(r[hm.code] || '').trim(); if (!code) return; const g = (k) => hm[k] != null ? num(r[hm[k]]) : null;
      const row = { code, name: hm.name != null ? String(r[hm.name] || '').trim() : '', category: Cats.normCategory(hm.category != null ? r[hm.category] : '', hm.name != null ? r[hm.name] : '', code), budget: g('budget') ?? 0, committed: g('committed') ?? 0, actual: g('actual') ?? 0, ctc: g('ctc'), forecast: g('forecast') ?? 0 };
      if (row.ctc == null && row.forecast && row.forecast >= row.actual) row.ctc = row.forecast - row.actual;
      codes.push(row); });
    const result = { codes, problems, totals: { budget: codes.reduce((t, c) => t + c.budget, 0), actual: codes.reduce((t, c) => t + c.actual, 0), forecast: codes.reduce((t, c) => t + (c.ctc != null ? c.actual + c.ctc : (c.forecast || c.budget)), 0) } };
    if (ctx.body.dry_run) return result;
    const existing = new Map(ctx.db.prepare('SELECT code, name FROM cost_codes WHERE project_id = ?').all(p.id).map(c => [c.code, c.name]));
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const up = ctx.db.prepare(`INSERT INTO cost_codes (project_id, code, name, budget, committed, actual, forecast, ctc, reviewed_at, reviewed_by, category) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_id, code) DO UPDATE SET name=CASE WHEN excluded.name <> '' THEN excluded.name ELSE cost_codes.name END, category=CASE WHEN excluded.category IS NOT NULL THEN excluded.category ELSE cost_codes.category END, budget=excluded.budget, committed=excluded.committed, actual=excluded.actual, forecast=excluded.forecast, ctc=excluded.ctc, reviewed_at=excluded.reviewed_at, reviewed_by=excluded.reviewed_by`);
    for (const c of codes) up.run(p.id, c.code, c.name || existing.get(c.code) || c.code, c.budget, c.committed, c.actual, c.forecast, c.ctc, c.ctc != null ? now : null, c.ctc != null ? ctx.user.id : null, hm.category != null ? c.category : (existing.has(c.code) ? null : c.category));
    A.audit(ctx, 'project.cost_import', 'project', p.id, { lines: codes.length });
    return { ...result, imported: codes.length };
  });

  r.put('/api/projects/:id/sov', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    const items = ctx.body.sov || [];
    const total = items.reduce((s, i) => s + (+i.amount || 0), 0);
    if (Math.abs(total - p.contract_value) > 0.5) throw new HttpError(400, `Schedule of values ($${total}) must equal contract value ($${p.contract_value})`);
    const db = ctx.db;
    db.exec('BEGIN');
    try {
      const del = db.prepare('DELETE FROM sov_items WHERE project_id = ? AND id NOT IN (' + (items.filter(i => i.id).map(() => '?').join(',') || '0') + ')');
      del.run(p.id, ...items.filter(i => i.id).map(i => i.id));
      const ins = db.prepare('INSERT INTO sov_items (project_id, code, description, amount, sort) VALUES (?,?,?,?,?)');
      const upd = db.prepare('UPDATE sov_items SET code=?, description=?, amount=?, sort=? WHERE id=? AND project_id=?');
      items.forEach((i, idx) => i.id ? upd.run(i.code, i.description, +i.amount, idx, i.id, p.id) : ins.run(p.id, i.code, i.description, +i.amount, idx));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    A.audit(ctx, 'project.sov', 'project', p.id);
    return db.prepare('SELECT * FROM sov_items WHERE project_id = ? ORDER BY sort').all(p.id);
  });

  r.put('/api/projects/:id/programme', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    ctx.db.prepare('DELETE FROM programme_stages WHERE project_id = ?').run(p.id);
    const ins = ctx.db.prepare('INSERT INTO programme_stages (project_id, name, pct_complete, sort) VALUES (?,?,?,?)');
    (ctx.body.programme || []).forEach((s, i) => ins.run(p.id, s.name, Math.min(100, Math.max(0, +s.pct_complete || 0)), i));
    return ctx.db.prepare('SELECT * FROM programme_stages WHERE project_id = ? ORDER BY sort').all(p.id);
  });

  r.post('/api/projects/:id/attention/:itemId/resolve', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p);
    ctx.db.prepare('UPDATE attention_items SET resolved = 1 WHERE id = ? AND project_id = ?').run(ctx.params.itemId, p.id);
    return { ok: true };
  });

  
// Branch dashboard: everything the user can see, rolled up, plus the attention feed.
  r.get('/api/dashboard', A.requireBranch, (ctx) => {
    const s = A.projectScope(ctx);
    const projects = ctx.db.prepare(`SELECT p.*, u.name lead_pm_name FROM projects p LEFT JOIN users u ON u.id = p.lead_pm_id WHERE ${s.sql} AND p.status = 'live'`).all(...s.params)
      .map(p => ({ ...p, summary: projectSummary(ctx.db, p) }));
    const tot = projects.reduce((t, p) => { const x = p.summary; t.contract += x.contract_total; t.claimed += x.claimed; t.cost += x.cost.actual;
      t.forecast += x.cost.forecast; t.open_vo += x.open_vo_amt; t.open_vo_n += x.open_vo_n; return t; },
      { contract: 0, claimed: 0, cost: 0, forecast: 0, open_vo: 0, open_vo_n: 0 });
    tot.forecast_margin_pct = tot.contract ? (tot.contract - tot.forecast) / tot.contract : null;
    const ids = projects.map(p => p.id);
    const attention = ids.length ? ctx.db.prepare(`SELECT a.*, p.number project_number FROM attention_items a JOIN projects p ON p.id = a.project_id
      WHERE a.resolved = 0 AND a.project_id IN (${ids.map(() => '?').join(',')}) ORDER BY a.severity DESC, a.created_at LIMIT 12`).all(...ids) : [];
    // Generated attention: claims to approve or serve, variations waiting on the client, labour drift, timesheets to approve
    const generated = [];
    if (ids.length) {
      const inList = ids.map(() => '?').join(',');
      ctx.db.prepare(`SELECT c.id, c.number, c.project_id, c.serve_by, c.status, p.number pn FROM claims c JOIN projects p ON p.id = c.project_id
        WHERE c.status IN ('draft','internal_review','approved') AND c.project_id IN (${inList}) AND c.serve_by <= date('now', '+7 days') ORDER BY c.serve_by`).all(...ids)
        .forEach(c => generated.push({ tag: c.serve_by < new Date().toISOString().slice(0, 10) ? 'Late' : 'Due ' + c.serve_by.slice(5), severity: 'high', text: `Claim #${c.number} — ${c.status === 'approved' ? 'approved, not yet served' : c.status === 'internal_review' ? 'awaiting approval' : 'still a draft'} — serve by ${c.serve_by}`, link: `#/projects/${c.project_id}/claims/${c.id}`, project_number: c.pn }));
      if (['branch_manager', 'finance'].includes(ctx.role) || ctx.user.is_group_admin) ctx.db.prepare(`SELECT c.id, c.number, c.project_id, (SELECT COALESCE(SUM(this_claim),0) FROM claim_lines l WHERE l.claim_id = c.id) amt, p.number pn FROM claims c JOIN projects p ON p.id = c.project_id WHERE c.status = 'internal_review' AND c.project_id IN (${inList}) AND c.serve_by > date('now', '+7 days') ORDER BY c.serve_by`).all(...ids)
        .forEach(c => generated.push({ tag: 'Approve', severity: 'warn', text: `Claim #${c.number} (${money0(c.amt)}) is waiting for your approval`, link: `#/projects/${c.project_id}/claims/${c.id}`, project_number: c.pn }));
      const vos = ctx.db.prepare(`SELECT v.id, v.number, v.title, v.project_id, v.submitted_amt amount, p.number pn, julianday('now') - julianday(v.submitted_at) days FROM variations v JOIN projects p ON p.id = v.project_id
        WHERE v.status = 'submitted' AND v.project_id IN (${inList}) AND julianday('now') - julianday(v.submitted_at) > ? ORDER BY days DESC`).all(...ids, ctx.branch.vo_response_days);
      vos.slice(0, 4).forEach(v => generated.push({ tag: `${Math.floor(v.days)} days`, severity: v.days > 2 * ctx.branch.vo_response_days ? 'high' : 'warn', text: `VO-${String(v.number).padStart(3, '0')} ${v.title} (${money0(v.amount)}) — no client response in ${Math.floor(v.days)} days`, link: `#/projects/${v.project_id}/variations`, project_number: v.pn }));
      if (vos.length > 4) { const rest = vos.slice(4); generated.push({ tag: `${rest.length} more`, severity: 'warn', text: `${rest.length} other variations past the ${ctx.branch.vo_response_days}-day response period (${money0(rest.reduce((a, v) => a + (v.amount || 0), 0))})`, link: '#/variations', project_number: '' }); }
      projects.filter(p => p.summary.tender_margin_pct != null && p.summary.forecast_margin_pct != null && p.summary.forecast_margin_pct < p.summary.tender_margin_pct - 0.02)
        .forEach(p => generated.push({ tag: 'Margin', severity: 'high', text: `Forecast margin ${(p.summary.forecast_margin_pct * 100).toFixed(1)}% against ${(p.summary.tender_margin_pct * 100).toFixed(1)}% at tender`, link: `#/projects/${p.id}`, project_number: p.number }));
      if (['supervisor', 'pm', 'branch_manager'].includes(ctx.role)) { const ts = ctx.db.prepare(`SELECT COUNT(*) n, COUNT(DISTINCT user_id) people FROM timesheet_entries WHERE status = 'submitted' AND project_id IN (${inList})`).get(...ids); if (ts.n) generated.push({ tag: 'Timesheets', severity: 'info', text: `${ts.n} timesheet entries from ${ts.people} people waiting for approval`, link: '#/approvals', project_number: '' }); }
      // Licences: anyone on my jobs with a licence expired or expiring within 60 days
      const lic = ctx.db.prepare(`SELECT l.type, l.expires_on, u.name, u.id uid FROM licences l JOIN users u ON u.id = l.user_id WHERE u.active = 1 AND l.expires_on IS NOT NULL AND l.expires_on <= date('now', '+60 days')
        AND u.id IN (SELECT user_id FROM project_access WHERE project_id IN (${inList})) ORDER BY l.expires_on`).all(...ids);
      const today = new Date().toISOString().slice(0, 10); const expired = lic.filter(l => l.expires_on < today), soon = lic.filter(l => l.expires_on >= today);
      expired.slice(0, 3).forEach(l => generated.push({ tag: 'Expired', severity: 'high', text: `${l.name} — ${l.type} expired ${l.expires_on}`, link: '#/licences', project_number: '' }));
      if (expired.length > 3) generated.push({ tag: `${expired.length - 3} more`, severity: 'high', text: `${expired.length - 3} other expired licences on your jobs`, link: '#/licences', project_number: '' });
      if (soon.length) generated.push({ tag: 'Licences', severity: 'warn', text: `${soon.length} licence${soon.length === 1 ? '' : 's'} expiring within 60 days — ${soon.slice(0, 2).map(l => `${l.name.split(' ')[0]} (${l.type.split(' (')[0]}, ${l.expires_on})`).join(', ')}${soon.length > 2 ? '…' : ''}`, link: '#/licences', project_number: '' });
      // SWMS: required sign-offs outstanding across my jobs
      const sw = ctx.db.prepare(`SELECT COUNT(*) n FROM swms s JOIN project_access pa ON pa.project_id = s.project_id JOIN users u ON u.id = pa.user_id WHERE s.active = 1 AND s.required = 1 AND u.active = 1 AND s.project_id IN (${inList})
        AND NOT EXISTS (SELECT 1 FROM swms_signoffs g WHERE g.swms_id = s.id AND g.user_id = pa.user_id AND g.version = s.version)`).get(...ids).n;
      if (sw) generated.push({ tag: 'SWMS', severity: 'warn', text: `${sw} SWMS sign-off${sw === 1 ? '' : 's'} outstanding across your jobs`, link: '#/projects', project_number: '' });
    }
    const rank = { high: 0, warn: 1, info: 2 }; generated.sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3));
    return { totals: tot, projects, attention: [...generated, ...attention] };
  });
};

module.exports.projectSummary = projectSummary;
module.exports.parseCsv = parseCsv; module.exports.headerMap = headerMap; module.exports.num = num; module.exports.FORECAST_SQL = FORECAST_SQL; module.exports.PO_OPEN_SQL = PO_OPEN_SQL;
