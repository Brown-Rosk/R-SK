'use strict';
// Demo only: back-fill month-end cost reviews for the last six months on every live job, so the monthly and quarterly
// reports have movement to show. Progress is interpolated from start date → today's position; forecasts drift a little
// (a job that is over budget today got there gradually). Claimed-to-date is the real figure from the seeded claims.
function seedReviews(db, { months = 6, now = new Date() } = {}) {
  const { projectSummary } = require('../src/routes/projects');
  const pad = (n) => String(n).padStart(2, '0');
  const cur = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}`;
  const periods = []; for (let k = months; k >= 1; k--) { const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - k, 1)); periods.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`); }
  const ins = db.prepare(`INSERT INTO cost_reviews (project_id, period, contract_total, budget, committed, actual, forecast, claimed, earned, wip, forecast_margin_pct, note, reviewed_by, reviewed_at, lines)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(project_id, period) DO NOTHING`);
  const claimedTo = db.prepare(`SELECT COALESCE(SUM(l.this_claim),0) a FROM claims c JOIN claim_lines l ON l.claim_id = c.id WHERE c.project_id = ? AND c.status IN ('served','certified') AND c.period_end <= ?`);
  const voTo = db.prepare(`SELECT COALESCE(SUM(approved_amt),0) a FROM variations WHERE project_id = ? AND status = 'approved' AND approved_at <= ?`);
  const NOTES = ['Sub quote came in over; recovered part in VO', 'Labour running ahead of programme', 'Plant delivery slipped a month — prelims extended', 'Claim catch-up this period', 'Design change absorbed; margin held', null, null, null];
  let n = 0;
  for (const p of db.prepare("SELECT * FROM projects WHERE status = 'live'").all()) {
    const s = projectSummary(db, p); const fNow = s.cost.forecast || 0; const aNow = s.cost.actual || 0; if (!fNow) continue;
    const start = p.start_date ? Date.parse(p.start_date) : now.getTime() - 300 * 86400000; const t0 = now.getTime();
    let seed = p.id * 7919; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const driftEnd = fNow - s.cost.budget; // where the forecast ended up vs budget
    periods.forEach((per, i) => {
      const end = Date.parse(per + '-28'); if (end < start) return;
      const frac = Math.max(0.02, Math.min(1, (end - start) / (t0 - start))); // share of the journey so far
      const actual = aNow * Math.pow(frac, 1.15);
      const forecast = s.cost.budget + driftEnd * Math.min(1, frac * 1.3) + (rnd() - 0.5) * 0.01 * fNow * (1 - frac);
      const contract = p.contract_value + voTo.get(p.id, per + '-31').a;
      const claimed = claimedTo.get(p.id, per + '-31').a;
      const pct = forecast > 0 ? Math.min(1, actual / forecast) : 0; const earned = contract * pct;
      const budgetShare = s.cost.budget; const committed = s.cost.committed * frac;
      const at = per + '-' + pad(26 + Math.floor(rnd() * 4)) + ' 17:' + pad(Math.floor(rnd() * 60)) + ':00';
      ins.run(p.id, per, contract, budgetShare, committed, actual, forecast, claimed, earned, earned - claimed, contract ? (contract - forecast) / contract : null, i % 2 === 0 ? NOTES[Math.floor(rnd() * NOTES.length)] : null, p.lead_pm_id, at); n++;
    });
  }
  return n;
}
module.exports = { seedReviews };
if (require.main === module) { const { open } = require('../src/db'); const db = open(); console.log('reviews added:', seedReviews(db)); }
