import { $, api, busy, h, hours, saveTokens } from './lib.js';
import { addDays, at, dateOf, formatRange, fromMinutes, money, quote, toMinutes, weekday } from './shared.js';

const STEP = 30;
const today = dateOf(Date.now());
let config, holidays, busyList = [], month = today.slice(0, 7), date = null, start = null, end = null;

const isHoliday = (d) => holidays.has(d) || [0, 6].includes(weekday(d));
const price = (s, e) => quote(s, e, { weekday: config.rate_weekday, holiday: config.rate_holiday }, (d) => holidays.has(d));
const free = (s, e) => !busyList.some((b) => b.start < e && b.end > s);
const pressed = (on) => (on ? 'true' : 'false');

async function loadMonth() {
  const first = `${month}-01`;
  const wanted = month;
  const list = await api(`/busy?from=${first}&to=${addDays(first, 31)}`);
  if (wanted !== month) return; // 使用者已切到別的月份
  busyList = list;
  drawMonth();
}

function drawMonth() {
  const first = `${month}-01`, last = addDays(today, config.max_days);
  const [open, close] = [toMinutes(config.open), toMinutes(config.close)];
  $('#month-title').textContent = `${Number(month.slice(0, 4))} 年 ${Number(month.slice(5))} 月`;
  $('#prev').disabled = month <= today.slice(0, 7);
  $('#next').disabled = month >= last.slice(0, 7);
  const cells = [...'日一二三四五六'].map((d) => h('span', { class: 'dow' }, d));
  for (let i = 0; i < weekday(first); i++) cells.push(h('span'));
  for (let d = first; d.startsWith(month); d = addDays(d, 1)) {
    const a = at(d, open), z = at(d, close);
    const segments = busyList.filter((b) => b.start < z && b.end > a).map((b) => {
      const s = Math.max(b.start, a), e = Math.min(b.end, z);
      return h('i', { style: `left:${((s - a) / (z - a)) * 100}%;width:${((e - s) / (z - a)) * 100}%` });
    });
    const label = `${Number(d.slice(5, 7))} 月 ${Number(d.slice(8))} 日${holidays.get(d) ? ` ${holidays.get(d)}` : ''}${segments.length ? '，部分時段已借出' : ''}`;
    cells.push(h('button', {
      type: 'button', class: `day${isHoliday(d) ? ' holiday' : ''}`, 'aria-pressed': pressed(d === date), 'aria-label': label, title: holidays.get(d),
      disabled: d < today || d > last, onclick: () => { date = d; start = end = null; drawMonth(); drawTimes(); },
    }, String(Number(d.slice(8))), h('span', { class: 'bar' }, segments)));
  }
  $('#month').replaceChildren(...cells);
}

function drawTimes() {
  const box = $('#times');
  if (!date) return box.replaceChildren(h('p', { class: 'muted' }, '請先選擇日期。')), drawSummary();
  const open = toMinutes(config.open), close = toMinutes(config.close), min = config.min_minutes;
  const starts = [], ends = [];
  for (let m = open; m + min <= close; m += STEP) {
    const s = at(date, m);
    starts.push(h('button', {
      type: 'button', 'aria-pressed': pressed(s === start), disabled: s < Date.now() || !free(s, s + min * 60_000),
      onclick: () => { start = s; end = null; drawTimes(); },
    }, fromMinutes(m)));
  }
  if (start) {
    for (let e = start + min * 60_000; e <= at(date, close) && free(start, e); e += STEP * 60_000) {
      const q = price(start, e);
      ends.push(h('button', { type: 'button', 'aria-pressed': pressed(e === end), onclick: () => { end = e; drawTimes(); } },
        fromMinutes((e - at(date, 0)) / 60_000), h('small', {}, hours(q.minutes)), h('small', {}, money(q.amount))));
    }
  }
  const none = starts.every((b) => b.disabled);
  box.replaceChildren(
    h('h2', {}, '開始時間'),
    none ? h('p', { class: 'muted' }, '這天已沒有可借用的時段，請改選其他日期。') : h('div', { class: 'chips' }, starts),
    ...(start ? [h('h2', {}, '結束時間'), h('div', { class: 'chips ends' }, ends)] : []),
  );
  drawSummary();
}

function drawSummary() {
  const box = $('#summary'), submit = $('#submit');
  submit.disabled = !end;
  if (!end) {
    submit.textContent = '請先選擇時段';
    return box.replaceChildren();
  }
  const q = price(start, end);
  submit.textContent = '確認登記';
  box.replaceChildren(
    h('div', { class: 'total' }, h('span', {}, formatRange(start, end)), h('b', {}, money(q.amount))),
    h('p', { class: 'small muted' }, `${q.holiday ? '假日' : '平日'}每小時 ${money(q.rate)}，借用 ${hours(q.minutes)}${q.billable < q.minutes ? `，優惠後以 ${hours(q.billable)}計費` : ''}`),
  );
}

$('#prev').onclick = () => move(-1);
$('#next').onclick = () => move(1);
function move(n) {
  month = addDays(`${month}-01`, n > 0 ? 32 : -1).slice(0, 7);
  date = start = end = null;
  busyList = [];
  drawMonth(); drawTimes();
  loadMonth().catch(showError);
}
const showError = (e) => { $('#error').textContent = e.message; $('#error').hidden = false; };

$('#form').onsubmit = (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const data = Object.fromEntries(new FormData(form));
  $('#error').hidden = true;
  busy($('#submit'), async () => {
    try {
      const { token } = await api('/bookings', { body: { ...data, start, end, amount: price(start, end).amount } });
      saveTokens([token]);
      const { title, name, phone, email } = data;
      try { localStorage.setItem('contact', JSON.stringify({ title, name, phone, email })); } catch { /* 無痕模式 */ }
      location.href = `/my#${token}`;
    } catch (e) {
      showError(e);
      if (e.conflict) { start = end = null; await loadMonth().catch(() => {}); drawTimes(); }
    }
  }).then(() => { $('#submit').disabled = !end; });
};

try {
  config = await api('/config');
  holidays = new Map(config.holidays.map((x) => [x.date, x.name]));
  $('#venue').textContent = config.venue;
  $('#address').textContent = config.address;
  $('#rates').textContent = `平日每小時 ${money(config.rate_weekday)}，假日每小時 ${money(config.rate_holiday)}。每滿 3 小時只算 2 小時。`;
  try {
    for (const [k, v] of Object.entries(JSON.parse(localStorage.getItem('contact')) ?? {})) $('#form').elements[k].value ||= v;
  } catch { /* 沒有存過 */ }
  drawTimes();
  await loadMonth();
} catch (e) { showError(e); }
