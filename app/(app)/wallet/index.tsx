import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';

import { useSession } from '../../../auth';
import { Banner, Divider, GlassCard, LiquidButton, Screen, SecondaryButton, Text, TopBar, Wordmark } from '../../../components/ui';
import { useI18n } from '../../../i18n';
import { canRedeemCode, loadOffer, manageSubscription, redeemCode, startPayments } from '../../../lib/payments';
import { type as typeScale } from '../../../theme';

function shortDate(iso: string) {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${Number(d)}. ${Number(m)}. ${y}`;
}

/**
 * "Moje členství" (Claudia's wallet mock-up, 20 Dec 2026): the membership, the
 * credit balance, and everything to do about either. Only for accounts on credits;
 * the others keep the membership card on the profile.
 */
export default function Wallet() {
  const { t, tp, formatNumber } = useI18n();
  const router = useRouter();
  const { entitlement, credits, session, refresh } = useSession();
  const userId = session?.userId ?? null;

  // The balance changes elsewhere (a reply, a purchase, a refund): read it on every visit.
  useFocusEffect(
    useCallback(() => {
      void refresh().catch(() => {});
    }, [refresh]),
  );

  const [price, setPrice] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      await startPayments(userId);
      const offer = await loadOffer();
      if (live) setPrice(offer?.price ?? null);
    })();
    return () => {
      live = false;
    };
  }, [userId]);

  if (!credits.on) return <Redirect href="/profile" />;

  const member = entitlement.active;
  // Test access and gifts have no price of their own.
  const paid = member && entitlement.store !== 'promotional' && !!entitlement.store;
  const status = t(member ? 'credits.active' : 'credits.inactive');
  const until = member
    ? entitlement.renewsAt
      ? t('membership.renewsOn', { date: shortDate(entitlement.renewsAt) })
      : entitlement.periodEndsAt
        ? t('membership.endsOn', { date: shortDate(entitlement.periodEndsAt) })
        : null
    : null;

  const links: (readonly [string, () => void])[] = [
    [t('credits.history'), () => router.push('/wallet/history')],
    ...(paid ? [[t('membership.manage'), () => void manageSubscription()] as const] : []),
  ];

  return (
    <Screen scroll header={<TopBar onBack={() => (router.canGoBack() ? router.back() : router.replace('/chat'))} />}>
      {entitlement.billingProblem ? (
        <Banner
          tone="warning"
          title={t('membership.billingProblemTitle')}
          message={t('membership.billingProblemMessage')}
          className="mb-md"
        />
      ) : null}

      <GlassCard className="mt-sm" padding="gap-lg px-md py-xl">
        <View className="items-center gap-md">
          <Wordmark width={120} />
          <Text variant="titleLg" center numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
            {t('credits.title')}
          </Text>
        </View>

        <View className="gap-xxs">
          <Text variant="bodyMedium">{t('credits.planName')}</Text>
          <Text variant="chat" tone="secondary">
            {paid && price ? `${t('membership.perMonth', { price })} • ${status}` : status}
          </Text>
          {until ? (
            <Text variant="caption" tone="tertiary">
              {until}
            </Text>
          ) : null}
          {member ? null : (
            <SecondaryButton compact title={t('membership.activate')} onPress={() => router.push('/paywall')} className="mt-xs self-start" />
          )}
        </View>

        <Divider />

        <View
          accessible
          accessibilityLabel={`${t('credits.available')}: ${tp('credits.count', credits.available)}`}
          className="items-center gap-xs">
          <Text variant="label" tone="accent">
            {t('credits.available')}
          </Text>
          <Text variant="bodyMedium" tone="accent" numberOfLines={1} adjustsFontSizeToFit style={typeScale.balance}>
            {formatNumber(credits.available)}
          </Text>
        </View>

        <View className="gap-sm">
          <LiquidButton title={t('credits.buy')} onPress={() => router.push('/wallet/buy')} />
          {canRedeemCode ? <SecondaryButton title={t('credits.redeem')} onPress={() => void redeemCode()} /> : null}
        </View>

        <View className="items-center gap-xs">
          <View className="flex-row flex-wrap items-center justify-center gap-x-xs">
            {links.map(([label, onPress], i) => (
              <View key={label} className="flex-row items-center gap-xs">
                {i > 0 ? (
                  <Text variant="caption" tone="tertiary">
                    ·
                  </Text>
                ) : null}
                <Pressable accessibilityRole="button" hitSlop={10} onPress={onPress} className="py-xs active:opacity-60">
                  <Text variant="caption" tone="secondary" className="underline">
                    {label}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
          <Text variant="caption" tone="tertiary" center>
            {t('credits.neverExpire')}
          </Text>
        </View>
      </GlassCard>
    </Screen>
  );
}
