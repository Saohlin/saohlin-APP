import { Redirect, type Href } from 'expo-router';
import { useRef, type ReactNode } from 'react';

import { LoadingState } from '../components/ui';
import { useSession } from './SessionProvider';
import type { AuthStatus, CreditsHint, EntitlementHint } from './types';

/** Where a given status belongs, if it is not where it is. */
export const HOME_FOR: Record<AuthStatus, Href | null> = {
  restoring: null,
  guest: '/sign-in',
  needsVerification: '/verify-email',
  // Kept mapped for older server responses; consent is now given on the profile screen.
  needsConsent: '/profile-setup',
  needsProfile: '/profile-setup',
  needsDeeper: '/deeper',
  ready: '/chat',
};

/**
 * Requires a session. Guards handle navigation only; the server enforces access.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { status } = useSession();
  if (status === 'restoring') return <LoadingState />;
  if (status === 'guest') return <Redirect href="/sign-in" />;
  if (status === 'needsVerification') return <Redirect href="/verify-email" />;
  return <>{children}</>;
}

/** Signed-in app. Also requires completed onboarding, so it can't be deep-linked past. */
export function RequireOnboarded({ children }: { children: ReactNode }) {
  const { status } = useSession();
  if (status === 'restoring') return <LoadingState />;
  const home = HOME_FOR[status];
  if (status !== 'ready' && home) return <Redirect href={home} />;
  return <>{children}</>;
}

/** The onboarding stack itself: signed in, but deliberately not yet finished. */
export function RequireSessionOnly({ children }: { children: ReactNode }) {
  const { status } = useSession();
  if (status === 'restoring') return <LoadingState />;
  if (status === 'guest') return <Redirect href="/sign-in" />;
  if (status === 'needsVerification') return <Redirect href="/verify-email" />;
  if (status === 'needsProfile') return <Redirect href="/profile-setup" />;
  if (status === 'ready') return <Redirect href="/chat" />;
  return <>{children}</>;
}

/**
 * Sign-in and sign-up. Users waiting on email confirmation have no session yet,
 * so they can still reach these screens (e.g. to sign in once confirmed).
 */
export function RequireGuest({ children }: { children: ReactNode }) {
  const { status } = useSession();
  if (status === 'restoring') return <LoadingState />;
  if (status !== 'guest' && status !== 'needsVerification') {
    const home = HOME_FOR[status];
    if (home) return <Redirect href={home} />;
  }
  return <>{children}</>;
}

/** Members, free replies, and anybody with credits left: bought credits outlive the membership. */
export function mayEnter(entitlement: EntitlementHint, credits: CreditsHint): boolean {
  return entitlement.active || entitlement.trialRemaining > 0 || (credits.on && credits.available > 0);
}

/**
 * Subscribe first (Claudia, 24 Nov 2026: no free trial at launch). Inside the
 * signed-in app, a user who is not a member and has neither free replies nor
 * credits left is sent to /membership. Navigation only: the server decides.
 *
 * Somebody let in by their credits stays until the app is opened again: the reply
 * that used the last ones must not disappear while it is being read.
 */
export function RequireMembership({ children }: { children: ReactNode }) {
  const { entitlement, credits, session } = useSession();
  const enteredWithCredits = useRef<string | null>(null);
  const userId = session?.userId ?? null;
  if (!entitlement.active && credits.on && credits.available > 0) enteredWithCredits.current = userId;
  const stays = userId !== null && enteredWithCredits.current === userId;
  if (!mayEnter(entitlement, credits) && !stays) return <Redirect href="/membership" />;
  return <>{children}</>;
}

/**
 * Paywall route gate. Decides what to show, never what to allow: entitlement is
 * checked on the server for every message. Never use this to guard data or AI calls.
 */
export function RequirePaidRoute({ children }: { children: ReactNode }) {
  const { entitlement } = useSession();
  if (!entitlement.active && entitlement.trialRemaining <= 0) {
    return <Redirect href="/paywall" />;
  }
  return <>{children}</>;
}
