// 整合測試：啟動真正的 Worker + 本機 D1，Google 端用下面的假伺服器代替
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { addDays, at, dateOf, weekday } from '../public/shared.js';

const PORT = 8799, BASE = `http://localhost:${PORT}`, H = 3600_000;
const dir = mkdtempSync(join(tmpdir(), 'calander-'));
const events = new Map(), mails = [];
let worker, google, db, cookie = '', googleDown = false, clock = Date.now();
const tick = () => new Date((clock = Math.max(clock + 1, Date.now()))).toISOString();

function fakeGoogle(req, res) {
  let raw = '';
  req.on('data', (d) => (raw += d)).on('end', () => {
    const q = JSON.parse(raw);
    let out;
    if (q.secret !== 'gas-secret') out = { ok: false, error: '密鑰不符' };
    else if (googleDown) out = { ok: false, error: 'quota' };
    else if (q.action === 'list') out = { ok: true, data: [...events.values()] };
    else if (q.action === 'upsert') { const updated = tick(); events.set(q.id, { id: q.id, status: 'confirmed', title: q.title, start: q.start, end: q.end, updated, free: false }); out = { ok: true, data: { updated } }; }
    else if (q.action === 'remove') { const updated = tick(); if (events.has(q.id)) Object.assign(events.get(q.id), { status: 'cancelled', updated }); out = { ok: true, data: { updated } }; }
    else if (q.action === 'mail') { mails.push(q); out = { ok: true, data: {} }; }
    res.end(JSON.stringify(out));
  });
}

const call = async (path, body, { method, admin } = {}) => {
  const r = await fetch(`${BASE}/api${path}`, {
    method: method ?? (body ? 'POST' : 'GET'), body: body && JSON.stringify(body),
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(admin ? { cookie } : {}), 'cf-connecting-ip': `10.0.0.${Math.floor(Math.random() * 250)}` },
  });
  return { status: r.status, data: await r.json(), headers: r.headers };
};
const admin = (path, body, method) => call(path, body, { admin: true, method });
const cron = async () => { const r = await fetch(`${BASE}/__scheduled?cron=*`); assert.equal(r.status, 200); await r.text(); };
const until = async (fn, what) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`等不到：${what}`); };
const row = (token) => db.prepare('SELECT * FROM bookings WHERE token = ?').get(token);
const subject = (to, word) => mails.filter((m) => m.to === to && m.subject.includes(word));
const synced = (token) => until(() => row(token).dirty === 0, '同步到 Google');

// 30 天後的下一個週三，且避開國定假日
let day = addDays(dateOf(Date.now()), 30);
const amountOf = (hours) => Math.floor(hours / 3) * 2000 + Math.min(hours % 3, 2) * 1000;
const book = (start, hours, extra = {}) => call('/bookings', { title: '聲樂課', name: '小明', phone: '0912', email: 'a@example.com', note: '', start: at(day, start * 60), end: at(day, (start + hours) * 60), amount: amountOf(hours), ...extra });

before(async () => {
  google = createServer(fakeGoogle).listen(0);
  execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'calander919', '--local', '--persist-to', dir], { stdio: 'pipe', env: { ...process.env, CI: '1' } });
  worker = spawn('npx', ['wrangler', 'dev', '--test-scheduled', '--port', PORT, '--persist-to', dir,
    '--var', 'ADMIN_PASSWORD:pw', '--var', `GAS_URL:http://localhost:${google.address().port}/`, '--var', 'GAS_SECRET:gas-secret'], { stdio: 'pipe', detached: true, env: { ...process.env, CI: '1' } });
  let out = '';
  worker.stdout.on('data', (d) => (out += d)); worker.stderr.on('data', (d) => (out += d));
  for (let i = 0; ; i++) {
    if (await fetch(`${BASE}/api/config`).then((r) => r.ok, () => false)) break;
    if (i > 120) throw new Error(`Worker 沒有啟動\n${out}`);
    await new Promise((r) => setTimeout(r, 500));
  }
  const file = readdirSync(dir, { recursive: true }).find((f) => /d1.*[0-9a-f]{64}\.sqlite$/i.test(f));
  db = new DatabaseSync(join(dir, file)); db.exec('PRAGMA busy_timeout = 5000');
  const off = new Set(db.prepare('SELECT date FROM holidays').all().map((x) => x.date));
  while (weekday(day) !== 3 || off.has(day)) day = addDays(day, 1);
});
after(() => { db?.close(); try { process.kill(-worker.pid); } catch { /* 已結束 */ } google.close(); google.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });

test('管理功能需要登入', async () => {
  for (const p of ['/admin/settings', '/admin/payments', '/admin/bookings?from=1&to=2', '/admin/search?q=a']) assert.equal((await call(p)).status, 401, p);
  assert.equal((await call('/admin/holidays/2027-01-01', undefined, { method: 'DELETE' })).status, 401);
  assert.equal((await call('/admin/login', { password: 'x' })).status, 401);
  const r = await call('/admin/login', { password: 'pw' });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('set-cookie'), /HttpOnly.*Secure.*SameSite=Strict/i);
  cookie = r.headers.get('set-cookie').split(';')[0];
  const s = await admin('/admin/settings', { bank_name: '測試銀行', bank_account: '123-456', bank_holder: '微行星', admin_email: 'boss@example.com' }, 'PUT');
  assert.equal(s.status, 200, s.data.error);
});

test('登記 → 回報 → 確認入帳，信件與日曆同步', async () => {
  const r = await book(9, 3);
  assert.equal(r.status, 201, r.data.error);
  const { token } = r.data;
  await until(() => subject('a@example.com', '登記成功')[0], '登記成功信');
  assert.match(subject('a@example.com', '登記成功')[0].html, /NT\$2,000[\s\S]*123-456[\s\S]*一樓管理員/);
  await until(() => subject('boss@example.com', '新登記')[0], '管理者通知');
  await synced(token);
  assert.equal(events.get(row(token).gcal_id).title, '聲樂課');

  assert.equal((await call('/my/report', { token, last5: '12a45' })).status, 400);
  assert.equal((await call('/my/report', { token, last5: '12345' })).data.status, 'reported');
  const p = await admin('/admin/payments');
  assert.equal(p.data.reported.length, 1);
  assert.equal((await admin(`/admin/bookings/${p.data.reported[0].id}/confirm`, {})).data.status, 'paid');
  await until(() => subject('a@example.com', '付款已確認')[0], '入帳信');
  const mine = await call('/my', { tokens: [token, 'nope'] });
  assert.equal(mine.data.length, 1);
  assert.equal(mine.data[0].status, 'paid');
  assert.equal((await call('/my/cancel', { token })).status, 409, '已付款不能自行取消');
});

test('撞期、超出開放時間、竄改金額都會被擋', async () => {
  assert.equal((await book(10, 1)).status, 409);
  assert.equal((await book(8, 2)).status, 409);
  assert.equal((await book(12, 1, { amount: 1 })).status, 409);
  assert.equal((await book(6, 1)).status, 400);
  assert.equal((await book(12, 1, { email: 'bad' })).status, 400);
  const busy = await call(`/busy?from=${day}&to=${day}`);
  assert.deepEqual(busy.data, [{ start: at(day, 540), end: at(day, 720) }], '公開資料只有時段');
});

test('兩人同時搶同一時段，只有一人成功', async () => {
  const all = await Promise.all([1, 2, 3, 4, 5].map(() => book(12, 1)));
  assert.deepEqual(all.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
  assert.equal((await call('/my/cancel', { token: all.find((r) => r.status === 201).data.token })).status, 200);
  assert.equal((await book(12, 1, { email: 'b@example.com' })).status, 201, '取消後時段釋出');
});

test('Google 新增行程會擋住登記，刪除後釋出', async () => {
  events.set('g1', { id: 'g1', status: 'confirmed', title: '內部會議', start: at(day, 14 * 60), end: at(day, 15 * 60), updated: tick(), free: false });
  events.set('g2', { id: 'g2', status: 'confirmed', title: '備忘', start: at(day, 16 * 60), end: at(day, 17 * 60), updated: tick(), free: true });
  await cron();
  assert.equal((await book(14, 1)).status, 409);
  assert.equal(db.prepare(`SELECT count(*) n FROM bookings WHERE gcal_id = 'g2'`).get().n, 0, '標示為有空的行程不佔時段');
  Object.assign(events.get('g1'), { status: 'cancelled', updated: tick() });
  await cron();
  assert.equal((await book(14, 1, { email: 'c@example.com' })).status, 201);
});

test('在 Google 改期或刪除借用，會套用並通知借用者', async () => {
  const { token } = (await book(18, 1, { email: 'd@example.com' })).data;
  await synced(token);
  const e = events.get(row(token).gcal_id);
  Object.assign(e, { start: at(day, 18 * 60), end: at(day, 20 * 60), updated: tick() });
  await cron();
  assert.equal(row(token).end_at, at(day, 20 * 60));
  assert.equal(row(token).amount, 2000, '未付款的重新計價');
  assert.equal(subject('d@example.com', '時段異動').length, 1);
  // 較舊的 Google 資料不能蓋掉較新的本地狀態
  Object.assign(e, { start: at(day, 60), updated: '2020-01-01T00:00:00.000Z' });
  await cron();
  assert.equal(row(token).start_at, at(day, 18 * 60));
  Object.assign(e, { status: 'cancelled', updated: tick() });
  await cron();
  assert.equal(row(token).status, 'cancelled');
  assert.equal(subject('d@example.com', '已取消').length, 1);
});

test('後台改期：撞期需確認、會同步回 Google', async () => {
  const { token } = (await book(20, 1, { email: 'e@example.com' })).data;
  await synced(token);
  const b = row(token);
  const move = { start: at(day, 9 * 60), end: at(day, 10 * 60), rev: b.rev, amount: 500, notify: true };
  const clash = await admin(`/admin/bookings/${b.id}`, move, 'PATCH');
  assert.equal(clash.status, 409); assert.equal(clash.data.conflict, true);
  assert.equal((await admin(`/admin/bookings/${b.id}`, { ...move, start: at(day, 21 * 60), end: at(day, 22 * 60) }, 'PATCH')).status, 200);
  assert.equal((await admin(`/admin/bookings/${b.id}`, move, 'PATCH')).data.conflict, undefined, '舊版本不能覆蓋新資料');
  await synced(token);
  assert.equal(events.get(b.gcal_id).start, at(day, 21 * 60));
  assert.equal(row(token).amount, 500);
  await until(() => subject('e@example.com', '時段異動')[0], '改期信');
  assert.equal((await admin(`/admin/bookings/${b.id}`, { admin_note: '老客戶', notify: true, rev: row(token).rev }, 'PATCH')).status, 200);
  await cron();
  assert.equal(subject('e@example.com', '時段異動').length, 1, '只改管理備註不寄信');
});

test('前一天與前一小時各提醒一次，未付款逾期會釋出', async () => {
  const { token } = (await book(16, 1, { email: 'f@example.com' })).data;
  const { token: late } = (await book(17, 1, { email: 'g@example.com' })).data;
  await synced(token); await synced(late);
  const shift = (t, start) => {
    db.prepare('UPDATE bookings SET start_at = ?, end_at = ?, time_set_at = ? WHERE token = ?').run(start, start + H, Date.now() - 72 * H, t);
    Object.assign(events.get(row(t).gcal_id), { start, end: start + H });
  };
  db.prepare('UPDATE bookings SET due_at = ? WHERE token = ?').run(Date.now() - 1, late);
  db.prepare('UPDATE bookings SET due_at = NULL WHERE token = ?').run(token);
  shift(token, Date.now() + 23.95 * H);
  await cron(); await cron();
  assert.equal(subject('f@example.com', '借用提醒').length, 1);
  assert.match(subject('f@example.com', '借用提醒')[0].html, /領取鑰匙[\s\S]*門鎖好[\s\S]*歸還/);
  assert.equal(subject('f@example.com', '即將開始').length, 0);
  shift(token, Date.now() + 0.95 * H);
  await cron(); await cron();
  assert.equal(subject('f@example.com', '即將開始').length, 1);
  assert.equal(subject('f@example.com', '借用提醒').length, 1);
  assert.equal(row(late).status, 'expired');
  assert.equal(subject('g@example.com', '已釋出').length, 1);
  await synced(late);
  assert.equal(events.get(row(late).gcal_id).status, 'cancelled');
  assert.equal(mails.filter((m) => /借用提醒|即將開始/.test(m.subject) && m.to !== 'f@example.com').length, 0);
});

test('Google 暫時故障：登記照常成功，恢復後補同步與補寄', async () => {
  googleDown = true;
  const r = await book(16, 1, { email: 'h@example.com' });
  assert.equal(r.status, 201, r.data.error);
  await until(() => db.prepare(`SELECT 1 FROM mails WHERE recipient = 'h@example.com' AND error != ''`).get(), '記錄失敗');
  googleDown = false;
  db.exec(`UPDATE mails SET next_at = 0 WHERE status = 'queued'`);
  await cron();
  assert.equal(subject('h@example.com', '登記成功').length, 1);
  assert.equal(row(r.data.token).dirty, 0);
});

test('取消已付款 → 待退款 → 已退款；查詢信', async () => {
  const paid = db.prepare(`SELECT * FROM bookings WHERE email = 'a@example.com' AND status = 'paid'`).get();
  assert.equal((await admin(`/admin/bookings/${paid.id}/cancel`, { notify: false })).status, 200);
  assert.equal((await admin('/admin/payments')).data.refund.length, 1);
  assert.equal((await admin(`/admin/bookings/${paid.id}/refunded`, {})).status, 200);
  assert.equal((await admin('/admin/payments')).data.refund.length, 0);
  assert.equal((await call('/my/lookup', { email: 'A@example.com' })).status, 200);
  await until(() => subject('a@example.com', '借用紀錄')[0], '查詢信');
  assert.equal((await call('/my/lookup', { email: 'nobody@example.com' })).status, 200);
});
