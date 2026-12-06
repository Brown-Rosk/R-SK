'use strict';
// Cost categories: the split a contractor actually manages a job by — labour vs material, then subs, plant, prelims.
const CATS = [
  ['labour', 'Labour'], ['material', 'Material'], ['subcontract', 'Subcontract'], ['plant', 'Plant & equipment'], ['prelims', 'Preliminaries'], ['other', 'Other'],
];
const KEYS = CATS.map(c => c[0]);
const LABELS = Object.fromEntries(CATS);
// Best guess from a cost code's name, for seeded data, CSV imports with no category column and old rows.
function guessCategory(name = '', code = '') {
  const n = String(name).toLowerCase(); const c = String(code).toLowerCase();
  if (/labour|labor|wages|crew|installer|site staff|timesheet/.test(n)) return 'labour';
  if (/subcontract|sub-contract|subbie|\bsub\b/.test(n)) return 'subcontract';
  if (/plant|equipment|hire|scaffold|ewp|crane|vehicle/.test(n)) return 'plant';
  if (/prelim|site establishment|supervision|site office|insurance|bond/.test(n)) return 'prelims';
  if (/material|pipe|duct|cable|containment|switchboard|gear|luminaire|fitting|sprinkler|valve|tank|pump|steel|consumable|supply/.test(n)) return 'material';
  if (/design|engineering|commission|defect|warranty|contingency|margin/.test(n)) return 'other';
  if (/^2\d/.test(c)) return 'material'; if (/^3\d/.test(c)) return 'labour'; if (/^4\d/.test(c)) return 'subcontract'; if (/^5\d/.test(c)) return 'prelims';
  return 'other';
}
function normCategory(v, name, code) { const s = String(v || '').toLowerCase().trim(); if (!s) return guessCategory(name, code); if (KEYS.includes(s)) return s; if (/^lab/.test(s)) return 'labour'; if (/^mat|^sup/.test(s)) return 'material'; if (/^sub/.test(s)) return 'subcontract'; if (/^pla|^equ|^hire/.test(s)) return 'plant'; if (/^pre/.test(s)) return 'prelims'; return guessCategory(name, code); }
module.exports = { CATS, KEYS, LABELS, guessCategory, normCategory };
