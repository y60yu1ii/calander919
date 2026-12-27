import { $, api, busy, h, hours, STATUS, toast } from './lib.js';
import { addDays, at, dateOf, formatRange, money, quote, timeOf, toMinutes } from './shared.js';

const COLORS = { pending: '#ffc396', reported: '#1a1a1a', paid: '#b5d5f0', active: '#d3d8dd' };
const LABELS = { ...STATUS, active: '不開放／Google 行程' };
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
  await drawPayments();
}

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
    b.last5 ? h('p', { class: 'note good' }, `轉出帳號末五碼 ${b.last5}，於 ${stamp(b.reported_at)} 回報${b.paid_at ? `，${stamp(b.paid_at)} 確認入帳` : ''}`) : null,
    h('div', { class: 'row' }, actions(b)),
    live ? editor(b) : h('div', { class: 'stack' }, h('p', {}, `${formatRange(b.start_at, b.end_at)}　${money(b.amount)}`), h('p', {}, `${b.name}　${b.phone}　${b.email}`), h('div', {}, h('button', { onclick: () => dialog.close() }, '關閉'))),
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

function drawCalendar() {
  if (calendar) { calendar.updateSize(); return; }
  const s = info.settings;
  const small = matchMedia('(max-width: 700px)').matches;
  const onMove = (x) => moveDialog(x.event.extendedProps.row, x.event.start.getTime(), x.event.end.getTime(), x.revert);
  calendar = new FullCalendar.Calendar($('#cal'), {
    locale: 'zh-tw', timeZone: 'local', initialView: small ? 'timeGridThreeDay' : 'timeGridWeek', firstDay: 1, height: 'auto', nowIndicator: true,
    views: { timeGridThreeDay: { type: 'timeGrid', duration: { days: 3 }, buttonText: '3 天' } },
    headerToolbar: { left: 'prev,next today', center: 'title', right: small ? 'timeGridThreeDay,dayGridMonth' : 'timeGridWeek,dayGridMonth,listMonth' },
    allDaySlot: false, slotMinTime: s.open, slotMaxTime: s.close, slotDuration: '00:30', snapDuration: '00:30', slotLabelFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
    eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false }, dayMaxEvents: 4,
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
        ok(rows.map((b) => ({ id: b.id, title: b.name ? `${b.title}（${b.name}）` : b.title, start: b.start_at, end: b.end_at, color: COLORS[b.status], textColor: b.status === 'reported' ? '#fff' : '#000', extendedProps: { row: b } })));
      } catch (e) { bad(e); fail(e); }
    },
    eventClick: (x) => { x.jsEvent.preventDefault(); openDetail(x.event.id).catch(fail); },
    eventDrop: onMove, eventResize: onMove,
    select: (x) => { calendar.unselect(); if (x.view.type === 'dayGridMonth') openNew(at(localDate(x.start), 19 * 60), at(localDate(x.start), 22 * 60)); else openNew(x.start.getTime(), x.end.getTime()); },
  });
  calendar.render();
  $('#legend').replaceChildren(...Object.entries(COLORS).map(([k, c]) => h('span', {}, h('i', { style: `background:${c}` }), LABELS[k])), h('span', {}, '拖拉空白處可新增，拖拉行程可改期'));
}
const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// ---------- 付款 ----------
let month = dateOf(Date.now()).slice(0, 7);
async function drawPayments() {
  const p = await api(`/admin/payments?month=${month}`);
  $('#count').hidden = !p.reported.length;
  $('#count').textContent = p.reported.length;
  const now = Date.now();
  const item = (b, extra, buttons) => h('div', { class: 'item' },
    h('div', {}, h('button', { class: 'link', onclick: () => openDetail(b.id).catch(fail) }, `${b.name || b.title}　${b.name ? b.title : ''}`),
      h('div', { class: 'small muted' }, `${formatRange(b.start_at, b.end_at)}　${b.code}`), extra ? h('div', { class: 'small' }, extra) : null),
    h('div', { class: 'row' }, h('b', { class: 'sum' }, money(b.amount)), buttons));
  const card = (title, rows, empty, head) => h('div', { class: 'card stack' }, h('div', { class: 'row between' }, h('h2', {}, title), head),
    rows.length ? h('div', { class: 'list' }, rows) : h('p', { class: 'muted' }, empty));
  const main = (b) => actions(b)[b.status === 'cancelled' ? 2 : 0];
  const total = (list) => money(list.reduce((n, b) => n + b.amount, 0));
  $('#payments').replaceChildren(
    card('待確認入帳', p.reported.map((b) => item(b, h('span', {}, '末五碼 ', h('b', {}, b.last5), `　${stamp(b.reported_at)} 回報`), main(b))), '沒有待核對的付款。'),
    ...(p.refund.length ? [card('待退款', p.refund.map((b) => item(b, `${b.phone}　${b.email}`, main(b))), '')] : []),
    card(`未付款${p.pending.length ? `（${total(p.pending)}）` : ''}`, p.pending.map((b) => item(b, b.start_at < now ? h('span', { class: 'bad' }, '已使用但尚未付款') : b.due_at ? `期限 ${stamp(b.due_at)}` : '', main(b))), '沒有未付款的借用。'),
    card(`已入帳 ${total(p.paid)}`, p.paid.map((b) => item(b, `${stamp(b.paid_at)} 確認${b.last5 ? `，末五碼 ${b.last5}` : ''}`)), '這個月還沒有入帳。',
      h('input', { type: 'month', value: month, 'aria-label': '入帳月份', style: 'width:170px', onchange: (ev) => { if (ev.target.value) { month = ev.target.value; drawPayments().catch(fail); } } })));
}

// ---------- 設定 ----------
const GROUPS = [
  ['費用與時段', [['rate_weekday', '平日每小時（元）'], ['rate_holiday', '假日每小時（元）'], ['open', '開放時間（HH:MM）'], ['close', '結束時間（HH:MM）'], ['min_minutes', '最短借用（分鐘）'], ['max_days', '可提前幾天登記'], ['hold_hours', '付款期限（小時，0 為不限）']]],
  ['匯款帳號', [['bank_name', '銀行與代碼'], ['bank_account', '帳號'], ['bank_holder', '戶名']]],
  ['場地與聯絡', [['venue', '場地名稱'], ['address', '地點'], ['contact', '聯絡方式（借用者會看到）'], ['admin_email', '管理者 Email（收新登記與付款通知）'], ['site_url', '網站網址（信件連結用）'], ['rules', '鑰匙與進出須知（一行一項，會寫進提醒信）']]],
];
async function loadInfo() { info = await api('/admin/settings'); drawAlerts(); }
function drawAlerts() {
  const { settings: s, google: g, mails } = info;
  const todo = [
    !g.ready && '尚未連接 Google：日曆不會同步，信件會先排隊、不會寄出。請依 README 設定。',
    g.ready && g.error && `Google 同步發生問題：${g.error}`,
    !s.bank_account && '尚未填寫匯款帳號，借用者看不到付款資訊。',
    !s.admin_email && '尚未填寫管理者 Email，收不到新登記與付款通知。',
    mails.length > 0 && `有 ${mails.length} 封信寄送失敗或重試中，詳見設定頁。`,
  ].filter(Boolean);
  $('#alerts').replaceChildren(...(todo.length ? [h('div', { class: 'note' }, todo.map((t) => h('p', {}, t)))] : []));
}
function drawSettings() {
  const { settings: s, google: g, holidays, mails } = info;
  const save = h('button', { class: 'primary' }, '儲存設定');
  const form = h('form', { class: 'stack', onsubmit: (ev) => {
    ev.preventDefault();
    const body = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, typeof s[k] === 'number' ? Number(v) : v]));
    run(save, async () => { await api('/admin/settings', { method: 'PUT', body }); await loadInfo(); drawSettings(); toast('設定已儲存'); });
  } }, GROUPS.map(([title, fields]) => h('div', { class: 'card stack' }, h('h2', {}, title), h('div', { class: 'fields' }, fields.map(([k, label]) =>
    k === 'rules' ? h('label', { class: 'wide' }, label, h('textarea', { name: k, rows: 4, value: s[k] })) : field(label, k, s[k], typeof s[k] === 'number' ? { type: 'number', min: '0', required: true } : {}))))), h('div', {}, save));
  const reload = async () => { await loadInfo(); drawSettings(); };
  const nextYear = Number(dateOf(Date.now()).slice(0, 4)) + 1;
  $('#settings').replaceChildren(form,
    h('div', { class: 'card stack' }, h('div', {}, h('h2', {}, '國定假日'), h('p', { class: 'small muted' }, '六、日自動以假日計費，這裡只需列出平日放假的日期。')),
      h('form', { class: 'row', onsubmit: (ev) => { ev.preventDefault(); const f = ev.target.elements; run($('button', ev.target), async () => { await api('/admin/holidays', { body: { date: f.date.value, name: f.name.value } }); await reload(); }); } },
        h('input', { type: 'date', name: 'date', required: true, 'aria-label': '日期', style: 'width:170px' }), h('input', { name: 'name', placeholder: '名稱', 'aria-label': '名稱', style: 'width:150px' }), h('button', {}, '新增')),
      h('div', { class: 'row' }, [nextYear - 1, nextYear].map((year) => h('button', { onclick: (ev) => run(ev.target, async () => { const r = await api('/admin/holidays/import', { body: { year } }); await reload(); toast(`已匯入 ${r.count} 天`); }) }, `匯入 ${year} 年`))),
      h('details', {}, h('summary', {}, `已設定 ${holidays.length} 天`), h('div', { class: 'list' }, holidays.map((x) => h('div', { class: 'item' }, `${x.date}　${x.name}`, h('button', { class: 'danger', onclick: (ev) => run(ev.target, async () => { await api(`/admin/holidays/${x.date}`, { method: 'DELETE' }); await reload(); }) }, '移除')))))),
    h('div', { class: 'card stack' }, h('h2', {}, 'Google 日曆與寄信'),
      h('p', {}, !g.ready ? '尚未連接。' : g.error ? h('span', { class: 'bad' }, g.error) : `運作正常，上次同步 ${g.last_sync ? stamp(g.last_sync) : '—'}`),
      h('div', { class: 'row' }, h('button', { onclick: (ev) => run(ev.target, async () => { await api('/admin/test-mail', { body: {} }); toast('測試信已寄出'); }) }, '寄測試信給管理者'),
        mails.length ? h('button', { onclick: (ev) => run(ev.target, async () => { await api('/admin/mails/retry', { body: {} }); toast('已重新排程'); await reload(); }) }, '重寄失敗的信') : null),
      mails.length ? h('ul', { class: 'small' }, mails.map((m) => h('li', {}, `${m.recipient}：${m.subject}（${m.error}）`))) : null));
}

// ---------- 進入點 ----------
function show(name) {
  tab = name;
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const id of ['calendar', 'payments', 'settings']) $(`#${id}`).hidden = id !== name;
  history.replaceState(null, '', `#${name}`);
  if (name === 'calendar') drawCalendar();
  if (name === 'payments') drawPayments().catch(fail);
  if (name === 'settings') loadInfo().then(drawSettings).catch(fail);
}
function showLogin() { if (dialog.open) dialog.close(); $('#app').hidden = true; $('#login').hidden = false; }
async function enter() {
  await loadInfo();
  $('#login').hidden = true; $('#app').hidden = false;
  show(['payments', 'settings'].includes(location.hash.slice(1)) ? location.hash.slice(1) : 'calendar');
  await drawPayments();
}
for (const b of document.querySelectorAll('[data-tab]')) b.onclick = () => show(b.dataset.tab);
$('#login form').onsubmit = (ev) => { ev.preventDefault(); const f = ev.target; busy($('button', f), async () => { try { await api('/admin/login', { body: { password: f.elements.password.value } }); f.reset(); await enter(); } catch (e) { toast(e.message, true); } }); };
$('#logout').onclick = (ev) => run(ev.target, async () => { await api('/admin/logout', { body: {} }); location.reload(); });
$('#add').onclick = () => { const d = addDays(dateOf(Date.now()), 1); openNew(at(d, 19 * 60), at(d, 22 * 60)); };
$('#sync').onclick = (ev) => run(ev.target, async () => { try { await api('/admin/sync', { body: {} }); toast('同步完成'); } finally { await loadInfo(); await refresh(); } });
$('#search').onsubmit = (ev) => {
  ev.preventDefault();
  run($('button', ev.target), async () => {
    const rows = await api(`/admin/search?q=${encodeURIComponent(ev.target.elements.q.value.trim())}`);
    dialog.replaceChildren(h('div', { class: 'stack' }, h('div', { class: 'row between' }, h('h2', {}, `搜尋結果（${rows.length}）`), h('button', { onclick: () => dialog.close() }, '關閉')),
      h('div', { class: 'list' }, rows.map((b) => h('div', { class: 'item' }, h('div', {}, h('button', { class: 'link', onclick: () => openDetail(b.id).catch(fail) }, `${b.title}　${b.name}`), h('div', { class: 'small muted' }, formatRange(b.start_at, b.end_at))), h('span', { class: `badge ${b.status}` }, LABELS[b.status]))))));
    dialog.showModal();
  });
};
// 後台常開著：每分鐘更新一次；正在編輯時不動畫面
setInterval(() => { if (!document.hidden && !$('#app').hidden && !dialog.open && tab !== 'settings') refresh().catch(fail); }, 60_000);
enter().catch((e) => { showLogin(); if (e.status !== 401) toast(e.message, true); });
