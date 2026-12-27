import { useCallback, useEffect, useState } from 'react';
import { Pressable, View } from 'react-native';

import { useSession } from '../../auth';
import { MeshBackdrop } from '../brand/MeshBackdrop';
import { Banner, GlassCard, Icon, LiquidButton, Screen, Text, TopBar } from '../ui';
import { useI18n } from '../../i18n';
import { openLegal } from '../../lib/legal';
import { loadOffer, paymentsReady, purchase, restore, startPayments, type Offer, type PurchaseOutcome } from '../../lib/payments';
import { fonts, useTheme, type as typeScale } from '../../theme';

/**
 * The one oversized number on the screen. Type on this screen is kept to two
 * families and few sizes: the display font for the heading, the two small
 * labels and the button; the body font at 15 for reading, 12 for notes and
 * links, and this for the price.
 */
const PRICE_TYPE = {
  fontFamily: fonts.bodySemibold,
  fontSize: typeScale.titleLg.fontSize,
  lineHeight: typeScale.titleLg.lineHeight,
} as const;

/** Shown until the store answers, and if it cannot (Private Members price). */
const FALLBACK_PRICE = '9,99 €';

/** What membership includes. The same four lines the welcome screen promises. */
const BENEFITS = [
  'welcome.benefitSupport',
  'welcome.benefitMemory',
  'welcome.benefitJournal',
  'welcome.benefitMantras',
] as const;

type NoticeKey =
  | 'purchaseFailed'
  | 'purchasePending'
  | 'purchaseNetwork'
  | 'purchaseNotAllowed'
  | 'purchaseUnavailable'
  | 'restoreNone'
  | 'restoreFailed'
  | 'notAvailable';
type Notice = { tone: 'success' | 'warning' | 'error' | 'info'; key: NoticeKey };

/** What to tell the user when a purchase or restore did not open the membership. */
function noticeFor(outcome: PurchaseOutcome, restoring: boolean): Notice | null {
  switch (outcome) {
    case 'active':
    case 'cancelled':
      return null;
    case 'pending':
      return { tone: 'info', key: 'purchasePending' };
    case 'notFound':
      return { tone: 'info', key: 'restoreNone' };
    case 'network':
      return { tone: 'warning', key: 'purchaseNetwork' };
    case 'notAllowed':
      return { tone: 'warning', key: 'purchaseNotAllowed' };
    case 'unavailable':
      return { tone: 'warning', key: 'purchaseUnavailable' };
    default:
      return { tone: 'error', key: restoring ? 'restoreFailed' : 'purchaseFailed' };
  }
}

/**
 * The membership offer, with purchase and restore.
 *
 * Two places use it:
 *   - `gate`: right after onboarding, before anything else (Claudia, 24 Nov 2026:
 *     no free trial at launch). No close button; signing out is the way out.
 *   - the paywall modal, opened from the profile or when a message is held.
 *
 * Access is decided on the server, never here: after a purchase or restore the
 * server is asked to sync, then the session is reloaded. The gate closes itself
 * when the session says the user is a member.
 */
export function MembershipOffer({ gate = false, onClose }: { gate?: boolean; onClose?: () => void }) {
  const { t, tp } = useI18n();
  const { entitlement, credits, session, refresh, signOut } = useSession();
  const { colors } = useTheme();

  const [offer, setOffer] = useState<Offer | null>(null);
  const [busy, setBusy] = useState<'buy' | 'restore' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      await startPayments(session?.userId ?? null);
      const o = await loadOffer();
      if (live) setOffer(o);
    })();
    return () => {
      live = false;
    };
  }, [session?.userId]);

  const done = useCallback(async () => {
    await refresh();
    if (!gate) onClose?.();
  }, [gate, onClose, refresh]);

  const onBuy = useCallback(async () => {
    setNotice(null);
    if (!paymentsReady || !offer) {
      setNotice({ tone: 'info', key: 'notAvailable' });
      return;
    }
    setBusy('buy');
    const outcome = await purchase(offer);
    setBusy(null);
    if (outcome === 'active') await done();
    else setNotice(noticeFor(outcome, false));
  }, [done, offer]);

  const onRestore = useCallback(async () => {
    setNotice(null);
    if (!paymentsReady) {
      setNotice({ tone: 'info', key: 'notAvailable' });
      return;
    }
    setBusy('restore');
    const outcome = await restore();
    setBusy(null);
    if (outcome === 'active') await done();
    else setNotice(noticeFor(outcome, true));
  }, [done]);

  // With credits, AI is not in the monthly price, and the screen says so before the purchase.
  const message = credits.on
    ? 'membership.creditsMessage'
    : gate
      ? 'membership.gateMessage'
      : 'membership.paywallMessage';
  const benefits = credits.on
    ? [
        t('membership.creditsBenefitCards'),
        t('welcome.benefitJournal'),
        ...(credits.welcome > 0
          ? [t('membership.creditsBenefitWelcome', { credits: tp('credits.count', credits.welcome) })]
          : []),
      ]
    : BENEFITS.map((key) => t(key).replace(/\n/g, ' '));

  const links: (readonly [string, () => void])[] = [
    [t('membership.restore'), () => void onRestore()],
    [t('legal.termsShort'), () => openLegal('terms')],
    [t('legal.membershipShort'), () => openLegal('membership')],
    [t('legal.privacyShort'), () => openLegal('privacy')],
  ];

  return (
    // The paywall is a modal, its own native sheet without the root backdrop, so it
    // paints the backdrop reversed. The gate is a normal screen and does the same.
    <View className="flex-1">
      <MeshBackdrop reversed />
      <Screen
        scroll
        header={
          gate ? (
            <TopBar />
          ) : (
            <TopBar action="close" actionVariant="plain" actionLabel={t('common.close')} onActionPress={onClose} />
          )
        }>
        {entitlement.billingProblem ? (
          <Banner
            tone="warning"
            title={t('membership.billingProblemTitle')}
            message={t('membership.billingProblemMessage')}
            className="mt-sm"
          />
        ) : null}
        {notice ? (
          <Banner
            tone={notice.tone}
            message={t(`membership.${notice.key}`)}
            onDismiss={() => setNotice(null)}
            className="mt-sm"
          />
        ) : null}

        <View className="flex-1 justify-center gap-lg pb-sm">
          <View className="items-center gap-xs">
            {/* The feedback screen's heading style, kept to one line. */}
            <Text variant="display" tone="accent" center numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
              {t(gate ? 'membership.gateTitle' : 'membership.paywallTitle')}
            </Text>
            <Text variant="body" tone="secondary" center className="max-w-[300px]">
              {t(message)}
            </Text>
          </View>

          {/* The offer: one plan, so the price is the centrepiece rather than a choice. */}
          <GlassCard padding="items-center gap-xxs px-md py-lg">
            <Text variant="label" tone="accent">
              {t('membership.title')}
            </Text>
            {/* The price is set in the body font throughout: the display font has no
               euro glyph, and a store-formatted price ("9,99 €") must render as given. */}
            <View className="flex-row items-baseline gap-xxs pt-xs">
              <Text variant="bodyMedium" tone="strong" style={PRICE_TYPE}>
                {offer?.price ?? FALLBACK_PRICE}
              </Text>
              <Text variant="body" tone="secondary">
                {t('membership.perMonth', { price: '' }).trim()}
              </Text>
            </View>
            <Text variant="caption" tone="tertiary" center>
              {t('membership.noCommitment')}
            </Text>
          </GlassCard>

          <View className="gap-sm">
            {/* Larger than the card label and slightly heavier. The display font ships one
               weight, so the weight is synthesised, as on the button label. */}
            <Text
              variant="navItem"
              tone="accent"
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              style={{ fontWeight: '600' }}
              className="pb-xxs">
              {t('membership.includes')}
            </Text>
            {benefits.map((benefit) => (
              <View key={benefit} className="flex-row gap-sm">
                {/* The welcome screen's shield tick, same size and colour, centred on
                   the first line of text rather than on the whole block. */}
                <View style={{ height: typeScale.chat.lineHeight, justifyContent: 'center' }}>
                  <Icon name="shield" size={22} color={colors.accent} />
                </View>
                {/* The welcome screen breaks these lines by hand; here they wrap on their own. */}
                <Text variant="chat" tone="secondary" className="flex-1">
                  {benefit}
                </Text>
              </View>
            ))}
            {credits.on ? (
              <Text variant="caption" tone="secondary">
                {t('membership.creditsNote')}
              </Text>
            ) : null}
          </View>
        </View>
        {/* Scrolls with the page (Asma, 5 Dec 2026): not pinned to the bottom. */}
        <View className="gap-xs pt-lg">
          <LiquidButton
            title={t('membership.activate')}
            onPress={() => void onBuy()}
            loading={busy === 'buy'}
            disabled={busy !== null}
          />
          <Text variant="caption" tone="tertiary" center className="pt-xxs">
            {t('membership.renewNoteWithPrice', { price: offer?.price ?? FALLBACK_PRICE })}
          </Text>
          {/* One line, in the body font: the display font is too wide for four links side by side.
             The legal pages open inside the app (Claudia, 20 Nov 2026), and the membership and
             refund policy is among them: the terms a user needs before buying. */}
          <View className="flex-row items-center justify-center gap-xs">
            {links.map(([label, onPress], i) => (
              <View key={label} className="shrink flex-row items-center gap-xs">
                {i > 0 ? (
                  <Text variant="micro" tone="tertiary">
                    ·
                  </Text>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  hitSlop={10}
                  disabled={busy !== null}
                  onPress={onPress}
                  className="shrink py-xs active:opacity-60">
                  <Text variant="caption" tone="secondary" numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} className="underline">
                    {label}
                  </Text>
                </Pressable>
              </View>
            ))}
          </View>
          {gate ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={10}
              disabled={busy !== null}
              onPress={() => void signOut()}
              className="items-center py-xs active:opacity-60">
              <Text variant="caption" tone="tertiary">
                {t('auth.signOut')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </Screen>
    </View>
  );
}
