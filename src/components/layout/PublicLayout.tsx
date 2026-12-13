import { useState } from 'react';
import { Link, Outlet } from 'react-router-dom';
import { Mail, MapPin, Menu, MessageCircle, Phone, X } from 'lucide-react';
import { useQuery } from '@/hooks/useQuery';
import { cachedBookingOptions, getBookingOptions } from '@/lib/publicApi';
import { displayPhone, waLink } from '@/lib/format';
import { Logo } from '../Brand';
import { OfflineBanner } from '../OfflineBanner';

const NAV = [
  { href: '/#ride', label: 'Ride' },
  { href: '/#services', label: 'Services' },
  { href: '/#pricing', label: 'Fair pricing' },
  { href: '/#pay', label: 'Payments' },
  { href: '/#drive', label: 'Drive with us' },
  { href: '/#faq', label: 'FAQ' },
];

export function PublicLayout() {
  const [open, setOpen] = useState(false);
  const { data } = useQuery(async () => cachedBookingOptions() ?? getBookingOptions(), []);
  const s = (data?.settings ?? {}) as Record<string, string | null>;
  return (
    <div className="flex min-h-screen flex-col">
      <OfflineBanner />
      <header className="sticky top-0 z-30 border-b border-white/10 bg-brand-900 text-white">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4">
          <Link to="/" aria-label="IsiFleets home"><Logo light /></Link>
          <nav className="hidden items-center gap-6 text-sm font-medium text-emerald-50/90 lg:flex">
            {NAV.map((n) => <a key={n.href} href={n.href} className="hover:text-white">{n.label}</a>)}
          </nav>
          <div className="flex items-center gap-2">
            <Link to="/login" className="hidden rounded-full px-4 py-2 text-sm font-semibold text-white ring-1 ring-white/30 hover:bg-white/10 sm:inline-flex">Log in</Link>
            <Link to="/book" className="rounded-full bg-amber-400 px-4 py-2 text-sm font-bold text-brand-900 hover:bg-amber-300">Book a ride</Link>
            <button className="rounded-lg p-2 lg:hidden" onClick={() => setOpen((o) => !o)} aria-label="Menu">{open ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}</button>
          </div>
        </div>
        {open && (
          <nav className="border-t border-white/10 px-4 py-2 lg:hidden">
            {NAV.map((n) => <a key={n.href} href={n.href} onClick={() => setOpen(false)} className="block py-2 text-sm font-medium">{n.label}</a>)}
            <Link to="/login" className="block py-2 text-sm font-medium">Staff &amp; driver log in</Link>
          </nav>
        )}
      </header>
      <main className="flex-1"><Outlet /></main>
      <footer className="bg-brand-900 text-emerald-50/80">
        <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-3">
            <Logo light />
            <p className="text-sm">Managed, accountable rides in Papua New Guinea. One platform, one booking centre.</p>
          </div>
          <div>
            <p className="mb-3 text-sm font-semibold text-white">Ride</p>
            <ul className="space-y-2 text-sm">
              <li><Link to="/book" className="hover:text-white">Book a ride</Link></li>
              <li><a href="/#services" className="hover:text-white">Airport transfers &amp; hire</a></li>
              <li><a href="/#pricing" className="hover:text-white">How fares work</a></li>
              <li><a href="/#faq" className="hover:text-white">FAQ</a></li>
            </ul>
          </div>
          <div>
            <p className="mb-3 text-sm font-semibold text-white">Work with us</p>
            <ul className="space-y-2 text-sm">
              <li><a href="/#drive" className="hover:text-white">Drive with IsiFleets</a></li>
              <li><a href="/#drive" className="hover:text-white">Put your vehicle under management</a></li>
              <li><Link to="/login" className="hover:text-white">Staff &amp; driver log in</Link></li>
            </ul>
          </div>
          <div>
            <p className="mb-3 text-sm font-semibold text-white">Contact</p>
            <ul className="space-y-2 text-sm">
              {s.company_phone && <li className="flex items-center gap-2"><Phone className="h-4 w-4" />{displayPhone(s.company_phone)}</li>}
              {s.company_whatsapp && <li><a href={waLink(s.company_whatsapp, 'Hello IsiFleets')} target="_blank" rel="noreferrer" className="flex items-center gap-2 hover:text-white"><MessageCircle className="h-4 w-4" />WhatsApp us</a></li>}
              <li className="flex items-center gap-2"><MapPin className="h-4 w-4" />Port Moresby · Wewak</li>
              <li className="flex items-center gap-2"><Mail className="h-4 w-4" />Isiway Transport Solutions</li>
            </ul>
          </div>
        </div>
        <div className="border-t border-white/10">
          <p className="mx-auto max-w-6xl px-4 py-4 text-xs">© {new Date().getFullYear()} Isiway Transport Solutions · IsiFleets — Your Ride. Made Easy.</p>
        </div>
      </footer>
    </div>
  );
}
