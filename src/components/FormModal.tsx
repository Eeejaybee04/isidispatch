import { useEffect, useState } from 'react';
import { Alert, Button, Field, Input, Modal, Select, Textarea } from './ui';

export type FieldDef = {
  name: string; label: string; required?: boolean; hint?: string; wide?: boolean;
  type?: 'text' | 'number' | 'date' | 'select' | 'textarea' | 'checkbox' | 'tel' | 'email' | 'time';
  options?: { value: string; label: string }[]; step?: string; min?: string; max?: string;
};
type Values = Record<string, unknown>;

/** Generic create/edit form. Values are converted: '' -> null, number fields -> Number. */
export function FormModal({ open, onClose, title, fields, initial, onSubmit, submitLabel = 'Save' }: {
  open: boolean; onClose: () => void; title: string; fields: FieldDef[]; initial?: Values | null;
  onSubmit: (values: Values) => Promise<void>; submitLabel?: string;
}) {
  const [v, setV] = useState<Values>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const init: Values = {};
    for (const f of fields) init[f.name] = initial?.[f.name] ?? (f.type === 'checkbox' ? false : '');
    setV(init); setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initial]);

  async function submit() {
    for (const f of fields) if (f.required && (v[f.name] === '' || v[f.name] == null)) { setError(`${f.label} is required`); return; }
    const out: Values = {};
    for (const f of fields) {
      const x = v[f.name];
      out[f.name] = f.type === 'checkbox' ? Boolean(x) : x === '' || x == null ? null : f.type === 'number' ? Number(x) : x;
    }
    setBusy(true); setError(null);
    try { await onSubmit(out); onClose(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <Modal open={open} onClose={onClose} title={title} wide={fields.length > 6}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={busy} onClick={submit}>{submitLabel}</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        {fields.map((f) => {
          const val = v[f.name];
          const set = (x: unknown) => setV((p) => ({ ...p, [f.name]: x }));
          if (f.type === 'checkbox') return (
            <label key={f.name} className="flex items-center gap-2 text-sm font-medium sm:col-span-2">
              <input type="checkbox" className="h-4 w-4 accent-brand-600" checked={Boolean(val)} onChange={(e) => set(e.target.checked)} /> {f.label}
            </label>
          );
          return (
            <Field key={f.name} label={f.label} required={f.required} hint={f.hint} className={f.wide || f.type === 'textarea' ? 'sm:col-span-2' : ''}>
              {f.type === 'select' ? (
                <Select value={String(val ?? '')} onChange={(e) => set(e.target.value)}>
                  {!f.required && <option value="">—</option>}
                  {f.required && val === '' && <option value="">Select…</option>}
                  {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              ) : f.type === 'textarea' ? (
                <Textarea value={String(val ?? '')} onChange={(e) => set(e.target.value)} />
              ) : (
                <Input type={f.type ?? 'text'} step={f.step} min={f.min} max={f.max} value={String(val ?? '')} onChange={(e) => set(e.target.value)} />
              )}
            </Field>
          );
        })}
      </div>
      {error && <Alert className="mt-4">{error}</Alert>}
    </Modal>
  );
}
