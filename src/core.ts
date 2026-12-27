import { quote as price } from '../public/shared.js';
import { type Template, TEMPLATES } from './templates';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  LOGIN_LIMIT: RateLimit;
  PUBLIC_LIMIT: RateLimit;
  ADMIN_PASSWORD?: string;
  GAS_URL?: string;
  GAS_SECRET?: string;
  /** 測試用；預設為官方 API */
  TELEGRAM_API?: string;
}

export type Status = 'pending' | 'reported' | 'paid' | 'active' | 'cancelled' | 'expired';
export type Actor = 'user' | 'admin' | 'google' | 'system';

export interface Booking {
  id: string; code: string; token: string;
  kind: 'booking' | 'block'; source: 'web' | 'admin' | 'google'; status: Status;
  title: string; name: string; email: string; phone: string; note: string; admin_note: string;
  start_at: number; end_at: number;
  amount: number; due_at: number | null; last5: string;
  reported_at: number | null; paid_at: number | null; refunded_at: number | null;
  time_set_at: number; gcal_id: string; gcal_updated: string; dirty: number; rev: number; created_at: number;
}

/** 會佔用時段的狀態 */
export const LIVE = `status IN ('pending','reported','paid','active')`;
export const isLive = (b: Booking) => ['pending', 'reported', 'paid', 'active'].includes(b.status);

export const DEFAULTS = {
  site_url: '',
  venue: '微行星聲樂藝術空間',
  address: '北平二街',
  admin_email: '',
  contact: '',
  reply_to: '',
  extra_calendars: '',
  rate_weekday: 1000,
  rate_holiday: 1200,
  open: '08:00',
  close: '22:00',
  min_minutes: 60,
  max_days: 180,
  hold_hours: 48,
  bank_name: '',
  bank_account: '',
  bank_holder: '',
  rules: '使用前請先向一樓管理員領取鑰匙，並登記進出時間\n使用完畢後，離開前請將門鎖好\n鎖門後將鑰匙歸還一樓管理員，並登記離開時間',
};
export type Settings = typeof DEFAULTS & { templates: Record<string, Template> };

export async function getSettings(env: Env): Promise<Settings> {
  const [settings, custom] = await env.DB.batch<Record<string, string>>([
    env.DB.prepare('SELECT key, value FROM settings'), env.DB.prepare('SELECT kind, subject, body FROM templates'),
  ]);
  const saved = Object.fromEntries(settings.results.filter((r) => r.key in DEFAULTS).map((r) => [r.key, JSON.parse(r.value)]));
  const templates: Record<string, Template> = { ...TEMPLATES };
  for (const { kind, subject, body } of custom.results) if (kind in TEMPLATES) templates[kind] = { subject, body };
  return { ...DEFAULTS, ...saved, templates };
}

export async function quoteFor(env: Env, s: Settings, start: number, end: number) {
  const { results } = await env.DB.prepare('SELECT date FROM holidays').all<{ date: string }>();
  const days = new Set(results.map((r) => r.date));
  return price(start, end, { weekday: s.rate_weekday, holiday: s.rate_holiday }, (d: string) => days.has(d));
}

export class Fail extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503, message: string, public extra: object = {}) { super(message); }
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export const randomHex = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
export const sha256 = async (s: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
export const newCode = () => {
  const abc = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  return [...crypto.getRandomValues(new Uint8Array(6))].map((x) => abc[x % abc.length]).join('');
};

export const log = (env: Env, id: string, actor: Actor, text: string) =>
  env.DB.prepare('INSERT INTO history (booking_id, at, actor, text) VALUES (?, ?, ?, ?)').bind(id, Date.now(), actor, text);

export async function findBooking(env: Env, column: 'id' | 'token', value: string): Promise<Booking> {
  const b = await env.DB.prepare(`SELECT * FROM bookings WHERE ${column} = ?`).bind(value).first<Booking>();
  if (!b) throw new Fail(404, '找不到這筆借用');
  return b;
}

/** 付款期限：保留 hold_hours，但不晚於開始時間 */
export const dueAt = (s: Settings, start: number, now = Date.now()) =>
  s.hold_hours > 0 ? Math.min(now + s.hold_hours * 3600_000, Math.max(start, now)) : null;
