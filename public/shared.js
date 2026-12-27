// 前端與 Worker 共用：台北時間換算與計費規則（只有這一份）
const TZ_OFFSET = 8 * 3600_000; // 台灣沒有日光節約時間

/** @param {number} ms @returns {string} YYYY-MM-DD */
export const dateOf = (ms) => new Date(ms + TZ_OFFSET).toISOString().slice(0, 10);
/** @param {number} ms @returns {string} HH:MM */
export const timeOf = (ms) => new Date(ms + TZ_OFFSET).toISOString().slice(11, 16);
/** @param {string} date @param {number} minutes 從 00:00 起算的分鐘 @returns {number} */
export const at = (date, minutes) => Date.parse(`${date}T00:00:00+08:00`) + minutes * 60_000;
/** @param {string} date @param {number} days @returns {string} */
export const addDays = (date, days) => dateOf(at(date, days * 1440));
/** @param {string} date @returns {number} 0 = 週日 */
export const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
/** @param {string} hhmm @returns {number} */
export const toMinutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
/** @param {number} m @returns {string} */
export const fromMinutes = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** @param {number} start @param {number} end @returns {string} */
export function formatRange(start, end) {
  const d = dateOf(start), e = dateOf(end);
  const day = (/** @type {string} */ x) => `${x.replaceAll('-', '/')}（${'日一二三四五六'[weekday(x)]}）`;
  if (e === d) return `${day(d)} ${timeOf(start)}–${timeOf(end)}`;
  if (end === at(addDays(d, 1), 0)) return `${day(d)} ${timeOf(start)}–24:00`;
  return `${day(d)} ${timeOf(start)} – ${day(e)} ${timeOf(end)}`;
}

/** @param {number} n @returns {string} */
export const money = (n) => `NT$${n.toLocaleString('en-US')}`;

/**
 * 每滿 3 小時按 2 小時計；不足 3 小時的部分照實際時數，但最多算 2 小時，
 * 避免借 2.5 小時反而比 3 小時貴。
 * @param {number} minutes @returns {number} 計費分鐘數
 */
export const billableMinutes = (minutes) => Math.floor(minutes / 180) * 120 + Math.min(minutes % 180, 120);

/**
 * @param {number} start @param {number} end
 * @param {{weekday:number, holiday:number}} rates
 * @param {(date:string)=>boolean} isHoliday 是否為國定假日（六日自動判斷）
 * @returns {{holiday:boolean, rate:number, minutes:number, billable:number, amount:number}}
 */
export function quote(start, end, rates, isHoliday) {
  const date = dateOf(start);
  const holiday = [0, 6].includes(weekday(date)) || isHoliday(date);
  const rate = holiday ? rates.holiday : rates.weekday;
  const minutes = Math.round((end - start) / 60_000);
  const billable = billableMinutes(minutes);
  return { holiday, rate, minutes, billable, amount: Math.round((rate * billable) / 60) };
}
