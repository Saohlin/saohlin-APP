import { Redirect } from 'expo-router';

import { useSession } from '../auth';
import { HOME_FOR, mayEnter } from '../auth/guards';
import { MembershipOffer } from '../components/membership/MembershipOffer';
import { LoadingState } from '../components/ui';

/**
 * Subscribe first (Claudia, 24 Nov 2026: no free trial at launch). Signed in and
 * onboarded, but not a member yet: this is the only screen until they subscribe,
 * restore, or sign out. Outside the (app) group, so its own gate cannot loop.
 * Guards navigate only; the server refuses every AI call to a non-member anyway.
 */
export default function MembershipGate() {
  const { status, entitlement, credits } = useSession();
  if (status === 'restoring') return <LoadingState />;
  if (status !== 'ready') {
    const home = HOME_FOR[status];
    return home ? <Redirect href={home} /> : <LoadingState />;
  }
  if (mayEnter(entitlement, credits)) return <Redirect href="/chat" />;
  return <MembershipOffer gate />;
}
