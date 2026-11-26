import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const isConfigured = Boolean(url && anonKey);

// The anon key is public by design; all protection is enforced by RLS and
// server-side functions in the database. Never use the service_role key here.
export const supabase = createClient(url ?? 'http://localhost:54321', anonKey ?? 'public-anon-key-missing', {
  auth: { persistSession: true, autoRefreshToken: true },
  realtime: { params: { eventsPerSecond: 5 } },
});

/** Extract a human-readable message from a Supabase / Postgres error. */
export function errorMessage(err: unknown): string {
  if (!err) return 'Something went wrong';
  if (typeof err === 'string') return err;
  const e = err as { message?: string; details?: string };
  if (e.message?.includes('Failed to fetch') || e.message?.includes('NetworkError')) {
    return 'No internet connection. Please check your data and try again.';
  }
  return e.message || 'Something went wrong';
}

/** Call an RPC and throw a readable Error on failure. */
export async function rpc<T = unknown>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(errorMessage(error));
  return data as T;
}
