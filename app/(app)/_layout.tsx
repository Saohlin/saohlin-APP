import { Stack } from 'expo-router';
import { useEffect } from 'react';

import { RequireMembership, RequireOnboarded, useSession } from '../../auth';
import { onMembershipChange, startPayments } from '../../lib/payments';

// Signed-in app. RequireOnboarded covers session, verification and onboarding;
// RequireMembership sends non-members to the subscribe-first screen.
export default function AppLayout() {
  const { session, refresh } = useSession();
  // RevenueCat's user is the Supabase user, so "Manage membership" and renewals map back.
  useEffect(() => {
    void startPayments(session?.userId ?? null);
  }, [session?.userId]);
  // A renewal, cancellation or refund while the app is open: reload what the server says.
  useEffect(() => onMembershipChange(() => void refresh()), [refresh]);

  return (
    <RequireOnboarded>
      <RequireMembership>
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: 'transparent' } }}>
          <Stack.Screen name="(drawer)" />
          <Stack.Screen name="paywall" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
        </Stack>
      </RequireMembership>
    </RequireOnboarded>
  );
}
