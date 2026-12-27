import { dateOf, timeOf, formatRange, money } from '../public/shared.js';
import { bridgeReady, callGoogle } from './bridge';
import type { Booking, Env, Settings } from './core';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

export const trackUrl = (s: Settings, ...tokens: string[]) => `${s.site_url}/my#${tokens.join(',')}`;
const stamp = (ms: number) => `${dateOf(ms).replaceAll('-', '/')} ${timeOf(ms)}`;

function page(s: Settings, heading: string, intro: string, blocks: string[], button?: [string, string]) {
  return `<div style="font-family:system-ui,'Noto Sans TC','Microsoft JhengHei',sans-serif;max-width:560px;margin:0 auto;padding:28px;background:#f2f7fc;border-radius:16px;color:#000;line-height:1.7">
<p style="margin:0;color:#545353;font-size:14px">${esc(s.venue)}</p>
<h1 style="font-size:24px;font-weight:500;margin:4px 0 12px">${esc(heading)}</h1>
<p style="margin:0 0 16px">${esc(intro)}</p>${blocks.join('')}
${button ? `<p style="margin:24px 0"><a href="${esc(button[1])}" style="background:#ffc396;color:#040404;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:700">${esc(button[0])}</a></p>` : ''}
${s.contact ? `<p style="color:#545353;font-size:14px">聯絡我們：${esc(s.contact)}</p>` : ''}</div>`;
}

const table = (rows: [string, string][]) =>
  `<table style="width:100%;border-collapse:collapse;margin:0 0 16px">${rows.map(([k, v]) =>
    `<tr><td style="padding:8px 0;border-bottom:1px solid #d3d8dd;color:#545353;width:92px;vertical-align:top">${esc(k)}</td><td style="padding:8px 0;border-bottom:1px solid #d3d8dd">${esc(v)}</td></tr>`).join('')}</table>`;

const details = (s: Settings, b: Booking) => table([
  ['編號', b.code], ['活動', b.title], ['時段', formatRange(b.start_at, b.end_at)], ['地點', `${s.venue}（${s.address}）`], ['金額', money(b.amount)],
]);

const rules = (s: Settings) =>
  `<h2 style="font-size:16px;margin:16px 0 4px">鑰匙與進出須知</h2><ol style="margin:0 0 16px;padding-left:22px">${lines(s.rules).map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`;

const payment = (s: Settings, b: Booking) =>
  `<h2 style="font-size:16px;margin:16px 0 4px">付款資訊</h2>` + (s.bank_account
    ? table([['銀行', s.bank_name], ['帳號', s.bank_account], ['戶名', s.bank_holder], ['應付', money(b.amount)], ...(b.due_at ? [['期限', stamp(b.due_at)] as [string, string]] : [])])
      + '<p>轉帳後，請點下方按鈕填寫轉出帳號末五碼。</p>'
    : '<p>匯款帳號將由管理者另行通知。</p>');

export type MailKind = 'created' | 'reported' | 'paid' | 'changed' | 'cancelled' | 'expired' | 'day' | 'hour';

export function render(kind: MailKind, s: Settings, b: Booking): { subject: string; html: string } {
  const when = formatRange(b.start_at, b.end_at);
  const link: [string, string] = ['查看借用狀態', trackUrl(s, b.token)];
  const unpaid = b.status === 'pending' && b.amount > 0;
  const base = [details(s, b)];
  const m = (subject: string, heading: string, intro: string, blocks: string[], button = link) =>
    ({ subject: `【${s.venue}】${subject}`, html: page(s, heading, intro, blocks, button) });
  switch (kind) {
    case 'created':
      return m(`登記成功：${when}`, '登記成功', `${b.name} 您好，已為您保留以下時段。`,
        [...base, ...(unpaid ? [payment(s, b)] : []), rules(s)], unpaid ? ['回報付款', link[1]] : link);
    case 'reported':
      return m(`已收到付款回報：${when}`, '已收到付款回報', '核對入帳後會再寄信通知您。', base);
    case 'paid':
      return m(`付款已確認：${when}`, '付款已確認', '款項已入帳，期待您的到來。', [...base, rules(s)]);
    case 'changed':
      return m(`時段異動：${when}`, '借用內容已更新', '您的借用內容有異動，請以下列資訊為準。',
        [...base, ...(unpaid ? [payment(s, b)] : []), rules(s)]);
    case 'cancelled':
      return m(`借用已取消：${when}`, '借用已取消', b.paid_at ? '這筆借用已取消。您先前的付款，管理者會與您聯繫退款事宜。' : '這筆借用已取消，時段已釋出。', base);
    case 'expired':
      return m(`逾期未付款，時段已釋出：${when}`, '時段已釋出', '付款期限已過，保留的時段已釋出。如仍需借用，歡迎重新登記；若您已經轉帳，請與我們聯繫。', base, ['重新登記', s.site_url]);
    case 'day':
      return m(`借用提醒：${when}`, '您的借用時段快到了', `提醒您，借用時段為 ${when}。`, [...base, rules(s), ...(unpaid ? [payment(s, b)] : [])]);
    case 'hour':
      return m(`即將開始：${timeOf(b.start_at)} 借用`, '借用即將在一小時內開始', `您的借用時段為 ${when}。`, [rules(s), ...base, ...(unpaid ? [payment(s, b)] : [])]);
  }
}

export function renderLookup(s: Settings, items: Booking[]) {
  return {
    subject: `【${s.venue}】您的借用紀錄`,
    html: page(s, '您的借用紀錄', '點下方按鈕即可一次查看所有借用與付款狀態。',
      [table(items.map((b) => [b.code, `${formatRange(b.start_at, b.end_at)}　${b.title}`]))], ['查看我的借用', trackUrl(s, ...items.map((b) => b.token))]),
  };
}

export const renderAdmin = (s: Settings, b: Booking, heading: string) => ({
  subject: `【後台】${heading}：${b.title} ${formatRange(b.start_at, b.end_at)}`,
  html: page(s, heading, `${b.name}　${b.email}　${b.phone}`, [details(s, b), ...(b.last5 ? [table([['末五碼', b.last5]])] : [])], ['開啟後台', `${s.site_url}/admin`]),
});

export function queue(env: Env, key: string, to: string, mail: { subject: string; html: string }, expires = Date.now() + 3 * 86400_000) {
  return env.DB.prepare(
    `INSERT INTO mails (dedupe_key, recipient, subject, html, created_at, next_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).bind(key, to, mail.subject, mail.html, Date.now(), Date.now(), expires);
}

/** 給借用者的信；沒留 Email（例如管理者代登記）就不寄 */
export const notify = (env: Env, s: Settings, kind: MailKind, b: Booking) =>
  b.email ? [queue(env, `${kind}:${b.id}:${b.rev}`, b.email, render(kind, s, b))] : [];
export const notifyAdmin = (env: Env, s: Settings, b: Booking, heading: string) =>
  s.admin_email ? [queue(env, `admin:${heading}:${b.id}:${b.rev}`, s.admin_email, renderAdmin(s, b, heading))] : [];

/** 寄出寄件匣裡到期的信。先標記 sending 再寄，避免多個執行同時寄同一封。 */
export async function flushMails(env: Env, limit = 10) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE mails SET status = 'failed', error = CASE error WHEN '' THEN '逾時未寄出' ELSE error END WHERE status = 'queued' AND expires_at < ?`).bind(now),
    // 執行中斷而卡住的信：無法確定是否已寄出，10 分鐘後重試
    env.DB.prepare(`UPDATE mails SET status = 'queued' WHERE status = 'sending' AND next_at < ?`).bind(now - 600_000),
  ]);
  if (!bridgeReady(env)) return;
  const s = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'venue'`).first<{ value: string }>();
  const { results } = await env.DB.prepare(
    `UPDATE mails SET status = 'sending', attempts = attempts + 1, next_at = ?1
     WHERE id IN (SELECT id FROM mails WHERE status = 'queued' AND next_at <= ?1 ORDER BY expires_at, id LIMIT ?2)
     RETURNING id, recipient, subject, html, attempts`,
  ).bind(now, limit).all<{ id: number; recipient: string; subject: string; html: string; attempts: number }>();
  await Promise.all(results.map(async (m) => {
    try {
      await callGoogle(env, 'mail', { to: m.recipient, subject: m.subject, html: m.html, name: s ? JSON.parse(s.value) : undefined });
      await env.DB.prepare(`UPDATE mails SET status = 'sent', error = '' WHERE id = ?`).bind(m.id).run();
    } catch (e) {
      await env.DB.prepare(`UPDATE mails SET status = ?, error = ?, next_at = ? WHERE id = ?`)
        .bind(m.attempts >= 6 ? 'failed' : 'queued', String((e as Error).message).slice(0, 300), Date.now() + 2 ** m.attempts * 60_000, m.id).run();
    }
  }));
}
