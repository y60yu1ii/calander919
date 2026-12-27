import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, formatRange, quote } from '../public/shared.js';

const rates = { weekday: 1000, holiday: 1200 };
const amount = (date, hours, holidays = []) => quote(at(date, 540), at(date, 540 + hours * 60), rates, (d) => holidays.includes(d)).amount;

test('平日：每滿 3 小時按 2 小時計', () => {
  for (const [h, want] of [[1, 1000], [1.5, 1500], [2, 2000], [2.5, 2000], [3, 2000], [4, 3000], [5, 4000], [6, 4000], [7, 5000], [9, 6000]])
    assert.equal(amount('2027-01-04', h), want, `${h} 小時`);
});
test('假日：六日與國定假日 1200', () => {
  assert.equal(amount('2027-01-02', 1), 1200);
  assert.equal(amount('2027-01-03', 3), 2400);
  assert.equal(amount('2027-06-09', 4, ['2027-06-09']), 3600);
  assert.equal(amount('2027-06-09', 4), 3000);
});
test('借更久不會更便宜', () => {
  for (let h = 0.5; h < 14; h += 0.5) assert.ok(amount('2027-01-04', h + 0.5) >= amount('2027-01-04', h));
});
test('時段文字以台北時間呈現', () => {
  assert.equal(formatRange(at('2027-01-02', 1140), at('2027-01-02', 1320)), '2027/01/02（六） 19:00–22:00');
});
