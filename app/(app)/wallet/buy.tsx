import { Redirect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { View } from 'react-native';

import { useSession } from '../../../auth';
import { Banner, ErrorState, GlassCard, LoadingState, Screen, SecondaryButton, Text, TopBar, type Tone } from '../../../components/ui';
import { useI18n, type Dictionary, type Path } from '../../../i18n';
import { loadPacks, paymentsReady, purchasePack, startPayments, type Pack, type PackOutcome } from '../../../lib/payments';

/** What to say after a purchase that did not simply add the credits. `cancelled` needs no words. */
const NOTICE: Partial<Record<PackOutcome, { tone: Tone; key: Path<Dictionary> }>> = {
  late: { tone: 'info', key: 'credits.late' },
  pending: { tone: 'info', key: 'membership.purchasePending' },
  network: { tone: 'warning', key: 'membership.purchaseNetwork' },
  notAllowed: { tone: 'warning', key: 'membership.purchaseNotAllowed' },
  unavailable: { tone: 'warning', key: 'credits.packUnavailable' },
  failed: { tone: 'error', key: 'membership.purchaseFailed' },
};

/**
 * The credit packs. Names, prices and currency come from the store, what a pack is
 * worth from the server. Buying more needs an active membership (Claudia, 22 Dec
 * 2026); a pack that was paid for is credited in any case.
 */
export default function BuyCredits() {
  const { t, tp, formatNumber } = useI18n();
  const router = useRouter();
  const { entitlement, credits, session, refresh } = useSession();
  const userId = session?.userId ?? null;

  const [packs, setPacks] = useState<Pack[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [buying, setBuying] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: Tone; message: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    await startPayments(userId);
    setPacks(paymentsReady ? await loadPacks() : null);
    setLoading(false);
  }, [userId]);
  useEffect(() => {
    void load();
  }, [load]);

  const count = (n: number) => tp('credits.count', n, { count: formatNumber(n) });

  const buy = async (pack: Pack) => {
    if (buying) return;
    setNotice(null);
    setBuying(pack.productId);
    const outcome = await purchasePack(pack);
    await refresh().catch(() => {});
    setBuying(null);
    if (outcome === 'added') {
      setNotice({ tone: 'success', message: t('credits.added', { credits: count(pack.credits) }) });
      return;
    }
    const n = NOTICE[outcome];
    if (n) setNotice({ tone: n.tone, message: t(n.key) });
  };

  if (!credits.on) return <Redirect href="/profile" />;
  const member = entitlement.active;

  return (
    <Screen scroll header={<TopBar title={t('credits.buy')} onBack={() => (router.canGoBack() ? router.back() : router.replace('/wallet'))} />}>
      <Text variant="caption" center className="self-center pt-xs max-w-[300px]">
        {t('credits.buyMessage')}
      </Text>
      <Text variant="bodyMedium" tone="accent" center className="pt-sm">
        {`${t('credits.available')}: ${formatNumber(credits.available)}`}
      </Text>

      {notice ? <Banner tone={notice.tone} message={notice.message} onDismiss={() => setNotice(null)} className="mt-md" /> : null}
      {member ? null : (
        <Banner
          tone="info"
          message={t('credits.needsMembership')}
          actionLabel={t('membership.activate')}
          onAction={() => router.push('/paywall')}
          className="mt-md"
        />
      )}

      {loading ? (
        <LoadingState compact />
      ) : !packs?.length ? (
        <ErrorState compact title={t('credits.buy')} message={t('credits.packUnavailable')} onRetry={() => void load()} />
      ) : (
        <View className="gap-sm pt-lg">
          {packs.map((p) => (
            <GlassCard key={p.productId} padding="flex-row items-center gap-sm px-md py-md">
              <View className="flex-1 gap-xxs">
                <Text variant="label" tone="accent">
                  {p.name}
                </Text>
                <Text variant="bodyMedium">{count(p.credits)}</Text>
                {/* The price is set in the body font: the display font of the button has no euro sign. */}
                <Text variant="chat" tone="secondary">
                  {p.price}
                </Text>
              </View>
              <SecondaryButton
                compact
                title={t(buying === p.productId ? 'credits.buying' : 'credits.buyOne')}
                accessibilityLabel={`${p.name}, ${count(p.credits)}, ${t('credits.buyFor', { price: p.price })}`}
                disabled={!member || buying !== null}
                onPress={() => void buy(p)}
              />
            </GlassCard>
          ))}
        </View>
      )}

      <View className="gap-xs pt-lg">
        <Text variant="section" tone="secondary">
          {t('credits.pricesTitle')}
        </Text>
        {(['credits.priceReply', 'credits.priceVoice', 'credits.priceDictation', 'credits.priceFree', 'credits.neverExpire'] as const).map((key) => (
          <Text key={key} variant="caption">
            {t(key)}
          </Text>
        ))}
      </View>
    </Screen>
  );
}
