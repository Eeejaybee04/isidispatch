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
  const { loading, session, role, mfaNeeded } = useAuth();
  const loc = useLocation();
  if (loading) return <Spinner />;
  if (!session) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (mfaNeeded) return <Navigate to={`/login?mfa=1&next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (!role || !roles.includes(role)) {
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <h1 className="text-lg font-semibold">No access</h1>
        <p className="mt-2 text-sm text-gray-600">Your account does not have access to this area. Ask your operator's administrator to activate your account.</p>
        <a href="/login" className="mt-4 inline-block text-sm font-semibold text-brand-600 underline">Back to login</a>
      </div>
    );
  }
  return <>{children}</>;
}

export function homeFor(role: AppRole | null): string {
  if (role && (ADMIN_ROLES as AppRole[]).includes(role)) return '/admin';
  if (role === 'driver') return '/driver';
  return '/login';
}

/** Roles that use the operator back office (/admin). */
export const ADMIN_ROLES: AppRole[] = ['super_admin', 'dispatcher', 'finance_officer', 'fleet_manager'];
/** Back-office areas by role (UX only — the database enforces access). */
export const AREA_ROLES = {
  dispatch: ['super_admin', 'dispatcher'],
  fleet: ['super_admin', 'dispatcher', 'fleet_manager'],
  owners: ['super_admin', 'fleet_manager'],
  pricing: ['super_admin', 'fleet_manager'],
  finance: ['super_admin', 'dispatcher', 'finance_officer'],
  admin: ['super_admin'],
} satisfies Record<string, AppRole[]>;

/** Signed in, any role (e.g. setting up MFA before a role becomes active). */
export function RequireSession({ children }: { children: ReactNode }) {
  const { loading, session } = useAuth();
  const loc = useLocation();
  if (loading) return <Spinner />;
  if (!session) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  return <div className="mx-auto max-w-2xl p-4">{children}<a href="/login" className="mt-4 inline-block text-sm text-brand-600 underline">Continue</a></div>;
}
