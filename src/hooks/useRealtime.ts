import { useEffect, useRef } from 'react';
import { supabase } from '@/lib/supabase';

/**
 * Subscribe to Postgres changes on one or more tables and call `onChange`
 * (debounced). RLS applies — users only receive rows they may read.
 * We refetch on change instead of patching state: simpler and robust when
 * the connection drops and reconnects (common on PNG mobile networks).
 */
export function useRealtime(tables: string[], onChange: () => void, enabled = true, filter?: string) {
  const cb = useRef(onChange);
  cb.current = onChange;
  const key = tables.join(',') + (filter ?? '');

  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fire = () => { clearTimeout(timer); timer = setTimeout(() => cb.current(), 400); };
    const channel = supabase.channel(`rt-${key}-${Math.random().toString(36).slice(2, 8)}`);
    for (const table of tables) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table, ...(filter ? { filter } : {}) }, fire);
    }
    channel.subscribe((status) => { if (status === 'SUBSCRIBED') fire(); });
    // Refetch when the app comes back to the foreground or network returns.
    const onVisible = () => { if (document.visibilityState === 'visible') fire(); };
    window.addEventListener('online', fire);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', fire);
      document.removeEventListener('visibilitychange', onVisible);
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);
}
