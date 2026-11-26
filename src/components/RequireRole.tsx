import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import type { AppRole } from '@/lib/types';
import { Spinner } from './ui';

/**
 * UX-level route guard only. Real enforcement is Row Level Security and
 * server-side functions in the database.
 */
export function RequireRole({ roles, children }: { roles: AppRole[]; children: ReactNode }) {
  const { loading, session, role } = useAuth();
  const loc = useLocation();
  if (loading) return <Spinner />;
  if (!session) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (!role || !roles.includes(role)) {
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <h1 className="text-lg font-semibold">No access</h1>
        <p className="mt-2 text-sm text-gray-600">Your account does not have access to this area. Ask the IsiFleets administrator to activate your account.</p>
        <a href="/login" className="mt-4 inline-block text-sm font-semibold text-brand-600 underline">Back to login</a>
      </div>
    );
  }
  return <>{children}</>;
}

export function homeFor(role: AppRole | null): string {
  if (role === 'super_admin' || role === 'dispatcher') return '/admin';
  if (role === 'driver') return '/driver';
  return '/login';
}
