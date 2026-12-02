import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { latestNotice, parseNotice, parsePrice, type IcccPost } from './iccc';

const posts: IcccPost[] = JSON.parse(fs.readFileSync(new URL('./fixtures/iccc-posts.json', import.meta.url), 'utf8'));
const byMonth = (m: string) => posts.filter((p) => parseNotice(p)?.month === m).map((p) => parseNotice(p)!);

describe('parsePrice', () => {
  it('reads kina and toea', () => {
    expect(parsePrice('K6.19')).toBe(6.19);
    expect(parsePrice('426.65')).toBe(4.2665);
    expect(parsePrice('+K1.14')).toBe(1.14);
    expect(parsePrice('Petrol')).toBeNull();
  });
});

// Pump prices motorists actually paid in Port Moresby, read by hand from each ICCC notice.
const EXPECTED: Record<string, [number, number]> = {
  '2026-11': [6.19, 6.69], '2026-10': [5.90, 5.90], '2026-09': [4.90, 4.90], '2026-08': [4.39, 4.44],
  '2026-07': [4.39, 4.44], '2026-06': [4.39, 4.44], '2026-05': [4.39, 4.44], '2026-03': [4.3987, 4.4467],
  '2026-02': [4.2665, 4.2303], '2026-01': [4.3839, 4.2035], '2025-12': [4.4207, 4.3773], '2025-11': [4.3569, 4.2411],
  '2025-10': [4.4214, 4.2444], '2025-09': [4.2942, 4.0792], '2025-08': [4.2841, 4.1996],
};

describe('ICCC notices (16 real posts, Aug 2025 – Nov 2026)', () => {
  it('every notice is parsed', () => {
    for (const p of posts) expect(parseNotice(p), p.title).not.toBeNull();
  });
  for (const [month, [petrol, diesel]] of Object.entries(EXPECTED)) {
    it(`Port Moresby pump price ${month}`, () => {
      for (const n of byMonth(month)) {
        expect(n.portMoresby, `${month}: row "${n.rowLabel}"`).toEqual({ petrol, diesel });
      }
    });
  }
  it('reads the effective date', () => {
    expect(byMonth('2026-11')[0].effectiveFrom).toBe('2026-11-08');
    expect(byMonth('2026-03')[0].effectiveFrom).toBe('2026-03-08');
  });
  it('reads the all-centres average change', () => {
    expect(byMonth('2026-11')[0].otherCentresChange).toEqual({ petrol: 0.2677, diesel: 0.7622 });
    expect(byMonth('2026-01')[0].otherCentresChange).toEqual({ petrol: -0.0314, diesel: -0.1684 });
  });
  it('latest notice is November 2026', () => {
    const n = latestNotice(posts)!;
    expect(n.month).toBe('2026-11');
    expect(n.portMoresby).toEqual({ petrol: 6.19, diesel: 6.69 });
  });
});
