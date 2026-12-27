import PostalMime from 'postal-mime';
import { type Actor, type Booking, type Env, Fail, getSettings, log, randomHex, type Settings } from './core';
import { flushMails, notify, queue, render } from './mail';
import { flushTelegram, getTelegram, queueTelegram, telegramMessage, telegramPayment, tg } from './telegram';

export interface Upload { name: string; type: string; data: ArrayBuffer }
const MAX_FILE = 1_800_000; // D1 單列上限 2 MB
export const deliver = async (env: Env, limit?: number) => {
  await Promise.all([flushMails(env, limit).catch((e) => console.error('mail', e)), flushTelegram(env, limit).catch((e) => console.error('telegram', e.message))]);
};

/** 依檔頭判斷真正的類型，不相信對方宣稱的 */
export function sniff(data: ArrayBuffer): string | null {
  const b = new Uint8Array(data.slice(0, 12)), s = String.fromCharCode(...b);
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (s.startsWith('\x89PNG')) return 'image/png';
  if (s.startsWith('RIFF') && s.slice(8) === 'WEBP') return 'image/webp';
  if (s.startsWith('%PDF')) return 'application/pdf';
  if (/^....ftyp(heic|heix|mif1)/s.test(s)) return 'image/heic';
  return null;
}

/** 收錄借用者的訊息；若是付款回報，同時把狀態改為待確認 */
export async function receive(env: Env, s: Settings, b: Booking | null, m: { channel: 'web' | 'email'; sender: string; body: string; ext?: string; files: Upload[]; last5?: string; report: boolean }) {
  if (m.ext && await env.DB.prepare('SELECT 1 FROM messages WHERE ext_id = ?').bind(m.ext).first()) return b;
  const id = randomHex(16), now = Date.now();
  let paid: Booking | null = null;
  if (b && m.report) {
    paid = await env.DB.prepare(
      `UPDATE bookings SET status = 'reported', last5 = CASE ?1 WHEN '' THEN last5 ELSE ?1 END, reported_at = ?2, rev = rev + 1 WHERE id = ?3 AND status IN ('pending','reported') RETURNING *`,
    ).bind(m.last5 ?? '', now, b.id).first<Booking>();
  }
  const files = m.files.map((f) => ({ ...f, id: randomHex(16) }));
  const icon = m.channel === 'web' ? '💬 網頁留言' : '✉️ 對方回信';
  const text = m.body || (files.length ? '（只有附件）' : '（沒有文字內容）');
  await env.DB.batch([
    env.DB.prepare('INSERT INTO messages (id, booking_id, direction, channel, sender, body, ext_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, b?.id ?? null, 'in', m.channel, m.sender, text, m.ext ?? null, now),
    ...files.map((f) => env.DB.prepare('INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?)').bind(f.id, b?.id ?? null, id, f.name, f.type, f.data, now)),
    paid ? telegramPayment(env, paid, m.body, files.length > 0) : telegramMessage(env, id, b, icon, m.sender, text),
    ...files.map((f) => queueTelegram(env, `file:${f.id}`, b?.id ?? null, b ? `📎 ${b.name}｜編號 ${b.code}` : `📎 ${m.sender}`, { file: f.id })),
    ...(paid ? [log(env, paid.id, 'user', `${m.channel === 'email' ? '回信' : '網頁'}回報付款${m.last5 ? `，末五碼 ${m.last5}` : ''}${files.length ? '，附水單' : ''}`), ...notify(env, s, 'reported', paid)] : []),
  ]);
  return paid ?? b;
}

/** 管理者回覆借用者：網頁上看得到，並寄一封信 */
export async function reply(env: Env, s: Settings, b: Booking, body: string, channel: 'admin' | 'telegram', ext?: string) {
  const id = randomHex(16);
  const r = await env.DB.prepare(`INSERT INTO messages (id, booking_id, direction, channel, body, ext_id, created_at, read_at) VALUES (?, ?, 'out', ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    .bind(id, b.id, channel, body, ext ?? null, Date.now(), Date.now()).run();
  if (r.meta.changes && b.email) await queue(env, `message:${id}`, b.email, render('message', s, b, { message: body })).run();
}

/** 確認入帳；後台與 Telegram 共用。rev 不符代表資料在這之後變過，不執行。 */
export async function confirmPaid(env: Env, s: Settings, id: string, rev: number, actor: Actor, via = ''): Promise<Booking> {
  const b = await env.DB.prepare(`UPDATE bookings SET status = 'paid', paid_at = ?, rev = rev + 1 WHERE id = ? AND rev = ? AND kind = 'booking' AND status IN ('pending','reported') RETURNING *`)
    .bind(Date.now(), id, rev).first<Booking>();
  if (!b) throw new Fail(409, '這筆資料已經變更，請到後台查看最新狀態');
  await env.DB.batch([log(env, id, actor, `確認入帳 NT$${b.amount.toLocaleString('en-US')}${via}`), ...notify(env, s, 'paid', b)]);
  return b;
}

// ---------- 來信 ----------
/** 去掉信件裡引用的原文，只留對方新寫的部分 */
export function stripQuote(text: string): string {
  const out: string[] = [];
  const all = text.replaceAll('\r', '').split('\n');
  for (let i = 0; i < all.length; i++) {
    const two = `${all[i]} ${all[i + 1] ?? ''}`;
    if (/^\s*>/.test(all[i]) || /^-{2,}\s*(Original|原始|Forwarded)/i.test(all[i]) || /^_{10,}/.test(all[i]) || /^(寄件者|From|發件人)[:：]/.test(all[i])
      || /^On .+wrote:\s*$/i.test(two.trim()) || /^On .+wrote:$/i.test(all[i].trim()) || /(寫道|写道)[:：]\s*$/.test(all[i]) || (/<[^<>\s]+@[^<>\s]+>\s*(於|于|在)/.test(all[i]) && /(寫道|写道)[:：]/.test(two))) break;
    out.push(all[i]);
  }
  return out.join('\n').trim().slice(0, 3000);
}

export async function handleEmail(message: ForwardableEmailMessage, env: Env) {
  const s = await getSettings(env);
  // 先把原信轉到管理者信箱留底，之後就算解析失敗也不會漏信
  if (s.admin_email) await message.forward(s.admin_email).catch((e) => console.error('forward', e.message));
  if ((message.headers.get('auto-submitted') ?? 'no') !== 'no' || /mailer-daemon|postmaster|no-?reply/i.test(message.from)) return;
  if (message.rawSize > 12_000_000) {
    await queueTelegram(env, `big:${message.headers.get('message-id') ?? randomHex(8)}`, null, `✉️ ${message.from} 寄來一封很大的信，請到 ${s.admin_email} 信箱查看`).run();
    return deliver(env);
  }
  const mail = await PostalMime.parse(message.raw);
  const sender = (mail.from?.address ?? message.from).toLowerCase();
  const plain = mail.text ?? (mail.html ?? '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<blockquote[\s\S]*/i, '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replaceAll('&nbsp;', ' ');
  const body = stripQuote(plain);
  const code = `${mail.subject ?? ''}\n${plain}`.match(/編號[\s　]*([2-9A-HJ-NP-Z]{6})/)?.[1] ?? '';
  // 寄件地址必須與登記的 Email 相同才對應，避免有人拿編號冒名回報
  const b = await env.DB.prepare(`SELECT * FROM bookings WHERE kind = 'booking' AND email = ? ORDER BY code = ? DESC, status IN ('pending','reported') DESC, start_at DESC LIMIT 1`).bind(sender, code).first<Booking>();

  const files: Upload[] = [], big: Upload[] = [];
  for (const a of mail.attachments.slice(0, 8)) {
    const data = typeof a.content === 'string' ? new TextEncoder().encode(a.content).buffer as ArrayBuffer : a.content as ArrayBuffer;
    const type = sniff(data);
    if (!type || data.byteLength < 8000) continue; // 略過簽名檔小圖與其他檔案
    (data.byteLength <= MAX_FILE ? files : big).push({ name: (a.filename || `附件.${type.split('/')[1]}`).slice(0, 100), type, data });
  }
  const digits = [...body.matchAll(/(?<!\d)\d{5}(?!\d)/g)].map((x) => x[0]);
  const last5 = digits.length === 1 ? digits[0] : '';
  const report = !!b && b.status === 'pending' && (!!last5 || files.length + big.length > 0);
  await receive(env, s, b, { channel: 'email', sender, body: body + (big.length ? `\n（有 ${big.length} 個較大的附件，原檔在 ${s.admin_email}）` : ''), ext: `mail:${mail.messageId ?? randomHex(16)}`, files, last5, report });
  await deliver(env);
  // 太大存不進資料庫的照片，直接傳到 Telegram
  const t = big.length ? await getTelegram(env) : null;
  if (t?.chat) for (const f of big) {
    const form = new FormData();
    form.set('chat_id', String(t.chat)); form.set('caption', `📎 ${b ? `${b.name}｜編號 ${b.code}` : sender}`); form.set('document', new File([f.data], f.name, { type: f.type }));
    await tg(env, t.token, 'sendDocument', form).catch((e) => console.error('telegram file', e.message));
  }
}
