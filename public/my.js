import { $, api, busy, h, savedTokens, saveTokens, STATUS, toast } from './lib.js';
import { dateOf, formatRange, money, timeOf } from './shared.js';

let config;
const list = $('#list');
const stamp = (ms) => `${dateOf(ms).slice(5).replace('-', '/')} ${timeOf(ms)}`;

function calendarLink(b) {
  const t = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');
  const q = new URLSearchParams({ action: 'TEMPLATE', text: b.title, dates: `${t(b.start)}/${t(b.end)}`, location: `${config.venue} ${config.address}`, details: config.rules });
  return `https://calendar.google.com/calendar/render?${q}`;
}

function progress(b) {
  if (b.status === 'cancelled' || b.status === 'expired') return null;
  const now = Date.now();
  const steps = [['登記成功', true], ['回報付款', b.status !== 'pending'], ['入帳確認', b.status === 'paid'], [b.end < now ? '使用完畢' : b.start <= now ? '使用中' : '等待使用', b.status === 'paid' && b.start <= now]];
  return h('ol', { class: 'steps' }, steps.map(([t, done]) => h('li', { class: done ? 'done' : '' }, t)));
}

/** 手機照片動輒數 MB，先縮到長邊 1600px 再上傳 */
async function shrink(file) {
  if (!file?.size || file.type === 'application/pdf') return file;
  try {
    const img = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = h('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    return new File([await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85))], 'photo.jpg', { type: 'image/jpeg' });
  } catch { throw new Error('讀不到這張照片，請改用截圖或 JPG'); }
}
const send = (b, form, done, report) => busy($('button', form), async () => {
  try {
    const data = new FormData(form);
    data.set('token', b.token); if (report) data.set('report', '1');
    if (report && !data.get('last5') && !data.get('photo')?.size) throw new Error('請填寫末五碼，或上傳水單照片');
    const photo = await shrink(data.get('photo'));
    if (photo?.size) data.set('photo', photo); else data.delete('photo');
    await api('/my/message', { form: data }); toast(done); await load();
  } catch (e) { toast(e.message, true); }
});

function payBox(b) {
  if (b.status !== 'pending' && b.status !== 'reported') return null;
  const pending = b.status === 'pending';
  const form = h('form', { class: 'stack', onsubmit: (ev) => { ev.preventDefault(); send(b, ev.target, '已送出，確認入帳後會寄信通知您', true); } },
    h('div', { class: 'fields' },
      h('label', {}, '轉出帳號末五碼', h('input', { name: 'last5', inputmode: 'numeric', pattern: '[0-9]{5}', maxlength: '5', title: '五位數字', value: b.last5 })),
      h('label', {}, '或上傳水單／轉帳截圖', h('input', { name: 'photo', type: 'file', accept: 'image/*,application/pdf' }))),
    h('div', {}, h('button', { class: pending ? 'primary' : '' }, pending ? '我已轉帳，送出' : '更正或補件')));
  if (!pending) return h('div', { class: 'note good stack' }, h('p', {}, `已於 ${stamp(b.reported_at)} 回報付款，管理者核對後會寄信通知。`), h('details', {}, h('summary', {}, '更正末五碼或補上水單'), form));
  return h('div', { class: 'note stack' },
    b.bank.account ? h('dl', {},
      h('dt', {}, '銀行'), h('dd', {}, b.bank.name), h('dt', {}, '帳號'), h('dd', { class: 'row' }, h('b', {}, b.bank.account),
        h('button', { type: 'button', onclick: () => navigator.clipboard.writeText(b.bank.account.replace(/[^\d]/g, '')).then(() => toast('已複製帳號'), () => toast('無法複製，請手動選取', true)) }, '複製')),
      h('dt', {}, '戶名'), h('dd', {}, b.bank.holder), h('dt', {}, '應付'), h('dd', {}, h('b', {}, money(b.amount))),
    ) : h('p', {}, `應付 ${money(b.amount)}，匯款帳號將由管理者另行通知。`),
    b.due ? h('p', {}, `請在 ${stamp(b.due)} 前轉帳並回報，逾期時段會自動釋出。`) : null, form);
}

function thread(b) {
  return h('details', { open: b.messages.length > 0 }, h('summary', {}, b.messages.length ? `與管理者的訊息（${b.messages.length}）` : '有問題想問？留言給管理者'),
    h('div', { class: 'stack', style: 'margin-top:12px' },
      b.messages.length ? h('div', { class: 'thread' }, [...b.messages].reverse().map((m) => h('div', { class: `bubble${m.out ? '' : ' mine'}` }, h('div', {}, m.body), h('small', {}, `${m.out ? '管理者' : '您'}　${stamp(m.at)}`)))) : null,
      h('form', { class: 'row', onsubmit: (ev) => { ev.preventDefault(); send(b, ev.target, '已送出'); } },
        h('textarea', { name: 'text', maxLength: 1000, required: true, rows: 2, 'aria-label': '留言', placeholder: '輸入留言' }), h('button', {}, '送出'))));
}

function card(b) {
  const now = Date.now();
  const live = !['cancelled', 'expired'].includes(b.status);
  return h('article', { class: 'card stack' },
    h('div', { class: 'row between' }, h('h2', {}, formatRange(b.start, b.end)), h('span', { class: `badge ${b.status}` }, STATUS[b.status])),
    h('p', { class: 'muted' }, `${b.title}　${money(b.amount)}　編號 ${b.code}`),
    progress(b), payBox(b),
    b.status === 'cancelled' && b.paid_at ? h('p', {}, b.refunded_at ? '已完成退款。' : '管理者將與您聯繫退款。') : null,
    live && b.end > now ? h('div', { class: 'stack tight' }, h('h3', { class: 'small' }, '鑰匙與進出須知'), h('ol', { class: 'rules' }, config.rules.split('\n').filter((x) => x.trim()).map((x) => h('li', {}, x)))) : null,
    live && b.start > now ? h('div', { class: 'row' },
      h('a', { class: 'button', href: calendarLink(b), target: '_blank', rel: 'noopener' }, '加到我的 Google 日曆'),
      b.status === 'pending' ? h('button', { class: 'danger', onclick: (ev) => {
        if (!confirm(`確定取消 ${formatRange(b.start, b.end)}？`)) return;
        busy(ev.target, async () => { try { await api('/my/cancel', { body: { token: b.token } }); toast('已取消'); await load(); } catch (e) { toast(e.message, true); } });
      } }, '取消借用') : h('span', { class: 'small muted' }, `需要改期或取消，請聯絡管理者${config.contact ? `：${config.contact}` : ''}`)) : null,
    thread(b));
}

async function load() {
  const tokens = savedTokens();
  const items = tokens.length ? await api('/my', { body: { tokens } }) : [];
  const now = Date.now();
  const current = items.filter((b) => b.end > now && !['cancelled', 'expired'].includes(b.status));
  const past = items.filter((b) => !current.includes(b)).reverse();
  list.replaceChildren(
    ...(current.length ? current.map(card) : [h('p', { class: 'card' }, '目前沒有進行中的借用。')]),
    ...(past.length ? [h('details', {}, h('summary', {}, `過去與已取消的借用（${past.length}）`), h('div', { class: 'stack', style: 'margin-top:12px' }, past.map(card)))] : []),
  );
}

$('#lookup').onsubmit = (ev) => {
  ev.preventDefault();
  const form = ev.target;
  busy($('button', form), async () => {
    try { await api('/my/lookup', { body: { email: form.elements.email.value } }); toast('如果這個 Email 有借用紀錄，幾分鐘內就會收到信'); form.reset(); } catch (e) { toast(e.message, true); }
  });
};

/** 信中連結帶的憑證放在 # 後面，不會送到伺服器紀錄；存下後就從網址列清掉 */
function takeHash() {
  const tokens = location.hash.slice(1).split(',').filter((t) => /^[0-9a-f]{32}$/.test(t));
  if (!tokens.length) return;
  saveTokens(tokens);
  if (tokens.every((t) => savedTokens().includes(t))) history.replaceState(null, '', '/my');
}
const start = async () => { try { takeHash(); config ??= await api('/config'); $('#venue').textContent = config.venue; $('#address').textContent = config.address; await load(); } catch (e) { list.replaceChildren(h('p', { class: 'bad' }, e.message)); } };
addEventListener('hashchange', () => { if (location.hash) start(); });
// 從銀行 App 切回來時更新狀態；正在輸入時不打斷
document.addEventListener('visibilitychange', () => { if (!document.hidden && config && !list.contains(document.activeElement) && ![...list.querySelectorAll('textarea, input[type=file]')].some((x) => x.value)) load().catch(() => {}); });
start();
