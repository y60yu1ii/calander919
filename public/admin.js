import { $, api, busy, h, hours, STATUS, toast } from './lib.js';
import { addDays, at, dateOf, formatRange, money, quote, timeOf, toMinutes } from './shared.js';

const COLORS = { pending: '#ffc396', reported: '#1a1a1a', paid: '#b5d5f0', active: '#d3d8dd' };
const LABELS = { ...STATUS, active: '不開放／Google 行程' };
const CHANNEL = { web: '網頁', email: 'Email', telegram: 'Telegram', admin: '後台' };
const ACTORS = { user: '借用者', admin: '管理者', google: 'Google', system: '系統' };
const dialog = $('#dialog');
let info, calendar, tab;
const stamp = (ms) => `${dateOf(ms).replaceAll('-', '/')} ${timeOf(ms)}`;

const fail = (e) => { if (e.status === 401) showLogin(); else toast(e.message, true); };
const run = (button, fn) => busy(button, async () => { try { await fn(); } catch (e) { fail(e); } });
/** 撞期時讓管理者決定要不要硬排 */
async function withForce(path, method, body) {
  try { return await api(path, { method, body }); } catch (e) {
    if (e.conflict && confirm(`${e.message}\n\n仍要排在這個時段嗎？`)) return api(path, { method, body: { ...body, force: true } });
    if (e.conflict) return null;
    throw e;
  }
}
const suggest = (start, end) => {
  const days = new Set(info.holidays.map((x) => x.date));
  return quote(start, end, { weekday: info.settings.rate_weekday, holiday: info.settings.rate_holiday }, (d) => days.has(d));
};
async function refresh() {
  calendar?.refetchEvents();
  await Promise.all([drawPayments(), drawInbox(), tab === 'home' && drawHome(), tab === 'bookings' && drawBookings()]);
}
const table = (heads, rows, empty) => rows.length
  ? h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, heads.map((x) => h('th', {}, x)))), h('tbody', {}, rows)))
  : h('p', { class: 'empty' }, empty);
const tr = (id, ...cells) => h('tr', { class: id ? 'go' : '', onclick: id ? (ev) => { if (!ev.target.closest('button, a')) openDetail(id).catch(fail); } : null }, cells.map((x) => h('td', {}, x)));
const badge = (b) => h('span', { class: `badge ${b.status}` }, LABELS[b.status]);
const who = (b) => h('div', {}, h('button', { class: 'link', onclick: () => openDetail(b.id).catch(fail) }, b.name || b.title), b.name ? h('div', { class: 'small muted' }, b.title) : null);
const panel = (title, content, ...head) => h('div', { class: 'panel' }, h('div', { class: 'panel-head' }, h('h2', {}, title), h('div', { class: 'row' }, head)), h('div', { class: 'panel-body' }, content));
const photos = (files) => files.length ? h('div', { class: 'photos' }, files.map((f) => h('a', { href: `/api/admin/files/${f.id}`, target: '_blank', rel: 'noopener' }, /jpeg|png|webp/.test(f.type) ? h('img', { src: `/api/admin/files/${f.id}`, alt: '水單照片', loading: 'lazy' }) : '開啟附件'))) : null;

// ---------- 對話框 ----------
const field = (label, name, value = '', props = {}) => h('label', { class: props.class }, label, h('input', { name, ...props, value: String(value) }));
const localInput = (ms) => `${dateOf(ms)}T${timeOf(ms)}`;
const parseLocal = (v) => Date.parse(`${v}:00+08:00`);

function editor(b, { start, end, kind = 'booking' } = {}) {
  const isNew = !b;
  start ??= b.start_at; end ??= b.end_at;
  kind = b?.kind ?? kind;
  const originalAuto = !isNew && b.amount === suggest(b.start_at, b.end_at).amount;
  let touched = false;
  const hint = h('span', { class: 'small muted' });
  const people = h('div', { class: 'fields wide' },
    field('姓名', 'name', b?.name, { maxlength: '40' }), field('電話', 'phone', b?.phone, { maxlength: '30' }),
    field('Email', 'email', b?.email, { type: 'email', class: 'wide' }),
    h('label', {}, '金額', h('input', { name: 'amount', type: 'number', min: '0', step: '1', required: true, value: String(b?.amount ?? 0), oninput: () => { touched = true; } }), hint),
    h('label', { class: 'wide' }, '借用者備註', h('textarea', { name: 'note', maxLength: 500, value: b?.note ?? '' })),
    h('label', { class: 'check wide' }, h('input', { type: 'checkbox', name: 'notify', checked: true }), isNew ? '寄信通知借用者' : '時段、金額或名稱有變時，寄信通知借用者'));
  const kindSelect = h('select', { name: 'kind', onchange: () => { kind = kindSelect.value; people.hidden = kind === 'block'; } },
    h('option', { value: 'booking' }, '代為登記借用'), h('option', { value: 'block' }, '封鎖時段（不開放）'));
  kindSelect.value = kind;
  people.hidden = kind === 'block';
  const recalc = () => {
    const f = form.elements, s = parseLocal(f.start.value), e = parseLocal(f.end.value);
    if (!(e > s)) { hint.textContent = ''; return; }
    const q = suggest(s, e);
    hint.textContent = `${q.holiday ? '假日' : '平日'} ${hours(q.minutes)}，依規則為 ${money(q.amount)}`;
    // 新增，或未付款且沒改過價的，金額跟著時段走
    if (!touched && (isNew || (b.status === 'pending' && originalAuto))) f.amount.value = q.amount;
  };
  const save = h('button', { class: 'primary' }, isNew ? '新增' : '儲存');
  const form = h('form', { class: 'stack', onsubmit: (ev) => {
    ev.preventDefault();
    const f = form.elements;
    const body = { title: f.title.value, start: parseLocal(f.start.value), end: parseLocal(f.end.value) };
    if (kind === 'booking') Object.assign(body, { name: f.name.value, phone: f.phone.value, email: f.email.value, note: f.note.value, amount: Number(f.amount.value), notify: f.notify.checked });
    run(save, async () => {
      const saved = isNew ? await withForce('/admin/bookings', 'POST', { ...body, kind }) : await withForce(`/admin/bookings/${b.id}`, 'PATCH', { ...body, admin_note: f.admin_note.value, rev: b.rev });
      if (!saved) return;
      dialog.close(); toast(isNew ? '已新增' : '已儲存'); await refresh();
    });
  } },
  h('div', { class: 'fields' },
    isNew ? h('label', { class: 'wide' }, '類型', kindSelect) : null,
    field('名稱', 'title', b?.title ?? '', { required: true, maxlength: '80', class: 'wide' }),
    field('開始', 'start', localInput(start), { type: 'datetime-local', step: '1800', required: true, oninput: recalc }),
    field('結束', 'end', localInput(end), { type: 'datetime-local', step: '1800', required: true, oninput: recalc }),
    people,
    isNew ? null : h('label', { class: 'wide' }, '管理備註（借用者看不到）', h('textarea', { name: 'admin_note', maxLength: 500, value: b.admin_note }))),
  h('div', { class: 'row' }, save, h('button', { type: 'button', onclick: () => dialog.close() }, '關閉')));
  // Google 上的行程不一定落在半點，不擋儲存
  form.noValidate = false;
  for (const n of ['start', 'end']) if (new Date(n === 'start' ? start : end).getUTCMinutes() % 30) form.elements[n].step = '60';
  recalc();
  return form;
}

function openNew(start, end) {
  dialog.replaceChildren(h('div', { class: 'stack' }, h('h2', {}, '新增'), editor(null, { start, end })));
  dialog.showModal();
}

function actions(b) {
  const act = (label, action, { cls = '', ask, notifyAsk } = {}) => h('button', { class: cls, onclick: (ev) => {
    if (ask && !confirm(ask)) return;
    const notify = notifyAsk && b.email ? confirm(`要寄信通知 ${b.name || b.email} 嗎？\n\n按「取消」則不寄信。`) : false;
    run(ev.target, async () => { await api(`/admin/bookings/${b.id}/${action}`, { body: { notify } }); if (dialog.open) dialog.close(); toast('完成'); await refresh(); });
  } }, label);
  const live = b.status in COLORS;
  return [
    (b.status === 'reported' || b.status === 'pending') && b.kind === 'booking' ? act('確認入帳', 'confirm', { cls: 'primary', ask: b.status === 'pending' ? `借用者還沒回報付款，確定 ${money(b.amount)} 已入帳？` : undefined }) : null,
    b.status === 'paid' && b.amount > 0 ? act('撤回入帳', 'unconfirm', { ask: '確定撤回入帳確認？' }) : null,
    b.status === 'cancelled' && b.paid_at && !b.refunded_at ? act('標記已退款', 'refunded', { cls: 'primary', ask: `確定已退款 ${money(b.amount)}？` }) : null,
    !live && !b.refunded_at ? act('恢復', 'restore', { notifyAsk: b.kind === 'booking' }) : null,
    live ? act(b.kind === 'block' ? '刪除' : '取消借用', 'cancel', { cls: 'danger', ask: b.kind === 'block' ? '確定刪除？Google 日曆上的行程也會一併刪除。' : `確定取消「${b.title}」？${b.paid_at ? '這筆已付款，取消後會列入待退款。' : ''}`, notifyAsk: b.kind === 'booking' }) : null,
  ];
}

async function openDetail(id) {
  const b = await api(`/admin/bookings/${id}`);
  const live = b.status in COLORS;
  dialog.replaceChildren(h('div', { class: 'stack' },
    h('div', { class: 'row between' }, h('h2', {}, b.title), h('span', { class: `badge ${b.status}` }, LABELS[b.status])),
    h('p', { class: 'muted small' }, `編號 ${b.code}　${b.source === 'google' ? '來自 Google 日曆' : `建立於 ${stamp(b.created_at)}`}${b.dirty ? '　尚未同步到 Google' : ''}`),
    b.reported_at ? h('div', { class: 'note good stack tight' },
      h('p', {}, `${stamp(b.reported_at)} 回報付款，末五碼 `, h('b', {}, b.last5 || '未提供'), b.paid_at ? `，${stamp(b.paid_at)} 確認入帳` : ''),
      b.status === 'reported' ? h('p', { class: 'small' }, `請打開銀行明細，找到金額 ${money(b.amount)}${b.last5 ? `、末五碼 ${b.last5}` : ''} 的入帳後再確認。照片只能參考，以實際入帳為準。`) : null, photos(b.files)) : null,
    h('div', { class: 'row' }, actions(b)),
    live ? editor(b) : h('div', { class: 'stack' }, h('p', {}, `${formatRange(b.start_at, b.end_at)}　${money(b.amount)}`), h('p', {}, `${b.name}　${b.phone}　${b.email}`), h('div', {}, h('button', { onclick: () => dialog.close() }, '關閉'))),
    b.kind === 'booking' ? h('div', { class: 'stack' }, h('h2', {}, '訊息與水單'),
      b.messages.length ? h('div', { class: 'thread' }, b.messages.map((m) => h('div', { class: `bubble${m.direction === 'out' ? ' mine' : ''}` }, h('div', {}, m.body), photos(b.files.filter((f) => f.message_id === m.id)), h('small', {}, `${CHANNEL[m.channel]}　${stamp(m.created_at)}`)))) : h('p', { class: 'muted small' }, '還沒有訊息。'),
      h('form', { class: 'row', onsubmit: (ev) => { ev.preventDefault(); const f = ev.target; run($('button', f), async () => { await api(`/admin/bookings/${b.id}/message`, { body: { text: f.elements.text.value } }); toast(b.email ? '已寄信回覆' : '已送出（對方沒有留 Email）'); await openDetail(b.id); }); } },
        h('textarea', { name: 'text', required: true, maxLength: 2000, rows: 2, placeholder: '回覆借用者（會寄信給對方）', 'aria-label': '回覆' }), h('button', {}, '回覆'))) : null,
    h('details', {}, h('summary', {}, '異動紀錄'), h('ul', { class: 'history' }, b.history.map((x) => h('li', {}, `${stamp(x.at)} ${ACTORS[x.actor]}：${x.text}`))))));
  if (!dialog.open) dialog.showModal();
}

// ---------- 日曆 ----------
function moveDialog(b, start, end, revert) {
  // 拖拉後先確認時間、金額與是否通知
  let saved = false;
  const auto = b.status === 'pending' && b.amount === suggest(b.start_at, b.end_at).amount;
  const amount = h('input', { type: 'number', min: '0', required: true, value: String(auto ? suggest(start, end).amount : b.amount) });
  const notify = h('input', { type: 'checkbox', checked: !!b.email });
  const ok = h('button', { class: 'primary' }, '確認改期');
  dialog.replaceChildren(h('form', { class: 'stack', onsubmit: (ev) => {
    ev.preventDefault();
    run(ok, async () => {
      const r = await withForce(`/admin/bookings/${b.id}`, 'PATCH', { start, end, rev: b.rev, ...(b.kind === 'booking' ? { amount: Number(amount.value), notify: notify.checked } : {}) });
      if (!r) return;
      saved = true; dialog.close(); toast('已改期'); await refresh();
    });
  } },
  h('h2', {}, `改期：${b.title}`),
  h('dl', {}, h('dt', {}, '原本'), h('dd', {}, formatRange(b.start_at, b.end_at)), h('dt', {}, '改為'), h('dd', {}, h('b', {}, formatRange(start, end)))),
  b.kind === 'booking' ? h('label', {}, '金額', amount, h('span', { class: 'small muted' }, `新時段依規則為 ${money(suggest(start, end).amount)}${b.paid_at ? '；這筆已付款，差額請自行處理' : ''}`)) : null,
  b.kind === 'booking' && b.email ? h('label', { class: 'check' }, notify, '寄信通知借用者') : null,
  h('div', { class: 'row' }, ok, h('button', { type: 'button', onclick: () => dialog.close() }, '不改了'))));
  dialog.addEventListener('close', () => { if (!saved) revert(); }, { once: true });
  dialog.showModal();
}

/** 日曆上的一格：先寫誰借走，再寫時段 */
function slot({ event, view }) {
  const b = event.extendedProps.row;
  if (!b) return true; // 拖拉新增時的預覽
  const allDay = b.end_at - b.start_at >= 86400_000;
  const note = [b.name && b.title, ['pending', 'reported'].includes(b.status) && LABELS[b.status]].filter(Boolean).join('・');
  return { domNodes: [h('div', { class: 'slot', title: `${formatRange(b.start_at, b.end_at)} ${b.name || b.title}${note ? `（${note}）` : ''}` },
    h('b', {}, b.name || b.title), view.type.startsWith('list') ? null : h('span', {}, allDay ? '整天' : `${timeOf(b.start_at)}–${timeOf(b.end_at)}`), note ? h('small', {}, note) : null)] };
}
function drawCalendar() {
  if (calendar) { calendar.updateSize(); return; }
  const s = info.settings;
  const small = matchMedia('(max-width: 700px)').matches;
  const onMove = (x) => moveDialog(x.event.extendedProps.row, x.event.start.getTime(), x.event.end.getTime(), x.revert);
  calendar = new FullCalendar.Calendar($('#cal'), {
    locale: 'zh-tw', timeZone: 'local', initialView: small ? 'listTwoWeeks' : 'dayGridFourWeeks', firstDay: 1, height: 'auto', nowIndicator: true,
    views: {
      dayGridFourWeeks: { type: 'dayGrid', duration: { weeks: 4 }, dateIncrement: { weeks: 1 }, buttonText: '4 週', dayCellContent: (a) => (a.date.getDate() === 1 || a.isToday || +a.date === +a.view.activeStart ? `${a.date.getMonth() + 1}/${a.date.getDate()}` : String(a.date.getDate())) },
      listTwoWeeks: { type: 'list', duration: { days: 14 }, buttonText: '清單' },
      timeGridThreeDay: { type: 'timeGrid', duration: { days: 3 }, buttonText: '3 天' },
    },
    headerToolbar: { left: 'prev,next today', center: 'title', right: small ? 'listTwoWeeks,timeGridThreeDay' : 'dayGridFourWeeks,timeGridWeek,dayGridMonth,listMonth' },
    listDayFormat: { month: 'numeric', day: 'numeric', weekday: 'short' }, listDaySideFormat: false,
    allDaySlot: false, slotMinTime: s.open, slotMaxTime: s.close, slotDuration: '00:30', snapDuration: '00:30', slotLabelFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
    eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false }, dayMaxEvents: false, eventDisplay: 'block', eventContent: slot,
    editable: true, selectable: true, selectMirror: true, longPressDelay: 350,
    dayHeaderClassNames: (a) => (info.holidays.some((x) => x.date === localDate(a.date)) || [0, 6].includes(a.date.getDay()) ? ['hol'] : []),
    events: async ({ start, end }, ok, bad) => {
      try {
        const rows = await api(`/admin/bookings?from=${start.getTime()}&to=${end.getTime()}`);
        // 有行程落在開放時間外時自動延伸，避免看不到
        const mins = rows.flatMap((b) => (dateOf(b.start_at) === dateOf(b.end_at - 1) ? [[toMinutes(timeOf(b.start_at)), toMinutes(timeOf(b.end_at - 1)) + 1]] : [[0, 1440]]));
        const lo = Math.min(toMinutes(s.open), ...mins.map((m) => m[0])), hi = Math.max(toMinutes(s.close), ...mins.map((m) => m[1]));
        const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:00`;
        const next = { slotMinTime: clock(lo), slotMaxTime: clock(Math.ceil(hi / 60) * 60) };
        for (const [k, v] of Object.entries(next)) if (calendar.getOption(k) !== v) calendar.setOption(k, v);
        ok(rows.map((b) => ({ id: b.id, title: b.name || b.title, start: b.start_at, end: b.end_at, color: COLORS[b.status], textColor: b.status === 'reported' ? '#fff' : '#000', extendedProps: { row: b } })));
      } catch (e) { bad(e); fail(e); }
    },
    eventClick: (x) => { x.jsEvent.preventDefault(); openDetail(x.event.id).catch(fail); },
    eventDrop: onMove, eventResize: onMove,
    select: (x) => { calendar.unselect(); if (x.view.type.startsWith('dayGrid')) openNew(at(localDate(x.start), 19 * 60), at(localDate(x.start), 22 * 60)); else openNew(x.start.getTime(), x.end.getTime()); },
  });
  calendar.render();
  $('#legend').replaceChildren(...Object.entries(COLORS).map(([k, c]) => h('span', {}, h('i', { style: `background:${c}` }), LABELS[k])), h('span', {}, small ? '點行程可看明細或改時間' : '拖拉空白處可新增；拖拉行程可改期，點一下可看明細或改時間'));
}
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ---------- 總覽 ----------
async function drawHome() {
  const t = dateOf(Date.now());
  const [p, inbox, rows] = await Promise.all([api('/admin/payments'), api('/admin/inbox'), api(`/admin/bookings?from=${at(t, 0)}&to=${at(addDays(t, 7), 0)}`)]);
  const sum = (l) => money(l.reduce((n, b) => n + b.amount, 0));
  const stat = (label, value, note, to) => h('button', { class: 'stat', onclick: () => show(to) }, h('span', {}, label), h('b', {}, String(value)), h('small', {}, note));
  $('#home').replaceChildren(
    h('div', { class: 'stats' }, stat('待確認入帳', p.reported.length, sum(p.reported), 'payments'), stat('未付款', p.pending.length, sum(p.pending), 'payments'),
      stat('本月已入帳', sum(p.paid), `${p.paid.length} 筆`, 'payments'), stat('未讀訊息', inbox.unread, '借用者的留言與回信', 'inbox')),
    panel('未來 7 天', table(['時段', '借用人／活動', '狀態'], rows.map((b) => tr(b.id, formatRange(b.start_at, b.end_at), who(b), badge(b))), '未來 7 天沒有行程。'), h('button', { onclick: () => show('calendar') }, '開啟日曆')));
}

// ---------- 借用列表 ----------
let query = '';
async function drawBookings() {
  const now = Date.now();
  const rows = query ? await api(`/admin/search?q=${encodeURIComponent(query)}`) : (await api(`/admin/bookings?from=${now}&to=${now + 240 * 86400_000}`)).filter((b) => b.kind === 'booking');
  $('#bookings-list').replaceChildren(panel(query ? `「${query}」的搜尋結果（${rows.length}）` : `即將到來的借用（${rows.length}）`,
    table(['時段', '借用人／活動', '聯絡方式', '金額', '狀態'], rows.map((b) => tr(b.id, formatRange(b.start_at, b.end_at), who(b), h('span', { class: 'small' }, b.phone, h('br'), b.email), b.kind === 'booking' ? money(b.amount) : '—', badge(b))),
      query ? '找不到符合的借用。' : '目前沒有透過網站登記的借用。Google 日曆原有的行程請看「日曆」。')));
}

// ---------- 付款 ----------
let month = dateOf(Date.now()).slice(0, 7);
async function drawPayments() {
  const p = await api(`/admin/payments?month=${month}`);
  setCount('payments', p.reported.length);
  const now = Date.now();
  const main = (b) => actions(b)[b.status === 'cancelled' ? 2 : 0];
  const total = (list) => money(list.reduce((n, b) => n + b.amount, 0));
  const when = (b) => h('span', {}, formatRange(b.start_at, b.end_at), h('div', { class: 'small muted' }, `編號 ${b.code}`));
  $('#payments').replaceChildren(
    panel('待確認入帳', [p.reported.length ? h('p', { class: 'small muted', style: 'margin-bottom:12px' }, '請對照銀行明細：金額與末五碼都相符再確認。照片只能參考，以實際入帳為準。') : null,
      table(['借用人', '時段', '應付', '末五碼', '水單', ''], p.reported.map((b) => tr(b.id, who(b), when(b), h('b', {}, money(b.amount)), h('b', {}, b.last5 || '—'), photos(JSON.parse(b.files)) ?? '—', main(b))), '沒有待核對的付款。')].filter(Boolean)),
    ...(p.refund.length ? [panel('待退款', table(['借用人', '時段', '金額', '聯絡方式', ''], p.refund.map((b) => tr(b.id, who(b), when(b), money(b.amount), h('span', { class: 'small' }, b.phone, h('br'), b.email), main(b))), ''))] : []),
    panel(`未付款　${total(p.pending)}`, table(['借用人', '時段', '應付', '期限', ''], p.pending.map((b) => tr(b.id, who(b), when(b), money(b.amount), b.start_at < now ? h('span', { class: 'bad' }, '已使用，尚未付款') : b.due_at ? stamp(b.due_at) : '—', main(b))), '沒有未付款的借用。')),
    panel(`已入帳　${total(p.paid)}`, table(['借用人', '時段', '金額', '末五碼', '確認時間'], p.paid.map((b) => tr(b.id, who(b), when(b), money(b.amount), b.last5 || '—', stamp(b.paid_at))), '這個月還沒有入帳。'),
      h('input', { type: 'month', value: month, 'aria-label': '入帳月份', style: 'width:170px', onchange: (ev) => { if (ev.target.value) { month = ev.target.value; drawPayments().catch(fail); } } })));
}

// ---------- 訊息 ----------
async function drawInbox() {
  const { list, unread } = await api('/admin/inbox');
  setCount('inbox', unread);
  $('#inbox').replaceChildren(panel('最近的訊息', table(['時間', '借用人', '內容', '來源'], list.map((m) => {
    const row = tr(m.booking_id, stamp(m.created_at), m.booking_id ? h('span', {}, m.name || m.title, h('div', { class: 'small muted' }, formatRange(m.start_at, m.end_at))) : h('span', {}, m.sender, h('div', { class: 'small muted' }, '對應不到借用')),
      h('div', { class: 'message' }, m.direction === 'out' ? h('span', { class: 'muted' }, '您回覆：') : null, m.body, photos(JSON.parse(m.files))), CHANNEL[m.channel]);
    if (!m.read_at) row.classList.add('unread');
    return row;
  }), '還沒有訊息。借用者在網頁留言或回信後會出現在這裡。'),
  unread ? h('button', { onclick: (ev) => run(ev.target, async () => { await api('/admin/inbox/read', { body: {} }); await drawInbox(); }) }, '全部標為已讀') : null));
}
const setCount = (name, n) => { const el = $(`[data-count=${name}]`); el.hidden = !n; el.textContent = n; };

// ---------- 寄信範本 ----------
let kindNow = 'created';
function drawTemplates() {
  const { list, inline, blocks } = info.templates;
  const t = list.find((x) => x.kind === kindNow);
  const subject = h('input', { name: 'subject', maxlength: '150', value: t.subject, required: kindNow !== 'payment' });
  const bodyEl = h('textarea', { name: 'body', maxLength: 5000, rows: 18, required: true, value: t.body });
  const frame = h('iframe', { title: '預覽', sandbox: '' });
  const title = h('p', { class: 'small' });
  let last = bodyEl, timer;
  const data = () => ({ kind: kindNow, subject: subject.value, body: bodyEl.value });
  const preview = async () => { try { const m = await api('/admin/templates/preview', { body: data() }); title.textContent = `主旨：${m.subject}`; title.className = 'small'; frame.srcdoc = m.html; } catch (e) { title.textContent = e.message; title.className = 'small bad'; } };
  for (const el of [subject, bodyEl]) { el.addEventListener('focus', () => { last = el; }); el.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(preview, 500); }); }
  const insert = (text, block) => { const el = block ? bodyEl : last; el.setRangeText(block ? `\n${text}\n` : text, el.selectionStart, el.selectionEnd, 'end'); el.focus(); preview(); };
  const chips = (names, block) => h('div', { class: 'row' }, names.map((x) => h('button', { type: 'button', class: 'mini', onclick: () => insert(`{${x}}`, block) }, x)));
  const save = h('button', { class: 'primary' }, '儲存範本');
  const form = h('form', { class: 'stack', onsubmit: (ev) => { ev.preventDefault(); run(save, async () => { await api('/admin/templates', { method: 'PUT', body: data() }); await loadInfo(); drawTemplates(); toast('範本已儲存'); }); } },
    kindNow === 'payment' ? null : h('label', {}, '主旨', subject), h('label', {}, '內容', bodyEl),
    h('div', { class: 'stack tight' }, h('p', { class: 'small muted' }, '點一下插入欄位（寄出時換成實際內容）'), chips(inline)),
    kindNow === 'payment' ? null : h('div', { class: 'stack tight' }, h('p', { class: 'small muted' }, '插入區塊（需獨立一行）；「# 」開頭的行是標題'), chips(blocks, true)),
    h('div', { class: 'row' }, save, h('button', { type: 'button', onclick: (ev) => run(ev.target, async () => { await api('/admin/templates/test', { body: data() }); toast(`測試信已寄到 ${info.settings.admin_email}`); }) }, '寄測試信給我'),
      t.custom ? h('button', { type: 'button', class: 'danger', onclick: (ev) => { if (confirm('確定恢復成預設內容？')) run(ev.target, async () => { await api(`/admin/templates/${kindNow}`, { method: 'DELETE' }); await loadInfo(); drawTemplates(); }); } }, '恢復預設') : null));
  const pick = h('select', { 'aria-label': '選擇範本', style: 'width:auto', onchange: () => { kindNow = pick.value; drawTemplates(); } }, list.map((x) => h('option', { value: x.kind }, `${x.label}${x.custom ? '（已修改）' : ''}`)));
  pick.value = kindNow;
  $('#templates').replaceChildren(h('div', { class: 'split' }, panel('編輯範本', form, pick), panel('預覽', h('div', { class: 'stack' }, title, frame))));
  preview();
}

// ---------- 設定 ----------
const GROUPS = [
  ['費用與時段', [['rate_weekday', '平日每小時（元）'], ['rate_holiday', '假日每小時（元）'], ['open', '開放時間（HH:MM）'], ['close', '結束時間（HH:MM）'], ['min_minutes', '最短借用（分鐘）'], ['max_days', '可提前幾天登記'], ['hold_hours', '付款期限（小時，0 為不限）']]],
  ['匯款帳號', [['bank_name', '銀行與代碼'], ['bank_account', '帳號'], ['bank_holder', '戶名']]],
  ['場地與聯絡', [['venue', '場地名稱'], ['address', '地點'], ['contact', '聯絡方式（借用者會看到）'], ['admin_email', '管理者 Email（收通知）'], ['site_url', '網站網址（信件連結用）'], ['reply_to', '回信地址（借用者按回覆時的收件人）'], ['rules', '鑰匙與進出須知（一行一項，會寫進提醒信）']]],
];
async function loadInfo() { info = await api('/admin/settings'); drawAlerts(); }
function drawAlerts() {
  const { settings: s, google: g, mails } = info;
  const todo = [
    !g.ready && '尚未連接 Google：日曆不會同步，信件會先排隊、不會寄出。請依 README 設定。',
    g.ready && g.error && `Google 同步發生問題：${g.error}`,
    !s.bank_account && '尚未填寫匯款帳號，借用者看不到付款資訊。',
    !s.admin_email && '尚未填寫管理者 Email，收不到新登記與付款通知。',
    mails.length > 0 && `有 ${mails.length} 封信寄送失敗或重試中，詳見「串接」。`,
  ].filter(Boolean);
  $('#alerts').replaceChildren(...(todo.length ? [h('div', { class: 'note' }, todo.map((t) => h('p', {}, t)))] : []));
}
function drawSettings() {
  const { settings: s, holidays } = info;
  const save = h('button', { class: 'primary' }, '儲存設定');
  const form = h('form', { class: 'stack', onsubmit: (ev) => {
    ev.preventDefault();
    const body = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, typeof s[k] === 'number' ? Number(v) : v]));
    run(save, async () => { await api('/admin/settings', { method: 'PUT', body }); await loadInfo(); drawSettings(); toast('設定已儲存'); });
  } }, GROUPS.map(([title, fields]) => panel(title, h('div', { class: 'fields' }, fields.map(([k, label]) =>
    k === 'rules' ? h('label', { class: 'wide' }, label, h('textarea', { name: k, rows: 4, value: s[k] })) : field(label, k, s[k], typeof s[k] === 'number' ? { type: 'number', min: '0', required: true } : {}))))), h('div', { class: 'savebar' }, save));
  const reload = async () => { await loadInfo(); drawSettings(); };
  const nextYear = Number(dateOf(Date.now()).slice(0, 4)) + 1;
  $('#settings').replaceChildren(form,
    panel('國定假日', h('div', { class: 'stack' }, h('p', { class: 'small muted' }, '六、日自動以假日計費，這裡只需列出平日放假的日期。'),
      h('form', { class: 'row', onsubmit: (ev) => { ev.preventDefault(); const f = ev.target.elements; run($('button', ev.target), async () => { await api('/admin/holidays', { body: { date: f.date.value, name: f.name.value } }); await reload(); }); } },
        h('input', { type: 'date', name: 'date', required: true, 'aria-label': '日期', style: 'width:170px' }), h('input', { name: 'name', placeholder: '名稱', 'aria-label': '名稱', style: 'width:150px' }), h('button', {}, '新增')),
      h('details', {}, h('summary', {}, `已設定 ${holidays.length} 天`), table(['日期', '名稱', ''], holidays.map((x) => tr(null, x.date, x.name, h('button', { class: 'danger mini', onclick: (ev) => run(ev.target, async () => { await api(`/admin/holidays/${x.date}`, { method: 'DELETE' }); await reload(); }) }, '移除'))), ''))),
      ...[nextYear - 1, nextYear].map((year) => h('button', { onclick: (ev) => run(ev.target, async () => { const r = await api('/admin/holidays/import', { body: { year } }); await reload(); toast(`已匯入 ${r.count} 天`); }) }, `匯入 ${year}`))));
}

// ---------- 串接 ----------
function drawLinks() {
  const { settings: s, google: g, mails, telegram: t } = info;
  const reload = async () => { await loadInfo(); drawLinks(); };
  const ok = (on, text) => h('span', { class: `badge ${on ? 'paid' : 'pending'}` }, text);
  const cal = h('textarea', { name: 'extra', rows: 3, value: s.extra_calendars, placeholder: 'xxxx@group.calendar.google.com' });
  $('#links').replaceChildren(
    panel('Telegram', !t ? h('div', { class: 'stack' },
      h('ol', { class: 'rules' }, h('li', {}, '在 Telegram 搜尋 @BotFather，傳送 /newbot，依指示取名'), h('li', {}, '複製它給您的 Token，貼到下面'), h('li', {}, '按「連接」後，再依畫面開啟機器人')),
      h('form', { class: 'row', onsubmit: (ev) => { ev.preventDefault(); const f = ev.target; run($('button', f), async () => { await api('/admin/telegram', { body: { token: f.elements.token.value } }); await reload(); }); } },
        h('input', { name: 'token', type: 'password', autocomplete: 'off', required: true, placeholder: '123456789:ABC…', 'aria-label': 'Bot Token', style: 'max-width:420px' }), h('button', { class: 'primary' }, '連接')))
      : !t.connected ? h('div', { class: 'stack' }, h('p', {}, `機器人 @${t.bot} 已設定，最後一步：打開它並按「開始」。要傳到群組，請選第二個。`),
        h('div', { class: 'row' }, h('a', { class: 'button primary', target: '_blank', rel: 'noopener', href: `https://t.me/${t.bot}?start=${t.code}` }, '傳給我自己'), h('a', { class: 'button', target: '_blank', rel: 'noopener', href: `https://t.me/${t.bot}?startgroup=${t.code}` }, '傳到群組'), h('button', { onclick: (ev) => run(ev.target, reload) }, '我按好了')))
        : h('p', {}, `@${t.bot} 會把新登記、付款回報、留言與回信傳給「${t.chat_name}」。回覆訊息就會寄信給對方，付款可直接按「確認入帳」。`),
      ok(t?.connected, t?.connected ? '已連接' : '未連接'),
      t?.connected ? h('button', { onclick: (ev) => run(ev.target, async () => { await api('/admin/telegram/test', { body: {} }); toast('已傳送測試訊息'); }) }, '測試') : null,
      t ? h('button', { class: 'danger', onclick: (ev) => { if (confirm('確定中斷 Telegram？')) run(ev.target, async () => { await api('/admin/telegram', { method: 'DELETE' }); await reload(); }); } }, '中斷') : null),
    panel('Google 日曆', h('div', { class: 'stack' },
      h('p', {}, !g.ready ? '尚未連接。' : g.error ? h('span', { class: 'bad' }, g.error) : `每 5 分鐘自動同步，上次 ${g.last_sync ? stamp(g.last_sync) : '—'}`),
      h('form', { class: 'stack', onsubmit: (ev) => { ev.preventDefault(); run($('button', ev.target), async () => { await api('/admin/settings', { method: 'PUT', body: { extra_calendars: cal.value } }); await api('/admin/sync', { body: {} }); toast('已儲存並同步'); await reload(); await refresh(); }); } },
        h('label', {}, '其他也要佔用時段的日曆 ID（一行一個）', cal), h('p', { class: 'small muted' }, '在 Google 日曆的「設定 → 該日曆 → 整合日曆」可以找到日曆 ID。登記的新時段仍寫入主要日曆。'), h('div', {}, h('button', {}, '儲存並同步')))),
      ok(g.ready && !g.error, !g.ready ? '未連接' : g.error ? '有問題' : '正常')),
    panel('寄信', h('div', { class: 'stack' }, h('p', {}, `通知寄到 ${s.admin_email || '（未設定）'}；借用者回信寄到 ${s.reply_to || '寄件的 Google 帳號'}`),
      mails.length ? table(['收件人', '主旨', '錯誤'], mails.map((m) => tr(null, m.recipient, m.subject, m.error)), '') : null),
      h('button', { onclick: (ev) => run(ev.target, async () => { await api('/admin/test-mail', { body: {} }); toast('測試信已寄出'); }) }, '寄測試信'),
      mails.length ? h('button', { onclick: (ev) => run(ev.target, async () => { await api('/admin/mails/retry', { body: {} }); toast('已重新排程'); await reload(); }) }, '重寄失敗的信') : null));
}

// ---------- 進入點 ----------
const PAGES = {
  home: ['總覽', drawHome], calendar: ['日曆', drawCalendar], bookings: ['借用列表', drawBookings], payments: ['付款', drawPayments], inbox: ['訊息', drawInbox],
  templates: ['寄信範本', () => loadInfo().then(drawTemplates)], links: ['串接', () => loadInfo().then(drawLinks)], settings: ['設定', () => loadInfo().then(drawSettings)],
};
function show(name) {
  tab = name;
  for (const b of document.querySelectorAll('[data-tab]')) { if (b.dataset.tab === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
  for (const id of Object.keys(PAGES)) $(`#${id}`).hidden = id !== name;
  $('#page-title').textContent = PAGES[name][0];
  document.body.classList.remove('menu-open');
  history.replaceState(null, '', `#${name}`);
  scrollTo(0, 0);
  Promise.resolve(PAGES[name][1]()).catch(fail);
}
function showLogin() { if (dialog.open) dialog.close(); $('#app').hidden = true; $('#login').hidden = false; }
async function enter() {
  await loadInfo();
  $('#login').hidden = true; $('#app').hidden = false;
  show(location.hash.slice(1) in PAGES ? location.hash.slice(1) : 'home');
  await Promise.all([drawPayments(), drawInbox()]);
}
for (const b of document.querySelectorAll('[data-tab]')) b.onclick = () => show(b.dataset.tab);
$('#login form').onsubmit = (ev) => { ev.preventDefault(); const f = ev.target; busy($('button', f), async () => { try { await api('/admin/login', { body: { password: f.elements.password.value } }); f.reset(); await enter(); } catch (e) { toast(e.message, true); } }); };
$('#logout').onclick = (ev) => run(ev.target, async () => { await api('/admin/logout', { body: {} }); location.reload(); });
$('#add').onclick = () => { const d = addDays(dateOf(Date.now()), 1); openNew(at(d, 19 * 60), at(d, 22 * 60)); };
$('#sync').onclick = (ev) => run(ev.target, async () => { try { await api('/admin/sync', { body: {} }); toast('同步完成'); } finally { await loadInfo(); await refresh(); } });
$('#menu').onclick = () => document.body.classList.toggle('menu-open');
$('#shade').onclick = () => document.body.classList.remove('menu-open');
$('#search').onsubmit = (ev) => { ev.preventDefault(); query = ev.target.elements.q.value.trim(); run($('button', ev.target), async () => show('bookings')); };
// 後台常開著：每分鐘更新一次；正在編輯時不動畫面
setInterval(() => { if (!document.hidden && !$('#app').hidden && !dialog.open) refresh().catch(fail); }, 60_000);
enter().catch((e) => { showLogin(); if (e.status !== 401) toast(e.message, true); });
