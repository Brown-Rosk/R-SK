'use strict';
// Demo only: make every live job carry a *live* forecast — a reviewed cost-to-complete on each cost code (so the
// forecast is actual + CTC, not the static budget-time forecast), and a PM-typed revenue profile on about a third of
// jobs so the S-curve chart shows the PM override against the automatic curve.
function seedForecast(db, { now = new Date() } = {}) {
  const { projectSummary } = require('../src/routes/projects');
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} 16:${pad(10 + (d.getUTCDate() % 45))}:00`;
  const lastME = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)); // last month-end review date
  const NOTES = ['Sub quote firmed', 'Labour trending over — crew size reviewed', 'Remaining qty re-measured', 'Allowance held', 'Plant hire extended 3 wks', 'Scope reduced by VO', null, null, null, null];
  const upd = db.prepare('UPDATE cost_codes SET ctc = ?, note = COALESCE(note, ?), reviewed_at = ?, reviewed_by = ? WHERE id = ?');
  const setProf = db.prepare('UPDATE projects SET revenue_profile = ? WHERE id = ?');
  const staged = stageFutureStarts(db, now);
  let codes = 0, profiles = 0;
  const jobs = db.prepare("SELECT * FROM projects WHERE status = 'live' ORDER BY id").all();
  // keep earned revenue a touch ahead of what has been claimed (a small positive WIP is the normal state of a job
  // that is being claimed properly): where the seeded claims run ahead of % complete on cost, bring actual cost up
  // and cost-to-complete down by the same amount so the forecast final cost is unchanged
  let aligned = 0;
  for (const p of jobs) {
    const s = projectSummary(db, p); const f = s.cost.forecast || 0; if (!f || !s.contract_total) continue;
    const pct = s.cost.actual / f; const claimedPct = s.claimed / s.contract_total; if (claimedPct <= pct * 1.02 || claimedPct > 0.97) continue;
    const target = Math.min(0.97, claimedPct * 1.03); const k = (target * f) / s.cost.actual;
    for (const c of db.prepare('SELECT id, actual, ctc, forecast, budget FROM cost_codes WHERE project_id = ?').all(p.id)) { const fin = c.ctc != null ? c.actual + c.ctc : Math.max(c.forecast || 0, c.budget || 0, c.actual || 0); const na = Math.round((c.actual || 0) * k); db.prepare('UPDATE cost_codes SET actual = ?, ctc = ? WHERE id = ?').run(na, Math.max(0, Math.round(fin - na)), c.id); }
    aligned++;
  }
  jobs.forEach((p, idx) => {
    let seed = p.id * 104729 + 17; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const rows = db.prepare('SELECT * FROM cost_codes WHERE project_id = ? AND ctc IS NULL').all(p.id);
    for (const c of rows) {
      const base = Math.max(c.forecast || 0, c.actual || 0, c.budget || 0);
      let ctc = Math.max(0, base - (c.actual || 0));
      const roll = rnd();
      if (roll < 0.12) ctc *= 1.15 + rnd() * 0.2;       // a line that has gone wrong
      else if (roll < 0.3) ctc *= 0.9 + rnd() * 0.08;    // a saving
      else ctc *= 0.98 + rnd() * 0.04;                   // noise
      if ((c.actual || 0) > 0 && base > 0 && c.actual / base > 0.97) ctc = 0; // finished lines
      const d = new Date(lastME); d.setUTCDate(d.getUTCDate() - Math.floor(rnd() * 3));
      upd.run(Math.round(ctc), roll < 0.3 ? NOTES[Math.floor(rnd() * NOTES.length)] : null, stamp(d), p.lead_pm_id, c.id); codes++;
    }
    // PM revenue profile on every third job: front-load or back-load the remaining revenue over the months to PC
    if (idx % 3 === 1 && p.pc_date && !p.revenue_profile) {
      const { projectSummary } = require('../src/routes/projects');
      const s = projectSummary(db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0;
      const remRev = Math.max(0, s.contract_total - s.contract_total * pct); if (remRev < 1000) return;
      const months = []; const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)); const pc = Date.parse(p.pc_date);
      while (d.getTime() <= pc && months.length < 18) { months.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`); d.setUTCMonth(d.getUTCMonth() + 1); }
      if (!months.length) months.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`);
      const n = months.length; const front = rnd() < 0.5;
      const w = months.map((_, i) => front ? (n - i) : (i + 1)); const tot = w.reduce((a, b) => a + b, 0);
      const prof = {}; let acc = 0;
      months.forEach((m, i) => { const v = i === n - 1 ? Math.round(remRev - acc) : Math.round(remRev * w[i] / tot / 1000) * 1000; prof[m] = Math.max(0, v); acc += v; });
      setProf.run(JSON.stringify(prof), p.id); profiles++;
    }
  });
  const claims = backfillClaims(db, now);
  return { codes, profiles, claims, aligned, staged };
}

// Demo only: a slice of the secured book has not started yet — starts in January, March and September next year —
// so the forward reports ramp up and down instead of only tailing off. The most recently started jobs of the first
// company are pushed forward with their duration kept; nothing has been spent or claimed on them.
function stageFutureStarts(db, now) {
  const already = db.prepare("SELECT COUNT(*) n FROM projects WHERE status = 'live' AND start_date > ?").get(now.toISOString().slice(0, 10)).n; if (already) return 0;
  const co = db.prepare('SELECT id FROM companies ORDER BY id LIMIT 1').get(); if (!co) return 0;
  const { projectSummary } = require('../src/routes/projects');
  // the biggest jobs that are still early: the two largest start in September, the next two in March, the rest in January
  const early = db.prepare("SELECT p.* FROM projects p JOIN branches b ON b.id = p.branch_id WHERE b.company_id = ? AND p.status = 'live' AND p.start_date IS NOT NULL AND p.pc_date IS NOT NULL ORDER BY p.contract_value DESC").all(co.id)
    .filter(p => { if (p.id <= 5 && p.number !== '26-0470') return false; const s = projectSummary(db, p); const f = s.cost.forecast || 0; return f > 0 && s.cost.actual / f < 0.45; }).slice(0, 7);
  const palmer = db.prepare("SELECT * FROM projects WHERE number = '26-0470' AND status = 'live'").get(); if (palmer && !early.find(p => p.id === palmer.id)) early.push(palmer);
  const y = now.getUTCFullYear() + 1;
  const waves = [[`${y}-09-06`, 7], [`${y}-09-20`, 8], [`${y}-03-01`, 8], [`${y}-03-15`, 7], [`${y}-01-18`, 7], [`${y}-01-11`, 8], [`${y}-01-25`, 6], [`${y}-01-18`, 6]];
  early.forEach((p, i) => {
    const [start, maxMonths] = waves[i]; const origMonths = Math.round((Date.parse(p.pc_date) - Date.parse(p.start_date)) / (30.4 * 86400000));
    const months = Math.max(4, Math.min(origMonths, maxMonths)); const d = new Date(start + 'T00:00:00Z'); d.setUTCMonth(d.getUTCMonth() + months); const pc = d.toISOString().slice(0, 10);
    db.prepare('UPDATE projects SET start_date = ?, pc_date = ?, revenue_profile = NULL WHERE id = ?').run(start, pc, p.id);
    db.prepare('UPDATE cost_codes SET actual = 0, committed = ROUND(committed * 0.3), ctc = NULL, forecast = budget, reviewed_at = NULL, reviewed_by = NULL WHERE project_id = ?').run(p.id);
    db.prepare('DELETE FROM claims WHERE project_id = ?').run(p.id);
    db.prepare('DELETE FROM timesheet_entries WHERE project_id = ?').run(p.id);
    db.prepare('UPDATE programme_stages SET pct_complete = 0 WHERE project_id = ?').run(p.id);
    db.prepare("UPDATE variations SET status = 'draft', approved_amt = NULL, approved_at = NULL, submitted_at = NULL WHERE project_id = ? AND status <> 'draft'").run(p.id);
  });
  return early.length;
}

// Jobs whose claim history stops short of the last month-end (the hand-built pilot jobs) get the missing months
// appended from their own SOV: existing claims are left exactly as they are (ids, VO lines, drafts), the previously
// served claim is certified, and the new months carry cumulative claimed up to about where earned revenue sits today.
function backfillClaims(db, now) {
  const iso = (d) => d.toISOString().slice(0, 10);
  const eom = (y, m) => new Date(Date.UTC(y, m + 1, 0));
  const lastPE = eom(now.getUTCFullYear(), now.getUTCMonth() - 1);
  const { projectSummary } = require('../src/routes/projects');
  const insC = db.prepare('INSERT INTO claims (project_id, number, period_end, status, serve_by, served_at, certified_at, certified_amt, drafted_by, approved_by) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const insL = db.prepare('INSERT INTO claim_lines (claim_id, kind, ref_id, description, contract_amt, prev_claimed, this_claim, sort) VALUES (?,?,?,?,?,?,?,?)');
  let touched = 0;
  for (const p of db.prepare("SELECT * FROM projects WHERE status = 'live' AND start_date IS NOT NULL").all()) {
    const start = new Date(p.start_date + 'T00:00:00Z'); if (eom(start.getUTCFullYear(), start.getUTCMonth()) > lastPE) continue; // too new to have a history
    const done = db.prepare("SELECT * FROM claims WHERE project_id = ? AND status IN ('served','certified') ORDER BY period_end").all(p.id);
    const latest = done.length ? done[done.length - 1] : null;
    if (latest && latest.period_end >= iso(lastPE)) continue; // already current
    const sov = db.prepare('SELECT * FROM sov_items WHERE project_id = ? ORDER BY sort, id').all(p.id); if (!sov.length) continue;
    const prev = new Map(); let prevTotal = 0, prevCert = 0;
    for (const l of db.prepare("SELECT ref_id, SUM(this_claim) t FROM claim_lines l JOIN claims c ON c.id = l.claim_id WHERE c.project_id = ? AND l.kind = 'base' AND c.status IN ('served','certified') GROUP BY ref_id").all(p.id)) { prev.set(l.ref_id, l.t); prevTotal += l.t; }
    for (const c of done) prevCert += c.certified_amt || 0;
    const s = projectSummary(db, p); const f = s.cost.forecast || 0; const pct = f > 0 ? Math.min(1, s.cost.actual / f) : 0; const earned = s.contract_total * pct;
    const target = Math.max(prevTotal, earned * 0.96); const scale = prevTotal > 0 ? target / prevTotal : 0;
    const cumToday = sov.map((r, i) => { let v = prevTotal > 0 ? (prev.get(r.id) || 0) * scale : 0; if (prevTotal === 0) { const lo = i / sov.length * 0.9; v = r.amount * (r.code === 'A1' ? Math.min(1, pct * 3) : Math.max(0, Math.min(1, (pct - lo) / 0.45))); } return Math.max(prev.get(r.id) || 0, Math.min(r.amount, Math.round(v / 100) * 100)); });
    const approver = db.prepare("SELECT user_id FROM branch_members WHERE branch_id = ? AND role IN ('branch_manager','finance') ORDER BY role LIMIT 1").get(p.branch_id); const bm = approver ? approver.user_id : p.lead_pm_id;
    // certify the claim that was sitting as served
    if (latest && latest.status === 'served') { const cum = db.prepare("SELECT COALESCE(SUM(prev_claimed + this_claim),0) t FROM claim_lines WHERE claim_id = ?").get(latest.id).t; const amt = Math.round(Math.max(0, cum * 0.95 - prevCert)); const cert = new Date(Date.parse(latest.served_at || latest.period_end) + 17 * 86400000); db.prepare("UPDATE claims SET status = 'certified', certified_at = ?, certified_amt = ? WHERE id = ?").run(iso(cert), amt, latest.id); prevCert += amt; }
    // months missing *before* the first claim (hand-built jobs start claiming months after start): insert them and
    // carve the first claim's cumulative back across them, renumbering the existing claims up
    if (done.length) {
      const first = done[0]; const firstPE = new Date(first.period_end + 'T00:00:00Z');
      const early = []; let e = eom(start.getUTCFullYear(), start.getUTCMonth()); while (e < firstPE) { early.push(e); e = eom(e.getUTCFullYear(), e.getUTCMonth() + 1); }
      if (early.length) {
        const firstLines = db.prepare("SELECT * FROM claim_lines WHERE claim_id = ? AND kind = 'base'").all(first.id);
        const all = db.prepare('SELECT id, number FROM claims WHERE project_id = ? ORDER BY number DESC').all(p.id);
        for (const c of all) db.prepare('UPDATE claims SET number = ? WHERE id = ?').run(c.number + 500, c.id);
        for (const c of all) db.prepare('UPDATE claims SET number = ? WHERE id = ?').run(c.number + early.length, c.id);
        const S = (x) => x - Math.sin(2 * Math.PI * x) / (2 * Math.PI); const span = firstPE - start;
        const cumE = new Map(); let certE = 0;
        early.forEach((pend, i) => {
          const frac = S(Math.max(0.05, Math.min(0.95, (pend - start) / span))) * 0.85;
          const served = new Date(Date.UTC(pend.getUTCFullYear(), pend.getUTCMonth() + 1, 5)); const cert = new Date(served); cert.setUTCDate(cert.getUTCDate() + 17);
          const cid = Number(insC.run(p.id, i + 1, iso(pend), 'certified', iso(served), iso(served), iso(cert), null, p.lead_pm_id, bm).lastInsertRowid);
          let cumTotal = 0;
          firstLines.forEach((l, k) => { const target = l.prev_claimed + l.this_claim; const cum = Math.round(target * frac / 100) * 100; const pv = cumE.get(l.ref_id) || 0; const t = Math.max(0, cum - pv); insL.run(cid, 'base', l.ref_id, l.description, l.contract_amt, pv, t, k); cumE.set(l.ref_id, pv + t); cumTotal += pv + t; });
          const certAmt = Math.round(Math.max(0, cumTotal * 0.95 - certE)); db.prepare('UPDATE claims SET certified_amt = ? WHERE id = ?').run(certAmt, cid); certE += certAmt;
        });
        let firstCum = 0;
        for (const l of firstLines) { const pv = cumE.get(l.ref_id) || 0; db.prepare('UPDATE claim_lines SET prev_claimed = ?, this_claim = ? WHERE id = ?').run(pv, Math.max(0, l.prev_claimed + l.this_claim - pv), l.id); firstCum += l.prev_claimed + l.this_claim; }
        if (first.status === 'certified') { const amt = Math.round(Math.max(0, firstCum * 0.95 - certE)); db.prepare('UPDATE claims SET certified_amt = ? WHERE id = ?').run(amt, first.id); prevCert = prevCert - (first.certified_amt || 0) + amt + certE; }
        latest.number += early.length;
      }
    }
    // months to add
    const periods = []; let pe = latest ? eom(new Date(latest.period_end).getUTCFullYear(), new Date(latest.period_end).getUTCMonth() + 1) : eom(start.getUTCFullYear(), start.getUTCMonth());
    const draft = db.prepare("SELECT id, period_end FROM claims WHERE project_id = ? AND status NOT IN ('served','certified') ORDER BY period_end").all(p.id);
    const stopAt = draft.length ? draft[0].period_end : null; // an in-progress draft stays the open claim; only fill the months before it
    while (pe <= lastPE && (!stopAt || iso(pe) < stopAt)) { periods.push(pe); pe = eom(pe.getUTCFullYear(), pe.getUTCMonth() + 1); }
    if (!periods.length) continue;
    let number = latest ? latest.number : 0;
    const base = sov.map(r => prev.get(r.id) || 0);
    draft.forEach((d, k) => db.prepare('UPDATE claims SET number = ? WHERE id = ?').run(900 + k, d.id));
    periods.forEach((pend, i) => {
      const w = (i + 1) / periods.length; const isLast = i === periods.length - 1;
      const served = new Date(Date.UTC(pend.getUTCFullYear(), pend.getUTCMonth() + 1, 5)); const cert = new Date(served); cert.setUTCDate(cert.getUTCDate() + 17);
      const status = isLast ? 'served' : 'certified'; number++;
      const cid = Number(insC.run(p.id, number, iso(pend), status, iso(served), iso(served), status === 'certified' ? iso(cert) : null, null, p.lead_pm_id, bm).lastInsertRowid);
      let cumTotal = 0;
      sov.forEach((r, k) => { const cum = isLast ? cumToday[k] : Math.round((base[k] + (cumToday[k] - base[k]) * w) / 100) * 100; const pv = prev.get(r.id) || 0; const t = Math.max(0, cum - pv); insL.run(cid, 'base', r.id, `${r.code} ${r.description}`, r.amount, pv, t, k); prev.set(r.id, pv + t); cumTotal += pv + t; });
      if (status === 'certified') { const certAmt = Math.round(Math.max(0, cumTotal * 0.95 - prevCert)); db.prepare('UPDATE claims SET certified_amt = ? WHERE id = ?').run(certAmt, cid); prevCert += certAmt; }
    });
    // keep any in-progress draft numbered after the history, with its prev_claimed brought up to date
    for (const d of draft) { number++; db.prepare('UPDATE claims SET number = ? WHERE id = ?').run(number, d.id); for (const r of sov) db.prepare("UPDATE claim_lines SET prev_claimed = ?, this_claim = MAX(0, prev_claimed + this_claim - ?) WHERE claim_id = ? AND kind = 'base' AND ref_id = ?").run(prev.get(r.id) || 0, prev.get(r.id) || 0, d.id, r.id); }
    touched++;
  }
  return touched;
}
module.exports = { seedForecast };
if (require.main === module) { const { open } = require('../src/db'); const db = open(); console.log('forecast seeded:', seedForecast(db)); }
