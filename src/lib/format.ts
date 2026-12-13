export const PNG_TZ = 'Pacific/Port_Moresby';

/** Format an amount in PNG Kina, e.g. K25.00 */
export function kina(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  return `${sign}K${Math.abs(n).toLocaleString('en-PG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const dtf = new Intl.DateTimeFormat('en-GB', {
  timeZone: PNG_TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
});
const df = new Intl.DateTimeFormat('en-GB', { timeZone: PNG_TZ, day: '2-digit', month: 'short', year: 'numeric' });
const tf = new Intl.DateTimeFormat('en-GB', { timeZone: PNG_TZ, hour: '2-digit', minute: '2-digit', hour12: false });

/** Customer-facing price in PNG Kina, e.g. "PGK 25.00" */
export function pgk(value: number | string | null | undefined): string {
  const k = kina(value);
  return k === '—' ? k : k.replace(/^(-?)K/, '$1PGK ');
}

/** Date-time in PNG time, e.g. "26 Nov, 14:05" */
export function pngDateTime(iso: string | null | undefined): string {
  return iso ? dtf.format(new Date(iso)) : '—';
}
export function pngDate(iso: string | null | undefined): string {
  return iso ? df.format(new Date(iso)) : '—';
}
export function pngTime(iso: string | null | undefined): string {
  return iso ? tf.format(new Date(iso)) : '—';
}

/** Today's date in PNG as YYYY-MM-DD. */
export function pngToday(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: PNG_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  return parts; // en-CA gives YYYY-MM-DD
}

/**
 * Convert a PNG-local date + time (from <input type="date"> / "time") to an ISO
 * UTC timestamp. PNG is UTC+10 with no daylight saving.
 */
export function pngLocalToIso(date: string, time: string): string {
  return new Date(`${date}T${time}:00+10:00`).toISOString();
}

/** ISO -> value for <input type="datetime-local"> in PNG time. */
export function isoToPngLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() + 10 * 3600000);
  return d.toISOString().slice(0, 16);
}
/** <input type="datetime-local"> value (PNG time) -> ISO UTC */
export function pngLocalInputToIso(v: string): string | null {
  if (!v) return null;
  return new Date(`${v}:00+10:00`).toISOString();
}

/** Normalise a PNG phone number to digits with 675 country code (mirrors DB normalize_phone). */
export function normalizePhone(input: string): string | null {
  let d = (input || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 7 || d.length === 8) d = '675' + d;
  if (d.length < 7 || d.length > 15) return null;
  return d;
}

/** Pretty-print a normalised PNG number: 67571234567 -> +675 7123 4567 */
export function displayPhone(p: string | null | undefined): string {
  if (!p) return '—';
  if (p.startsWith('675') && p.length === 11) return `+675 ${p.slice(3, 7)} ${p.slice(7)}`;
  if (p.startsWith('675') && p.length === 10) return `+675 ${p.slice(3, 6)} ${p.slice(6)}`;
  return p;
}

export function waLink(phoneDigits: string | null | undefined, text: string): string {
  const base = phoneDigits ? `https://wa.me/${phoneDigits.replace(/\D/g, '')}` : 'https://wa.me/';
  return `${base}?text=${encodeURIComponent(text)}`;
}

export function uuid(): string {
  const c: Crypto | undefined = typeof crypto !== 'undefined' ? crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // Fallback for older Android WebViews without randomUUID
  const b = new Uint8Array(16);
  if (c) c.getRandomValues(b); else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
