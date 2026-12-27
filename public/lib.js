export const $ = (sel, root = document) => root.querySelector(sel);

/** 建立元素；文字一律走 textContent，不會有 HTML 注入 */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export async function api(path, { method, body, form } = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method: method ?? (body || form ? 'POST' : 'GET'),
      headers: body ? { 'content-type': 'application/json' } : {},
      body: form ?? (body && JSON.stringify(body)),
    });
  } catch { throw new Error('網路連線失敗，請檢查網路後再試'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || '系統忙碌中，請稍後再試'), { status: res.status, conflict: data.conflict });
  return data;
}

/** 執行期間停用按鈕，避免重複送出 */
export async function busy(button, fn) {
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try { return await fn(); } finally { button.disabled = false; button.removeAttribute('aria-busy'); }
}

let timer;
export function toast(message, bad = false) {
  let el = $('#toast');
  if (!el) document.body.append((el = h('div', { id: 'toast', role: 'status' })));
  // 對話框在最上層，提示要放進去才看得到
  (document.querySelector('dialog[open]') ?? document.body).append(el);
  el.textContent = message;
  el.className = bad ? 'show bad' : 'show';
  clearTimeout(timer);
  timer = setTimeout(() => { el.className = ''; }, bad ? 6000 : 3000);
}

const KEY = 'my-bookings';
export const savedTokens = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch { return []; } };
export const saveTokens = (tokens) => { try { localStorage.setItem(KEY, JSON.stringify([...new Set([...savedTokens(), ...tokens])].slice(-100))); } catch { /* 無痕模式 */ } };

export const STATUS = { pending: '待付款', reported: '待確認入帳', paid: '已確認', active: '不開放', cancelled: '已取消', expired: '逾期釋出' };
export const hours = (min) => `${min / 60} 小時`;
