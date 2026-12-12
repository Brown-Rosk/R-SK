'use strict';
const { HttpError } = require('../http');
const A = require('../auth');
const { projectSummary } = require('./projects');

// Purchase orders: draft -> (approve) approved -> (issue) issued -> (close) closed ; draft -> rejected -> draft
// A PO is a commitment against one cost code; invoices received against it move money from committed to actual.
const DEFAULT_LIMIT = 10000; // a PM approves their own POs up to this; above it a Branch Manager, Finance or director
const GST = 0.1;

function nextNumber(db, p) {
  const n = db.prepare('SELECT COUNT(*) n FROM purchase_orders WHERE project_id = ?').get(p.id).n + 1;
  return `PO-${p.number}-${String(n).padStart(3, '0')}`;
}
function limitFor(ctx) { const v = ctx.company && ctx.company.po_approval_limit; return v != null && v >= 0 ? v : DEFAULT_LIMIT; }
function canApprove(ctx, po) { return ctx.user.is_group_admin || ['branch_manager', 'finance'].includes(ctx.role) || (ctx.role === 'pm' && po.amount <= limitFor(ctx)); }
function load(ctx, id) {
  const po = ctx.db.prepare(`SELECT po.*, p.number project_number, p.name project_name, p.branch_id, cc.code cost_code, cc.name cost_code_name, cc.category,
      ru.name raised_by_name, au.name approved_by_name FROM purchase_orders po JOIN projects p ON p.id = po.project_id LEFT JOIN cost_codes cc ON cc.id = po.cost_code_id
      LEFT JOIN users ru ON ru.id = po.raised_by LEFT JOIN users au ON au.id = po.approved_by WHERE po.id = ?`).get(Number(id));
  if (!po) throw new HttpError(404, 'Purchase order not found');
  const p = A.loadProject(ctx, po.project_id); // 404s if the user cannot see the job
  po.lines = ctx.db.prepare('SELECT * FROM po_lines WHERE po_id = ? ORDER BY sort, id').all(po.id);
  po.invoices = ctx.db.prepare('SELECT i.*, u.name recorded_by_name FROM po_invoices i LEFT JOIN users u ON u.id = i.recorded_by WHERE i.po_id = ? ORDER BY received_at, id').all(po.id);
  po.open = Math.max(0, po.amount - po.invoiced); po.gst = Math.round(po.amount * GST * 100) / 100; po.needs_senior = po.amount > limitFor(ctx);
  return { po, p };
}
function writeLines(db, poId, lines) {
  db.prepare('DELETE FROM po_lines WHERE po_id = ?').run(poId);
  const ins = db.prepare('INSERT INTO po_lines (po_id, description, qty, unit, rate, amount, sort) VALUES (?,?,?,?,?,?,?)');
  let total = 0;
  (lines || []).forEach((l, i) => { const d = String(l.description || '').trim(); if (!d) return; const qty = +l.qty || 1, rate = +l.rate || 0; const amt = l.amount != null && l.amount !== '' ? +l.amount : Math.round(qty * rate * 100) / 100; ins.run(poId, d, qty, l.unit || null, rate, amt, i); total += amt; });
  return Math.round(total * 100) / 100;
}
const listSql = `SELECT po.*, p.number project_number, p.name project_name, cc.code cost_code, cc.name cost_code_name, cc.category, ru.name raised_by_name, au.name approved_by_name,
  MAX(0, po.amount - po.invoiced) open FROM purchase_orders po JOIN projects p ON p.id = po.project_id LEFT JOIN cost_codes cc ON cc.id = po.cost_code_id
  LEFT JOIN users ru ON ru.id = po.raised_by LEFT JOIN users au ON au.id = po.approved_by`;

module.exports = (r) => {
  // Register for the branch (or the user's jobs)
  r.get('/api/pos', A.requireBranch, (ctx) => {
    const sc = A.projectScope(ctx); const status = ctx.query.status;
    const rows = ctx.db.prepare(`${listSql} WHERE ${sc.sql} ${status ? 'AND po.status = ?' : ''} ORDER BY CASE po.status WHEN 'draft' THEN 0 WHEN 'approved' THEN 1 WHEN 'issued' THEN 2 ELSE 3 END, po.raised_at DESC`).all(...sc.params, ...(status ? [status] : []));
    const limit = limitFor(ctx);
    const sum = (f) => rows.filter(f).reduce((t, x) => t + x.amount, 0);
    return { limit, can_approve_all: ctx.user.is_group_admin || ['branch_manager', 'finance'].includes(ctx.role), pos: rows.map(x => ({ ...x, needs_senior: x.amount > limit })),
      summary: { awaiting: rows.filter(x => x.status === 'draft' && x.amount > 0).length, awaiting_amt: sum(x => x.status === 'draft'), open: rows.filter(x => ['approved', 'issued'].includes(x.status)).reduce((t, x) => t + x.open, 0), issued_n: rows.filter(x => x.status === 'issued').length, invoiced: rows.reduce((t, x) => t + x.invoiced, 0) } };
  });
  r.get('/api/projects/:id/pos', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id);
    const rows = ctx.db.prepare(`${listSql} WHERE po.project_id = ? ORDER BY po.raised_at DESC`).all(p.id); const limit = limitFor(ctx);
    const codes = ctx.db.prepare('SELECT id, code, name, category, budget, committed, actual FROM cost_codes WHERE project_id = ? ORDER BY code').all(p.id);
    return { limit, pos: rows.map(x => ({ ...x, needs_senior: x.amount > limit })), codes, summary: projectSummary(ctx.db, p).cost,
      by_code: codes.map(c => ({ ...c, po_open: rows.filter(x => x.cost_code_id === c.id && ['approved', 'issued'].includes(x.status)).reduce((t, x) => t + x.open, 0), po_n: rows.filter(x => x.cost_code_id === c.id && x.status !== 'rejected').length })).filter(c => c.po_n) };
  });
  r.get('/api/pos/:id', A.requireBranch, (ctx) => { const { po } = load(ctx, ctx.params.id); po.company = { name: ctx.company.name, abn: ctx.company.abn || null }; po.branch = ctx.branch ? { name: ctx.branch.name, code: ctx.branch.code } : null; return po; });

  r.post('/api/projects/:id/pos', A.requireBranch, (ctx) => {
    const p = A.loadProject(ctx, ctx.params.id); A.requireWrite(ctx, p); const b = ctx.body || {};
    const supplier = String(b.supplier || '').trim(); const description = String(b.description || '').trim(); if (!supplier || !description) throw new HttpError(400, 'Supplier and description are required');
    const ccId = b.cost_code_id ? Number(b.cost_code_id) : null; if (ccId && !ctx.db.prepare('SELECT 1 FROM cost_codes WHERE id = ? AND project_id = ?').get(ccId, p.id)) throw new HttpError(400, 'Cost code is not on this job');
    const number = nextNumber(ctx.db, p);
    const info = ctx.db.prepare('INSERT INTO purchase_orders (project_id, number, supplier, supplier_ref, description, cost_code_id, amount, status, expected_date, delivery, note, raised_by) VALUES (?,?,?,?,?,?,0,?,?,?,?,?)')
      .run(p.id, number, supplier, b.supplier_ref || null, description, ccId, 'draft', b.expected_date || null, b.delivery || null, b.note || null, ctx.user.id);
    const id = Number(info.lastInsertRowid); const total = writeLines(ctx.db, id, b.lines && b.lines.length ? b.lines : [{ description, qty: 1, rate: +b.amount || 0 }]);
    ctx.db.prepare('UPDATE purchase_orders SET amount = ? WHERE id = ?').run(total, id);
    A.audit(ctx, 'po.create', 'purchase_order', id, { project: p.number, number, supplier, amount: total });
    return load(ctx, id).po;
  });
  r.patch('/api/pos/:id', A.requireBranch, (ctx) => {
    const { po, p } = load(ctx, ctx.params.id); A.requireWrite(ctx, p); const b = ctx.body || {};
    if (!['draft', 'rejected'].includes(po.status)) throw new HttpError(409, `A ${po.status} purchase order cannot be edited — raise a new one or close it`);
    const sets = []; const vals = [];
    for (const k of ['supplier', 'supplier_ref', 'description', 'expected_date', 'delivery', 'note']) if (b[k] !== undefined) { sets.push(`${k} = ?`); vals.push(b[k] === '' ? null : String(b[k])); }
    if (b.cost_code_id !== undefined) { const ccId = b.cost_code_id ? Number(b.cost_code_id) : null; if (ccId && !ctx.db.prepare('SELECT 1 FROM cost_codes WHERE id = ? AND project_id = ?').get(ccId, p.id)) throw new HttpError(400, 'Cost code is not on this job'); sets.push('cost_code_id = ?'); vals.push(ccId); }
    if (b.lines) { const total = writeLines(ctx.db, po.id, b.lines); sets.push('amount = ?'); vals.push(total); }
    if (po.status === 'rejected') { sets.push("status = 'draft'"); sets.push('rejected_reason = NULL'); }
    if (sets.length) ctx.db.prepare(`UPDATE purchase_orders SET ${sets.join(', ')} WHERE id = ?`).run(...vals, po.id);
    A.audit(ctx, 'po.update', 'purchase_order', po.id, b);
    return load(ctx, po.id).po;
  });
  r.post('/api/pos/:id/approve', A.requireBranch, (ctx) => {
    const { po, p } = load(ctx, ctx.params.id); A.requireWrite(ctx, p);
    if (po.status !== 'draft') throw new HttpError(409, 'Only a draft can be approved'); if (!(po.amount > 0)) throw new HttpError(400, 'Add at least one line first');
    if (!canApprove(ctx, po)) throw new HttpError(403, `Over the ${Math.round(limitFor(ctx)).toLocaleString('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 })} PM limit — a Branch Manager or Finance must approve this one`);
    ctx.db.prepare("UPDATE purchase_orders SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE id = ?").run(ctx.user.id, po.id);
    A.audit(ctx, 'po.approve', 'purchase_order', po.id, { number: po.number, amount: po.amount });
    return load(ctx, po.id).po;
  });
  r.post('/api/pos/:id/reject', A.requireBranch, (ctx) => {
    const { po, p } = load(ctx, ctx.params.id); A.requireWrite(ctx, p); if (po.status !== 'draft') throw new HttpError(409, 'Only a draft can be rejected');
    if (!canApprove(ctx, po)) throw new HttpError(403, 'Not yours to reject');
    ctx.db.prepare("UPDATE purchase_orders SET status = 'rejected', rejected_reason = ? WHERE id = ?").run(String((ctx.body || {}).reason || '').trim() || null, po.id);
    A.audit(ctx, 'po.reject', 'purchase_order', po.id, { number: po.number }); return load(ctx, po.id).po;
  });
  r.post('/api/pos/:id/issue', A.requireBranch, (ctx) => {
    const { po, p } = load(ctx, ctx.params.id); A.requireWrite(ctx, p); if (po.status !== 'approved') throw new HttpError(409, 'Approve it first');
    ctx.db.prepare("UPDATE purchase_orders SET status = 'issued', issued_at = datetime('now') WHERE id = ?").run(po.id);
    A.audit(ctx, 'po.issue', 'purchase_order', po.id, { number: po.number, supplier: po.supplier }); return load(ctx, po.id).po;
  });
  r.post('/api/pos/:id/close', A.requireBranch, (ctx) => {
    const { po, p } = load(ctx, ctx.params.id); A.requireWrite(ctx, p); if (!['approved', 'issued'].includes(po.status)) throw new HttpError(409, 'Only an open purchase order can be closed');
    ctx.db.prepare("UPDATE purchase_orders SET status = 'closed', closed_at = datetime('now') WHERE id = ?").run(po.id);
    A.audit(ctx, 'po.close', 'purchase_order', po.id, { number: po.number, open_released: po.open }); return load(ctx, po.id).po;
  });
  // Supplier invoice against the PO: committed -> actual on its cost code
  r.post('/api/pos/:id/invoices', A.requireBranch, (ctx) => {
    const { po, p } = load(ctx, ctx.params.id); A.requireWrite(ctx, p); const b = ctx.body || {};
    if (!['approved', 'issued', 'closed'].includes(po.status)) throw new HttpError(409, 'Approve and issue the purchase order before recording invoices');
    const amount = Math.round((+b.amount || 0) * 100) / 100; if (!(amount > 0)) throw new HttpError(400, 'Invoice amount required');
    if (po.invoiced + amount > po.amount * 1.1 + 1) throw new HttpError(400, `That takes invoices to ${Math.round(po.invoiced + amount)} against a ${Math.round(po.amount)} order — raise a variation to the PO first`);
    const tx = ctx.db;
    tx.prepare("INSERT INTO po_invoices (po_id, invoice_no, amount, received_at, note, recorded_by) VALUES (?,?,?,?,?,?)").run(po.id, b.invoice_no || null, amount, b.received_at || new Date().toISOString().slice(0, 10), b.note || null, ctx.user.id);
    tx.prepare('UPDATE purchase_orders SET invoiced = invoiced + ? WHERE id = ?').run(amount, po.id);
    if (po.cost_code_id) tx.prepare('UPDATE cost_codes SET actual = actual + ?, ctc = CASE WHEN ctc IS NULL THEN NULL ELSE MAX(0, ctc - ?) END WHERE id = ?').run(amount, amount, po.cost_code_id);
    A.audit(ctx, 'po.invoice', 'purchase_order', po.id, { number: po.number, amount, invoice_no: b.invoice_no });
    return load(ctx, po.id).po;
  });
  r.get('/api/pos/meta/suppliers', A.requireBranch, (ctx) => ctx.db.prepare('SELECT supplier, COUNT(*) n FROM purchase_orders po JOIN projects p ON p.id = po.project_id JOIN branches b ON b.id = p.branch_id WHERE b.company_id = ? GROUP BY supplier ORDER BY n DESC LIMIT 50').all(ctx.company.id).map(x => x.supplier));
};
module.exports.DEFAULT_LIMIT = DEFAULT_LIMIT; module.exports.GST = GST;
