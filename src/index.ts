import { type Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { addDays, at, dateOf, formatRange, money, toMinutes } from '../public/shared.js';
import { bridgeReady, callGoogle } from './bridge';
import {
  type Booking, DEFAULTS, dueAt, type Env, Fail, findBooking, getSettings, isLive, LIVE, log, newCode, quoteFor, randomHex, type Settings, sha256,
} from './core';
import { flushMails, notify, notifyAdmin, queue, render, renderLookup } from './mail';
import { pullIfStale, push, sync } from './sync';

type C = Context<{ Bindings: Env }>;
const app = new Hono<{ Bindings: Env }>().basePath('/api');
const COOKIE = '__Host-session';
const SESSION_DAYS = 30;

app.onError((e, c) => {
  if (e instanceof Fail) return c.json({ error: e.message, ...e.extra }, e.status);
  console.error(e);
  return c.json({ error: '系統忙碌中，請稍後再試' }, 500);
});
app.notFound((c) => c.json({ error: '找不到頁面' }, 404));
app.use(async (c, next) => { await next(); c.header('cache-control', 'no-store'); });

// ---------- 小工具 ----------
async function body(c: C): Promise<Record<string, unknown>> {
  if (!c.req.header('content-type')?.startsWith('application/json')) throw new Fail(400, '格式錯誤');
  const data = await c.req.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Fail(400, '格式錯誤');
  return data as Record<string, unknown>;
}
function text(v: unknown, label: string, max: number, required = false): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (required && !s) throw new Fail(400, `請填寫${label}`);
  if (s.length > max) throw new Fail(400, `${label}請勿超過 ${max} 字`);
  return s;
}
function email(v: unknown, required: boolean) {
  const s = text(v, ' Email', 200, required).toLowerCase();
  if (s && !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(s)) throw new Fail(400, 'Email 格式不正確');
  return s;
}
function int(v: unknown, label: string, min = 0, max = 10_000_000): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Fail(400, `${label}不正確`);
  return v;
}
function range(d: Record<string, unknown>): [number, number] {
  const start = int(d.start, '開始時間', 1, 1e13), end = int(d.end, '結束時間', 1, 1e13);
  if (end <= start) throw new Fail(400, '結束時間必須晚於開始時間');
  return [start, end];
}
const isDate = (s: string | undefined): s is string =>
  !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

async function throttle(c: C, limiter: RateLimit, name: string) {
  const { success } = await limiter.limit({ key: `${name}:${c.req.header('cf-connecting-ip') ?? 'local'}` });
  if (!success) throw new Fail(429, '操作太頻繁，請一分鐘後再試');
}
/** 信件連結需要網址；沒設定過就記下目前的網址，排程寄信時也能用 */
async function settingsWithUrl(c: C): Promise<Settings> {
  const s = await getSettings(c.env);
  if (!s.site_url) {
    s.site_url = new URL(c.req.url).origin;
    await c.env.DB.prepare(`INSERT INTO settings VALUES ('site_url', ?) ON CONFLICT DO UPDATE SET value = excluded.value`).bind(JSON.stringify(s.site_url)).run();
  }
  return s;
}
/** 回應後再同步 Google 與寄信，使用者不必等；失敗由排程重試 */
const later = (c: C, id?: string) => c.executionCtx.waitUntil(Promise.all([
  id ? push(c.env, id).catch((e) => console.error('push', e)) : null,
  flushMails(c.env).catch((e) => console.error('mail', e)),
]));

const OVERLAP = `EXISTS (SELECT 1 FROM bookings o WHERE o.id != ? AND o.${LIVE} AND o.start_at < ? AND o.end_at > ?)`;
async function conflictFail(env: Env, id: string, start: number, end: number) {
  const o = await env.DB.prepare(`SELECT title, start_at, end_at FROM bookings WHERE id != ? AND ${LIVE} AND start_at < ? AND end_at > ? ORDER BY start_at LIMIT 1`)
    .bind(id, end, start).first<Booking>();
  return new Fail(409, o ? `與「${o.title}」（${formatRange(o.start_at, o.end_at)}）重疊` : '時段重疊', { conflict: true });
}

type NewBooking = Pick<Booking, 'kind' | 'source' | 'status' | 'title' | 'name' | 'email' | 'phone' | 'note' | 'start_at' | 'end_at' | 'amount' | 'due_at'>;
/** 檢查撞期與寫入是同一條 SQL，兩人同時搶同一時段只會有一人成功 */
async function insert(env: Env, n: NewBooking, force = false): Promise<Booking | null> {
  const id = randomHex(16), now = Date.now();
  return env.DB.prepare(
    `INSERT INTO bookings (id, code, token, kind, source, status, title, name, email, phone, note, start_at, end_at, amount, due_at, time_set_at, gcal_id, dirty, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ? WHERE ? OR NOT ${OVERLAP} RETURNING *`,
  ).bind(id, newCode(), randomHex(16), n.kind, n.source, n.status, n.title, n.name, n.email, n.phone, n.note, n.start_at, n.end_at, n.amount, n.due_at,
    now, `b${id}`, now, force ? 1 : 0, id, n.end_at, n.start_at).first<Booking>();
}

// ---------- 公開 ----------
app.get('/config', async (c) => {
  const s = await getSettings(c.env);
  const { results } = await c.env.DB.prepare('SELECT date, name FROM holidays WHERE date >= ? ORDER BY date').bind(dateOf(Date.now())).all();
  const { venue, address, contact, rate_weekday, rate_holiday, open, close, min_minutes, max_days, hold_hours, rules } = s;
  return c.json({ venue, address, contact, rate_weekday, rate_holiday, open, close, min_minutes, max_days, hold_hours, rules, holidays: results });
});

app.get('/busy', async (c) => {
  const { from, to } = c.req.query();
  if (!isDate(from) || !isDate(to) || at(to, 0) - at(from, 0) > 62 * 86400_000) throw new Fail(400, '日期範圍不正確');
  // 只回傳時段，不公開活動名稱與借用人
  const { results } = await c.env.DB.prepare(`SELECT start_at AS start, end_at AS end FROM bookings WHERE ${LIVE} AND start_at < ? AND end_at > ? ORDER BY start_at`)
    .bind(at(to, 1440), at(from, 0)).all();
  return c.json(results);
});

app.post('/bookings', async (c) => {
  await throttle(c, c.env.PUBLIC_LIMIT, 'book');
  const d = await body(c);
  const s = await settingsWithUrl(c);
  const [start, end] = range(d);
  const fields = {
    title: text(d.title, '活動名稱', 80, true), name: text(d.name, '姓名', 40, true),
    email: email(d.email, true), phone: text(d.phone, '電話', 30, true), note: text(d.note, '備註', 500),
  };
  const date = dateOf(start), now = Date.now();
  if (start < now) throw new Fail(400, '不能登記已經過去的時間');
  if (date > addDays(dateOf(now), s.max_days)) throw new Fail(400, `最多只能登記 ${s.max_days} 天內的時段`);
  if (start < at(date, toMinutes(s.open)) || end > at(date, toMinutes(s.close))) throw new Fail(400, `開放時間為 ${s.open}–${s.close}`);
  if ((start - at(date, 0)) % 1800_000 || (end - start) % 1800_000) throw new Fail(400, '時間請以 30 分鐘為單位');
  if (end - start < s.min_minutes * 60_000) throw new Fail(400, `至少需借用 ${s.min_minutes} 分鐘`);
  const { amount } = await quoteFor(c.env, s, start, end);
  if (d.amount !== amount) throw new Fail(409, `費用已更新為 ${money(amount)}，請重新整理頁面確認`);

  await pullIfStale(c.env);
  const b = await insert(c.env, { ...fields, kind: 'booking', source: 'web', status: amount ? 'pending' : 'paid', start_at: start, end_at: end, amount, due_at: amount ? dueAt(s, start) : null });
  if (!b) throw new Fail(409, '這個時段剛被借走了，請另選時間', { conflict: true });
  await c.env.DB.batch([log(c.env, b.id, 'user', '線上登記'), ...notify(c.env, s, 'created', b), ...notifyAdmin(c.env, s, b, '新登記')]);
  later(c, b.id);
  return c.json({ token: b.token }, 201);
});

const forUser = (b: Booking, s: Settings) => ({
  token: b.token, code: b.code, status: b.status, title: b.title, name: b.name, start: b.start_at, end: b.end_at, amount: b.amount,
  due: b.due_at, last5: b.last5, reported_at: b.reported_at, paid_at: b.paid_at, refunded_at: b.refunded_at, created_at: b.created_at,
  bank: b.status === 'pending' || b.status === 'reported' ? { name: s.bank_name, account: s.bank_account, holder: s.bank_holder } : null,
});

app.post('/my', async (c) => {
  const { tokens } = await body(c);
  if (!Array.isArray(tokens) || tokens.length > 100) throw new Fail(400, '格式錯誤');
  const s = await getSettings(c.env);
  const { results } = await c.env.DB.prepare(`SELECT * FROM bookings WHERE kind = 'booking' AND token IN (SELECT value FROM json_each(?)) ORDER BY start_at`)
    .bind(JSON.stringify(tokens.map(String))).all<Booking>();
  return c.json(results.map((b) => forUser(b, s)));
});

app.post('/my/report', async (c) => {
  const d = await body(c);
  const last5 = text(d.last5, '帳號末五碼', 5, true);
  if (!/^\d{5}$/.test(last5)) throw new Fail(400, '請輸入轉出帳號的末五碼數字');
  const s = await settingsWithUrl(c);
  const b = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'reported', last5 = ?, reported_at = ?, rev = rev + 1 WHERE token = ? AND kind = 'booking' AND status IN ('pending','reported') RETURNING *`,
  ).bind(last5, Date.now(), text(d.token, '憑證', 64, true)).first<Booking>();
  if (!b) throw new Fail(409, '這筆借用目前無法回報付款，請重新整理');
  await c.env.DB.batch([log(c.env, b.id, 'user', `回報付款，末五碼 ${last5}`), ...notify(c.env, s, 'reported', b), ...notifyAdmin(c.env, s, b, '付款待確認')]);
  later(c);
  return c.json(forUser(b, s));
});

app.post('/my/cancel', async (c) => {
  const d = await body(c);
  const s = await settingsWithUrl(c);
  const b = await c.env.DB.prepare(
    `UPDATE bookings SET status = 'cancelled', dirty = 1, rev = rev + 1 WHERE token = ? AND kind = 'booking' AND status = 'pending' AND start_at > ? RETURNING *`,
  ).bind(text(d.token, '憑證', 64, true), Date.now()).first<Booking>();
  if (!b) throw new Fail(409, '已付款或已開始的借用請聯絡管理者取消');
  await c.env.DB.batch([log(c.env, b.id, 'user', '自行取消'), ...notify(c.env, s, 'cancelled', b), ...notifyAdmin(c.env, s, b, '借用者取消')]);
  later(c, b.id);
  return c.json(forUser(b, s));
});

app.post('/my/lookup', async (c) => {
  await throttle(c, c.env.LOGIN_LIMIT, 'lookup');
  const to = email((await body(c)).email, true);
  const s = await settingsWithUrl(c);
  const { results } = await c.env.DB.prepare(`SELECT * FROM bookings WHERE email = ? AND kind = 'booking' AND end_at > ? ORDER BY start_at DESC LIMIT 50`)
    .bind(to, Date.now() - 180 * 86400_000).all<Booking>();
  // 同一信箱 5 分鐘內只寄一封；不論有沒有紀錄都回同樣訊息，避免洩漏誰借過
  if (results.length) await queue(c.env, `lookup:${to}:${Math.floor(Date.now() / 300_000)}`, to, renderLookup(s, results)).run();
  later(c);
  return c.json({ ok: true });
});

// ---------- 管理者 ----------
app.post('/admin/login', async (c) => {
  await throttle(c, c.env.LOGIN_LIMIT, 'login');
  if (!c.env.ADMIN_PASSWORD) throw new Fail(503, '尚未設定 ADMIN_PASSWORD');
  const given = String((await body(c)).password ?? '');
  if ((await sha256(given)) !== (await sha256(c.env.ADMIN_PASSWORD))) throw new Fail(401, '密碼不正確');
  const token = randomHex(32), now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    c.env.DB.prepare('INSERT INTO sessions VALUES (?, ?)').bind(await sha256(token), now + SESSION_DAYS * 86400_000),
  ]);
  setCookie(c, COOKIE, token, { path: '/', httpOnly: true, secure: true, sameSite: 'Strict', maxAge: SESSION_DAYS * 86400 });
  await settingsWithUrl(c);
  return c.json({ ok: true });
});

app.use('/admin/*', async (c, next) => {
  const token = getCookie(c, COOKIE);
  const ok = token && await c.env.DB.prepare('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').bind(await sha256(token), Date.now()).first();
  if (!ok) throw new Fail(401, '請先登入');
  await next();
});

app.post('/admin/logout', async (c) => {
  await c.env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(getCookie(c, COOKIE)!)).run();
  setCookie(c, COOKIE, '', { path: '/', secure: true, maxAge: 0 });
  return c.json({ ok: true });
});

app.get('/admin/bookings', async (c) => {
  const from = Number(c.req.query('from')), to = Number(c.req.query('to'));
  if (!from || !to) throw new Fail(400, '日期範圍不正確');
  const { results } = await c.env.DB.prepare(`SELECT * FROM bookings WHERE ${LIVE} AND start_at < ? AND end_at > ? ORDER BY start_at`).bind(to, from).all();
  return c.json(results);
});

app.get('/admin/payments', async (c) => {
  const month = c.req.query('month') ?? dateOf(Date.now()).slice(0, 7);
  if (!isDate(`${month}-01`)) throw new Fail(400, '月份不正確');
  const from = at(`${month}-01`, 0), to = at(`${addDays(`${month}-01`, 32).slice(0, 7)}-01`, 0);
  const q = (where: string, ...args: number[]) => c.env.DB.prepare(`SELECT * FROM bookings WHERE kind = 'booking' AND amount > 0 AND ${where}`).bind(...args);
  const [reported, pending, refund, paid] = await c.env.DB.batch<Booking>([
    q(`status = 'reported' ORDER BY reported_at`),
    q(`status = 'pending' ORDER BY due_at IS NULL, due_at`),
    q(`status = 'cancelled' AND paid_at IS NOT NULL AND refunded_at IS NULL ORDER BY start_at`),
    q(`status = 'paid' AND paid_at >= ? AND paid_at < ? ORDER BY paid_at DESC`, from, to),
  ]);
  return c.json({ month, reported: reported.results, pending: pending.results, refund: refund.results, paid: paid.results });
});

app.get('/admin/search', async (c) => {
  const q = text(c.req.query('q'), '搜尋文字', 50, true).toLowerCase();
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM bookings WHERE instr(lower(code || ' ' || title || ' ' || name || ' ' || email || ' ' || phone || ' ' || last5), ?) ORDER BY start_at DESC LIMIT 50`,
  ).bind(q).all();
  return c.json(results);
});

app.get('/admin/bookings/:id', async (c) => {
  const b = await findBooking(c.env, 'id', c.req.param('id'));
  const { results } = await c.env.DB.prepare('SELECT at, actor, text FROM history WHERE booking_id = ? ORDER BY id DESC LIMIT 50').bind(b.id).all();
  return c.json({ ...b, history: results });
});

app.post('/admin/bookings', async (c) => {
  const d = await body(c);
  const s = await settingsWithUrl(c);
  const [start_at, end_at] = range(d);
  const block = d.kind === 'block';
  const amount = block ? 0 : int(d.amount, '金額');
  const b = await insert(c.env, {
    kind: block ? 'block' : 'booking', source: 'admin', status: block ? 'active' : amount ? 'pending' : 'paid',
    title: text(d.title, '名稱', 80, true), name: text(d.name, '姓名', 40), email: email(d.email, false), phone: text(d.phone, '電話', 30), note: text(d.note, '備註', 500),
    start_at, end_at, amount, due_at: amount ? dueAt(s, start_at) : null,
  }, d.force === true);
  if (!b) throw await conflictFail(c.env, '', start_at, end_at);
  await c.env.DB.batch([log(c.env, b.id, 'admin', block ? '封鎖時段' : '代為登記'), ...(!block && d.notify === true ? notify(c.env, s, 'created', b) : [])]);
  later(c, b.id);
  return c.json(b, 201);
});

app.patch('/admin/bookings/:id', async (c) => {
  const d = await body(c);
  const s = await settingsWithUrl(c);
  const b = await findBooking(c.env, 'id', c.req.param('id'));
  if (!isLive(b)) throw new Fail(409, '已取消或逾期的借用請先恢復再修改');
  if (d.rev !== b.rev) throw new Fail(409, '資料剛被更新過，請重新開啟再修改');
  const has = (k: string) => d[k] !== undefined;
  const [start_at, end_at] = range({ start: d.start ?? b.start_at, end: d.end ?? b.end_at });
  const n = {
    title: has('title') ? text(d.title, '名稱', 80, true) : b.title, name: has('name') ? text(d.name, '姓名', 40) : b.name,
    email: has('email') ? email(d.email, false) : b.email, phone: has('phone') ? text(d.phone, '電話', 30) : b.phone,
    note: has('note') ? text(d.note, '備註', 500) : b.note, admin_note: has('admin_note') ? text(d.admin_note, '管理備註', 500) : b.admin_note,
    amount: has('amount') && b.kind === 'booking' ? int(d.amount, '金額') : b.amount,
  };
  const moved = start_at !== b.start_at || end_at !== b.end_at;
  const due_at = moved && b.status === 'pending' ? dueAt(s, start_at) : b.due_at;
  const next = await c.env.DB.prepare(
    `UPDATE bookings SET title = ?, name = ?, email = ?, phone = ?, note = ?, admin_note = ?, amount = ?, start_at = ?, end_at = ?, due_at = ?, time_set_at = ?, dirty = MAX(dirty, ?), rev = rev + 1
     WHERE id = ? AND rev = ? AND (? OR NOT ${OVERLAP}) RETURNING *`,
  ).bind(n.title, n.name, n.email, n.phone, n.note, n.admin_note, n.amount, start_at, end_at, due_at, moved ? Date.now() : b.time_set_at,
    moved || n.title !== b.title ? 1 : 0, b.id, b.rev, d.force === true || !moved ? 1 : 0, b.id, end_at, start_at).first<Booking>();
  if (!next) throw await conflictFail(c.env, b.id, start_at, end_at);
  const changes = [
    moved && `改期：${formatRange(b.start_at, b.end_at)} → ${formatRange(start_at, end_at)}`,
    n.amount !== b.amount && `金額：${money(b.amount)} → ${money(n.amount)}`,
    (n.title !== b.title || n.name !== b.name || n.email !== b.email || n.phone !== b.phone || n.note !== b.note || n.admin_note !== b.admin_note) && '更新資料',
  ].filter(Boolean).join('；');
  await c.env.DB.batch([
    log(c.env, b.id, 'admin', changes || '儲存（無變更）'),
    // 只改聯絡資料或管理備註時不打擾借用者
    ...(d.notify === true && b.kind === 'booking' && (moved || n.amount !== b.amount || n.title !== b.title) ? notify(c.env, s, 'changed', next) : []),
  ]);
  later(c, b.id);
  return c.json(next);
});

app.post('/admin/bookings/:id/:action', async (c) => {
  const s = await settingsWithUrl(c);
  const d = await body(c);
  const b = await findBooking(c.env, 'id', c.req.param('id'));
  const now = Date.now();
  // 以 rev 當樂觀鎖：狀態在讀取後被改過就不會套用
  const change = async (set: string, args: unknown[], message: string) => {
    const next = await c.env.DB.prepare(`UPDATE bookings SET ${set}, rev = rev + 1 WHERE id = ? AND rev = ? RETURNING *`).bind(...args, b.id, b.rev).first<Booking>();
    if (!next) throw new Fail(409, '資料剛被更新過，請重試');
    await log(c.env, b.id, 'admin', message).run();
    return next;
  };
  const need = (ok: boolean) => { if (!ok) throw new Fail(409, '目前狀態無法進行這個操作，請重新整理'); };
  let next: Booking;
  switch (c.req.param('action')) {
    case 'confirm':
      need(b.status === 'pending' || b.status === 'reported');
      next = await change(`status = 'paid', paid_at = ?`, [now], `確認入帳 ${money(b.amount)}`);
      await sendAll(c.env, notify(c.env, s, 'paid', next));
      break;
    case 'unconfirm':
      need(b.status === 'paid' && b.amount > 0);
      next = await change(`status = ?, paid_at = NULL, due_at = ?`, [b.last5 ? 'reported' : 'pending', dueAt(s, b.start_at)], '撤回入帳確認');
      break;
    case 'cancel':
      need(isLive(b));
      next = await change(`status = 'cancelled', dirty = 1`, [], b.kind === 'block' ? '解除封鎖' : '取消借用');
      if (b.kind === 'booking' && d.notify !== false) await sendAll(c.env, notify(c.env, s, 'cancelled', next));
      break;
    case 'restore': {
      need((b.status === 'cancelled' || b.status === 'expired') && !b.refunded_at);
      const status = b.kind === 'block' ? 'active' : b.paid_at || !b.amount ? 'paid' : b.last5 ? 'reported' : 'pending';
      const r = await c.env.DB.prepare(
        `UPDATE bookings SET status = ?, due_at = ?, dirty = 1, rev = rev + 1 WHERE id = ? AND rev = ? AND NOT ${OVERLAP} RETURNING *`,
      ).bind(status, status === 'pending' ? dueAt(s, b.start_at) : null, b.id, b.rev, b.id, b.end_at, b.start_at).first<Booking>();
      if (!r) throw await conflictFail(c.env, b.id, b.start_at, b.end_at);
      next = r;
      await sendAll(c.env, [log(c.env, b.id, 'admin', '恢復借用'), ...(d.notify !== false ? notify(c.env, s, 'changed', next) : [])]);
      break;
    }
    case 'refunded':
      need(b.status === 'cancelled' && !!b.paid_at && !b.refunded_at);
      next = await change('refunded_at = ?', [now], `已退款 ${money(b.amount)}`);
      break;
    default: throw new Fail(404, '沒有這個操作');
  }
  later(c, b.id);
  return c.json(next);
});
const sendAll = async (env: Env, statements: D1PreparedStatement[]) => { if (statements.length) await env.DB.batch(statements); };

app.get('/admin/settings', async (c) => {
  const [settings, meta, holidays, mails] = await Promise.all([
    getSettings(c.env),
    c.env.DB.prepare(`SELECT key, value FROM settings WHERE key IN ('_last_sync', '_sync_error')`).all<{ key: string; value: string }>(),
    c.env.DB.prepare('SELECT date, name FROM holidays WHERE date >= ? ORDER BY date').bind(`${dateOf(Date.now()).slice(0, 4)}-01-01`).all(),
    c.env.DB.prepare(`SELECT id, recipient, subject, status, error FROM mails WHERE status = 'failed' OR (status = 'queued' AND attempts > 0) ORDER BY id DESC LIMIT 20`).all(),
  ]);
  const m = Object.fromEntries(meta.results.map((r) => [r.key, JSON.parse(r.value)]));
  return c.json({ settings, holidays: holidays.results, mails: mails.results, google: { ready: bridgeReady(c.env), last_sync: m._last_sync ?? null, error: m._sync_error || null } });
});

app.put('/admin/settings', async (c) => {
  const d = await body(c);
  const next = { ...(await getSettings(c.env)) } as Record<string, string | number>;
  for (const [k, def] of Object.entries(DEFAULTS)) {
    if (d[k] === undefined) continue;
    next[k] = typeof def === 'number' ? int(d[k], '數值') : text(d[k], '內容', k === 'rules' ? 2000 : 200);
  }
  const s = next as unknown as Settings;
  const hhmm = /^([01]\d|2[0-3]):(00|30)$|^24:00$/;
  if (!hhmm.test(s.open) || !hhmm.test(s.close) || s.open >= s.close) throw new Fail(400, '開放時間不正確（以 30 分鐘為單位）');
  if (s.min_minutes < 30 || s.min_minutes % 30) throw new Fail(400, '最短借用時間需為 30 分鐘的倍數');
  if (s.max_days < 1 || s.max_days > 365) throw new Fail(400, '可提前登記天數需為 1–365');
  if (!s.venue) throw new Fail(400, '請填寫場地名稱');
  s.admin_email = email(s.admin_email, false);
  s.site_url = s.site_url.replace(/\/+$/, '');
  if (s.site_url && !/^https?:\/\/[^\s/]+$/.test(s.site_url)) throw new Fail(400, '網站網址不正確');
  await c.env.DB.batch(Object.keys(DEFAULTS).map((k) =>
    c.env.DB.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value').bind(k, JSON.stringify(next[k]))));
  return c.json(s);
});

app.post('/admin/holidays', async (c) => {
  const d = await body(c);
  if (!isDate(d.date as string)) throw new Fail(400, '日期不正確');
  await c.env.DB.prepare('INSERT INTO holidays VALUES (?, ?) ON CONFLICT DO UPDATE SET name = excluded.name').bind(d.date, text(d.name, '名稱', 40) || '假日').run();
  return c.json({ ok: true });
});
app.delete('/admin/holidays/:date', async (c) => {
  await c.env.DB.prepare('DELETE FROM holidays WHERE date = ?').bind(c.req.param('date')).run();
  return c.json({ ok: true });
});
app.post('/admin/holidays/import', async (c) => {
  const year = int((await body(c)).year, '年份', 2020, 2100);
  const res = await fetch(`https://cdn.jsdelivr.net/gh/ruyut/TaiwanCalendar/data/${year}.json`);
  if (!res.ok) throw new Fail(502, `${year} 年的國定假日尚未公布，請稍後再試或手動新增`);
  const days = ((await res.json()) as { date: string; isHoliday: boolean; description: string }[])
    .map((x) => ({ ...x, date: x.date.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') }))
    .filter((x) => x.isHoliday && isDate(x.date) && ![0, 6].includes(new Date(x.date).getUTCDay()));
  await c.env.DB.prepare(`INSERT INTO holidays SELECT value->>'date', value->>'description' FROM json_each(?) WHERE true ON CONFLICT DO UPDATE SET name = excluded.name`)
    .bind(JSON.stringify(days)).run();
  return c.json({ count: days.length });
});

app.post('/admin/sync', async (c) => {
  if (!bridgeReady(c.env)) throw new Fail(503, '尚未連接 Google：請依 README 設定 GAS_URL 與 GAS_SECRET');
  const error = await sync(c.env);
  if (error) throw new Fail(502, `同步失敗：${error}`);
  return c.json({ ok: true });
});
app.post('/admin/test-mail', async (c) => {
  if (!bridgeReady(c.env)) throw new Fail(503, '尚未連接 Google：請依 README 設定 GAS_URL 與 GAS_SECRET');
  const s = await settingsWithUrl(c);
  if (!s.admin_email) throw new Fail(400, '請先填寫並儲存管理者 Email');
  try {
    await callGoogle(c.env, 'mail', { to: s.admin_email, subject: `【${s.venue}】測試信`, html: '<p>寄信功能正常。</p>', name: s.venue });
  } catch (e) { throw new Fail(502, `寄信失敗：${(e as Error).message}`); }
  return c.json({ ok: true });
});
app.post('/admin/mails/retry', async (c) => {
  const now = Date.now();
  // 提醒信過了時間就沒有意義，不重寄
  await c.env.DB.prepare(`UPDATE mails SET status = 'queued', attempts = 0, next_at = ?, expires_at = ? WHERE status = 'failed' AND dedupe_key NOT LIKE 'day:%' AND dedupe_key NOT LIKE 'hour:%'`)
    .bind(now, now + 86400_000).run();
  await c.env.DB.prepare(`DELETE FROM mails WHERE status = 'failed'`).run();
  later(c);
  return c.json({ ok: true });
});

// ---------- 排程 ----------
async function expireUnpaid(env: Env, s: Settings) {
  // 已開始的不自動取消，留在「未付款」由管理者處理
  const now = Date.now();
  const { results } = await env.DB.prepare(`SELECT * FROM bookings WHERE status = 'pending' AND due_at < ?1 AND start_at > ?1 LIMIT 20`).bind(now).all<Booking>();
  for (const b of results) {
    const next = await env.DB.prepare(`UPDATE bookings SET status = 'expired', dirty = 1, rev = rev + 1 WHERE id = ? AND rev = ? AND status = 'pending' RETURNING *`).bind(b.id, b.rev).first<Booking>();
    if (next) await env.DB.batch([log(env, b.id, 'system', '逾期未付款，釋出時段'), ...notify(env, s, 'expired', next)]);
  }
}

async function queueReminders(env: Env, s: Settings) {
  const now = Date.now(), H = 3600_000;
  for (const [kind, lead, until] of [['day', 24 * H, H], ['hour', H, 0]] as const) {
    // time_set_at 晚於提醒時間點＝臨時登記或改期，剛寄出的信已含同樣資訊，不重複提醒
    const { results } = await env.DB.prepare(
      `SELECT * FROM bookings b WHERE kind = 'booking' AND ${LIVE} AND email != '' AND start_at <= ? AND start_at > ? AND time_set_at <= start_at - ?
       AND NOT EXISTS (SELECT 1 FROM mails WHERE dedupe_key = ? || b.id || ':' || b.start_at) LIMIT 30`,
    ).bind(now + lead, now + until, lead, `${kind}:`).all<Booking>();
    if (results.length) await env.DB.batch(results.map((b) => queue(env, `${kind}:${b.id}:${b.start_at}`, b.email, render(kind, s, b), b.start_at)));
  }
}

export default {
  fetch: app.fetch,
  async scheduled(_event, env) {
    // 先同步，才不會對剛在 Google 改期或刪除的借用寄出過時的提醒
    if (bridgeReady(env)) await sync(env);
    const s = await getSettings(env);
    await expireUnpaid(env, s);
    await queueReminders(env, s);
    await flushMails(env, 20);
    await push(env).catch((e) => console.error('push', e));
    await env.DB.prepare(`DELETE FROM mails WHERE status IN ('sent','failed') AND created_at < ?`).bind(Date.now() - 60 * 86400_000).run();
  },
} satisfies ExportedHandler<Env>;
