import { formatRange } from '../public/shared.js';
import { bridgeReady, callGoogle, type GEvent } from './bridge';
import { type Booking, dueAt, type Env, getSettings, isLive, LIVE, log, newCode, quoteFor, randomHex } from './core';
import { notify, notifyAdmin } from './mail';

const DAY = 86400_000;
export const calendarIds = (x: string) => x.split(/[\s,]+/).filter(Boolean);

/** 把尚未寫出的變更推到 Google。事件 id 由我們產生，重試不會產生重複事件。 */
export async function push(env: Env, onlyId?: string) {
  if (!bridgeReady(env)) return;
  const { results } = await env.DB.prepare(`SELECT * FROM bookings WHERE dirty = 1 ${onlyId ? 'AND id = ?' : ''} ORDER BY start_at DESC LIMIT 10`)
    .bind(...(onlyId ? [onlyId] : [])).all<Booking>();
  await Promise.all(results.map(async (b) => {
    const out = isLive(b)
      ? await callGoogle<{ updated: string }>(env, 'upsert', { id: b.gcal_id, title: b.title, start: b.start_at, end: b.end_at })
      : await callGoogle<{ updated: string }>(env, 'remove', { id: b.gcal_id });
    // 推送期間若又被修改（rev 變了），保留 dirty 讓下一輪再推
    await env.DB.prepare('UPDATE bookings SET dirty = CASE rev WHEN ?1 THEN 0 ELSE 1 END, gcal_updated = MAX(gcal_updated, ?2) WHERE id = ?3')
      .bind(b.rev, out.updated, b.id).run();
  }));
}

/**
 * 從 Google 讀回變更。
 * - 我們建立的借用：在 Google 改時間／標題／刪除，會套用回來並通知借用者
 * - 其他行程：以 block 形式佔用時段，內容完全跟隨 Google
 */
export async function pull(env: Env, timeout?: number) {
  if (!bridgeReady(env)) return;
  const s = await getSettings(env);
  const now = Date.now();
  const from = now - DAY, to = now + (s.max_days + 60) * DAY;
  const events = await callGoogle<GEvent[]>(env, 'list', { from, to, calendars: calendarIds(s.extra_calendars) }, timeout);
  const byId = new Map(events.map((e) => [e.id, e]));

  const { results: mine } = await env.DB.prepare(
    `SELECT * FROM bookings WHERE source != 'google' AND dirty = 0 AND ${LIVE} AND end_at > ? AND start_at < ?`,
  ).bind(from, to).all<Booking>();
  for (const b of mine) {
    const e = byId.get(b.gcal_id);
    if (!e || e.updated <= b.gcal_updated) continue;
    const guard = 'WHERE id = ? AND rev = ? AND dirty = 0';
    if (e.status === 'cancelled') {
      const r = await env.DB.prepare(`UPDATE bookings SET status = 'cancelled', gcal_updated = ?, rev = rev + 1 ${guard}`).bind(e.updated, b.id, b.rev).run();
      if (!r.meta.changes) continue;
      const next: Booking = { ...b, status: 'cancelled', rev: b.rev + 1 };
      await env.DB.batch([log(env, b.id, 'google', '在 Google 日曆刪除，借用取消'),
        ...(b.kind === 'booking' ? [...notify(env, s, 'cancelled', next), ...notifyAdmin(env, s, next, '借用已從 Google 日曆取消')] : [])]);
      continue;
    }
    const moved = e.start !== b.start_at || e.end !== b.end_at;
    const title = e.title || b.title;
    if (!moved && title === b.title) {
      await env.DB.prepare(`UPDATE bookings SET gcal_updated = ? ${guard}`).bind(e.updated, b.id, b.rev).run();
      continue;
    }
    // 未付款且沒有手動改過價的，跟著新時段重新計價
    let { amount, due_at } = b;
    if (moved && b.status === 'pending') {
      if (amount === (await quoteFor(env, s, b.start_at, b.end_at)).amount) amount = (await quoteFor(env, s, e.start, e.end)).amount;
      due_at = dueAt(s, e.start);
    }
    const r = await env.DB.prepare(
      `UPDATE bookings SET title = ?, start_at = ?, end_at = ?, amount = ?, due_at = ?, time_set_at = ?, gcal_updated = ?, rev = rev + 1 ${guard}`,
    ).bind(title, e.start, e.end, amount, due_at, moved ? now : b.time_set_at, e.updated, b.id, b.rev).run();
    if (!r.meta.changes) continue;
    const next: Booking = { ...b, title, start_at: e.start, end_at: e.end, amount, due_at, rev: b.rev + 1 };
    await env.DB.batch([
      log(env, b.id, 'google', moved ? `在 Google 日曆改期：${formatRange(b.start_at, b.end_at)} → ${formatRange(e.start, e.end)}` : `在 Google 日曆改名為「${title}」`),
      ...(moved && b.kind === 'booking' ? notify(env, s, 'changed', next) : []),
    ]);
  }

  // 其餘行程整批寫入，一條 SQL 完成，避免大量查詢
  const blocks = events.filter((e) => e.status !== 'cancelled' && !e.free && e.end > e.start)
    .map((e) => ({ ...e, title: e.title || '（未命名行程）', rid: randomHex(16), code: newCode(), token: randomHex(16) }));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO bookings (id, code, token, kind, source, status, title, start_at, end_at, time_set_at, gcal_id, gcal_updated, created_at)
       SELECT value->>'rid', value->>'code', value->>'token', 'block', 'google', 'active', value->>'title', value->>'start', value->>'end', ?2, value->>'id', value->>'updated', ?2
       FROM json_each(?1) WHERE true
       ON CONFLICT (gcal_id) DO UPDATE SET title = excluded.title, start_at = excluded.start_at, end_at = excluded.end_at,
         gcal_updated = excluded.gcal_updated, status = 'active', rev = rev + 1
       WHERE bookings.source = 'google' AND bookings.dirty = 0 AND excluded.gcal_updated > bookings.gcal_updated`,
    ).bind(JSON.stringify(blocks), now),
    env.DB.prepare(
      `DELETE FROM bookings WHERE source = 'google' AND dirty = 0 AND end_at > ? AND start_at < ? AND gcal_updated < ?
       AND gcal_id NOT IN (SELECT value FROM json_each(?))`,
    ).bind(from, to, new Date(now).toISOString(), JSON.stringify(blocks.map((b) => b.id))),
    env.DB.prepare(`INSERT INTO settings VALUES ('_last_sync', ?) ON CONFLICT DO UPDATE SET value = excluded.value`).bind(String(now)),
  ]);
}

/** 完整同步一次，並記錄結果供後台顯示 */
export async function sync(env: Env): Promise<string | null> {
  let error: string | null = null;
  try { await push(env); await pull(env); } catch (e) { error = (e as Error).message; console.error('sync', error); }
  await env.DB.prepare(`INSERT INTO settings VALUES ('_sync_error', ?) ON CONFLICT DO UPDATE SET value = excluded.value`).bind(JSON.stringify(error ?? '')).run();
  return error;
}

/** 登記前先抓最新日曆，縮小「剛在 Google 新增行程」的撞期空窗；失敗時仍以現有資料判斷 */
export async function pullIfStale(env: Env) {
  if (!bridgeReady(env)) return;
  const last = await env.DB.prepare(`SELECT value FROM settings WHERE key = '_last_sync'`).first<{ value: string }>();
  if (last && Date.now() - Number(last.value) < 20_000) return;
  try { await pull(env, 8000); } catch (e) { console.error('pull before booking', (e as Error).message); }
}
