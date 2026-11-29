import { Stack } from 'expo-router';
import { useEffect } from 'react';

import { RequireMembership, RequireOnboarded, useSession } from '../../auth';
import { startPayments } from '../../lib/payments';

// Signed-in app. RequireOnboarded covers session, verification and onboarding;
// RequireMembership sends non-members to the subscribe-first screen.
export default function AppLayout() {
  const { session } = useSession();
  // RevenueCat's user is the Supabase user, so "Manage membership" and renewals map back.
  useEffect(() => {
    void startPayments(session?.userId ?? null);
  }, [session?.userId]);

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
