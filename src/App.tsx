import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { PublicLayout } from './components/layout/PublicLayout';
import { ADMIN_ROLES, AREA_ROLES as A, RequireRole, RequireSession } from './components/RequireRole';
import { Spinner } from './components/ui';
import Landing from './pages/public/Landing';
import Book from './pages/public/Book';
import Confirmation from './pages/public/Confirmation';
import Track from './pages/public/Track';
import Login from './pages/Login';
import { isConfigured } from './lib/supabase';

// Staff and driver areas are code-split so customers download only the booking site.
const PayTest = lazy(() => import('./pages/public/PayTest'));
const AdminLayout = lazy(() => import('./components/layout/AdminLayout').then((m) => ({ default: m.AdminLayout })));
const DriverLayout = lazy(() => import('./components/layout/DriverLayout').then((m) => ({ default: m.DriverLayout })));
const Overview = lazy(() => import('./pages/admin/Overview'));
const Bookings = lazy(() => import('./pages/admin/Bookings'));
const Dispatch = lazy(() => import('./pages/admin/Dispatch'));
const Customers = lazy(() => import('./pages/admin/Customers'));
const Drivers = lazy(() => import('./pages/admin/Drivers'));
const Vehicles = lazy(() => import('./pages/admin/Vehicles'));
const Owners = lazy(() => import('./pages/admin/Owners'));
const Locations = lazy(() => import('./pages/admin/Locations'));
const Fares = lazy(() => import('./pages/admin/Fares'));
const Payments = lazy(() => import('./pages/admin/Payments'));
const Reports = lazy(() => import('./pages/admin/Reports'));
const SettingsPage = lazy(() => import('./pages/admin/Settings'));
const Pricing = lazy(() => import('./pages/admin/Pricing'));
const DriverHome = lazy(() => import('./pages/driver/DriverHome'));
const DriverBookings = lazy(() => import('./pages/driver/DriverBookings'));
const DriverSales = lazy(() => import('./pages/driver/DriverSales'));
const WalkIn = lazy(() => import('./pages/driver/WalkIn'));
const DriverApply = lazy(() => import('./pages/public/DriverApply'));
const ServiceClasses = lazy(() => import('./pages/admin/ServiceClasses'));
const Security = lazy(() => import('./pages/admin/Security'));

export default function App() {
  return (
    <>
      {!isConfigured && (
        <div className="bg-red-600 px-4 py-2 text-center text-sm text-white">
          Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (see README).
        </div>
      )}
      <Suspense fallback={<Spinner />}>
        <Routes>
          <Route element={<PublicLayout />}>
            <Route path="/" element={<Landing />} />
            <Route path="/book" element={<Book />} />
            <Route path="/book/confirmation" element={<Confirmation />} />
            <Route path="/track/:token" element={<Track />} />
            <Route path="/track/:token/pay-test/:intentId" element={<PayTest />} />
            <Route path="/drive/apply" element={<DriverApply />} />
          </Route>
          <Route path="/login" element={<Login />} />
          <Route path="/security" element={<RequireSession><Security /></RequireSession>} />

          <Route path="/admin" element={<RequireRole roles={ADMIN_ROLES}><AdminLayout /></RequireRole>}>
            <Route index element={<Overview />} />
            <Route path="bookings" element={<RequireRole roles={A.dispatch}><Bookings /></RequireRole>} />
            <Route path="dispatch" element={<RequireRole roles={A.dispatch}><Dispatch /></RequireRole>} />
            <Route path="customers" element={<RequireRole roles={A.dispatch}><Customers /></RequireRole>} />
            <Route path="drivers" element={<RequireRole roles={A.fleet}><Drivers /></RequireRole>} />
            <Route path="vehicles" element={<RequireRole roles={A.fleet}><Vehicles /></RequireRole>} />
            <Route path="fares" element={<RequireRole roles={A.dispatch}><Fares /></RequireRole>} />
            <Route path="payments" element={<RequireRole roles={A.finance}><Payments /></RequireRole>} />
            <Route path="reports" element={<RequireRole roles={A.finance}><Reports /></RequireRole>} />
            <Route path="owners" element={<RequireRole roles={A.owners}><Owners /></RequireRole>} />
            <Route path="locations" element={<RequireRole roles={A.admin}><Locations /></RequireRole>} />
            <Route path="settings" element={<RequireRole roles={A.admin}><SettingsPage /></RequireRole>} />
            <Route path="pricing" element={<RequireRole roles={A.pricing}><Pricing /></RequireRole>} />
            <Route path="service-classes" element={<RequireRole roles={A.admin}><ServiceClasses /></RequireRole>} />
            <Route path="security" element={<Security />} />
          </Route>

          <Route path="/driver" element={<RequireRole roles={['driver']}><DriverLayout /></RequireRole>}>
            <Route index element={<DriverHome />} />
            <Route path="bookings" element={<DriverBookings />} />
            <Route path="sales" element={<DriverSales />} />
            <Route path="walk-in" element={<WalkIn />} />
          </Route>

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </>
  );
}
