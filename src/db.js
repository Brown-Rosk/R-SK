'use strict';
// Database: SQLite via Node's built-in node:sqlite. One file, WAL mode.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');

const DB_PATH = process.env.PSG_DB || path.join(__dirname, '..', 'data', 'psg.sqlite');

let db;
function open(file = DB_PATH) {
  if (db) return db;
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

function migrate(d) {
  d.exec(`
  -- A company is a RōSK customer (tenant). Everything below it is isolated from every other company.
  CREATE TABLE IF NOT EXISTS companies (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, short_name TEXT, trades TEXT, plan TEXT NOT NULL DEFAULT 'pilot',
    country TEXT NOT NULL DEFAULT 'AU', accounting TEXT, status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL DEFAULT (datetime('now')));

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, company_id INTEGER REFERENCES companies(id), email TEXT UNIQUE NOT NULL COLLATE NOCASE, name TEXT NOT NULL,
    initials TEXT, password_hash TEXT, is_group_admin INTEGER NOT NULL DEFAULT 0, is_platform_admin INTEGER NOT NULL DEFAULT 0,
    -- employment (for timesheets & labour costing)
    employment_type TEXT, trade TEXT, classification TEXT, home_branch_id INTEGER, annual_salary REAL, hourly_rate_override REAL, mobile TEXT, start_date TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));

  CREATE TABLE IF NOT EXISTS branches (
    id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), code TEXT NOT NULL, name TEXT NOT NULL, country TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'AUD', gst_rate REAL NOT NULL DEFAULT 0.10, offices TEXT,
    job_prefix TEXT, vo_approval_threshold REAL NOT NULL DEFAULT 25000,
    claim_response_days INTEGER NOT NULL DEFAULT 10, vo_response_days INTEGER NOT NULL DEFAULT 21,
    status TEXT NOT NULL DEFAULT 'live', UNIQUE (company_id, code));

  -- role: supervisor | pm | estimator | branch_manager | finance
  CREATE TABLE IF NOT EXISTS branch_members (
    user_id INTEGER NOT NULL REFERENCES users(id), branch_id INTEGER NOT NULL REFERENCES branches(id),
    role TEXT NOT NULL, PRIMARY KEY (user_id, branch_id));

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), branch_id INTEGER, company_id INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), expires_at TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY, branch_id INTEGER NOT NULL REFERENCES branches(id), number TEXT NOT NULL,
    name TEXT NOT NULL, client TEXT, head_contractor TEXT, lead_pm_id INTEGER REFERENCES users(id),
    contract_value REAL NOT NULL DEFAULT 0, retention_pct REAL NOT NULL DEFAULT 0.05,
    retention_cap_pct REAL NOT NULL DEFAULT 0.05, claim_day INTEGER NOT NULL DEFAULT 5,
    start_date TEXT, pc_date TEXT, status TEXT NOT NULL DEFAULT 'live',
    tender_margin_pct REAL, discipline TEXT NOT NULL DEFAULT 'fire', created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (branch_id, number));

  -- level: lead | member | readonly
  CREATE TABLE IF NOT EXISTS project_access (
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id), level TEXT NOT NULL,
    granted_by INTEGER REFERENCES users(id), granted_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, user_id));

  CREATE TABLE IF NOT EXISTS cost_codes (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    code TEXT NOT NULL, name TEXT NOT NULL, budget REAL NOT NULL DEFAULT 0, committed REAL NOT NULL DEFAULT 0,
    actual REAL NOT NULL DEFAULT 0, forecast REAL NOT NULL DEFAULT 0, UNIQUE (project_id, code));

  -- schedule of values for the base contract
  CREATE TABLE IF NOT EXISTS sov_items (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    code TEXT NOT NULL, description TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0);

  CREATE TABLE IF NOT EXISTS programme_stages (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL, pct_complete REAL NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0);

  -- status: draft | priced | submitted | approved | disputed | rejected
  CREATE TABLE IF NOT EXISTS variations (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, title TEXT NOT NULL, source TEXT, discipline TEXT,
    status TEXT NOT NULL DEFAULT 'draft', labour_hours REAL DEFAULT 0, labour_amt REAL DEFAULT 0,
    materials_amt REAL DEFAULT 0, sub_plant_amt REAL DEFAULT 0, prelims_margin_amt REAL DEFAULT 0,
    submitted_amt REAL DEFAULT 0, approved_amt REAL, cost_to_date REAL DEFAULT 0, pct_done REAL DEFAULT 0,
    owner_id INTEGER REFERENCES users(id), client_ref TEXT, notes TEXT,
    raised_at TEXT NOT NULL DEFAULT (date('now')), submitted_at TEXT, approved_at TEXT, decided_at TEXT,
    UNIQUE (project_id, number));

  -- status: draft | internal_review | approved | served | certified
  CREATE TABLE IF NOT EXISTS claims (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number INTEGER NOT NULL, period_end TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
    serve_by TEXT, served_at TEXT, certified_at TEXT, certified_amt REAL, payment_due TEXT,
    drafted_by INTEGER REFERENCES users(id), approved_by INTEGER REFERENCES users(id),
    notes TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (project_id, number));

  -- kind: base (ref_id -> sov_items) | variation (ref_id -> variations)
  CREATE TABLE IF NOT EXISTS claim_lines (
    id INTEGER PRIMARY KEY, claim_id INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, ref_id INTEGER NOT NULL, description TEXT NOT NULL, contract_amt REAL NOT NULL,
    prev_claimed REAL NOT NULL DEFAULT 0, this_claim REAL NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0,
    UNIQUE (claim_id, kind, ref_id));

  CREATE TABLE IF NOT EXISTS attention_items (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    tag TEXT NOT NULL, text TEXT NOT NULL, link TEXT, severity TEXT NOT NULL DEFAULT 'warn',
    resolved INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')), user_id INTEGER, branch_id INTEGER,
    action TEXT NOT NULL, entity TEXT, entity_id INTEGER, detail TEXT);
  CREATE INDEX IF NOT EXISTS audit_branch ON audit_log(branch_id, at);

  -- ---- Wage rates: per company, state (branch country/state code), trade, classification. Loaded from the applicable EBA / award. ----
  CREATE TABLE IF NOT EXISTS wage_rates (
    id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), state TEXT NOT NULL, trade TEXT NOT NULL,
    classification TEXT NOT NULL, base_hourly REAL NOT NULL, ot_1 REAL NOT NULL DEFAULT 1.5, ot_2 REAL NOT NULL DEFAULT 2.0,
    sat_mult REAL NOT NULL DEFAULT 1.5, sun_mult REAL NOT NULL DEFAULT 2.0, daily_allowances REAL NOT NULL DEFAULT 0,
    oncost_pct REAL NOT NULL DEFAULT 0.32, ordinary_hours REAL NOT NULL DEFAULT 7.6, source TEXT, effective_from TEXT,
    UNIQUE (company_id, state, trade, classification));

  -- ---- Timesheets ----
  CREATE TABLE IF NOT EXISTS timesheet_entries (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), project_id INTEGER NOT NULL REFERENCES projects(id),
    cost_code TEXT, work_date TEXT NOT NULL, start_time TEXT, end_time TEXT, break_min INTEGER NOT NULL DEFAULT 30,
    hours REAL NOT NULL DEFAULT 0, ordinary_hours REAL NOT NULL DEFAULT 0, ot1_hours REAL NOT NULL DEFAULT 0, ot2_hours REAL NOT NULL DEFAULT 0,
    rate_used REAL, cost REAL NOT NULL DEFAULT 0, notes TEXT, status TEXT NOT NULL DEFAULT 'open',
    approved_by INTEGER REFERENCES users(id), approved_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS ts_user_date ON timesheet_entries(user_id, work_date);
  CREATE INDEX IF NOT EXISTS ts_project ON timesheet_entries(project_id, status);

  -- ---- Onboarding (per company; public page via token) ----
  CREATE TABLE IF NOT EXISTS onboarding (
    company_id INTEGER PRIMARY KEY REFERENCES companies(id), token TEXT UNIQUE NOT NULL, welcome TEXT,
    video_links TEXT, uniform_link TEXT, timesheet_instructions TEXT, contacts TEXT, documents TEXT, updated_at TEXT);

  -- ---- Toolbox talks ----
  CREATE TABLE IF NOT EXISTS toolbox_talks (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, held_on TEXT NOT NULL,
    topic TEXT NOT NULL, presenter_id INTEGER REFERENCES users(id), notes TEXT, hazards TEXT, actions TEXT,
    attendees TEXT, attendee_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));

  -- ---- Files (toolbox talk sheets, sign-on photos, onboarding docs) stored on disk under data/files ----
  CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), entity TEXT NOT NULL, entity_id INTEGER NOT NULL,
    name TEXT NOT NULL, mime TEXT, size INTEGER, path TEXT NOT NULL, uploaded_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')));
  `);
  // Guard against a database created by an older build.
  const cols = d.prepare("PRAGMA table_info('branches')").all().map(c => c.name);
  if (!cols.includes('company_id')) throw new Error('This database was created by an older version of RōSK. Delete the data folder (or set PSG_DB to a new path) and start again.');
  // Additive migrations (safe to re-run): columns added after the first release.
  ensureColumn(d, 'companies', 'disciplines', 'TEXT');      // JSON array of labels, e.g. ["Fire","Mechanical"]
  ensureColumn(d, 'companies', 'trade_list', 'TEXT');       // JSON array of labels for staff/rates
  ensureColumn(d, 'companies', 'trial_ends_at', 'TEXT');
  ensureColumn(d, 'companies', 'signup_source', 'TEXT');
  ensureColumn(d, 'branches', 'timezone', 'TEXT');
  // Cost to complete: forecast final cost = actual + cost to complete (entered at review). ctc NULL = not yet reviewed,
  // in which case the legacy manual 'forecast' column stands.
  ensureColumn(d, 'cost_codes', 'ctc', 'REAL');
  ensureColumn(d, 'cost_codes', 'note', 'TEXT');
  ensureColumn(d, 'cost_codes', 'reviewed_at', 'TEXT');
  ensureColumn(d, 'cost_codes', 'reviewed_by', 'INTEGER');
  ensureColumn(d, 'cost_codes', 'category', 'TEXT');
  { const { guessCategory } = require('./costcats'); const u = d.prepare('UPDATE cost_codes SET category = ? WHERE id = ?'); for (const c of d.prepare('SELECT id, code, name FROM cost_codes WHERE category IS NULL').all()) u.run(guessCategory(c.name, c.code), c.id); }
  ensureColumn(d, 'projects', 'revenue_profile', 'TEXT');
  d.exec(`CREATE TABLE IF NOT EXISTS swms (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, title TEXT NOT NULL, version TEXT NOT NULL DEFAULT '1',
    summary TEXT, required INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE IF NOT EXISTS swms_signoffs (
    id INTEGER PRIMARY KEY, swms_id INTEGER NOT NULL REFERENCES swms(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id), version TEXT NOT NULL,
    signed_name TEXT NOT NULL, signed_at TEXT NOT NULL, user_agent TEXT, UNIQUE (swms_id, user_id, version));
  CREATE TABLE IF NOT EXISTS licences (
    id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), user_id INTEGER NOT NULL REFERENCES users(id), type TEXT NOT NULL, number TEXT, issuer TEXT,
    issued_on TEXT, expires_on TEXT, notes TEXT, verified_by INTEGER REFERENCES users(id), verified_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS lic_user ON licences(user_id); CREATE INDEX IF NOT EXISTS lic_exp ON licences(expires_on);
  CREATE TABLE IF NOT EXISTS timesheet_attachments (
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), week_start TEXT NOT NULL, kind TEXT NOT NULL, work_date TEXT, note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  ensureColumn(d, 'timesheet_entries', 'entry_type', "TEXT NOT NULL DEFAULT 'work'");   // work | rdo | annual | sick | lwop | standdown
  ensureColumn(d, 'timesheet_entries', 'pay_class', 'TEXT');                             // NULL = split by the day rules; nt | t15 | dt = as entered
  // Leave rows have no job: project_id must allow NULL. SQLite can't ALTER a constraint, so rebuild once.
  const pidCol = d.prepare("PRAGMA table_info('timesheet_entries')").all().find(c => c.name === 'project_id');
  if (pidCol && pidCol.notnull) {
    d.exec(`PRAGMA foreign_keys=OFF; BEGIN;
      CREATE TABLE timesheet_entries_new (
        id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), project_id INTEGER REFERENCES projects(id),
        cost_code TEXT, work_date TEXT NOT NULL, start_time TEXT, end_time TEXT, break_min INTEGER NOT NULL DEFAULT 30,
        hours REAL NOT NULL DEFAULT 0, ordinary_hours REAL NOT NULL DEFAULT 0, ot1_hours REAL NOT NULL DEFAULT 0, ot2_hours REAL NOT NULL DEFAULT 0,
        rate_used REAL, cost REAL NOT NULL DEFAULT 0, notes TEXT, status TEXT NOT NULL DEFAULT 'open',
        approved_by INTEGER REFERENCES users(id), approved_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        entry_type TEXT NOT NULL DEFAULT 'work', pay_class TEXT);
      INSERT INTO timesheet_entries_new SELECT id, user_id, project_id, cost_code, work_date, start_time, end_time, break_min, hours, ordinary_hours, ot1_hours, ot2_hours, rate_used, cost, notes, status, approved_by, approved_at, created_at, entry_type, pay_class FROM timesheet_entries;
      DROP TABLE timesheet_entries; ALTER TABLE timesheet_entries_new RENAME TO timesheet_entries;
      CREATE INDEX IF NOT EXISTS ts_user_date ON timesheet_entries(user_id, work_date);
      COMMIT; PRAGMA foreign_keys=ON;`);
  }   // PM-typed monthly spread of remaining revenue: {"2027-01": 376000, ...}
  // Monthly cost review snapshots: what the forecast was at each period end — the basis for WIP and margin movement.
  d.exec(`CREATE TABLE IF NOT EXISTS cost_reviews (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, period TEXT NOT NULL,
    contract_total REAL NOT NULL, budget REAL NOT NULL, committed REAL NOT NULL, actual REAL NOT NULL, forecast REAL NOT NULL,
    claimed REAL NOT NULL, earned REAL NOT NULL, wip REAL NOT NULL, forecast_margin_pct REAL, note TEXT,
    reviewed_by INTEGER REFERENCES users(id), reviewed_at TEXT NOT NULL DEFAULT (datetime('now')), lines TEXT,
    UNIQUE (project_id, period))`);
  // Purchase orders: commitments raised against a cost code; invoices received against them become actual cost.
  d.exec(`CREATE TABLE IF NOT EXISTS purchase_orders (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, number TEXT NOT NULL,
    supplier TEXT NOT NULL, supplier_ref TEXT, description TEXT NOT NULL, cost_code_id INTEGER REFERENCES cost_codes(id),
    amount REAL NOT NULL DEFAULT 0, invoiced REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'draft',
    expected_date TEXT, delivery TEXT, note TEXT,
    raised_by INTEGER REFERENCES users(id), raised_at TEXT NOT NULL DEFAULT (datetime('now')),
    approved_by INTEGER REFERENCES users(id), approved_at TEXT, issued_at TEXT, closed_at TEXT, rejected_reason TEXT,
    UNIQUE (project_id, number));
  CREATE TABLE IF NOT EXISTS po_lines (
    id INTEGER PRIMARY KEY, po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE, description TEXT NOT NULL,
    qty REAL NOT NULL DEFAULT 1, unit TEXT, rate REAL NOT NULL DEFAULT 0, amount REAL NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS po_invoices (
    id INTEGER PRIMARY KEY, po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE, invoice_no TEXT, amount REAL NOT NULL,
    received_at TEXT NOT NULL, note TEXT, recorded_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (datetime('now')));
  -- Labour schedule: planned heads per trade per week on each job; the labour forecast is built from it.
  CREATE TABLE IF NOT EXISTS labour_plan (
    id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, week_start TEXT NOT NULL,
    trade TEXT NOT NULL, heads REAL NOT NULL DEFAULT 0, hours_per_head REAL NOT NULL DEFAULT 38, note TEXT,
    updated_by INTEGER REFERENCES users(id), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, week_start, trade));`);
  ensureColumn(d, 'companies', 'po_approval_limit', 'REAL');
  d.exec(`CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id), name TEXT NOT NULL, email TEXT, contact TEXT, phone TEXT, abn TEXT, note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (company_id, name))`);
  ensureColumn(d, 'purchase_orders', 'supplier_email', 'TEXT'); ensureColumn(d, 'purchase_orders', 'sent_to', 'TEXT'); ensureColumn(d, 'purchase_orders', 'sent_at', 'TEXT');
  require('./mail').ensureTable(d);
  ensureColumn(d, 'wage_rates', 'steps', 'TEXT'); ensureColumn(d, 'wage_rates', 'allowance_per_hour', 'REAL NOT NULL DEFAULT 0'); ensureColumn(d, 'wage_rates', 'notes', 'TEXT');
  // Fire is two trades under two EBAs: wet fire (sprinkler fitters, plumbing division) and dry fire (detection, electrical division)
  d.exec(`UPDATE users SET trade = 'Wet fire' WHERE trade = 'Fire'; UPDATE wage_rates SET trade = 'Wet fire' WHERE trade = 'Fire'; UPDATE labour_plan SET trade = 'Wet fire' WHERE trade = 'Fire'; UPDATE companies SET trade_list = REPLACE(trade_list, '"Fire"', '"Wet fire","Dry fire"') WHERE trade_list LIKE '%"Fire"%'`);
  d.exec(`CREATE TABLE IF NOT EXISTS signup_invites (
    id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, note TEXT, trial_days INTEGER NOT NULL DEFAULT 30, plan TEXT NOT NULL DEFAULT 'trial',
    max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')), used_by_company_id INTEGER)`);
}

function ensureColumn(d, table, col, def) {
  const have = d.prepare(`PRAGMA table_info('${table}')`).all().map(c => c.name);
  if (!have.includes(col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

module.exports = { open, DB_PATH };
