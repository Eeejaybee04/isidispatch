import { Link } from 'react-router-dom';
import { CalendarClock, MapPin, ShieldCheck, Smartphone, ArrowRight, Phone, MessageCircle } from 'lucide-react';
import { useQuery } from '@/hooks/useQuery';
import { cachedBookingOptions, getBookingOptions, recentBookings } from '@/lib/publicApi';
import { displayPhone, waLink } from '@/lib/format';

export default function Landing() {
  const { data } = useQuery(async () => getBookingOptions().catch(() => cachedBookingOptions() ?? { locations: [], settings: {} }), []);
  const recent = recentBookings();
  const s = (data?.settings ?? {}) as Record<string, string | null>;

  return (
    <div>
      <section className="bg-brand-800 text-white">
        <div className="mx-auto grid max-w-5xl gap-8 px-4 py-12 md:grid-cols-2 md:py-16">
          <div>
            <p className="text-sm font-semibold uppercase tracking-widest text-emerald-300">IsiFleets</p>
            <h1 className="mt-2 text-3xl font-bold leading-tight sm:text-4xl">Your Ride. Made Easy.</h1>
            <p className="mt-3 max-w-md text-emerald-50/90">
              Book a managed, accountable IsiFleets ride in Port Moresby and Wewak — one central booking centre, no need to chase individual drivers.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link to="/book" className="inline-flex h-12 items-center gap-2 rounded-lg bg-white px-6 font-semibold text-brand-800 hover:bg-emerald-50">
                Book a ride <ArrowRight className="h-4 w-4" />
              </Link>
              {s.company_whatsapp && (
                <a href={waLink(s.company_whatsapp, 'Hello IsiFleets, I would like to book a ride.')} target="_blank" rel="noreferrer"
                  className="inline-flex h-12 items-center gap-2 rounded-lg px-5 font-semibold text-white ring-1 ring-white/40 hover:bg-white/10">
                  <MessageCircle className="h-4 w-4" /> WhatsApp us
                </a>
              )}
            </div>
            {s.company_phone && <p className="mt-4 flex items-center gap-2 text-sm text-emerald-100"><Phone className="h-4 w-4" /> Call {s.company_phone}</p>}
          </div>
          <div className="grid content-start gap-3 sm:grid-cols-2">
            {(data?.locations ?? []).map((l) => (
              <Link key={l.id} to={`/book?location=${l.code}`} className="rounded-xl bg-white/10 p-4 ring-1 ring-white/15 hover:bg-white/15">
                <MapPin className="h-5 w-5 text-emerald-300" />
                <p className="mt-2 font-semibold">{l.name}</p>
                <p className="text-xs text-emerald-100/80">{l.province}</p>
                <p className="mt-2 text-xs font-medium">{l.is_open_now ? <span className="text-emerald-300">● Taking bookings now</span> : <span className="text-amber-300">● Closed now — schedule ahead</span>}</p>
                {l.contact_phone && <p className="mt-1 text-xs text-emerald-100/80">{displayPhone(l.contact_phone)}</p>}
              </Link>
            ))}
          </div>
        </div>
      </section>

      {recent.length > 0 && (
        <section className="mx-auto max-w-5xl px-4 pt-8">
          <h2 className="text-sm font-semibold text-gray-700">Your recent bookings on this phone</h2>
          <ul className="mt-2 flex flex-wrap gap-2">
            {recent.map((r) => (
              <li key={r.token}><Link to={`/track/${r.token}`} className="inline-flex items-center gap-2 rounded-lg bg-white px-3 py-2 text-sm font-medium shadow-sm ring-1 ring-gray-200 hover:ring-brand-600">
                {r.reference} <span className="text-gray-500">· {r.location}</span></Link></li>
            ))}
          </ul>
        </section>
      )}

      <section className="mx-auto grid max-w-5xl gap-4 px-4 py-10 sm:grid-cols-3">
        {[
          { icon: Smartphone, t: 'Book in under a minute', d: 'No account or app download needed. Works on any phone, even on slow data.' },
          { icon: CalendarClock, t: 'Ride now or schedule', d: 'Need a ride right away or an airport pickup tomorrow? Choose a time that suits you.' },
          { icon: ShieldCheck, t: 'Accountable service', d: 'Every trip has a booking reference, a registered vehicle and a managed driver.' },
        ].map((f) => (
          <div key={f.t} className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-gray-200">
            <f.icon className="h-6 w-6 text-brand-600" />
            <p className="mt-3 font-semibold">{f.t}</p>
            <p className="mt-1 text-sm text-gray-600">{f.d}</p>
          </div>
        ))}
      </section>
    </div>
  );
}
