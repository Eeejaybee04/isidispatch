import { NavLink, Outlet } from 'react-router-dom';
import { Home, ListChecks, LogOut, UserPlus, Wallet } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { Logo } from '../Brand';
import { OfflineBanner } from '../OfflineBanner';
import { cx } from '../ui';
import { NotificationBell } from './AdminLayout';

const TABS = [
  { to: '/driver', label: 'Home', icon: Home, end: true },
  { to: '/driver/bookings', label: 'Trips', icon: ListChecks },
  { to: '/driver/walk-in', label: 'Walk-in', icon: UserPlus },
  { to: '/driver/sales', label: 'Sales', icon: Wallet },
];

/** Mobile-first shell for affordable Android phones: big tap targets, bottom nav. */
export function DriverLayout() {
  const { signOut, driver } = useAuth();
  return (
    <div className="mx-auto flex min-h-screen max-w-lg flex-col bg-canvas">
      <OfflineBanner />
      <header className="sticky top-0 z-20 flex h-14 items-center justify-between bg-brand-800 px-4 text-white">
        <Logo light small />
        <div className="flex items-center gap-1">
          <span className="mr-1 hidden max-w-[9rem] truncate text-sm text-emerald-100 min-[380px]:inline">{driver?.full_name}</span>
          <div className="rounded-lg bg-white/90"><NotificationBell /></div>
          <button onClick={signOut} className="rounded-lg p-2 hover:bg-white/10" aria-label="Sign out"><LogOut className="h-5 w-5" /></button>
        </div>
      </header>
      <main className="flex-1 px-4 pb-24 pt-4"><Outlet /></main>
      <nav className="fixed inset-x-0 bottom-0 z-30 mx-auto grid max-w-lg grid-cols-4 border-t border-gray-200 bg-white pb-[env(safe-area-inset-bottom)]">
        {TABS.map((t) => (
          <NavLink key={t.to} to={t.to} end={t.end}
            className={({ isActive }) => cx('flex flex-col items-center gap-0.5 py-2.5 text-xs font-medium', isActive ? 'text-brand-600' : 'text-gray-500')}>
            <t.icon className="h-6 w-6" /> {t.label}
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
