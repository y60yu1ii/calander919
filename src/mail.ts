import { dateOf, timeOf, formatRange, money } from '../public/shared.js';
import { bridgeReady, callGoogle } from './bridge';
import { telegramNotice } from './telegram';
import { type Booking, type Env, getSettings, type Settings } from './core';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);

export const trackUrl = (s: Settings, ...tokens: string[]) => `${s.site_url}/my#${tokens.join(',')}`;
const stamp = (ms: number) => `${dateOf(ms).replaceAll('-', '/')} ${timeOf(ms)}`;

const LINE = 'padding:8px 0;border-bottom:1px solid #d3d8dd';
const table = (rows: [string, string][]) =>
  `<table style="width:100%;border-collapse:collapse;margin:0 0 16px">${rows.map(([k, v]) =>
    `<tr><td style="${LINE};color:#545353;width:92px;vertical-align:top">${esc(k)}</td><td style="${LINE}">${esc(v)}</td></tr>`).join('')}</table>`;
const paragraph = (s: string) => `<p style="margin:0 0 16px">${esc(s).replaceAll('\n', '<br>')}</p>`;

export type MailKind = 'created' | 'reported' | 'paid' | 'changed' | 'cancelled' | 'expired' | 'day' | 'hour' | 'message';
interface Extra { message?: string; list?: Booking[] }

/** 套用範本。範本文字與借用者填的內容都會跳脫，不會變成 HTML。 */
export function render(kind: string, s: Settings, b: Booking, extra: Extra = {}): { subject: string; html: string } {
  const t = s.templates[kind];
  const inline: Record<string, string> = {
    姓名: b.name || '借用人', 活動: b.title, 時段: formatRange(b.start_at, b.end_at), 開始時間: timeOf(b.start_at), 金額: money(b.amount), 編號: b.code,
    場地: s.venue, 地點: s.address, 付款期限: b.due_at ? stamp(b.due_at) : '使用前', 聯絡方式: s.contact, 銀行: s.bank_name, 帳號: s.bank_account, 戶名: s.bank_holder,
  };
  const fill = (x: string) => x.replace(/\{([^{}\n]*)\}/g, (m, k) => inline[k] ?? m);
  const unpaid = b.status === 'pending' && b.amount > 0;
  const block: Record<string, () => string> = {
    借用明細: () => table([['編號', b.code], ['活動', b.title], ['時段', inline.時段], ['地點', `${s.venue}（${s.address}）`], ['金額', inline.金額]]),
    付款資訊: () => !unpaid ? '' : !s.bank_account ? paragraph(`應付 ${inline.金額}，匯款帳號將由管理者另行通知。`)
      : `<div style="background:#ffeadb;border-radius:12px;padding:16px 16px 1px;margin:0 0 16px">${s.templates.payment.body.trim().split(/\n{2,}/).map((x) => paragraph(fill(x))).join('')}</div>`,
    鑰匙須知: () => `<h2 style="font-size:16px;margin:16px 0 4px">鑰匙與進出須知</h2><ol style="margin:0 0 16px;padding-left:22px">${lines(s.rules).map((x) => `<li>${esc(x)}</li>`).join('')}</ol>`,
    訊息內容: () => `<div style="border-left:4px solid #ffc396;padding-left:14px">${paragraph(extra.message ?? '')}</div>`,
    借用清單: () => table((extra.list ?? []).map((x) => [x.code, `${formatRange(x.start_at, x.end_at)}　${x.title}`])),
  };
  const out: string[] = [];
  let text: string[] = [];
  const flush = () => { const x = text.join('\n').trim(); if (x) out.push(...x.split(/\n{2,}/).map((y) => paragraph(fill(y)))); text = []; };
  for (const line of t.body.split('\n')) {
    const key = line.trim().match(/^\{(.+)\}$/)?.[1];
    if (key && block[key]) { flush(); out.push(block[key]()); }
    else if (line.startsWith('# ')) { flush(); out.push(`<h1 style="font-size:24px;font-weight:500;margin:4px 0 12px">${esc(fill(line.slice(2)))}</h1>`); }
    else text.push(line);
  }
  flush();
  const [label, url] = kind === 'expired' ? ['重新登記', s.site_url] : kind === 'lookup' ? ['查看我的借用', trackUrl(s, ...(extra.list ?? []).map((x) => x.token))]
    : [unpaid && kind !== 'message' ? '回報付款' : kind === 'message' ? '在網頁上回覆' : '查看借用狀態', trackUrl(s, b.token)];
  // 主旨帶編號，對方回信時才能對應到是哪一筆
  const tag = kind === 'lookup' ? '' : `（編號 ${b.code}）`;
  return {
    subject: `【${s.venue}】${fill(t.subject)}${tag}`.replace(/[\r\n]+/g, ' '),
    html: `<div style="font-family:system-ui,'Noto Sans TC','Microsoft JhengHei',sans-serif;max-width:560px;margin:0 auto;padding:28px;background:#f2f7fc;border-radius:16px;color:#000;line-height:1.7">
<p style="margin:0 0 4px;color:#545353;font-size:14px">${esc(s.venue)}</p>${out.join('')}
<p style="margin:24px 0"><a href="${esc(url)}" style="background:#ffc396;color:#040404;text-decoration:none;padding:12px 24px;border-radius:999px;font-weight:700">${label}</a></p>
${s.contact ? `<p style="color:#545353;font-size:14px">聯絡我們：${esc(s.contact)}</p>` : ''}</div>`,
  };
}

const renderAdmin = (s: Settings, b: Booking, heading: string) => ({
  subject: `【後台】${heading}：${b.title} ${formatRange(b.start_at, b.end_at)}`,
  html: `<div style="font-family:system-ui,sans-serif;line-height:1.7">${table([['事項', heading], ['借用人', `${b.name}　${b.phone}　${b.email}`], ['活動', b.title], ['時段', formatRange(b.start_at, b.end_at)],
    ['金額', money(b.amount)], ...(b.last5 ? [['末五碼', b.last5] as [string, string]] : [])])}<p><a href="${esc(s.site_url)}/admin">開啟後台</a></p></div>`,
});

export function queue(env: Env, key: string, to: string, mail: { subject: string; html: string }, expires = Date.now() + 3 * 86400_000) {
  return env.DB.prepare(
    `INSERT INTO mails (dedupe_key, recipient, subject, html, created_at, next_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).bind(key, to, mail.subject, mail.html, Date.now(), Date.now(), expires);
}

/** 給借用者的信；沒留 Email（例如管理者代登記）就不寄 */
export const notify = (env: Env, s: Settings, kind: MailKind, b: Booking) =>
  b.email ? [queue(env, `${kind}:${b.id}:${b.rev}`, b.email, render(kind, s, b))] : [];
export const notifyAdmin = (env: Env, s: Settings, b: Booking, heading: string) => [
  ...(s.admin_email ? [queue(env, `admin:${heading}:${b.id}:${b.rev}`, s.admin_email, renderAdmin(s, b, heading))] : []),
  telegramNotice(env, b, heading),
];

/** 寄出寄件匣裡到期的信。先標記 sending 再寄，避免多個執行同時寄同一封。 */
export async function flushMails(env: Env, limit = 10) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE mails SET status = 'failed', error = CASE error WHEN '' THEN '逾時未寄出' ELSE error END WHERE status = 'queued' AND expires_at < ?`).bind(now),
    // 執行中斷而卡住的信：無法確定是否已寄出，10 分鐘後重試
    env.DB.prepare(`UPDATE mails SET status = 'queued' WHERE status = 'sending' AND next_at < ?`).bind(now - 600_000),
  ]);
  if (!bridgeReady(env)) return;
  const s = await getSettings(env);
  const { results } = await env.DB.prepare(
    `UPDATE mails SET status = 'sending', attempts = attempts + 1, next_at = ?1
     WHERE id IN (SELECT id FROM mails WHERE status = 'queued' AND next_at <= ?1 ORDER BY expires_at, id LIMIT ?2)
     RETURNING id, recipient, subject, html, attempts`,
  ).bind(now, limit).all<{ id: number; recipient: string; subject: string; html: string; attempts: number }>();
  await Promise.all(results.map(async (m) => {
    try {
      await callGoogle(env, 'mail', { to: m.recipient, subject: m.subject, html: m.html, name: s.venue, replyTo: s.reply_to || undefined });
      await env.DB.prepare(`UPDATE mails SET status = 'sent', error = '' WHERE id = ?`).bind(m.id).run();
    } catch (e) {
      await env.DB.prepare(`UPDATE mails SET status = ?, error = ?, next_at = ? WHERE id = ?`)
        .bind(m.attempts >= 6 ? 'failed' : 'queued', String((e as Error).message).slice(0, 300), Date.now() + 2 ** m.attempts * 60_000, m.id).run();
    }
  }));
}
