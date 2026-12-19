import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  BarChart3, Bell, Building2, CarFront, CircleDollarSign, ClipboardList, Fuel, LayoutDashboard, LogOut, MapPin,
  Layers, Menu, Radio, Settings, ShieldCheck, Tags, UserRound, Users, X,
} from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { useRealtime } from '@/hooks/useRealtime';
import { supabase } from '@/lib/supabase';
import { pngDateTime } from '@/lib/format';
import type { AppRole, Location, Notification } from '@/lib/types';
import { AREA_ROLES } from '../RequireRole';
import { Logo } from '../Brand';
import { OfflineBanner } from '../OfflineBanner';
import { cx, Select } from '../ui';

// ---------------------------------------------------------------------------
// Location filter shared by all admin pages ("All Locations" / POM / WWK / …)
// ---------------------------------------------------------------------------
interface LocationFilter {
  locationId: string | null; // null = all accessible
  setLocationId: (id: string | null) => void;
  locations: Location[];
  locationName: (id: string | null | undefined) => string;
  locationCode: (id: string | null | undefined) => string;
}
const LocCtx = createContext<LocationFilter | null>(null);
export function useLocationFilter() {
  const v = useContext(LocCtx);
  if (!v) throw new Error('useLocationFilter must be used inside AdminLayout');
  return v;
}

const NAV: { to: string; label: string; icon: typeof Settings; end?: boolean; roles?: AppRole[] }[] = [
  { to: '/admin', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/admin/bookings', label: 'Bookings', icon: ClipboardList, roles: AREA_ROLES.dispatch },
  { to: '/admin/dispatch', label: 'Live Dispatch', icon: Radio, roles: AREA_ROLES.dispatch },
  { to: '/admin/customers', label: 'Customers', icon: Users, roles: AREA_ROLES.dispatch },
  { to: '/admin/drivers', label: 'Drivers', icon: UserRound, roles: AREA_ROLES.fleet },
  { to: '/admin/vehicles', label: 'Vehicles', icon: CarFront, roles: AREA_ROLES.fleet },
  { to: '/admin/owners', label: 'Vehicle Owners', icon: Building2, roles: AREA_ROLES.owners },
  { to: '/admin/locations', label: 'Locations', icon: MapPin, roles: AREA_ROLES.admin },
  { to: '/admin/service-classes', label: 'Service Classes', icon: Layers, roles: AREA_ROLES.admin },
  { to: '/admin/pricing', label: 'Pricing & Fuel', icon: Fuel, roles: AREA_ROLES.pricing },
  { to: '/admin/fares', label: 'Fixed Fares', icon: Tags, roles: AREA_ROLES.dispatch },
  { to: '/admin/payments', label: 'Payments', icon: CircleDollarSign, roles: AREA_ROLES.finance },
  { to: '/admin/reports', label: 'Reports', icon: BarChart3, roles: AREA_ROLES.finance },
  { to: '/admin/settings', label: 'Settings', icon: Settings, roles: AREA_ROLES.admin },
  { to: '/admin/security', label: 'Sign-in security', icon: ShieldCheck },
];
const ROLE_LABEL: Record<string, string> = {
  operator_owner: 'Operator Owner', operator_admin: 'Administrator', dispatcher: 'Booking Officer / Dispatcher',
  finance_officer: 'Finance Officer', fleet_manager: 'Fleet Manager',
};

export function AdminLayout() {
  const { profile, locations, signOut, role, context, switchTenant } = useAuth();
  const [open, setOpen] = useState(false);
  const [locationId, setLocationIdState] = useState<string | null>(() => {
    try { return localStorage.getItem('isd.location') || null; } catch { return null; }
  });
  const setLocationId = (id: string | null) => {
    setLocationIdState(id);
    try { id ? localStorage.setItem('isd.location', id) : localStorage.removeItem('isd.location'); } catch { /* private mode */ }
  };
  useEffect(() => {
    if (locationId && locations.length && !locations.some((l) => l.id === locationId)) setLocationId(null);
  }, [locations, locationId]);

  const filter = useMemo<LocationFilter>(() => ({
    locationId, setLocationId, locations,
    locationName: (id) => locations.find((l) => l.id === id)?.name ?? '—',
    locationCode: (id) => locations.find((l) => l.id === id)?.code ?? '—',
  }), [locationId, locations]);

  const nav = NAV.filter((n) => !n.roles || (role !== null && n.roles.includes(role)));
  const others = (context?.memberships ?? []).filter((m) => m.tenant_id !== context?.tenant?.id);

  return (
    <LocCtx.Provider value={filter}>
      <OfflineBanner />
      <div className="flex min-h-screen">
        {/* Sidebar */}
        <aside className={cx('fixed inset-y-0 left-0 z-40 w-64 transform bg-brand-800 text-white transition-transform lg:static lg:translate-x-0',
          open ? 'translate-x-0' : '-translate-x-full')}>
          <div className="flex h-16 items-center justify-between px-5">
            <Logo light small />
            <button className="rounded p-1 lg:hidden" onClick={() => setOpen(false)} aria-label="Close menu"><X className="h-5 w-5" /></button>
          </div>
          <p className="px-5 pb-3 text-[11px] font-medium uppercase tracking-widest text-emerald-200/70" data-testid="operator-name">
            {context?.tenant?.name ?? 'Dispatch'}
          </p>
          {context?.via_platform_grant && (
            <p className="mx-3 mb-2 rounded bg-amber-400/20 px-2 py-1 text-[11px] text-amber-100">Zotkat support access (time-limited)</p>
          )}
          <nav className="space-y-0.5 px-3">
            {nav.map((n) => (
              <NavLink key={n.to} to={n.to} end={n.end} onClick={() => setOpen(false)}
                className={({ isActive }) => cx('flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition',
                  isActive ? 'bg-white/15 text-white' : 'text-emerald-50/80 hover:bg-white/10 hover:text-white')}>
                <n.icon className="h-4 w-4" /> {n.label}
              </NavLink>
            ))}
          </nav>
          <div className="absolute inset-x-0 bottom-0 border-t border-white/10 p-4">
            <p className="truncate text-sm font-medium">{profile?.full_name || 'Staff'}</p>
            <p className="text-xs text-emerald-200/80">{ROLE_LABEL[context?.role ?? ''] ?? (role === 'super_admin' ? 'Administrator' : 'Staff')}</p>
            {others.length > 0 && (
              <select aria-label="Switch operator" className="mt-2 w-full rounded bg-white/10 px-2 py-1 text-xs text-white"
                value="" onChange={(e) => { if (e.target.value) switchTenant(e.target.value).catch((err) => alert((err as Error).message)); }}>
                <option value="">Switch operator…</option>
                {others.map((m) => <option key={m.tenant_id} value={m.tenant_id} className="text-ink">{m.name}{m.mfa_required ? ' (needs MFA)' : ''}</option>)}
              </select>
            )}
            <button onClick={signOut} className="mt-3 inline-flex items-center gap-2 text-xs text-emerald-100 hover:text-white">
              <LogOut className="h-3.5 w-3.5" /> Sign out
            </button>
          </div>
        </aside>
        {open && <div className="fixed inset-0 z-30 bg-black/30 lg:hidden" onClick={() => setOpen(false)} />}

        {/* Main */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-20 flex h-16 items-center gap-3 border-b border-gray-200 bg-white/95 px-4 backdrop-blur lg:px-6">
            <button className="rounded p-1.5 hover:bg-gray-100 lg:hidden" onClick={() => setOpen(true)} aria-label="Open menu"><Menu className="h-5 w-5" /></button>
            <div className="flex items-center gap-2">
              <MapPin className="hidden h-4 w-4 text-gray-400 sm:block" />
              <Select aria-label="Location filter" value={locationId ?? ''} onChange={(e) => setLocationId(e.target.value || null)} className="w-48">
                <option value="">All Locations</option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}{!l.is_active ? ' (inactive)' : ''}</option>)}
              </Select>
            </div>
            <div className="ml-auto"><NotificationBell /></div>
          </header>
          <main className="flex-1 p-4 lg:p-6"><Outlet /></main>
        </div>
      </div>
    </LocCtx.Provider>
  );
}

export function NotificationBell() {
  const { session } = useAuth();
  const navigate = useNavigate();
  const [items, setItems] = useState<Notification[]>([]);
  const [open, setOpen] = useState(false);
  const load = async () => {
    const { data } = await supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(25);
    setItems((data as Notification[]) ?? []);
  };
  useRealtime(['notifications'], load, Boolean(session), session ? `user_id=eq.${session.user.id}` : undefined);
  const unread = items.filter((n) => !n.read_at).length;

  // Audible + system notification for new bookings (where the browser allows it).
  const [lastSeen, setLastSeen] = useState<string | null>(null);
  useEffect(() => {
    const newest = items[0];
    if (!newest || newest.read_at) return;
    if (lastSeen && newest.created_at > lastSeen && document.visibilityState !== 'visible' && 'Notification' in window && Notification.permission === 'granted') {
      try { new Notification(newest.title, { body: newest.body ?? undefined, icon: '/icon.svg', tag: newest.id }); } catch { /* ignore */ }
    }
    setLastSeen(newest.created_at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  const markAll = async () => {
    const ids = items.filter((n) => !n.read_at).map((n) => n.id);
    if (!ids.length) return;
    await supabase.from('notifications').update({ read_at: new Date().toISOString() }).in('id', ids);
    load();
  };

  return (
    <div className="relative">
      <button onClick={() => { setOpen((o) => !o); if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); }}
        className="relative rounded-lg p-2 hover:bg-gray-100" aria-label={`Notifications (${unread} unread)`}>
        <Bell className="h-5 w-5 text-gray-600" />
        {unread > 0 && <span className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-bold text-white">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="absolute right-0 z-50 mt-2 w-80 overflow-hidden rounded-xl bg-white shadow-xl ring-1 ring-gray-200">
          <div className="flex items-center justify-between border-b px-4 py-2.5">
            <span className="text-sm font-semibold">Notifications</span>
            <button onClick={markAll} className="text-xs font-medium text-brand-600 hover:underline">Mark all read</button>
          </div>
          <ul className="max-h-96 divide-y overflow-y-auto">
            {items.length === 0 && <li className="p-4 text-center text-sm text-gray-500">No notifications</li>}
            {items.map((n) => (
              <li key={n.id}>
                <button className={cx('block w-full px-4 py-2.5 text-left hover:bg-gray-50', !n.read_at && 'bg-emerald-50/60')}
                  onClick={async () => {
                    setOpen(false);
                    if (!n.read_at) await supabase.from('notifications').update({ read_at: new Date().toISOString() }).eq('id', n.id);
                    if (n.booking_id) navigate(window.location.pathname.startsWith('/driver') ? '/driver' : `/admin/bookings?open=${n.booking_id}`);
                    load();
                  }}>
                  <p className="text-sm font-medium text-ink">{n.title}</p>
                  {n.body && <p className="truncate text-xs text-gray-600">{n.body}</p>}
                  <p className="mt-0.5 text-[11px] text-gray-400">{pngDateTime(n.created_at)}</p>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
