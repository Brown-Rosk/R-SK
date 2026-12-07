'use strict';
// Demo only: SWMS on every job that has started, with the crew's sign-offs — most signed, a few outstanding so the
// gate ("sign before your hours go on the job") and the PM's attention feed have something to show. Each SWMS gets a
// one-page PDF so the "open the document" link works.
const BY_DISC = {
  fire: [['Working at heights — sprinkler mains & branch lines', 'EWP and scaffold use above 2 m, harness and anchor points, exclusion zones below, drop-object controls.'], ['Hot works — brazing, welding and grinding', 'Hot work permit, fire watch for 30 min after, extinguisher at the work face, isolate detection in the zone.'], ['Pressure testing of fire mains', 'Hydrostatic test to 1.5× working pressure, exclusion zone, no air testing, bleed before breaking joints.']],
  mechanical: [['Ductwork installation at height', 'EWP/scaffold, two-person lifts over 20 kg, sharp-edge gloves, exclusion zone under the lift path.'], ['Refrigerant handling & brazing', 'Licensed handlers only, ventilation, recovery before opening the circuit, hot work permit.']],
  electrical: [['Electrical isolation & testing (LOTO)', 'Isolate, lock, tag and test before touch; test-for-dead each time; no live work without a permit and a second person.'], ['Cable pulling in ceiling spaces', 'Ladder/EWP selection, asbestos clearance confirmed, manual-handling limits, communication between ends.']],
  hydraulic: [['Trenching and excavation under 1.5 m', 'Dial-before-you-dig, benching or shoring, spoil 1 m back, access ladder every 9 m.'], ['Working at heights — stack & vent installation', 'EWP and harness, exclusion zone below, weather check for wind.']],
};
const GENERIC = [['Site induction, mobile plant & traffic management', 'Inducted before entry, hi-vis, stay out of plant swing radius, spotter for reversing, pedestrian routes only.']];
function tinyPdf(title, lines) {
  const esc = (s) => String(s).replace(/[\\()]/g, (c) => '\\' + c);
  const text = [`BT /F1 16 Tf 50 790 Td (${esc(title)}) Tj ET`, ...lines.map((l, i) => `BT /F1 10 Tf 50 ${760 - i * 16} Td (${esc(l)}) Tj ET`)].join('\n');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n'; const offs = []; objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out); out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out);
}
function seedSwms(db, { now = new Date() } = {}) {
  const fs = require('node:fs'); const path = require('node:path'); const { FILES_DIR } = require('../src/routes/site');
  if (db.prepare('SELECT COUNT(*) n FROM swms').get().n) return { swms: 0, signoffs: 0 };
  const today = now.toISOString().slice(0, 10);
  const insS = db.prepare('INSERT INTO swms (project_id, title, version, summary, required, active, created_by, created_at) VALUES (?,?,?,?,1,1,?,?)');
  const insG = db.prepare('INSERT INTO swms_signoffs (swms_id, user_id, version, signed_name, signed_at, user_agent) VALUES (?,?,?,?,?,?)');
  const insF = db.prepare('INSERT INTO files (company_id, entity, entity_id, name, mime, size, path, uploaded_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
  const crewQ = db.prepare("SELECT u.id, u.name FROM project_access pa JOIN users u ON u.id = pa.user_id JOIN branch_members bm ON bm.user_id = u.id AND bm.role IN ('field','supervisor','pm') WHERE pa.project_id = ? AND bm.branch_id = ? AND u.active = 1");
  let ns = 0, ng = 0;
  for (const p of db.prepare("SELECT p.*, b.company_id FROM projects p JOIN branches b ON b.id = p.branch_id WHERE p.status = 'live' AND p.start_date <= ?").all(today)) {
    let seed = p.id * 31337 + 7; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const list = [...(BY_DISC[p.discipline] || BY_DISC.fire), ...GENERIC]; const crew = crewQ.all(p.id, p.branch_id);
    const start = new Date(Math.max(Date.parse(p.start_date), now.getTime() - 300 * 86400000));
    list.forEach(([title, summary], i) => {
      const version = i === 0 && rnd() < 0.4 ? '2' : '1';
      const created = new Date(start.getTime() + (i * 3 + 1) * 86400000 + (version === '2' ? 60 * 86400000 : 0)); const createdAt = created.toISOString().slice(0, 19).replace('T', ' ');
      const sid = Number(insS.run(p.id, title, version, summary, p.lead_pm_id, createdAt).lastInsertRowid); ns++;
      const pdf = tinyPdf(`${p.number} — ${title} (v${version})`, [p.name, '', 'Safe Work Method Statement', '', 'Scope: ' + summary, '', 'High-risk construction work: yes', 'Controls reviewed with the crew at the pre-start; sign to acknowledge.', '', 'Prepared by the project manager. Review on any change of method.']);
      fs.mkdirSync(path.join(FILES_DIR, String(p.company_id)), { recursive: true }); const rel = path.join(String(p.company_id), `swms-${sid}.pdf`); fs.writeFileSync(path.join(FILES_DIR, rel), pdf);
      insF.run(p.company_id, 'swms', sid, `SWMS ${p.number} ${title.split(' — ')[0]}.pdf`, 'application/pdf', pdf.length, rel, p.lead_pm_id, createdAt);
      // sign-offs: nearly everyone on an older SWMS, a few outstanding on the newest/generic one
      const unsignedRate = i === list.length - 1 ? 0.25 : 0.08;
      crew.forEach(u => { if (rnd() < unsignedRate) return; const at = new Date(created.getTime() + (1 + rnd() * 10) * 86400000); if (at > now) return; insG.run(sid, u.id, version, u.name, at.toISOString().slice(0, 19).replace('T', ' '), 'RōSK demo · phone'); ng++; });
    });
  }
  return { swms: ns, signoffs: ng };
}
module.exports = { seedSwms };
if (require.main === module) { const { open } = require('../src/db'); console.log('swms seeded:', seedSwms(open())); }
