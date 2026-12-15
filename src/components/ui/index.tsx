import { Children, cloneElement, forwardRef, isValidElement, useEffect, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Loader2, X } from 'lucide-react';
import { AVAILABILITY, BOOKING_STATUS, PAYMENT_STATUS, TONE_CLASSES, VEHICLE_STATUS, type Tone } from '@/lib/constants';
import type { BookingStatus, DriverAvailability, PaymentStatus, VehicleStatus } from '@/lib/types';

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(' ');
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'success';
const VARIANTS: Record<Variant, string> = {
  primary: 'bg-brand-800 text-white hover:bg-brand-900 focus-visible:ring-brand-600',
  success: 'bg-brand-600 text-white hover:bg-brand-700 focus-visible:ring-brand-600',
  secondary: 'bg-white text-ink ring-1 ring-inset ring-gray-300 hover:bg-gray-50 focus-visible:ring-brand-600',
  ghost: 'text-ink hover:bg-gray-100',
  danger: 'bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-500',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant; size?: 'sm' | 'md' | 'lg' | 'xl'; loading?: boolean; icon?: ReactNode; block?: boolean;
}
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', size = 'md', loading, icon, block, className, children, disabled, ...rest }, ref) {
  const sizes = { sm: 'h-8 px-3 text-sm', md: 'h-10 px-4 text-sm', lg: 'h-12 px-5 text-base', xl: 'h-14 px-6 text-lg' };
  return (
    <button ref={ref} disabled={disabled || loading}
      className={cx('inline-flex select-none items-center justify-center gap-2 rounded-lg font-semibold transition',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60',
        VARIANTS[variant], sizes[size], block && 'w-full', className)} {...rest}>
      {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
});

const fieldBase = 'block rounded-lg border-0 bg-white px-3 text-ink shadow-sm ring-1 ring-inset ring-gray-300 placeholder:text-gray-400 focus:ring-2 focus:ring-inset focus:ring-brand-600 disabled:bg-gray-50 disabled:text-gray-500';

/** Full width unless the caller sets its own width (w-40, w-64, …). */
const width = (className?: string) => (/(^|\s)(sm:|md:|lg:)?w-/.test(className ?? '') ? '' : 'w-full');

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { big?: boolean }>(
  function Input({ className, big, ...rest }, ref) {
    return <input ref={ref} className={cx(fieldBase, width(className), big ? 'h-12 text-base' : 'h-10 text-sm', className)} {...rest} />;
  });

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement> & { big?: boolean }>(
  function Select({ className, big, children, ...rest }, ref) {
    return <select ref={ref} className={cx(fieldBase, width(className), 'pr-8', big ? 'h-12 text-base' : 'h-10 text-sm', className)} {...rest}>{children}</select>;
  });

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...rest }, ref) {
    return <textarea ref={ref} className={cx(fieldBase, 'w-full', 'py-2 text-sm', className)} rows={3} {...rest} />;
  });

export function Field({ label, hint, error, required, children, className }: {
  label: string; hint?: ReactNode; error?: string | null; required?: boolean; children: ReactNode; className?: string;
}) {
  // Hint / error sit outside <label> so they don't pollute the accessible name.
  return (
    <div className={className}>
      <label className="block">
        {label && <span className="mb-1 block text-sm font-medium text-ink">
          {label}{required && <span className="text-red-600" aria-hidden="true"> *</span>}
        </span>}
        {children}
      </label>
      {hint && !error && <span className="mt-1 block text-xs text-gray-500">{hint}</span>}
      {error && <span className="mt-1 block text-xs text-red-600" role="alert">{error}</span>}
    </div>
  );
}

export function Card({ className, children, title, actions, ...rest }: { className?: string; children: ReactNode; title?: ReactNode; actions?: ReactNode; 'data-testid'?: string }) {
  return (
    <section {...rest} className={cx('rounded-xl bg-white shadow-sm ring-1 ring-gray-200', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-3 border-b border-gray-100 px-4 py-3">
          <h2 className="text-sm font-semibold text-ink">{title}</h2>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      {children}
    </section>
  );
}

export function Badge({ tone = 'gray', children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx('inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', TONE_CLASSES[tone], className)}>
      {children}
    </span>
  );
}
export const StatusBadge = ({ status }: { status: BookingStatus }) =>
  <Badge tone={BOOKING_STATUS[status].tone}>{BOOKING_STATUS[status].label}</Badge>;
export const PaymentBadge = ({ status }: { status: PaymentStatus }) =>
  <Badge tone={PAYMENT_STATUS[status].tone}>{PAYMENT_STATUS[status].label}</Badge>;
export const AvailabilityBadge = ({ status }: { status: DriverAvailability }) =>
  <Badge tone={AVAILABILITY[status].tone}>{AVAILABILITY[status].label}</Badge>;
export const VehicleStatusBadge = ({ status }: { status: VehicleStatus }) =>
  <Badge tone={VEHICLE_STATUS[status].tone}>{VEHICLE_STATUS[status].label}</Badge>;

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 p-8 text-sm text-gray-500" role="status">
      <Loader2 className="h-5 w-5 animate-spin" aria-hidden /> {label}
    </div>
  );
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-12 text-center">
      {icon && <div className="text-gray-300">{icon}</div>}
      <p className="font-medium text-ink">{title}</p>
      {children && <div className="text-sm text-gray-500">{children}</div>}
    </div>
  );
}

export function Alert({ tone = 'red', children, className, ...rest }: { tone?: 'red' | 'amber' | 'green' | 'blue'; children: ReactNode; className?: string; 'data-testid'?: string }) {
  const t = { red: 'bg-red-50 text-red-800 ring-red-200', amber: 'bg-amber-50 text-amber-900 ring-amber-200', green: 'bg-emerald-50 text-emerald-900 ring-emerald-200', blue: 'bg-blue-50 text-blue-900 ring-blue-200' }[tone];
  return <div {...rest} role={tone === 'red' ? 'alert' : 'status'} className={cx('rounded-lg px-3 py-2 text-sm ring-1 ring-inset', t, className)}>{children}</div>;
}

export function StatCard({ label, value, icon, tone = 'default', hint }: {
  label: string; value: ReactNode; icon?: ReactNode; tone?: 'default' | 'warn' | 'good' | 'bad'; hint?: ReactNode;
}) {
  const ic = { default: 'bg-brand-50 text-brand-700', warn: 'bg-amber-50 text-amber-700', good: 'bg-emerald-50 text-emerald-700', bad: 'bg-red-50 text-red-700' }[tone];
  return (
    <div className="rounded-xl bg-white p-4 shadow-sm ring-1 ring-gray-200">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</p>
        {icon && <span className={cx('rounded-lg p-1.5', ic)}>{icon}</span>}
      </div>
      <p className="mt-2 text-2xl font-semibold tabular-nums text-ink">{value}</p>
      {hint && <p className="mt-1 text-xs text-gray-500">{hint}</p>}
    </div>
  );
}

export function Modal({ open, onClose, title, children, footer, wide }: {
  open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" className={cx('flex max-h-[92vh] w-full flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')}>
        <header className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
          <h2 className="text-base font-semibold text-ink">{title}</h2>
          <button onClick={onClose} className="rounded-lg p-1 text-gray-500 hover:bg-gray-100" aria-label="Close"><X className="h-5 w-5" /></button>
        </header>
        <div className="overflow-y-auto px-5 py-4">{children}</div>
        {footer && <footer className="flex flex-wrap justify-end gap-2 border-t border-gray-100 px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

export function Drawer({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside role="dialog" aria-modal="true" className="flex h-full w-full max-w-xl flex-col bg-canvas shadow-2xl">
        <header className="flex items-center justify-between border-b border-gray-200 bg-white px-5 py-4">
          <div className="min-w-0 text-base font-semibold text-ink">{title}</div>
          <button onClick={onClose} className="rounded-lg p-1 text-gray-500 hover:bg-gray-100" aria-label="Close"><X className="h-5 w-5" /></button>
        </header>
        <div className="flex-1 overflow-y-auto p-5">{children}</div>
      </aside>
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-ink">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-gray-500">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Segmented<T extends string>({ value, onChange, options }: {
  value: T; onChange: (v: T) => void; options: { value: T; label: ReactNode }[];
}) {
  return (
    <div className="inline-flex rounded-lg bg-gray-100 p-1" role="tablist">
      {options.map((o) => (
        <button key={o.value} role="tab" aria-selected={value === o.value} onClick={() => onChange(o.value)}
          className={cx('rounded-md px-3 py-1.5 text-sm font-medium transition',
            value === o.value ? 'bg-white text-ink shadow-sm' : 'text-gray-600 hover:text-ink')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Responsive table. On desktop it is a normal table; on screens narrower than 1280 px each row
 * becomes a stacked card showing "Column: value", so no column or action
 * button is ever hidden off-screen.
 */
export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: ReactNode }) {
  const labels = head.map((h) => (typeof h === 'string' ? h : ''));
  const rows = Children.map(children, (row) => {
    if (!isValidElement<{ children?: ReactNode }>(row)) return row;
    let i = 0;
    const cells = Children.toArray(row.props.children).map((cell) =>
      isValidElement<{ label?: string }>(cell) ? cloneElement(cell, { label: labels[i++] ?? '' }) : cell);
    return cloneElement(row, {}, cells);
  });
  return (
    <div className="xl:overflow-x-auto">
      <table className="min-w-full text-sm max-xl:block xl:divide-y xl:divide-gray-200">
        <thead className="bg-gray-50 max-xl:hidden">
          <tr>{head.map((h, i) => <th key={i} scope="col" className="px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-gray-500">{h}</th>)}</tr>
        </thead>
        <tbody className="bg-white max-xl:block max-xl:space-y-3 max-xl:bg-transparent max-xl:p-3 xl:divide-y xl:divide-gray-100
          [&>tr]:max-xl:block [&>tr]:max-xl:rounded-xl [&>tr]:max-xl:bg-white [&>tr]:max-xl:px-3 [&>tr]:max-xl:py-2 [&>tr]:max-xl:shadow-sm [&>tr]:max-xl:ring-1 [&>tr]:max-xl:ring-gray-200">{rows}</tbody>
      </table>
      {empty}
    </div>
  );
}
export const Td = ({ children, className, label }: { children?: ReactNode; className?: string; label?: string }) => (
  <td data-label={label || undefined}
    className={cx('px-3 py-2 align-top text-ink',
      'max-xl:flex max-xl:items-start max-xl:justify-between max-xl:gap-4 max-xl:px-0 max-xl:py-1.5 max-xl:text-right',
      'max-xl:before:shrink-0 max-xl:before:text-left max-xl:before:text-xs max-xl:before:font-semibold max-xl:before:uppercase max-xl:before:tracking-wide max-xl:before:text-gray-500 max-xl:before:content-[attr(data-label)]',
      !label && 'max-xl:justify-start max-xl:border-t max-xl:border-gray-100 max-xl:pt-2 max-xl:text-left',
      className)}>
    {/* One wrapper so multi-line cells (name + phone, etc.) stack together on phones */}
    <span className="max-xl:min-w-0 max-xl:break-words xl:contents">{children}</span>
  </td>
);

/** Shown when a data load fails, so an outage is never mistaken for "no bookings". */
export function QueryError({ error, onRetry, className }: { error: string | null | undefined; onRetry?: () => void; className?: string }) {
  if (!error) return null;
  return (
    <Alert className={cx('mb-4', className)}>
      Could not load data: {error}
      {onRetry && <button onClick={onRetry} className="ml-2 font-semibold underline">Retry</button>}
    </Alert>
  );
}
