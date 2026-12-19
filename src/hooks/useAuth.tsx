import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '@/lib/supabase';
import type { AppRole, Driver, Location, MyContext, Profile, TenantRole } from '@/lib/types';

interface AuthState {
  loading: boolean;
  session: Session | null;
  profile: Profile | null;
  /** Effective role in the current operator (from the database, after MFA rules). */
  role: AppRole | null;
  tenantRole: TenantRole | null;
  /** Operator membership, platform role and MFA state from my_context(). */
  context: MyContext | null;
  /** A membership exists but needs a second sign-in factor (MFA) first. */
  mfaNeeded: boolean;
  /** Operator owners/admins, finance officers, fleet managers. */
  canFinance: boolean;
  canFleet: boolean;
  isOwner: boolean;
  switchTenant: (tenantId: string) => Promise<void>;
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
  const [context, setContext] = useState<MyContext | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (s: Session | null) => {
    setSession(s);
    if (!s) { setProfile(null); setContext(null); setLocations([]); setDriver(null); setLoading(false); return; }
    const [{ data: p }, { data: c }] = await Promise.all([
      supabase.from('profiles').select('id, full_name, phone, role, is_active').eq('id', s.user.id).maybeSingle(),
      supabase.rpc('my_context'),
    ]);
    const ctx = (c as MyContext | null) ?? null;
    setProfile((p as Profile) ?? null);
    setContext(ctx);
    // The database decides the role (membership in the current operator, MFA rules)
    const role = ctx ? ctx.app_role : (p?.is_active ? (p.role as AppRole | null) : null);
    const allLocations = role === 'super_admin' || role === 'finance_officer' || role === 'fleet_manager'
      || (role === 'dispatcher' && ctx?.via_platform_grant);
    if (allLocations) {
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
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'USER_UPDATED' || event === 'MFA_CHALLENGE_VERIFIED') { setLoading(true); load(s); }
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
    const role = context ? context.app_role : (profile?.is_active ? profile.role : null);
    return {
      loading, session, profile, role, locations, driver, context,
      tenantRole: context?.role ?? null,
      mfaNeeded: Boolean(context && !context.app_role && context.aal !== 'aal2' && context.memberships.some((m) => m.mfa_required)),
      isSuperAdmin: role === 'super_admin',
      isStaff: role === 'super_admin' || role === 'dispatcher',
      canFinance: role === 'super_admin' || role === 'finance_officer',
      canFleet: role === 'super_admin' || role === 'fleet_manager',
      isOwner: context?.role === 'operator_owner',
      switchTenant: async (tenantId: string) => {
        const { error } = await supabase.rpc('set_active_tenant', { p_tenant: tenantId });
        if (error) throw new Error(error.message);
        setLoading(true); await load(session);
      },
      refresh: () => load(session),
      signOut: async () => { await supabase.auth.signOut(); },
    };
  }, [loading, session, profile, context, locations, driver, load]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}
