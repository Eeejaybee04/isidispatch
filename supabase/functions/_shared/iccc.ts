// Reader for ICCC (Independent Consumer & Competition Commission, PNG) monthly
// fuel price notices, published as WordPress posts on iccc.gov.pg.
//
// Each notice has a Port Moresby table (Petrol / Diesel / Kerosene columns)
// whose rows mix this month's pump price, last month's price, unsubsidised
// prices and changes. We score rows to pick the price motorists actually pay
// this month. Other centres (e.g. Wewak) are only in a scanned PDF, so we read
// ICCC's sentence "Petrol prices will increase by N toea per litre" for all
// other centres instead.
//
// Pure functions only (no network) so they can be unit-tested with real posts.

export interface IcccPost { date: string; link: string; title: string; content: string }
export interface IcccFuelNotice {
  link: string;
  title: string;
  month: string;              // YYYY-MM the notice is for
  effectiveFrom: string;      // YYYY-MM-DD
  portMoresby: { petrol: number; diesel: number }; // Kina per litre
  otherCentresChange: { petrol: number | null; diesel: number | null }; // Kina per litre (+/-)
  rowLabel: string;           // which table row was used (for audit)
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#039;|&rsquo;|&lsquo;/g, "'").replace(/&ndash;|&mdash;/g, '-');
}
const strip = (html: string) => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/[\s ]+/g, ' ').trim();

export function isFuelPriceNotice(title: string): boolean {
  const t = decodeEntities(title).toLowerCase();
  return t.includes('fuel prices') && (t.includes('announcement') || t.includes('indicative')) && !t.includes('notice to');
}

/** "– NOVEMBER 2026" in the title, else the post date. */
export function noticeMonth(post: IcccPost): string {
  const t = decodeEntities(post.title).toLowerCase();
  const m = t.match(new RegExp(`(${MONTHS.join('|')})\\s+(\\d{4})`));
  if (m) return `${m[2]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, '0')}`;
  return post.date.slice(0, 7);
}

/** Parse "K6.19", "+K1.14", "426.65" (toea) → Kina; null if not a price. */
export function parsePrice(cell: string): number | null {
  const s = cell.replace(/\s/g, '');
  const m = s.match(/^([+-]?)(K?)(\d+(?:\.\d+)?)$/i);
  if (!m) return null;
  let v = Number(m[3]);
  if (!m[2] && v > 20) v = v / 100;          // toea per litre → Kina
  return m[1] === '-' ? -v : v;
}

interface Row { cells: string[] }
function tables(html: string): Row[][] {
  return [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map((t) =>
    [...t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((r) => ({
      cells: [...r[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => strip(c[1])).filter((c) => c !== ''),
    })).filter((r) => r.cells.length));
}

const EXCLUDE = /without|actual|unsubsidi[sz]ed|change|increase|decrease|amount|difference|variance/i;
const PUMP = /with subsidy|subsidi[sz]ed|gst exempt|retail price as of|price/i;

export function parseNotice(post: IcccPost): IcccFuelNotice | null {
  const month = noticeMonth(post);
  const monthName = MONTHS[Number(month.slice(5)) - 1];
  let best: { score: number; label: string; petrol: number; diesel: number } | null = null;

  for (const table of tables(post.content)) {
    const header = table.find((r) => r.cells.some((c) => /petrol/i.test(c)) && r.cells.some((c) => /diesel/i.test(c)));
    if (!header) continue;
    const products = header.cells.filter((c) => /petrol|diesel|kerosene/i.test(c)).map((c) => c.toLowerCase());
    const pi = products.findIndex((c) => c.includes('petrol'));
    const di = products.findIndex((c) => c.includes('diesel'));
    for (const row of table) {
      if (row === header) continue;
      const label = row.cells[0];
      const values = row.cells.slice(1).map(parsePrice).filter((v): v is number => v !== null);
      if (values.length < Math.max(pi, di) + 1 || EXCLUDE.test(label)) continue;
      const petrol = values[pi], diesel = values[di];
      if (!(petrol > 1 && petrol < 20 && diesel > 1 && diesel < 20)) continue;
      let score = 0;
      if (label.toLowerCase().includes(monthName)) score += 10;
      if (PUMP.test(label)) score += 3;
      if (!best || score > best.score) best = { score, label, petrol, diesel };
    }
  }
  if (!best) return null;

  const text = strip(post.content);
  const eff = text.match(/(?:take|took|taking|takes)\s+effect[^.]{0,90}?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+),?\s+(\d{4})/i)
    ?? best.label.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})/);
  let effectiveFrom = `${month}-08`;               // ICCC prices normally change on the 8th
  if (eff) {
    const mi = MONTHS.indexOf(eff[2].toLowerCase());
    if (mi >= 0) effectiveFrom = `${eff[3]}-${String(mi + 1).padStart(2, '0')}-${eff[1].padStart(2, '0')}`;
  }

  const change = (product: string): number | null => {
    const m = text.match(new RegExp(`${product} prices? will (increase|decrease)(?: on average)? by ([\\d.]+) ?toea`, 'i'));
    if (!m) return null;
    const v = round4(Number(m[2]) / 100);
    return m[1].toLowerCase() === 'decrease' ? -v : v;
  };

  return {
    link: post.link, title: decodeEntities(post.title), month, effectiveFrom,
    portMoresby: { petrol: round4(best.petrol), diesel: round4(best.diesel) },
    otherCentresChange: { petrol: change('petrol'), diesel: change('diesel') },
    rowLabel: best.label,
  };
}

/** Newest fuel price notice among WordPress posts. */
export function latestNotice(posts: IcccPost[]): IcccFuelNotice | null {
  const sorted = posts.filter((p) => isFuelPriceNotice(p.title)).sort((a, b) => b.date.localeCompare(a.date));
  for (const p of sorted) { const n = parseNotice(p); if (n) return n; }
  return null;
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
