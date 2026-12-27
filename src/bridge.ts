import type { Env } from './core';

/** Google 事件（Apps Script 已整理成固定欄位） */
export interface GEvent { id: string; status: string; title: string; start: number; end: number; updated: string; free: boolean }

export const bridgeReady = (env: Env) => !!(env.GAS_URL && env.GAS_SECRET);

/** 呼叫 Apps Script：日曆讀寫與寄信都經由它，以日曆擁有者的 Google 帳號執行 */
export async function callGoogle<T>(env: Env, action: string, data: object = {}, timeout = 25_000): Promise<T> {
  const res = await fetch(env.GAS_URL!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...data, action, secret: env.GAS_SECRET }),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let out: { ok: boolean; error?: string; data: T };
  try { out = JSON.parse(text); } catch { throw new Error(`Apps Script 回應異常（HTTP ${res.status}），請檢查部署網址與存取權限`); }
  if (!out.ok) throw new Error(out.error || 'Apps Script 執行失敗');
  return out.data;
}
