import { useState } from 'react';
import { ChevronDown, Fuel, Info, Loader2, Route } from 'lucide-react';
import { kina } from '@/lib/format';
import type { FareBreakdown } from '@/lib/types';
import { cx } from './ui';

/** Shows an upfront distance-based fare with an expandable, plain-language breakdown. */
export function FareQuoteCard({ quote, loading, error, compact, defaultOpen }: {
  quote: FareBreakdown | null; loading?: boolean; error?: string | null; compact?: boolean; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  if (loading) return <div className="flex items-center gap-2 rounded-xl bg-brand-50 p-4 text-sm text-brand-900 ring-1 ring-brand-100"><Loader2 className="h-4 w-4 animate-spin" /> Calculating your fare…</div>;
  if (error) return <div className="rounded-xl bg-amber-50 p-4 text-sm text-amber-900 ring-1 ring-amber-200">{error}</div>;
  if (!quote) return null;
  const upfront = quote.distance_source !== 'estimate';
  const lines = quote.lines.filter((l) => Number(l.amount) > 0);
  return (
    <div className={cx('rounded-xl bg-brand-50 ring-1 ring-brand-100', compact ? 'p-3' : 'p-4')}>
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-brand-700">{upfront ? 'Your fare' : 'Estimated fare'}</p>
          <p className="text-3xl font-bold tabular-nums text-brand-900" data-testid="quote-total">{kina(quote.total)}</p>
        </div>
        <div className="text-right text-sm text-brand-900">
          <p className="flex items-center justify-end gap-1"><Route className="h-4 w-4" /> {Number(quote.trip_km).toFixed(1)} km{quote.trip_minutes ? ` · ~${Math.round(Number(quote.trip_minutes))} min` : ''}</p>
          <p className="flex items-center justify-end gap-1 text-xs text-brand-700"><Fuel className="h-3.5 w-3.5" /> {quote.fuel.type} K{Number(quote.fuel.price_per_litre).toFixed(2)}/L</p>
        </div>
      </div>
      {!upfront && <p className="mt-2 text-xs text-brand-800">Distance estimated from the map pins — dispatch will confirm the final fare.</p>}
      {quote.out_of_town && <p className="mt-2 flex items-start gap-1 text-xs text-brand-800"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Destination is outside the city — includes the driver’s return trip{quote.depot ? ` to ${quote.depot}` : ''}.</p>}
      {Number(quote.billable_pickup_km) > 0 && <p className="mt-1 flex items-start gap-1 text-xs text-brand-800"><Info className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Includes {Number(quote.billable_pickup_km).toFixed(1)} km driver travel to your pickup.</p>}
      <button type="button" onClick={() => setOpen((o) => !o)} className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-brand-700">
        How is this calculated? <ChevronDown className={cx('h-3.5 w-3.5 transition', open && 'rotate-180')} />
      </button>
      {open && (
        <dl className="mt-2 space-y-1 border-t border-brand-100 pt-2 text-sm">
          {lines.map((l) => <div key={l.key} className="flex justify-between"><dt className="text-brand-800">{l.label}</dt><dd className="tabular-nums">{kina(l.amount)}</dd></div>)}
          {quote.minimum_applied && <p className="text-xs text-brand-700">Minimum fare applied.</p>}
          {quote.capped && <p className="text-xs text-brand-700">Capped at the ICCC maximum taxi fare ({kina(quote.regulated_cap)}).</p>}
          <p className="pt-1 text-xs text-brand-700">Fuel: ICCC {quote.fuel.type} price K{Number(quote.fuel.price_per_litre).toFixed(2)}/L × {quote.fuel.litres_per_100km} L/100 km.</p>
        </dl>
      )}
    </div>
  );
}
