import { describe, expect, it } from 'vitest';
import { displayPhone, kina, normalizePhone, pngLocalToIso, isoToPngLocalInput, pngLocalInputToIso } from './format';
import { toCsv } from './csv';

describe('normalizePhone (mirrors DB normalize_phone)', () => {
  it('adds PNG country code to 8-digit mobiles', () => expect(normalizePhone('7123 4567')).toBe('67571234567'));
  it('handles +675 and dashes', () => expect(normalizePhone('+675 7123-4567')).toBe('67571234567'));
  it('handles 00 international prefix', () => expect(normalizePhone('0067571234567')).toBe('67571234567'));
  it('handles 7-digit landlines', () => expect(normalizePhone('325 1234')).toBe('6753251234'));
  it('rejects junk', () => expect(normalizePhone('12')).toBeNull());
});

describe('formatting', () => {
  it('formats kina', () => {
    expect(kina(25)).toBe('K25.00');
    expect(kina('1500.5')).toBe('K1,500.50');
    expect(kina(null)).toBe('—');
  });
  it('displays phone', () => expect(displayPhone('67571234567')).toBe('+675 7123 4567'));
  it('converts PNG local time to UTC (UTC+10)', () => {
    expect(pngLocalToIso('2026-12-01', '08:30')).toBe('2026-11-30T22:30:00.000Z');
  });
  it('round-trips datetime-local inputs', () => {
    const iso = '2026-11-30T22:30:00.000Z';
    expect(isoToPngLocalInput(iso)).toBe('2026-12-01T08:30');
    expect(pngLocalInputToIso('2026-12-01T08:30')).toBe(iso);
  });
});

describe('csv', () => {
  it('escapes quotes, commas and newlines and guards formula injection', () => {
    const csv = toCsv([{ a: 'x,y', b: 'say "hi"', c: '=1+1', d: 5 }]);
    expect(csv).toBe('a,b,c,d\r\n"x,y","say ""hi""",\'=1+1,5');
  });
});

import { safeNext } from '../pages/Login';
describe('login redirect safety', () => {
  it('allows internal paths only', () => {
    expect(safeNext('/admin/bookings')).toBe('/admin/bookings');
    expect(safeNext('//evil.com')).toBeNull();
    expect(safeNext('/\\evil.com')).toBeNull();
    expect(safeNext('https://evil.com')).toBeNull();
    expect(safeNext(null)).toBeNull();
  });
});

import { pgk } from './format';
describe('pgk', () => {
  it('formats customer prices in PNG Kina', () => {
    expect(pgk(25)).toBe('PGK 25.00');
    expect(pgk(1500.5)).toBe('PGK 1,500.50');
    expect(pgk(null)).toBe('—');
  });
});
