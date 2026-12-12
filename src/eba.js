'use strict';
// Victorian EBA rate tables for the two fire trades. Each classification carries its dated wage steps so the rate in
// force on a given day is picked automatically (1 March steps for wet fire, 1 October for dry fire).
//
// Wet fire: CEPU – Plumbing Division (Vic) Fire Protection Enterprise Agreement 2024–2027 (the pattern agreement
// signed by Victorian fire sprinkler contractors), Appendix A. Figures below are the agreement's published hourly
// rates and allowances. 36-hour week, 26 RDOs a year, all overtime at double time (apprentices: time and a half
// for the first hour), weekend work at double time.
//
// Dry fire: ETU Victorian Electrical Contracting Enterprise Agreement 2025–2029 structure (36-hour week, 26 RDOs,
// Electrical Worker grades, adult-apprentice scale). The EW5–EW8 hourly figures are INDICATIVE — load the
// agreement's Appendix A table over them (Staff & rates → Import CSV); the apprentice figures are the published ones.

const WET_SOURCE = 'CEPU–Plumbing Division (Vic) Fire Protection EBA 2024–2027, Appendix A';
const DRY_SOURCE = 'ETU Vic Electrical Contracting EBA 2025–2029 — indicative, replace with Appendix A';
const WET_DATES = ['2024-03-01', '2025-03-01', '2026-03-01', '2027-03-01'];
const DRY_DATES = ['2025-10-01', '2026-10-01', '2027-10-01', '2028-10-01'];
const steps = (dates, vals) => dates.map((d, i) => ({ from: d, base: vals[i] }));

// Weekly on-costs that do not scale with the wage (employer-paid, per employee): expressed as a weekly $ figure
// and converted to a percentage of the classification's ordinary weekly wage when the row is built.
const WET_FIXED_WEEKLY = { 'Incolink (incl. industry officer)': 207.09, 'Redundancy protection': 160.00, 'Income protection (annual ÷ 52)': 1600 / 52 };
const WET_PCT = { 'Superannuation': 0.12, 'CoINVEST long service': 0.027, 'Payroll tax (VIC)': 0.0485, 'WorkCover': 0.025 };
const DRY_FIXED_WEEKLY = { 'Protect redundancy': 125.00, 'Protect income protection': 32.00, 'Tool allowance (own transport)': 45.64 };
const DRY_PCT = { 'Superannuation': 0.12, 'CoINVEST long service': 0.027, 'Payroll tax (VIC)': 0.0485, 'WorkCover': 0.025 };

const WET_FIRE = [
  { classification: 'Registered Sprinkler Fitter', steps: steps(WET_DATES, [57.03, 59.83, 62.72, 65.77]), travel: [57.03, 59.83, 62.72, 65.77] },
  { classification: 'Unregistered / Provisional Sprinkler Fitter', steps: steps(WET_DATES, [55.91, 58.66, 61.49, 64.20]), travel: [55.91, 58.66, 61.49, 64.20] },
  { classification: "Sprinkler Fitter's Labourer", steps: steps(WET_DATES, [44.09, 46.28, 48.56, 50.71]), travel: [35.45, 36.46, 37.48, 38.50], no_site: true },
  { classification: 'Apprentice — 1st year', steps: steps(WET_DATES, [25.83, 27.06, 28.28, 29.50]), travel: [19.74, 20.31, 20.88, 21.44], apprentice: true },
  { classification: 'Apprentice — 2nd year', steps: steps(WET_DATES, [28.49, 29.85, 31.19, 32.54]), travel: [23.65, 24.33, 25.01, 25.69], apprentice: true },
  { classification: 'Apprentice — 3rd year', steps: steps(WET_DATES, [39.13, 40.99, 42.84, 44.69]), travel: [29.55, 30.40, 31.25, 32.10], apprentice: true },
  { classification: 'Apprentice — 4th year', steps: steps(WET_DATES, [47.15, 49.38, 51.61, 53.83]), travel: [35.45, 36.46, 37.48, 38.50], apprentice: true },
];
const WET_FARES = [25.88, 26.63, 27.37, 28.11];            // per day
const WET_SITE_ALLOW = [3.34, 3.44, 3.54, 3.63];           // service / testing / site allowance per hour
const WET_LEADING_HAND = [74.56, 76.70, 78.84, 80.98];     // per week, up to 10 people

const DRY_FIRE = [
  { classification: 'Electrical Worker Grade 5 (licensed electrician)', steps: steps(DRY_DATES, [60.50, 62.92, 65.44, 68.06]), indicative: true },
  { classification: 'Electrical Worker Grade 6', steps: steps(DRY_DATES, [63.53, 66.07, 68.71, 71.46]), indicative: true },
  { classification: 'Electrical Worker Grade 7 (fire technician)', steps: steps(DRY_DATES, [66.55, 69.21, 71.98, 74.86]), indicative: true },
  { classification: 'Electrical Worker Grade 8 (leading hand)', steps: steps(DRY_DATES, [69.58, 72.36, 75.25, 78.26]), indicative: true },
  { classification: 'Adult apprentice — 1st year', steps: steps(DRY_DATES, [28.57, 29.71, 30.90, 32.14]), apprentice: true },
  { classification: 'Adult apprentice — 2nd year', steps: steps(DRY_DATES, [34.96, 36.36, 37.81, 39.32]), apprentice: true },
  { classification: 'Adult apprentice — 3rd year', steps: steps(DRY_DATES, [42.47, 44.17, 45.94, 47.78]), apprentice: true },
  { classification: 'Adult apprentice — 4th year', steps: steps(DRY_DATES, [50.00, 52.00, 54.08, 56.24]), apprentice: true, indicative: true },
];
const DRY_FARES = [38.40, 39.44, 40.50, 41.60];            // fares & travel per day (indicative)

function stepAt(stepsArr, date) { let v = stepsArr[0].base; for (const s of stepsArr) if (s.from <= date) v = s.base; return v; }
function stepIndex(dates, date) { let i = 0; dates.forEach((d, k) => { if (d <= date) i = k; }); return i; }
function nextStep(stepsArr, date) { return stepsArr.find(s => s.from > date) || null; }

// Build wage_rates rows for a company/state from the tables; `date` fixes which step is current for the stored base.
function vicFireRows(date = new Date().toISOString().slice(0, 10)) {
  const rows = [];
  const wi = stepIndex(WET_DATES, date), di = stepIndex(DRY_DATES, date);
  for (const c of WET_FIRE) {
    const base = stepAt(c.steps, date); const weekly = base * 36;
    const fixed = c.apprentice ? 30.76 + WET_FIXED_WEEKLY['Income protection (annual ÷ 52)'] : Object.values(WET_FIXED_WEEKLY).reduce((a, b) => a + b, 0);
    const pct = Object.values(WET_PCT).reduce((a, b) => a + b, 0) + fixed / weekly;
    rows.push({ state: 'VIC', trade: 'Wet fire', classification: c.classification, base_hourly: base, ot_1: c.apprentice ? 1.5 : 2.0, ot_2: 2.0, sat_mult: 2.0, sun_mult: 2.0,
      daily_allowances: Math.round((WET_FARES[wi] + c.travel[wi]) * 100) / 100, allowance_per_hour: c.no_site ? 0 : WET_SITE_ALLOW[wi], oncost_pct: Math.round(pct * 1000) / 1000, ordinary_hours: 7.2,
      source: WET_SOURCE, effective_from: WET_DATES[wi], steps: JSON.stringify(c.steps), notes: `36 h week, 26 RDOs. Fares $${WET_FARES[wi]}/day + travel $${c.travel[wi]}/day${c.no_site ? '' : `; service/site allowance $${WET_SITE_ALLOW[wi]}/h`}. On-costs: ${Object.entries(WET_PCT).map(([k, v]) => `${k} ${(v * 100).toFixed(2)}%`).join(', ')}; ${c.apprentice ? 'Incolink $30.76/wk' : Object.entries(WET_FIXED_WEEKLY).map(([k, v]) => `${k} $${v.toFixed(2)}/wk`).join(', ')}. Leading hand +$${WET_LEADING_HAND[wi]}/wk.` });
  }
  for (const c of DRY_FIRE) {
    const base = stepAt(c.steps, date); const weekly = base * 36;
    const fixed = Object.values(DRY_FIXED_WEEKLY).reduce((a, b) => a + b, 0) * (c.apprentice ? 0.5 : 1);
    const pct = Object.values(DRY_PCT).reduce((a, b) => a + b, 0) + fixed / weekly;
    rows.push({ state: 'VIC', trade: 'Dry fire', classification: c.classification, base_hourly: base, ot_1: 1.5, ot_2: 2.0, sat_mult: 1.5, sun_mult: 2.0,
      daily_allowances: DRY_FARES[di], allowance_per_hour: 0, oncost_pct: Math.round(pct * 1000) / 1000, ordinary_hours: 7.2,
      source: c.indicative ? DRY_SOURCE : DRY_SOURCE.replace(' — indicative, replace with Appendix A', ', Appendix A'), effective_from: DRY_DATES[di], steps: JSON.stringify(c.steps),
      notes: `36 h week, 26 RDOs. Fares & travel $${DRY_FARES[di]}/day. OT ×1.5 first 2 h then ×2; Sat ×1.5 first 2 h then ×2; Sun ×2. On-costs: ${Object.entries(DRY_PCT).map(([k, v]) => `${k} ${(v * 100).toFixed(2)}%`).join(', ')}; ${Object.entries(DRY_FIXED_WEEKLY).map(([k, v]) => `${k} $${v.toFixed(2)}/wk`).join(', ')}.${c.indicative ? ' INDICATIVE RATE — verify against the agreement.' : ''}` });
  }
  return rows;
}
// Rate in force today for a stored row (its dated steps win over the stored base).
function currentBase(row, date = new Date().toISOString().slice(0, 10)) {
  if (!row || !row.steps) return row ? row.base_hourly : 0;
  try { const s = JSON.parse(row.steps); return Array.isArray(s) && s.length ? stepAt(s, date) : row.base_hourly; } catch (e) { return row.base_hourly; }
}
module.exports = { WET_FIRE, DRY_FIRE, WET_SOURCE, DRY_SOURCE, vicFireRows, currentBase, nextStep, stepAt };
