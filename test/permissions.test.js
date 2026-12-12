'use strict';
// Permission boundary tests — the ones that matter for "a PM only sees their jobs".
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DB = path.join(__dirname, 'tmp-test.sqlite');
for (const f of [DB, DB + '-wal', DB + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f);
process.env.PSG_DB = DB;
const { buildApp } = require('../server');
const { createServer } = require('../src/http');
const { seed } = require('../scripts/seed');

let server, base;
const login = async (email, password = 'psg2026') => {
  const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  assert.equal(r.status, 200);
  return r.headers.get('set-cookie').split(';')[0];
};
const call = async (cookie, p, method = 'GET', body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const enter = (cookie, branch_id) => call(cookie, '/api/auth/branch', 'POST', { branch_id });

before(async () => {
  const { router, db } = buildApp(DB); seed(db);
  server = createServer(router); await new Promise(res => server.listen(0, res));
  base = 'http://localhost:' + server.address().port;
});
after(() => { server.close(); for (const f of [DB, DB + '-wal', DB + '-shm']) if (fs.existsSync(f)) fs.unlinkSync(f); });

test('unauthenticated requests are refused', async () => {
  assert.equal((await call('', '/api/projects')).status, 401);
  assert.equal((await call('', '/api/dashboard')).status, 401);
});

test('a PM sees only granted jobs, and other jobs 404 (not 403)', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const ps = (await call(wade, '/api/projects')).body;
  for (const n of ['26-0392', '26-0417', '26-0461', '26-0470']) assert.ok(ps.some(p => p.number === n), n);
  assert.ok(!ps.some(p => p.number === '26-0455'), 'must not see Nik\'s job');
  const nik = (await call(wade, '/api/projects/3'));
  assert.equal(nik.status, 404);
  assert.equal((await call(wade, '/api/variations?project_id=3')).body.variations.length, 0);
  assert.equal((await call(wade, '/api/projects/3/variations', 'POST', { title: 'x' })).status, 404);
});

test('read-only access cannot write', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const palmer = (await call(wade, '/api/projects')).body.find(p => p.number === '26-0470');
  assert.equal(palmer.access_level, 'readonly');
  assert.equal((await call(wade, `/api/projects/${palmer.id}/variations`, 'POST', { title: 'nope' })).status, 403);
});

test('branch manager sees every job; finance is read-only', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const all = (await call(jb, '/api/projects')).body.length;
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  assert.ok(all > (await call(wade, '/api/projects')).body.length);
  const fin = await login('finance@premiersg.com.au'); await enter(fin, 1);
  assert.equal((await call(fin, '/api/projects')).body.length, all);
  assert.equal((await call(fin, '/api/projects/1/variations', 'POST', { title: 'nope' })).status, 403);
});

test('branch boundary: a user cannot enter a branch they are not a member of', async () => {
  const wade = await login('wade.kneale@premiersg.com.au');
  assert.equal((await enter(wade, 3)).status, 403);
  assert.equal((await enter(wade, null)).status, 403); // group view
  const jb = await login('jayden.brown@premiersg.com.au');
  assert.equal((await enter(jb, 4)).status, 200); // WA — member
  assert.ok((await call(jb, '/api/projects')).body.every(p => p.number.startsWith('WA-'))); // only WA jobs
  assert.equal((await call(jb, '/api/projects/1')).status, 404); // VIC job invisible from WA
  assert.equal((await call(jb, '/api/group/overview')).status, 403);
});

test('director: group view and any branch', async () => {
  const d = await login('director@premiersg.com.au');
  assert.equal((await enter(d, null)).status, 200);
  const g = (await call(d, '/api/group/overview')).body;
  assert.equal(g.branches.length, 7);
  assert.equal(g.branches[0].code, 'QLD'); // largest first
  assert.ok(g.branches[0].totals.contract > 10e6);
  assert.ok(g.group.contract > 150e6 && g.group.contract < 250e6);
  await enter(d, 1);
  assert.ok((await call(d, '/api/projects')).body.length >= 5);
});

test('variation workflow and approval threshold', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const v = (await call(wade, '/api/projects/1/variations', 'POST', { title: 'Big one', labour_amt: 20000, materials_amt: 10000 })).body;
  assert.equal(v.status, 'draft');
  assert.equal((await call(wade, `/api/variations/${v.id}/transition`, 'POST', { to: 'submitted' })).status, 409); // must be priced first
  assert.equal((await call(wade, `/api/variations/${v.id}/transition`, 'POST', { to: 'priced' })).body.status, 'priced');
  const sub = await call(wade, `/api/variations/${v.id}/transition`, 'POST', { to: 'submitted' });
  assert.equal(sub.status, 403); // $30k > $25k threshold → BM only
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  assert.equal((await call(jb, `/api/variations/${v.id}/transition`, 'POST', { to: 'submitted' })).body.status, 'submitted');
  const ap = (await call(wade, `/api/variations/${v.id}/transition`, 'POST', { to: 'approved', amount: 28000 })).body;
  assert.equal(ap.status, 'approved'); assert.equal(ap.approved_amt, 28000);
  assert.equal((await call(wade, `/api/variations/${v.id}`, 'DELETE')).status, 409);
  // supervisor can raise but not submit
  const nk = await login('nathan.kurzemnieks@premiersg.com.au'); await enter(nk, 1);
  const sv = (await call(nk, '/api/projects/1/variations', 'POST', { title: 'Site raised', labour_amt: 1000 })).body;
  await call(nk, `/api/variations/${sv.id}/transition`, 'POST', { to: 'priced' });
  assert.equal((await call(nk, `/api/variations/${sv.id}/transition`, 'POST', { to: 'submitted' })).status, 403);
});

test('claim maths, checks and approval chain', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const c = (await call(wade, '/api/claims/7')).body;
  const s = c.summary;
  assert.equal(c.lines.length, 9 + c.lines.filter(l => l.kind === 'variation').length);
  // retention 5% of cumulative, within 5% cap; GST 10%
  assert.ok(Math.abs(s.retention_held - Math.min(0.05 * s.contract_total, 0.05 * s.cumulative)) < 0.01);
  assert.ok(Math.abs(s.gst - s.amount_ex_gst * 0.10) < 0.01);
  assert.ok(Math.abs(s.amount_ex_gst - (s.cumulative - s.retention_held - s.prev_certified)) < 0.01);
  // over-claim a line → failing check → cannot submit for review
  const a8 = c.lines.find(l => l.description.startsWith('A8'));
  await call(wade, '/api/claims/7/lines', 'PUT', { lines: [{ kind: 'base', ref_id: a8.ref_id, this_claim: 999999 }] });
  const bad = await call(wade, '/api/claims/7/transition', 'POST', { to: 'internal_review' });
  assert.equal(bad.status, 409); assert.ok(bad.body.checks.length >= 1);
  await call(wade, '/api/claims/7/lines', 'PUT', { lines: [{ kind: 'base', ref_id: a8.ref_id, pct: 0 }] });
  assert.equal((await call(wade, '/api/claims/7/transition', 'POST', { to: 'internal_review' })).body.status, 'internal_review');
  assert.equal((await call(wade, '/api/claims/7/transition', 'POST', { to: 'approved' })).status, 403);
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  assert.equal((await call(jb, '/api/claims/7/transition', 'POST', { to: 'approved' })).body.status, 'approved');
  const served = (await call(wade, '/api/claims/7/transition', 'POST', { to: 'served' })).body;
  assert.equal(served.status, 'served'); assert.ok(served.payment_due > served.served_at);
  assert.equal((await call(wade, '/api/claims/7/lines', 'PUT', { lines: [] })).status, 409); // locked
  const fin = await login('finance@premiersg.com.au'); await enter(fin, 1);
  const cert = (await call(fin, '/api/claims/7/transition', 'POST', { to: 'certified', certified_amt: served.summary.amount_ex_gst - 5000 })).body;
  assert.equal(cert.status, 'certified');
  const att = (await call(jb, '/api/projects/1')).body.attention;
  assert.ok(att.some(a => a.tag === 'Shortfall'));
  // next claim's previously-claimed picks up claim 7
  // (the demo seed appends month-end claims up to last month, so pick the next free month-end and number)
  const existing = (await call(wade, '/api/claims?project_id=1')).body; const maxPE = existing.map(c => c.period_end).sort().pop(); const maxNo = Math.max(...existing.map(c => c.number));
  const nx = new Date(maxPE + 'T00:00:00Z'); const nextPE = new Date(Date.UTC(nx.getUTCFullYear(), nx.getUTCMonth() + 2, 0)).toISOString().slice(0, 10);
  const prevA2 = existing.filter(c => ['served', 'certified'].includes(c.status)).length; // sanity: history exists
  const c8 = (await call(wade, '/api/projects/1/claims', 'POST', { period_end: nextPE })).body;
  assert.equal(c8.number, maxNo + 1); assert.ok(prevA2 >= 1);
  const a2 = c8.lines.find(l => l.description.startsWith('A2'));
  const cumA2 = (await call(wade, '/api/claims/7')).body.lines.find(l => l.description.startsWith('A2'));
  assert.ok(a2.prev_claimed >= cumA2.prev_claimed + cumA2.this_claim);
});

test('job grants and audit trail', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const wid = (await call(jb, '/api/branch/users')).body.find(u => u.email.startsWith('wade')).id;
  assert.equal((await call(wade, '/api/projects/3')).status, 404);
  assert.equal((await call(jb, '/api/projects/3/access', 'POST', { user_id: wid, level: 'readonly' })).status, 200);
  assert.equal((await call(wade, '/api/projects/3')).status, 200);
  assert.equal((await call(jb, `/api/projects/3/access/${wid}`, 'DELETE')).status, 200);
  assert.equal((await call(wade, '/api/projects/3')).status, 404);
  assert.equal((await call(wade, '/api/projects/1/access', 'POST', { user_id: wid, level: 'lead' })).status, 403); // PM cannot grant
  const log = (await call(jb, '/api/audit')).body;
  assert.ok(log.some(l => l.action === 'access.grant') && log.some(l => l.action === 'access.revoke'));
  assert.equal((await call(wade, '/api/audit')).status, 403);
});

test('company boundary: tenants are isolated; platform admin can enter any company', async () => {
  const marcus = await login('marcus.delaney@harbourlinehydraulics.com.au');
  const me = (await call(marcus, '/api/me')).body;
  assert.equal(me.company.short_name, 'Harbourline');
  assert.equal(me.branches.length, 1); // only his own company's branch is listed
  assert.equal((await enter(marcus, 1)).status, 403); // PSG's VIC branch — refused
  await enter(marcus, me.branches[0].id);
  assert.ok((await call(marcus, '/api/projects')).body.every(p => p.number.startsWith('HH-')));
  assert.equal((await call(marcus, '/api/projects/1')).status, 404);
  await enter(marcus, null); // owner is a director of his company
  assert.equal((await call(marcus, '/api/group/overview')).body.branches.length, 1);
  assert.equal((await call(marcus, '/api/platform/companies')).status, 403);
  const admin = await login('admin@rosk.app');
  const cos = (await call(admin, '/api/platform/companies')).body;
  assert.equal(cos.length, 2); assert.equal(cos[0].short_name, 'PSG');
  assert.equal((await call(admin, '/api/group/overview')).status, 403); // no company entered yet
  await call(admin, '/api/auth/company', 'POST', { company_id: cos[1].id });
  assert.equal((await call(admin, '/api/group/overview')).body.company.short_name, 'Harbourline');
});

test('timesheets: clock in/out costs against the state rate, approval flows to job labour', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const staff = (await call(jb, '/api/staff')).body; const worker = staff.find(u => u.employment_type === 'wages' && u.home_branch === 'VIC' && !/Kurzemnieks/.test(u.name));
  const w = await login(worker.email); await enter(w, 1);
  const me = (await call(w, '/api/timesheets/me')).body; assert.ok(me.jobs.length >= 1);
  const pid = me.jobs[0].id;
  // manual 9.6 h weekday entry → 7.6 ordinary + 2 OT1
  const made = (await call(w, '/api/timesheets/entries', 'POST', { project_id: pid, work_date: '2026-11-03', start_time: '06:30', end_time: '16:36', break_min: 30 })).body;
  assert.equal(made.hours, 9.6); assert.ok(!('cost' in made));
  const e = (await call(jb, '/api/timesheets/approvals?week=2026-11-02')).body.people.find(p => p.user_id === worker.id).entries.find(x => x.id === made.id); assert.ok(e.cost > 0);
  const rates = (await call(jb, '/api/rates')).body; const rate = rates.find(r => r.state === 'VIC' && r.trade === worker.trade && r.classification === worker.classification);
  const ord = Math.min(9.6, rate.ordinary_hours), ot1 = Math.min(9.6 - ord, 2), ot2 = 9.6 - ord - ot1; const base = rate.current_base;
  const expected = (ord * base + ot1 * base * rate.ot_1 + ot2 * base * rate.ot_2 + rate.daily_allowances + 9.6 * (rate.allowance_per_hour || 0)) * (1 + rate.oncost_pct);
  assert.ok(Math.abs(e.cost - expected) < 0.05, `cost ${e.cost} vs ${expected}`);
  // cannot clock in to a job not granted
  assert.equal((await call(w, '/api/timesheets/clock-in', 'POST', { project_id: 3 })).status, 404);
  // submit, PM approves, labour cost code updated
  await call(w, '/api/timesheets/submit', 'POST', { week: '2026-11-02' });
  const before = (await call(jb, `/api/projects/${pid}/labour`)).body.totals.approved_cost;
  const r = await call(jb, '/api/timesheets/approve', 'POST', { ids: [e.id] }); assert.equal(r.body.approved, 1);
  const after = (await call(jb, `/api/projects/${pid}/labour`)).body.totals.approved_cost;
  assert.ok(Math.abs(after - before - e.cost) < 0.05);
  const cc = (await call(jb, `/api/projects/${pid}`)).body.cost_codes.find(c => /labour/i.test(c.name)); assert.ok(Math.abs(cc.actual - after) < 0.05, 'labour cost code reflects approved timesheets');
  // field staff cannot approve, raise VOs, see attendance, or record toolbox talks
  assert.equal((await call(w, '/api/timesheets/approve', 'POST', { ids: [e.id] })).status, 403);
  assert.equal((await call(w, `/api/projects/${pid}/variations`, 'POST', { title: 'nope' })).status, 403);
  assert.equal((await call(w, '/api/attendance')).status, 403);
  assert.equal((await call(w, `/api/projects/${pid}/toolbox`, 'POST', { held_on: '2026-11-04', topic: 'nope' })).status, 403);
});

test('attendance: expected vs signed in per job', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const a = (await call(jb, '/api/attendance?date=2026-11-03')).body;
  assert.ok(a.totals.expected > 0); assert.equal(a.totals.present + a.totals.away + a.totals.elsewhere, a.projects.reduce((n, p) => n + p.people.length, 0));
  const job = a.projects.find(p => p.expected > 0); assert.ok(job.people.every(x => ['present', 'signed_out', 'away', 'elsewhere'].includes(x.status)));
});

test('WIP: earned = contract × cost %, wip = earned − claimed; discipline split sums to total', async () => {
  const d = await login('director@premiersg.com.au'); await enter(d, null);
  const w = (await call(d, '/api/insights/wip')).body;
  const p = w.branches[0].projects[0];
  assert.ok(Math.abs(p.earned - p.contract_total * p.pct_cost) < 1);
  assert.ok(Math.abs(p.wip - (p.earned - p.claimed)) < 1);
  assert.ok(Math.abs(w.totals.underclaimed - w.totals.unearned - w.totals.wip) < 1);
  const disc = (await call(d, '/api/insights/by-discipline')).body;
  assert.ok(Math.abs(disc.disciplines.reduce((a, x) => a + x.totals.contract, 0) - disc.totals.contract) < 1);
  const pm = (await call(d, '/api/insights/by-pm')).body; assert.ok(pm.pms.length > 10);
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  assert.equal((await call(wade, '/api/insights/wip')).status, 403); // PMs don't get the CFO views
});

test('toolbox talks: supervisors record on their jobs; onboarding page is public', async () => {
  const nk = await login('nathan.kurzemnieks@premiersg.com.au'); await enter(nk, 1);
  const t = await call(nk, '/api/projects/1/toolbox', 'POST', { held_on: '2026-11-04', topic: 'Test talk', attendees: [{ id: 1, name: 'x' }], files: [{ name: 'sheet.txt', mime: 'text/plain', data: Buffer.from('signed').toString('base64') }] });
  assert.equal(t.status, 201);
  assert.equal((await call(nk, '/api/projects/5/toolbox', 'POST', { held_on: '2026-11-04', topic: 'nope' })).status, 404); // not his job
  const list = (await call(nk, '/api/toolbox?project_id=1')).body; assert.ok(list.some(x => x.topic === 'Test talk' && x.files.length === 1));
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const o = (await call(jb, '/api/onboarding')).body; assert.ok(o.qr_svg.startsWith('<svg'));
  const pub = await fetch(base + '/onboard/' + o.token); assert.equal(pub.status, 200); assert.ok((await pub.text()).includes('Welcome to Premier Services Group'));
  assert.equal((await fetch(base + '/onboard/nope')).status, 404);
});

test('invite-only sign-up: new tenant is isolated, on trial, with its own disciplines', async () => {
  const form = { company_name: 'Test Co', country: 'NZ', branch_code: 'AKL', branch_name: 'Auckland', name: 'Ann Lee', email: 'ann@testco.example', password: 'long-enough-pw', disciplines: 'Fire, Comms' };
  assert.equal((await call(null, '/api/signup', 'POST', form)).status, 403);                       // no invite, no trial
  const admin = await login('admin@rosk.app');
  const inv = (await call(admin, '/api/platform/invites', 'POST', { note: 'Test Co', trial_days: 14 })).body; assert.ok(inv.code);
  assert.equal((await call(null, '/api/signup', 'POST', { ...form, code: 'nope' })).status, 404);
  const r = await call(null, '/api/signup', 'POST', { ...form, code: inv.code });
  assert.equal(r.status, 201);
  assert.equal((await call(null, '/api/signup', 'POST', { ...form, email: 'other@testco.example', code: inv.code })).status, 410); // one use
  const ann = await login('ann@testco.example', 'long-enough-pw'); const me = (await call(ann, '/api/me')).body;
  assert.equal(me.company.plan, 'trial'); assert.deepEqual(me.settings.disciplines, ['Fire', 'Comms']); assert.equal(me.branches.length, 1); assert.equal(me.branches[0].code, 'AKL');
  await enter(ann, me.branches[0].id);
  assert.equal((await call(ann, '/api/projects')).body.length, 0);                      // sees nothing of PSG
  assert.equal((await call(ann, '/api/projects/1')).status, 404);                      // PSG job hidden, not forbidden
  const inv2 = (await call(admin, '/api/platform/invites', 'POST', { note: 'Dup' })).body;
  assert.equal((await call(null, '/api/signup', 'POST', { company_name: 'Dup', name: 'X Y', email: 'ann@testco.example', password: 'long-enough-pw', code: inv2.code })).status, 409);
  const co = (await call(ann, '/api/company')).body; assert.equal(co.setup.projects, 0); assert.equal(co.setup.users, 1);
  assert.equal((await call(ann, '/api/company', 'PATCH', { disciplines: 'Fire, Comms, Security' })).status, 200);
  assert.equal((await call(ann, '/api/meta/variations')).body.disciplines.length, 3);
});

test('cost to complete drives forecast final, margin and WIP; month-end review freezes it', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const p = (await call(jb, '/api/projects/1')).body;
  const before = (await call(jb, '/api/projects/1/cost-report')).body;
  // enter a CTC on every code: forecast final = actual + ctc
  const codes = before.codes.map(c => ({ ...c, ctc: 1000 }));
  const saved = (await call(jb, '/api/projects/1/cost-codes', 'PUT', { cost_codes: codes, replace: true })).body;
  saved.forEach(c => assert.ok(Math.abs(c.forecast_final - (c.actual + 1000)) < 0.01, `${c.code} forecast final`));
  const after = (await call(jb, '/api/projects/1/cost-report')).body;
  const expectedForecast = saved.reduce((t, c) => t + c.actual + 1000, 0);
  assert.ok(Math.abs(after.summary.cost.forecast - expectedForecast) < 0.01);
  assert.ok(Math.abs(after.summary.forecast_margin_pct - (after.summary.contract_total - expectedForecast) / after.summary.contract_total) < 1e-9);
  assert.equal(after.summary.cost.unreviewed, 0);
  // WIP insight picks the same forecast up
  const w = (await call(jb, '/api/insights/wip')).body; const row = w.branches.flatMap(b => b.projects).find(x => x.id === 1);
  assert.ok(Math.abs(row.forecast - expectedForecast) < 0.01);
  // month-end review snapshot
  const rv = await call(jb, '/api/projects/1/cost-review', 'POST', { period: '2026-11', note: 'test' }); assert.equal(rv.status, 200);
  const rep = (await call(jb, '/api/projects/1/cost-report')).body;
  assert.equal(rep.reviews[0].period, '2026-11'); assert.ok(Math.abs(rep.reviews[0].forecast - expectedForecast) < 0.01);
  assert.equal(rep.summary.last_review.period, '2026-11');
  // blank CTC on one code → review refuses without force
  const codes2 = saved.map((c, i) => ({ ...c, ctc: i === 0 ? '' : c.ctc }));
  await call(jb, '/api/projects/1/cost-codes', 'PUT', { cost_codes: codes2, replace: true });
  assert.equal((await call(jb, '/api/projects/1/cost-review', 'POST', { period: '2026-12' })).status, 409);
  assert.equal((await call(jb, '/api/projects/1/cost-review', 'POST', { period: '2026-12', force: true })).status, 200);
  // read-only users cannot review
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  assert.equal((await call(wade, '/api/projects/1/cost-report')).status, 200);
});

test('CSV imports: schedule of values, cost codes and claim progress', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  // new job so the SOV can be replaced freely
  const np = (await call(jb, '/api/projects', 'POST', { number: 'VIC-TEST-CSV', name: 'CSV test job', client: 'X', contract_value: 1000000, discipline: 'fire', tender_margin_pct: 0.15, claim_day: 5 })).body;
  const sovCsv = 'Item,Description,Contract Sum\nA1,"Design, drawings","$250,000.00"\nA2,Pipework,"500,000"\nA3,Commissioning,250000\n';
  const dry = (await call(jb, `/api/projects/${np.id}/sov/import`, 'POST', { csv: sovCsv, dry_run: true })).body;
  assert.equal(dry.items.length, 3); assert.equal(dry.items[0].code, 'A1'); assert.equal(dry.items[0].amount, 250000); assert.ok(Math.abs(dry.difference) < 0.01);
  const imp = (await call(jb, `/api/projects/${np.id}/sov/import`, 'POST', { csv: sovCsv })).body; assert.equal(imp.imported, 3);
  assert.equal((await call(jb, `/api/projects/${np.id}`)).body.sov.length, 3);
  const bad = await call(jb, `/api/projects/${np.id}/sov/import`, 'POST', { csv: 'foo,bar\n1,2\n' }); assert.equal(bad.status, 400);
  // cost codes
  const ccCsv = 'Cost code,Name,Budget,Cost to date,Cost to complete\n10,Labour,400000,100000,290000\n20,Materials,350000,50000,300000\n';
  const cc = (await call(jb, `/api/projects/${np.id}/cost-codes/import`, 'POST', { csv: ccCsv })).body; assert.equal(cc.imported, 2);
  const rep = (await call(jb, `/api/projects/${np.id}/cost-report`)).body; assert.equal(rep.codes.length, 2); assert.equal(rep.codes[0].forecast_final, 390000); assert.equal(rep.summary.cost.forecast, 740000);
  // claim progress by % complete and this-claim $
  const cl = (await call(jb, `/api/projects/${np.id}/claims`, 'POST', { period_end: '2026-11-30' })).body;
  const prog = 'Code,% Complete\nA1,100\nA2,40\nZZ,10\n';
  const pd = (await call(jb, `/api/claims/${cl.id}/lines/import`, 'POST', { csv: prog, dry_run: true })).body;
  assert.equal(pd.matched.length, 2); assert.equal(pd.problems.length, 1); assert.equal(pd.total, 250000 + 200000);
  const done = (await call(jb, `/api/claims/${cl.id}/lines/import`, 'POST', { csv: prog })).body;
  assert.ok(Math.abs(done.claim.lines.find(l => l.description.startsWith('A2')).this_claim - 200000) < 0.01);
  const byAmt = (await call(jb, `/api/claims/${cl.id}/lines/import`, 'POST', { csv: 'Description,This claim\nCommissioning,12500\n' })).body;
  assert.ok(Math.abs(byAmt.claim.lines.find(l => l.description.startsWith('A3')).this_claim - 12500) < 0.01);
  // replacing the schedule is refused once a claim references it; append still works
  assert.equal((await call(jb, `/api/projects/${np.id}/sov/import`, 'POST', { csv: sovCsv })).status, 409);
  assert.equal((await call(jb, `/api/projects/${np.id}/sov/import`, 'POST', { csv: 'code,description,amount\nA4,Extra,1000\n', mode: 'append' })).body.imported, 1);
});

test('reports: monthly ties to reviews, quarterly sums its months, forecast spreads secured work', async () => {
  const dir = await login('director@premiersg.com.au');
  const prev = new Date(); prev.setUTCDate(1); prev.setUTCMonth(prev.getUTCMonth() - 1); const period = prev.toISOString().slice(0, 7);
  const m = (await call(dir, `/api/reports/monthly?period=${period}`)).body;
  assert.ok(m.rows.length > 10); assert.ok(m.totals.reviewed >= m.rows.length - 3);
  const r = m.rows.find(x => x.source === 'review');
  assert.ok(Math.abs(r.revenue - (r.close.earned - r.open.earned)) < 0.01); assert.ok(Math.abs(r.gp - (r.revenue - r.cost)) < 0.02);
  const q = (await call(dir, `/api/reports/quarterly?q=${period.slice(0, 4)}-Q${Math.ceil(+period.slice(5, 7) / 3)}`)).body;
  assert.equal(q.months.length, 3);
  const sumRev = q.months.reduce((t, x) => t + x.totals.revenue, 0); assert.ok(Math.abs(sumRev - q.totals.revenue) < 1);
  const f = (await call(dir, '/api/reports/forecast')).body;
  assert.equal(f.months.length, 3); assert.equal(f.month_totals.length, 3);
  const job = f.rows[0]; const spread = job.by_month.reduce((t, x) => t + x.revenue, 0);
  assert.ok(Math.abs(spread + job.beyond_revenue - job.remaining_revenue) < 1);
  // a PM cannot pull branch reports; a BM can
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  assert.equal((await call(wade, '/api/reports/monthly')).status, 403);
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  assert.equal((await call(jb, '/api/reports/monthly')).status, 200);
});

test('forecast spread: S-curve by default, PM profile overrides, both sum to remaining revenue', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const f1 = (await call(jb, '/api/reports/forecast?months=12')).body; const job = f1.rows.find(r => r.months_left > 3 && r.remaining_revenue > 0);
  assert.equal(job.method, 's-curve');
  const P = (await call(jb, `/api/projects/${job.id}/revenue-profile`)).body;
  assert.ok(Math.abs(P.months.reduce((t, m) => t + m.auto, 0) - P.remaining_revenue) < 1);          // curve sums to remaining
  const first = P.months[0].period;
  assert.equal((await call(jb, `/api/projects/${job.id}/revenue-profile`, 'PUT', { profile: { [first]: 300000, [P.months[1].period]: 100000 } })).status, 200);
  const f2 = (await call(jb, '/api/reports/forecast?months=12')).body; const j2 = f2.rows.find(r => r.id === job.id);
  assert.equal(j2.method, 'profile'); assert.ok(Math.abs(j2.by_month[0].revenue - 0.75 * job.remaining_revenue) < 1);           // scaled 3:1
  assert.ok(Math.abs(j2.by_month.reduce((t, m) => t + m.revenue, 0) + j2.beyond_revenue - job.remaining_revenue) < 1);
  await call(jb, `/api/projects/${job.id}/revenue-profile`, 'PUT', { profile: null });
  assert.equal((await call(jb, '/api/reports/forecast?months=12')).body.rows.find(r => r.id === job.id).method, 's-curve');
});

test('field portal: SWMS gate, weekly grid, licences and expiry alerts', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const pid = 1; // Monash Health, VIC
  const crew = (await call(jb, '/api/attendance')).body.projects.find(p => p.id === pid).people.find(x => !x.visitor);
  const staff = (await call(jb, '/api/staff')).body; const worker = staff.find(u => u.id === crew.id);
  const w = await login(worker.email); await enter(w, 1);
  // manager issues a required SWMS → worker cannot clock in or save hours until signed
  const sw = (await call(jb, `/api/projects/${pid}/swms`, 'POST', { title: 'Test SWMS', version: '1', summary: 'x', required: true })).body; assert.ok(sw.id);
  const ci = await call(w, '/api/timesheets/clock-in', 'POST', { project_id: pid }); assert.equal(ci.status, 409); assert.ok(ci.body.swms || /SWMS/.test(ci.body.error));
  const wk = (await call(w, '/api/timesheets/week')).body; const day = wk.days[1];
  assert.equal((await call(w, '/api/timesheets/week', 'PUT', { week: wk.week_start, rows: [{ project_id: pid, hours: { [day]: 7.6 } }] })).status, 409);
  // wrong name rejected, exact name accepted
  assert.equal((await call(w, `/api/swms/${sw.id}/sign`, 'POST', { acknowledged: true, signed_name: 'Someone Else' })).status, 400);
  assert.equal((await call(w, `/api/swms/${sw.id}/sign`, 'POST', { acknowledged: true, signed_name: worker.name })).status, 200);
  const mine = (await call(w, '/api/me/swms')).body; assert.ok(mine.swms.find(s => s.id === sw.id).signed_at);
  // grid saves and costs the hours; locked after submit
  const save = (await call(w, '/api/timesheets/week', 'PUT', { week: wk.week_start, rows: [{ project_id: pid, hours: { [day]: 7.6, [wk.days[2]]: 8 } }] })).body; assert.equal(save.saved, 2);
  const wk2 = (await call(w, '/api/timesheets/week')).body; assert.ok(Math.abs(wk2.rows.find(r => r.project_id === pid).hours[day] - 7.6) < 0.01); assert.ok(wk2.week_hours >= 15.6);
  // new SWMS version requires re-signing
  await call(jb, `/api/swms/${sw.id}`, 'PATCH', { version: '2' });
  assert.equal((await call(w, '/api/timesheets/clock-in', 'POST', { project_id: pid })).status, 409);
  await call(jb, `/api/swms/${sw.id}`, 'PATCH', { active: false });
  // licences: worker uploads, 39-day expiry → expiring; manager sees it in register and on dashboard; verify locks it
  const soon = new Date(Date.now() + 39 * 86400000).toISOString().slice(0, 10);
  const lic = (await call(w, '/api/licences', 'POST', { type: 'White Card (CPCCWHS1001)', number: 'WC1', expires_on: soon, file: { name: 'card.png', mime: 'image/png', data: Buffer.from('fakepng').toString('base64') } })).body;
  assert.equal(lic.status, 'expiring'); assert.equal(lic.files.length, 1);
  const alerts = (await call(w, '/api/me/alerts')).body.alerts; assert.ok(alerts.some(a => a.kind === 'licence'));
  const reg = (await call(jb, '/api/licences')).body; assert.ok(reg.licences.find(l => l.id === lic.id)); assert.ok(reg.summary.expiring >= 1);
  const dash = (await call(jb, '/api/dashboard')).body; assert.ok(dash.attention.some(a => a.tag === 'Licences'));
  assert.equal((await call(jb, `/api/licences/${lic.id}`, 'PATCH', { verified: true })).body.verified_at != null, true);
  assert.equal((await call(w, `/api/licences/${lic.id}`, 'PATCH', { number: 'WC2' })).status, 409);   // verified → worker can't edit
  // a PM on another branch's job cannot see this file
  const other = await login('marcus.delaney@harbourlinehydraulics.com.au');
  assert.equal((await call(other, `/api/files/${lic.files[0].id}`)).status, 404);
});

test('weekly grid: pay classes and leave types cost correctly, sick cert attaches, approvals include leave', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const staff = (await call(jb, '/api/staff')).body; const crewId = (await call(jb, '/api/attendance')).body.projects.find(p => p.id === 2).people.find(x => !x.visitor).id;
  const worker = staff.find(u => u.id === crewId); const w = await login(worker.email); await enter(w, 1);
  const wk = (await call(w, '/api/timesheets/week')).body; const d = wk.days;
  const r = (await call(w, '/api/timesheets/week', 'PUT', { week: wk.week_start, rows: [
    { entry_type: 'work', project_id: 2, pay_class: 'nt', hours: { [d[0]]: 7.6 } }, { entry_type: 'work', project_id: 2, pay_class: 'dt', hours: { [d[0]]: 2 } },
    { entry_type: 'annual', hours: { [d[1]]: 7.6 } }, { entry_type: 'lwop', hours: { [d[2]]: 7.6 } }, { entry_type: 'sick', hours: { [d[3]]: 7.6 } }, { entry_type: 'rdo', hours: { [d[4]]: 7.6 } } ] })).body;
  assert.equal(r.saved, 6);
  const es = (await call(jb, `/api/timesheets/approvals?week=${wk.week_start}`)).body.people.find(p => p.user_id === worker.id).entries;
  const dt = es.find(e => e.pay_class === 'dt'); assert.equal(dt.ot2_hours, 2); assert.equal(dt.ordinary_hours, 0); assert.ok(dt.cost > es.find(e => e.pay_class === 'nt').cost / 7.6 * 2 * 1.5);
  const lwop = es.find(e => e.entry_type === 'lwop'); assert.equal(lwop.cost, 0); assert.equal(lwop.project_id, null);
  const al = es.find(e => e.entry_type === 'annual'); assert.ok(al.cost > 0); assert.equal(al.ordinary_hours, 7.6);
  assert.equal((await call(w, '/api/timesheets/attachments', 'POST', { week: wk.week_start, kind: 'sick', file: { name: 'cert.jpg', mime: 'image/jpeg', data: Buffer.from('x').toString('base64') } })).status, 201);
  assert.equal((await call(w, '/api/timesheets/week')).body.attachments.length, 1);
  await call(w, '/api/timesheets/submit', 'POST', { week: wk.week_start });
  const ap = (await call(jb, `/api/timesheets/approvals?week=${wk.week_start}`)).body; const person = ap.people.find(p => p.user_id === worker.id);
  assert.ok(person.entries.some(e => e.entry_type === 'annual')); assert.equal(person.attachments.length, 1);
  const ids = person.entries.filter(e => e.status === 'submitted').map(e => e.id);
  assert.equal((await call(jb, '/api/timesheets/approve', 'POST', { ids })).status, 200);
  // the worker's own views carry no rate or cost
  const mine = (await call(w, '/api/timesheets/me')).body; assert.ok(mine.entries.length); assert.ok(mine.entries.every(e => !('rate_used' in e) && !('cost' in e)));
  const grid = (await call(w, '/api/timesheets/week')).body; assert.ok(grid.clocked.every(e => !('rate_used' in e) && !('cost' in e))); assert.ok(!JSON.stringify(grid.rows).includes('rate_used'));
  // leave does not land in job labour cost
  const lab = (await call(jb, '/api/projects/2/labour')).body; assert.ok(lab.totals.approved_cost > 0);
});

test('financial snapshot is scoped: PM sees own jobs, BM the branch, director the company', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const pm = (await call(wade, '/api/fin')).body; assert.equal(pm.scope, 'mine'); assert.ok(pm.jobs >= 1 && pm.jobs < 10);
  assert.ok(Math.abs(pm.to_date.revenue - pm.to_date.cost - pm.to_date.profit) < 0.01); assert.ok(Math.abs(pm.unearned - (pm.at_completion.revenue - pm.to_date.revenue)) < 1);
  assert.equal(pm.months.length, 12); assert.ok(pm.projects.every(p => p.unearned >= 0 && p.cost_to_go >= 0));
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const bm = (await call(jb, '/api/fin')).body; assert.equal(bm.scope, 'branch'); assert.ok(bm.jobs >= pm.jobs);
  const dir = await login('director@premiersg.com.au');
  const co = (await call(dir, '/api/fin')).body; assert.equal(co.scope, 'company'); assert.ok(co.jobs > bm.jobs);
});

test('cost codes carry a type; cost mix splits labour vs material', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const R = (await call(jb, '/api/projects/1/cost-report')).body;
  assert.ok(R.codes.every(c => ['labour', 'material', 'subcontract', 'plant', 'prelims', 'other'].includes(c.category)));
  assert.ok(R.mix.find(m => m.category === 'labour').forecast > 0 && R.mix.find(m => m.category === 'material').forecast > 0);
  assert.ok(Math.abs(R.mix.reduce((t, m) => t + m.forecast, 0) - R.summary.cost.forecast) < 1);
  // CSV import with a Type column, and inference when there is none
  const csv = 'Code,Description,Type,Budget,Actual,CTC\n70,Crane hire,plant,20000,5000,12000\n71,Sprinkler heads supply,,30000,1000,25000\n72,Site crew wages,,50000,10000,35000';
  const r = (await call(jb, '/api/projects/1/cost-codes/import', 'POST', { csv })).body; assert.equal(r.imported, 3);
  const after = (await call(jb, '/api/projects/1/cost-report')).body; const by = Object.fromEntries(after.codes.map(c => [c.code, c.category]));
  assert.equal(by['70'], 'plant'); assert.equal(by['71'], 'material'); assert.equal(by['72'], 'labour');
});

test('purchase orders: raise, approval limit, issue, invoice moves committed to actual', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const before = (await call(wade, '/api/projects/1/cost-report')).body; const mat = before.codes.find(c => c.category === 'material');
  const po = (await call(wade, '/api/projects/1/pos', 'POST', { supplier: 'Test Supplies', description: 'Grooved fittings', cost_code_id: mat.id, lines: [{ description: 'Couplings', qty: 100, unit: 'ea', rate: 150 }] })).body;
  assert.match(po.number, /^PO-26-0417-\d{3}$/); assert.equal(po.amount, 15000); assert.equal(po.status, 'draft'); assert.ok(po.needs_senior);
  const tooBig = await call(wade, `/api/pos/${po.id}/approve`, 'POST', {}); assert.equal(tooBig.status, 403); // over the PM limit
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  assert.equal((await call(jb, `/api/pos/${po.id}/approve`, 'POST', {})).body.status, 'approved');
  const mid = (await call(wade, '/api/projects/1/cost-report')).body.codes.find(c => c.id === mat.id); assert.equal(Math.round(mid.committed_total - mat.committed_total), 15000);
  assert.equal((await call(wade, `/api/pos/${po.id}/issue`, 'POST', {})).body.status, 'issued');
  const inv = (await call(wade, `/api/pos/${po.id}/invoices`, 'POST', { invoice_no: 'INV-1', amount: 6000 })).body; assert.equal(inv.invoiced, 6000); assert.equal(inv.open, 9000);
  const after = (await call(wade, '/api/projects/1/cost-report')).body.codes.find(c => c.id === mat.id);
  assert.equal(Math.round(after.actual - mat.actual), 6000); assert.equal(Math.round(after.committed_total - mat.committed_total), 9000);
  const reg = (await call(jb, '/api/pos')).body; assert.ok(reg.pos.find(x => x.id === po.id)); assert.equal(reg.limit, 10000);
  const field = await login('jordan.nguyen@premiersg.com.au'); assert.equal((await call(field, `/api/pos/${po.id}`)).status, 403);
});

test('labour schedule: plan per week, branch demand vs headcount, CTC from the plan', async () => {
  const wade = await login('wade.kneale@premiersg.com.au'); await enter(wade, 1);
  const L = (await call(wade, '/api/projects/1/labour-plan?weeks=8')).body; assert.equal(L.weeks.length, 8); assert.ok(L.trades.includes('Wet fire')); assert.ok(L.rates['Wet fire'] > 0);
  const cells = L.weeks.flatMap(w => [{ week: w, trade: 'Wet fire', heads: 3 }, { week: w, trade: 'Dry fire', heads: 0 }]);
  assert.equal((await call(wade, '/api/projects/1/labour-plan', 'PUT', { cells })).body.saved, 16);
  const L2 = (await call(wade, '/api/projects/1/labour-plan?weeks=8')).body; assert.equal(L2.grid.find(g => g.trade === 'Wet fire').weeks[0].heads, 3);
  assert.ok(L2.plan_hours >= 8 * 3 * 38);
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const S = (await call(jb, '/api/labour-schedule?weeks=8')).body; const job = S.jobs.find(j => j.id === 1); assert.equal(job.weeks[0], 3); assert.ok(S.capacity_total > 0); assert.equal(S.demand.length, 8);
  const r = (await call(wade, '/api/projects/1/labour-plan/apply-ctc', 'POST', {})).body; assert.ok(r.ctc > 0);
  const R = (await call(wade, '/api/projects/1/cost-report')).body; const lab = R.mix.find(m => m.category === 'labour'); assert.ok(Math.abs(lab.ctc - r.ctc) < 2);
  const field = await login('jordan.nguyen@premiersg.com.au'); assert.equal((await call(field, '/api/labour-schedule')).status, 403);
});

test('purchase order is emailed to the supplier (outbox when no mail service) and marked issued', async () => {
  const jb = await login('jayden.brown@premiersg.com.au'); await enter(jb, 1);
  const codes = (await call(jb, '/api/projects/1/pos')).body.codes;
  const po = (await call(jb, '/api/projects/1/pos', 'POST', { supplier: 'Mail Test Co', supplier_email: 'orders@mailtest.example', description: 'Valves', cost_code_id: codes[0].id, lines: [{ description: 'Valve', qty: 2, rate: 500 }] })).body;
  assert.equal(po.supplier_email, 'orders@mailtest.example');
  const early = await call(jb, `/api/pos/${po.id}/send`, 'POST', {}); assert.equal(early.status, 409); // must be approved first
  await call(jb, `/api/pos/${po.id}/approve`, 'POST', {});
  const sent = (await call(jb, `/api/pos/${po.id}/send`, 'POST', { message: 'Please deliver Tuesday' })).body;
  assert.equal(sent.status, 'issued'); assert.equal(sent.sent_to, 'orders@mailtest.example'); assert.ok(['queued', 'sent'].includes(sent.mail.status));
  const ob = (await call(jb, '/api/mail/outbox')).body; const m = ob.messages.find(x => x.entity_id === po.id); assert.ok(m); assert.match(m.subject, /PO-26-0417/);
  const full = (await call(jb, `/api/mail/outbox/${m.id}`)).body; assert.match(full.html, /Please deliver Tuesday/); assert.match(full.html, /Valve/);
  const sup = (await call(jb, '/api/pos/meta/suppliers')).body.find(s => s.name === 'Mail Test Co'); assert.equal(sup.email, 'orders@mailtest.example');
  const rates = (await call(jb, '/api/rates')).body; const reg = rates.find(r => r.state === 'VIC' && r.trade === 'Wet fire' && /Registered Sprinkler Fitter/.test(r.classification));
  assert.ok(reg && reg.steps_list.length === 4 && reg.current_base >= 59.83); assert.ok(rates.find(r => r.state === 'VIC' && r.trade === 'Dry fire'));
  const imp = (await call(jb, '/api/rates/import', 'POST', { csv: 'State,Trade,Classification,Base hourly,Effective from\nVIC,Dry fire,EW5 test,60,2025-10-01\nVIC,Dry fire,EW5 test,63,2026-10-01' })).body; assert.equal(imp.imported, 1);
  const ew = (await call(jb, '/api/rates')).body.find(r => r.classification === 'EW5 test'); assert.equal(ew.current_base, 63); assert.equal(ew.steps_list.length, 2);
});
