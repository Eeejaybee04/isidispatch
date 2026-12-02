import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import type { AppRole, Driver, Location, Profile } from '@/lib/types';

interface AuthState {
  loading: boolean;
  session: Session | null;
  profile: Profile | null;
  role: AppRole | null;
  /** Locations this user may operate (all for super admin). */
  locations: Location[];
  driver: Driver | null;
  isSuperAdmin: boolean;
  isStaff: boolean;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [driver, setDriver] = useState<Driver | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (s: Session | null) => {
    setSession(s);
    if (!s) { setProfile(null); setLocations([]); setDriver(null); setLoading(false); return; }
    const { data: p } = await supabase.from('profiles').select('id, full_name, phone, role, is_active').eq('id', s.user.id).maybeSingle();
    setProfile((p as Profile) ?? null);
    const role = p?.is_active ? (p.role as AppRole | null) : null;
    if (role === 'super_admin') {
      const { data } = await supabase.from('locations').select('*').order('sort_order');
      setLocations((data as Location[]) ?? []);
    } else if (role === 'dispatcher') {
      const { data } = await supabase.from('user_locations').select('locations(*)').eq('user_id', s.user.id);
      setLocations(((data ?? []) as unknown as { locations: Location }[]).map((r) => r.locations).filter(Boolean));
    } else {
      setLocations([]);
    }
    if (role === 'driver') {
      const { data } = await supabase.from('drivers').select('*').eq('profile_id', s.user.id).maybeSingle();
      setDriver((data as Driver) ?? null);
    } else setDriver(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => load(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED') { setLoading(true); load(s); }
      else setSession(s);
    });
    return () => sub.subscription.unsubscribe();
  }, [load]);

  // Pages that change locations (e.g. depot pins) ask for a refresh.
  useEffect(() => {
    const h = () => { supabase.auth.getSession().then(({ data }) => load(data.session)); };
    window.addEventListener('isd:locations-changed', h);
    return () => window.removeEventListener('isd:locations-changed', h);
  }, [load]);

  const value = useMemo<AuthState>(() => {
    const role = profile?.is_active ? profile.role : null;
    return {
      loading, session, profile, role, locations, driver,
      isSuperAdmin: role === 'super_admin',
      isStaff: role === 'super_admin' || role === 'dispatcher',
      refresh: () => load(session),
      signOut: async () => { await supabase.auth.signOut(); },
    };
  }, [loading, session, profile, locations, driver, load]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}
