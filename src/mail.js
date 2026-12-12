'use strict';
// Outbound email. Provider is picked from the environment:
//   RESEND_API_KEY            → Resend HTTP API (set MAIL_FROM to a verified sender, e.g. "RōSK <po@yourdomain.com>")
//   SMTP_URL                  → smtps://user:pass@host:465 (implicit TLS) or smtp://user:pass@host:587 (STARTTLS)
//   neither                   → nothing leaves the server; messages are kept in the outbox with status 'queued'
// Every message is recorded in mail_outbox either way, so the UI can show what was sent, to whom and when.
const tls = require('node:tls'); const net = require('node:net');

function provider() { if (process.env.RESEND_API_KEY) return 'resend'; if (process.env.SMTP_URL) return 'smtp'; return 'outbox'; }
function from() { return process.env.MAIL_FROM || 'RōSK <no-reply@rosk.app>'; }
function ensureTable(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_outbox (id INTEGER PRIMARY KEY, company_id INTEGER, entity TEXT, entity_id INTEGER, to_addr TEXT NOT NULL, cc_addr TEXT, subject TEXT NOT NULL,
    html TEXT, text TEXT, status TEXT NOT NULL DEFAULT 'queued', provider TEXT, error TEXT, sent_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), sent_at TEXT)`);
}
const validAddr = (a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(a || '').trim());

async function viaResend(msg) {
  const res = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: from(), to: [msg.to], cc: msg.cc ? [msg.cc] : undefined, subject: msg.subject, html: msg.html, text: msg.text, reply_to: msg.reply_to }) });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
// Minimal SMTP client: EHLO, STARTTLS (for smtp://), AUTH PLAIN, MAIL FROM, RCPT TO, DATA.
function viaSmtp(msg) {
  const u = new URL(process.env.SMTP_URL); const secure = u.protocol === 'smtps:'; const port = +u.port || (secure ? 465 : 587);
  const user = decodeURIComponent(u.username || ''), pass = decodeURIComponent(u.password || '');
  const fromAddr = (from().match(/<([^>]+)>/) || [null, from()])[1];
  const rcpts = [msg.to, msg.cc].filter(Boolean);
  const boundary = 'b' + Date.now().toString(36);
  const data = [`From: ${from()}`, `To: ${msg.to}`, msg.cc ? `Cc: ${msg.cc}` : null, msg.reply_to ? `Reply-To: ${msg.reply_to}` : null, `Subject: =?UTF-8?B?${Buffer.from(msg.subject).toString('base64')}?=`, 'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
    `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(msg.text || '').toString('base64').replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(msg.html || '').toString('base64').replace(/(.{76})/g, '$1\r\n'), `--${boundary}--`, ''].filter(l => l !== null).join('\r\n');
  return new Promise((resolve, reject) => {
    let sock = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port });
    let buf = ''; const queue = []; let done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); try { sock.destroy(); } catch (x) { /* ignore */ } } };
    const send = (line) => new Promise((res, rej) => { queue.push({ res, rej }); sock.write(line + '\r\n'); });
    const onData = (chunk) => { buf += chunk.toString(); let m; while ((m = buf.match(/^(\d{3})([ -])(.*)\r\n/))) { const code = m[1]; const last = m[2] === ' '; buf = buf.slice(m[0].length); if (!last) continue; const q = queue.shift(); if (q) (code[0] === '2' || code[0] === '3' ? q.res : q.rej)(new Error(`SMTP ${code} ${m[3]}`)); else pending && pending(code); } };
    let pending = null; const greet = () => new Promise((res) => { pending = (code) => { pending = null; res(code); }; });
    sock.on('data', onData); sock.on('error', fail); sock.setTimeout(20000, () => fail(new Error('SMTP timeout')));
    (async () => {
      await greet(); await send(`EHLO rosk.app`);
      if (!secure) { await send('STARTTLS'); sock.removeListener('data', onData); sock = tls.connect({ socket: sock, servername: u.hostname }); sock.on('data', onData); sock.on('error', fail); await new Promise(r => sock.once('secureConnect', r)); await send('EHLO rosk.app'); }
      if (user) await send(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString('base64')}`);
      await send(`MAIL FROM:<${fromAddr}>`); for (const r of rcpts) await send(`RCPT TO:<${r}>`);
      await send('DATA'); await send(data + '\r\n.'); await send('QUIT').catch(() => {}); done = true; sock.end(); resolve();
    })().catch(fail);
  });
}

// Record and send. Returns the outbox row. Never throws for a delivery failure — the row carries the error.
async function send(db, msg) {
  ensureTable(db); const prov = provider();
  if (!validAddr(msg.to)) throw new Error('A valid email address is required');
  const info = db.prepare('INSERT INTO mail_outbox (company_id, entity, entity_id, to_addr, cc_addr, subject, html, text, status, provider, sent_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(msg.company_id || null, msg.entity || null, msg.entity_id || null, msg.to, msg.cc || null, msg.subject, msg.html || null, msg.text || null, 'queued', prov, msg.sent_by || null);
  const id = Number(info.lastInsertRowid);
  if (prov === 'outbox') return db.prepare('SELECT * FROM mail_outbox WHERE id = ?').get(id);
  try { if (prov === 'resend') await viaResend(msg); else await viaSmtp(msg); db.prepare("UPDATE mail_outbox SET status = 'sent', sent_at = datetime('now') WHERE id = ?").run(id); }
  catch (e) { db.prepare("UPDATE mail_outbox SET status = 'failed', error = ? WHERE id = ?").run(String(e.message).slice(0, 500), id); }
  return db.prepare('SELECT * FROM mail_outbox WHERE id = ?').get(id);
}
module.exports = { send, provider, from, ensureTable, validAddr };
