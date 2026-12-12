'use strict';
// Demo only: purchase orders on every started job — issued and part-invoiced, a few awaiting approval (some over the
// PM limit), a couple closed — and a 16-week labour schedule per job shaped to its remaining work.
const SUPPLIERS = {
  fire: [['Viking Fire Supplies', 'material', 'Sprinkler heads, grooved fittings and pipe — levels {a}–{b}'], ['Reliable Automatic Sprinkler', 'material', 'Alarm valves and flow switches'], ['Tyco Fire Products', 'material', 'Pump set and controller'], ['Kennards Hire', 'plant', 'Scissor lift hire — {w} weeks'], ['Pipetech Fabrications', 'subcontract', 'Prefabricated mains and risers'], ['Potter Signal Australia', 'material', 'Detection devices and cabling']],
  mechanical: [['Fantech', 'material', 'Fans and attenuators'], ['Daikin Australia', 'material', 'VRV condensers and fan coils'], ['Metalflex Ductwork', 'subcontract', 'Ductwork fabrication — levels {a}–{b}'], ['Coates Hire', 'plant', 'Boom lift hire — {w} weeks'], ['Pacific Insulation', 'material', 'Duct and pipe insulation']],
  electrical: [['Rexel', 'material', 'Cable, containment and accessories — levels {a}–{b}'], ['Schneider Electric', 'material', 'Main switchboard and distribution boards'], ['L&H Group', 'material', 'Luminaires and emergency lighting'], ['Kennards Hire', 'plant', 'Scissor lift hire — {w} weeks'], ['Cablelogic Communications', 'subcontract', 'Structured cabling and testing']],
  hydraulic: [['Reece Plumbing', 'material', 'Copper, PEX and fittings — levels {a}–{b}'], ['Rinnai Australia', 'material', 'Hot water plant'], ['Coates Hire', 'plant', 'Excavator and trench shields — {w} weeks'], ['Civil Pipeworks', 'subcontract', 'External drainage and connections']],
};
function seedPurchasing(db, { now = new Date() } = {}) {
  const today = now.toISOString().slice(0, 10);
  if (db.prepare('SELECT COUNT(*) n FROM purchase_orders').get().n) return { pos: 0, plans: 0 };
  const { projectSummary } = require('../src/routes/projects');
  const { mondayOf, weeksFrom } = require('../src/routes/labour');
  const insPO = db.prepare('INSERT INTO purchase_orders (project_id, number, supplier, description, cost_code_id, amount, invoiced, status, expected_date, delivery, raised_by, raised_at, approved_by, approved_at, issued_at, closed_at, supplier_email, sent_to, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const emailOf = (supplier) => 'orders@' + supplier.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 18) + '.com.au';
  const insSup = db.prepare('INSERT OR IGNORE INTO suppliers (company_id, name, email) VALUES (?,?,?)');
  const insL = db.prepare('INSERT INTO po_lines (po_id, description, qty, unit, rate, amount, sort) VALUES (?,?,?,?,?,?,?)');
  const insI = db.prepare('INSERT INTO po_invoices (po_id, invoice_no, amount, received_at, recorded_by) VALUES (?,?,?,?,?)');
  const insPlan = db.prepare('INSERT OR REPLACE INTO labour_plan (project_id, week_start, trade, heads, hours_per_head, updated_by) VALUES (?,?,?,?,38,?)');
  const stamp = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
  let pos = 0, plans = 0;
  for (const p of db.prepare("SELECT p.* FROM projects p WHERE p.status = 'live' ORDER BY p.id").all()) {
    let seed = p.id * 7919 + 3; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const started = p.start_date <= today; const s = projectSummary(db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0;
    const bm = db.prepare("SELECT user_id FROM branch_members WHERE branch_id = ? AND role = 'branch_manager' LIMIT 1").get(p.branch_id); const approver = bm ? bm.user_id : p.lead_pm_id;
    const codes = db.prepare('SELECT * FROM cost_codes WHERE project_id = ?').all(p.id);
    const codeFor = (cat) => codes.find(c => c.category === cat) || codes.find(c => c.category === 'material') || codes[0];
    // ---- purchase orders
    if (started && codes.length) {
      const list = SUPPLIERS[p.discipline] || SUPPLIERS.fire; const n = 3 + Math.floor(rnd() * 4); const used = new Set();
      for (let i = 0; i < n; i++) {
        const [supplier, cat, tmpl] = list[Math.floor(rnd() * list.length)]; const cc = codeFor(cat); if (!cc) continue;
        const key = supplier + tmpl; if (used.has(key) && rnd() < 0.7) continue; used.add(key);
        const base = Math.max(5000, (cc.budget || 50000) * (0.08 + rnd() * 0.22)); const amount = Math.round(base / 100) * 100;
        const a = 1 + Math.floor(rnd() * 8); const desc = tmpl.replace('{a}', a).replace('{b}', a + 2 + Math.floor(rnd() * 4)).replace('{w}', 4 + Math.floor(rnd() * 9));
        const roll = rnd(); let status = 'issued', invoiced = 0; if (roll < 0.18) status = 'draft'; else if (roll < 0.3) status = 'approved'; else if (roll < 0.45) status = 'closed';
        const raised = new Date(now.getTime() - (10 + rnd() * 150) * 86400000); const approvedAt = new Date(raised.getTime() + (1 + rnd() * 3) * 86400000); const issuedAt = new Date(approvedAt.getTime() + 86400000);
        if (status === 'issued') invoiced = Math.round(amount * (rnd() < 0.3 ? 0 : 0.3 + rnd() * 0.6) / 100) * 100; if (status === 'closed') invoiced = amount;
        const number = `PO-${p.number}-${String(db.prepare('SELECT COUNT(*) n FROM purchase_orders WHERE project_id = ?').get(p.id).n + 1).padStart(3, '0')}`;
        const expected = new Date(issuedAt.getTime() + (7 + rnd() * 40) * 86400000).toISOString().slice(0, 10);
        const email = emailOf(supplier); const sent = ['issued', 'closed'].includes(status);
        const id = Number(insPO.run(p.id, number, supplier, desc, cc.id, amount, invoiced, status, expected, rnd() < 0.5 ? 'Site — deliver to loading dock, call PM 30 min ahead' : 'Collect from supplier', p.lead_pm_id, stamp(raised),
          status === 'draft' ? null : (amount > 10000 ? approver : p.lead_pm_id), status === 'draft' ? null : stamp(approvedAt), sent ? stamp(issuedAt) : null, status === 'closed' ? stamp(new Date(issuedAt.getTime() + 30 * 86400000)) : null, email, sent ? email : null, sent ? stamp(issuedAt) : null).lastInsertRowid);
        insSup.run(db.prepare('SELECT company_id FROM branches WHERE id = ?').get(p.branch_id).company_id, supplier, email);
        // lines: 1–3
        const nl = 1 + Math.floor(rnd() * 3); let left = amount; const units = cat === 'plant' ? 'wk' : cat === 'subcontract' ? 'lot' : 'ea';
        for (let k = 0; k < nl; k++) { const amt = k === nl - 1 ? left : Math.round(left * (0.3 + rnd() * 0.4) / 100) * 100; left -= amt; const qty = cat === 'plant' ? 4 + Math.floor(rnd() * 8) : cat === 'subcontract' ? 1 : 10 + Math.floor(rnd() * 200); insL.run(id, nl === 1 ? desc : `${desc} — item ${k + 1}`, qty, units, Math.round(amt / qty * 100) / 100, amt, k); }
        if (invoiced > 0) { const parts = invoiced === amount ? 1 : 1 + Math.floor(rnd() * 2); let rem = invoiced; for (let k = 0; k < parts; k++) { const amt = k === parts - 1 ? rem : Math.round(rem * 0.5 / 100) * 100; rem -= amt; insI.run(id, `${supplier.split(' ')[0].toUpperCase().slice(0, 4)}-${100000 + Math.floor(rnd() * 900000)}`, amt, new Date(issuedAt.getTime() + (10 + k * 20 + rnd() * 10) * 86400000).toISOString().slice(0, 10), p.lead_pm_id); } }
        // keep the job's cost totals where they were: the manual commitment on the code gives way to the PO
        if (['approved', 'issued'].includes(status)) db.prepare('UPDATE cost_codes SET committed = MAX(0, committed - ?) WHERE id = ?').run(amount - invoiced, cc.id);
        pos++;
      }
    }
    // ---- labour schedule: 16 weeks from this Monday, heads by trade following the remaining S-curve
    const trades = { fire: ['Wet fire', 'Dry fire'], mechanical: ['Mechanical'], electrical: ['Electrical'], hydraulic: ['Hydraulic'] }[p.discipline] || ['Wet fire'];
    const crew = db.prepare("SELECT COUNT(*) n FROM project_access pa JOIN users u ON u.id = pa.user_id JOIN branch_members bm ON bm.user_id = u.id AND bm.branch_id = ? AND bm.role = 'field' WHERE pa.project_id = ? AND u.active = 1").get(p.branch_id, p.id).n;
    const peak = Math.max(1, crew || 0, Math.round((s.contract_total || 500000) / 1600000)); const weeks = weeksFrom(mondayOf(now), 52);
    const t0 = Date.parse(p.start_date), t1 = Date.parse(p.pc_date || p.start_date) + 30 * 86400000; const S = (x) => x - Math.sin(2 * Math.PI * x) / (2 * Math.PI);
    weeks.forEach((w, i) => {
      const wt = Date.parse(w); if (wt < t0 - 6 * 86400000 || wt > t1) return;
      const x = Math.max(0, Math.min(1, (wt - t0) / (t1 - t0))); const slope = (S(Math.min(1, x + 0.05)) - S(Math.max(0, x - 0.05))) / 0.1; // 0..2 → crew intensity
      const heads = Math.max(wt >= t0 ? 1 : 0, Math.round(peak * Math.min(1, slope / 1.6) * (0.7 + rnd() * 0.6))); if (!heads) return;
      trades.forEach((t, k) => insPlan.run(p.id, w, t, k === 0 ? heads : Math.max(1, Math.round(heads / 3)), p.lead_pm_id)); plans++;
    });
  }
  return { pos, plans };
}
module.exports = { seedPurchasing };
if (require.main === module) { const { open } = require('../src/db'); console.log('purchasing seeded:', seedPurchasing(open())); }
