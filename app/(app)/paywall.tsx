import { useRouter } from 'expo-router';

import { MembershipOffer } from '../../components/membership/MembershipOffer';

/**
 * Paywall, shown as a modal so the conversation underneath is kept and can
 * resume after purchase. Entitlement is decided on the server, never here.
 * The same offer is the subscribe-first screen (app/membership.tsx).
 */
export default function Paywall() {
  const router = useRouter();
  return <MembershipOffer onClose={() => (router.canGoBack() ? router.back() : router.replace('/chat'))} />;
}
