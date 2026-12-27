import { formatRange, money } from '../public/shared.js';
import { type Booking, type Env, Fail } from './core';

export interface TgConfig { token: string; bot: string; secret: string; code: string; chat?: number; chat_name?: string }
const STATUS: Record<string, string> = { pending: '待付款', reported: '待確認入帳', paid: '已確認', cancelled: '已取消', expired: '逾期釋出', active: '不開放' };
const CONNECTED = `EXISTS (SELECT 1 FROM settings WHERE key = '_telegram' AND value->>'chat' IS NOT NULL)`;

export async function getTelegram(env: Env): Promise<TgConfig | null> {
  const r = await env.DB.prepare(`SELECT value FROM settings WHERE key = '_telegram'`).first<{ value: string }>();
  return r ? JSON.parse(r.value) : null;
}
export const saveTelegram = (env: Env, t: TgConfig) =>
  env.DB.prepare(`INSERT INTO settings VALUES ('_telegram', ?) ON CONFLICT DO UPDATE SET value = excluded.value`).bind(JSON.stringify(t)).run();

export async function tg<T = unknown>(env: Env, token: string, method: string, body: object | FormData): Promise<T> {
  let out: { ok: boolean; result: T; description?: string };
  try {
    const res = await fetch(`${env.TELEGRAM_API ?? 'https://api.telegram.org'}/bot${token}/${method}`, {
      method: 'POST', signal: AbortSignal.timeout(15_000),
      ...(body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    out = await res.json();
  } catch { throw new Error('無法連線到 Telegram'); } // 不帶原始錯誤，避免網址裡的 token 進到紀錄
  if (!out.ok) throw new Error(`Telegram：${out.description ?? '未知錯誤'}`);
  return out.result;
}

const summary = (b: Booking) => `${b.name || '（未填姓名）'}｜${b.title}\n${formatRange(b.start_at, b.end_at)}\n${STATUS[b.status]}｜${money(b.amount)}｜編號 ${b.code}`;

/** 沒連接 Telegram 時不會寫入任何東西 */
export const queueTelegram = (env: Env, key: string, bookingId: string | null, text: string, o: { file?: string; confirmRev?: number } = {}) =>
  env.DB.prepare(`INSERT INTO telegram (dedupe_key, booking_id, text, file_id, confirm_rev, next_at, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${CONNECTED} ON CONFLICT DO NOTHING`)
    .bind(key, bookingId, text.slice(0, 3900), o.file ?? null, o.confirmRev ?? null, Date.now(), Date.now());

export const telegramNotice = (env: Env, b: Booking, heading: string) =>
  queueTelegram(env, `notice:${heading}:${b.id}:${b.rev}`, b.id, `🔔 ${heading}\n${summary(b)}`);

/** 付款回報：附核對重點與「確認入帳」按鈕 */
export const telegramPayment = (env: Env, b: Booking, note: string, hasFile: boolean) =>
  queueTelegram(env, `pay:${b.id}:${b.rev}`, b.id,
    `💰 付款待確認\n${summary(b)}\n\n末五碼：${b.last5 || '未提供'}${hasFile ? '\n水單：見下一則' : ''}${note ? `\n\n${note}` : ''}\n\n請打開銀行明細，核對有一筆 ${money(b.amount)}${b.last5 ? `、末五碼 ${b.last5}` : ''} 的入帳，再按確認。`,
    { confirmRev: b.rev });

export const telegramMessage = (env: Env, id: string, b: Booking | null, icon: string, sender: string, body: string) =>
  queueTelegram(env, `msg:${id}`, b?.id ?? null, b
    ? `${icon}\n${summary(b)}\n\n${body}\n\n↩️ 直接「回覆」這則訊息，就會寄信給對方`
    : `${icon}（對應不到借用紀錄）\n${sender}\n\n${body}`);

export async function flushTelegram(env: Env, limit = 10) {
  const t = await getTelegram(env);
  if (!t?.chat) return;
  const now = Date.now();
  await env.DB.prepare(`UPDATE telegram SET status = 'queued' WHERE status = 'sending' AND next_at < ?`).bind(now - 600_000).run();
  const { results } = await env.DB.prepare(
    `UPDATE telegram SET status = 'sending', attempts = attempts + 1, next_at = ?1
     WHERE id IN (SELECT id FROM telegram WHERE status = 'queued' AND next_at <= ?1 ORDER BY id LIMIT ?2) RETURNING *`,
  ).bind(now, limit).all<{ id: number; booking_id: string | null; text: string; file_id: string | null; confirm_rev: number | null; attempts: number }>();
  // 依序送出，照片才會接在說明後面
  for (const m of results.sort((a, b) => a.id - b.id)) {
    try {
      let sent: { message_id: number };
      const file = m.file_id && await env.DB.prepare('SELECT name, type, data FROM files WHERE id = ?').bind(m.file_id).first<{ name: string; type: string; data: ArrayBuffer }>();
      if (file) {
        const form = new FormData(), photo = /^image\/(jpeg|png|webp)$/.test(file.type);
        form.set('chat_id', String(t.chat)); form.set('caption', m.text.slice(0, 1000));
        form.set(photo ? 'photo' : 'document', new File([new Uint8Array(file.data)], file.name, { type: file.type }));
        sent = await tg(env, t.token, photo ? 'sendPhoto' : 'sendDocument', form);
      } else {
        sent = await tg(env, t.token, 'sendMessage', {
          chat_id: t.chat, text: m.text, link_preview_options: { is_disabled: true },
          ...(m.confirm_rev !== null ? { reply_markup: { inline_keyboard: [[{ text: '✅ 確認入帳', callback_data: `ok:${m.booking_id}:${m.confirm_rev}` }]] } } : {}),
        });
      }
      await env.DB.prepare(`UPDATE telegram SET status = 'sent', message_id = ?, error = '' WHERE id = ?`).bind(sent.message_id, m.id).run();
    } catch (e) {
      await env.DB.prepare('UPDATE telegram SET status = ?, error = ?, next_at = ? WHERE id = ?')
        .bind(m.attempts >= 6 ? 'failed' : 'queued', (e as Error).message.slice(0, 200), Date.now() + 2 ** m.attempts * 30_000, m.id).run();
    }
  }
}

/** 連接機器人：驗證 token、設定 webhook，並產生綁定連結 */
export async function connectTelegram(env: Env, token: string, origin: string, code: string, secret: string) {
  if (!/^\d+:[\w-]{30,}$/.test(token)) throw new Fail(400, 'Token 格式不正確，請從 BotFather 完整複製');
  const url = `${origin}/api/telegram`;
  try {
    const me = await tg<{ username: string }>(env, token, 'getMe', {});
    const hook = await tg<{ url: string }>(env, token, 'getWebhookInfo', {});
    if (hook.url && hook.url !== url) throw new Fail(409, '這個機器人已經連到其他服務，請向 BotFather 另外建立一個，以免影響原本的功能');
    await tg(env, token, 'setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'callback_query'] });
    await saveTelegram(env, { token, bot: me.username, secret, code });
  } catch (e) { throw e instanceof Fail ? e : new Fail(502, (e as Error).message); }
}
