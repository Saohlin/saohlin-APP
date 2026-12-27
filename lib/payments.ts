/**
 * Subscriptions through RevenueCat (Apple App Store, later Google Play).
 *
 * Access is decided on the server (public.entitlements, written by the
 * `payments` Edge Function), never here. This module only shows the offer,
 * starts a purchase or restore, and then asks the server to sync, so access
 * opens at once instead of waiting for RevenueCat's webhook.
 *
 * react-native-purchases is loaded behind a guard, like expo-audio: a build
 * made before it was added (or Expo Go) would otherwise crash on import. Without
 * it, or without an API key, `paymentsReady` is false and the paywall says the
 * purchase is not available yet.
 *
 * Credit packs are one-time purchases in their own offering, `credits`. What a pack
 * is worth comes from the server (credit_products), and the server adds the credits
 * when RevenueCat reports the purchase; this module only waits for the new balance.
 *
 * Keys: EXPO_PUBLIC_REVENUECAT_IOS_KEY (appl_...) and
 * EXPO_PUBLIC_REVENUECAT_ANDROID_KEY (goog_...): RevenueCat public SDK keys,
 * safe to ship in the app. The secret key lives only in the Edge Function.
 */
import type * as RC from 'react-native-purchases';
import { Linking, Platform } from 'react-native';

import { getCreditProducts, getCredits } from './api/credits';
import { supabase } from './supabase';

type PurchasesModule = typeof RC.default;
type Package = RC.PurchasesPackage;

type ErrorCodes = {
  CANCELLED: string;
  PENDING: string;
  NETWORK: string;
  NOT_ALLOWED: string;
  UNAVAILABLE: string;
  ALREADY_OWNED: string;
};

function load(): ({ Purchases: PurchasesModule } & ErrorCodes) | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-purchases') as typeof RC;
    const Purchases = mod.default;
    if (!Purchases?.configure) return null;
    const c = Purchases.PURCHASES_ERROR_CODE;
    return {
      Purchases,
      CANCELLED: String(c.PURCHASE_CANCELLED_ERROR),
      PENDING: String(c.PAYMENT_PENDING_ERROR),
      NETWORK: String(c.NETWORK_ERROR),
      NOT_ALLOWED: String(c.PURCHASE_NOT_ALLOWED_ERROR),
      UNAVAILABLE: String(c.PRODUCT_NOT_AVAILABLE_FOR_PURCHASE_ERROR),
      ALREADY_OWNED: String(c.PRODUCT_ALREADY_PURCHASED_ERROR),
    };
  } catch {
    return null;
  }
}

const rc = load();
const apiKey =
  Platform.OS === 'ios'
    ? process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY
    : Platform.OS === 'android'
      ? process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY
      : undefined;

/** This build can sell the subscription (module present, key set, a phone). */
export const paymentsReady = rc !== null && !!apiKey;

let configured = false;
let currentUser: string | null = null;
/**
 * Changes on every sign-in and sign-out. A purchase, restore or store update that
 * started for one account and finishes after another has signed in on the same
 * phone is dropped, so one person never sees another person's membership.
 */
let identity = 0;

// One store listener for the life of the app, also across development reloads
// (a second one would sync and reload twice for every change).
declare global {
  var __saohlinPaymentsListener: boolean | undefined;
}
/** Called after the store reports a change (renewal, cancellation, refund) and the server has synced. */
const changeListeners = new Set<() => void>();

export function onMembershipChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/**
 * Configure once and identify the signed-in user, so RevenueCat's app user id
 * is the Supabase user id (the webhook maps purchases back by it).
 */
export async function startPayments(userId: string | null): Promise<void> {
  if (!rc || !apiKey || !userId || userId === currentUser) return;
  try {
    if (!configured) {
      rc.Purchases.configure({ apiKey, appUserID: userId });
      configured = true;
      if (!globalThis.__saohlinPaymentsListener) {
        globalThis.__saohlinPaymentsListener = true;
        // While the app is open the store may renew, cancel or refund: sync, then let the app reload.
        rc.Purchases.addCustomerInfoUpdateListener(() => {
          if (!currentUser) return;
          const at = identity;
          void syncMembership()
            .catch(() => false)
            .then(() => {
              if (at === identity) changeListeners.forEach((l) => l());
            });
        });
      }
    } else {
      await rc.Purchases.logIn(userId);
    }
    identity += 1;
    currentUser = userId;
  } catch {
    /* tried again on the next screen that needs it */
  }
}

/** On sign-out, so the next account on this phone starts clean. */
export async function stopPayments(): Promise<void> {
  if (!rc || !configured || !currentUser) return;
  identity += 1;
  currentUser = null;
  await rc.Purchases.logOut().catch(() => {});
}

export type Offer = {
  pkg: Package;
  /** Store-formatted price, e.g. "9,99 €", in the user's currency. */
  price: string;
};

/** The membership on sale: the current offering's monthly package, or its first. */
export async function loadOffer(): Promise<Offer | null> {
  if (!rc || !configured) return null;
  try {
    const offerings = await rc.Purchases.getOfferings();
    const current = offerings.current;
    const pkg = current?.monthly ?? current?.availablePackages[0] ?? null;
    return pkg ? { pkg, price: pkg.product.priceString } : null;
  } catch {
    return null;
  }
}

export type PurchaseOutcome =
  | 'active'
  | 'cancelled'
  | 'pending'
  | 'notFound'
  /** No connection to the store. */
  | 'network'
  /** Purchases are switched off on this device (Screen Time, parental controls, a work profile). */
  | 'notAllowed'
  /** The store does not offer the product right now (region, store account, a store outage). */
  | 'unavailable'
  | 'failed';

/**
 * Ask the server to read this user's subscription from RevenueCat and store it.
 * True when the server now counts the user as a member.
 */
export async function syncMembership(): Promise<boolean> {
  const { data, error } = await supabase.functions.invoke<{ active?: boolean }>('payments', { body: { action: 'sync' } });
  return !error && data?.active === true;
}

/** Sync, with one retry: Apple's receipt can take a moment to reach RevenueCat. */
async function syncAfterStore(): Promise<boolean> {
  if (await syncMembership().catch(() => false)) return true;
  await new Promise((r) => setTimeout(r, 2500));
  return syncMembership().catch(() => false);
}

export async function purchase(offer: Offer): Promise<PurchaseOutcome> {
  if (!rc) return 'failed';
  const at = identity;
  try {
    await rc.Purchases.purchasePackage(offer.pkg);
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? '');
    if (code === rc.CANCELLED || (e as { userCancelled?: boolean }).userCancelled) return 'cancelled';
    if (code === rc.PENDING) return 'pending';
    // Already subscribed with this store account (a reinstall, a second phone): restore it instead.
    if (code === rc.ALREADY_OWNED) return restore();
    if (code === rc.NETWORK) return 'network';
    if (code === rc.NOT_ALLOWED) return 'notAllowed';
    if (code === rc.UNAVAILABLE) return 'unavailable';
    return 'failed';
  }
  if (at !== identity) return 'cancelled';
  return (await syncAfterStore()) ? 'active' : 'failed';
}

/** RevenueCat's offering with the credit packs. */
const CREDITS_OFFERING = 'credits';
/** Pack names, the same in every language. */
const PACK_NAMES: Record<string, string> = {
  saohlin_credits_400: 'Mini',
  saohlin_credits_850: 'Light',
  saohlin_credits_2200: 'Deep',
  saohlin_credits_4000: 'Premium',
};

export type Pack = {
  productId: string;
  name: string;
  credits: number;
  /** Store-formatted price, e.g. "5,00 €". */
  price: string;
  pkg: Package;
};

/** The packs both the store and the server know, or null when the store cannot be asked. */
export async function loadPacks(): Promise<Pack[] | null> {
  if (!rc || !configured) return null;
  try {
    const [offerings, products] = await Promise.all([rc.Purchases.getOfferings(), getCreditProducts()]);
    // Google can add ":<purchase option>" to a product id.
    const inStore = new Map(
      (offerings.all[CREDITS_OFFERING]?.availablePackages ?? []).map((p) => [p.product.identifier.split(':')[0], p] as const),
    );
    return products.flatMap(({ productId, credits }) => {
      const pkg = inStore.get(productId);
      return pkg ? [{ productId, name: PACK_NAMES[productId] ?? '', credits, price: pkg.product.priceString, pkg }] : [];
    });
  } catch {
    return null;
  }
}

export type PackOutcome =
  /** Paid, and the credits are on the account. */
  | 'added'
  /** Paid; the credits are still on their way. */
  | 'late'
  | Exclude<PurchaseOutcome, 'active' | 'notFound'>;

/** How long to wait for the credits: the webhook usually takes a few seconds. */
const CREDITS_WAIT_MS = 25_000;
const CREDITS_POLL_MS = 2_000;

export async function purchasePack(pack: Pack): Promise<PackOutcome> {
  if (!rc) return 'failed';
  const at = identity;
  // Without the balance before, there is no telling later whether the credits arrived.
  const before = await getCredits().catch(() => null);
  if (!before) return 'network';
  try {
    await rc.Purchases.purchasePackage(pack.pkg);
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? '');
    if (code === rc.CANCELLED || (e as { userCancelled?: boolean }).userCancelled) return 'cancelled';
    if (code === rc.PENDING) return 'pending';
    if (code === rc.NETWORK) return 'network';
    if (code === rc.NOT_ALLOWED) return 'notAllowed';
    if (code === rc.UNAVAILABLE) return 'unavailable';
    return 'failed';
  }
  if (at !== identity) return 'cancelled';
  // Asks the server to look now; it adds the pack at once if that is switched on.
  await syncMembership().catch(() => false);
  const until = Date.now() + CREDITS_WAIT_MS;
  for (;;) {
    const now = await getCredits().catch(() => null);
    if (at !== identity) return 'cancelled';
    if (now && now.balance > before.balance) return 'added';
    if (Date.now() >= until) return 'late';
    await new Promise((r) => setTimeout(r, CREDITS_POLL_MS));
  }
}

/** Apple's own screen for an offer code. Google's comes with the HEROHERO offer (phase 8). */
export const canRedeemCode = paymentsReady && Platform.OS === 'ios';

export async function redeemCode(): Promise<void> {
  if (!rc || !configured || Platform.OS !== 'ios') return;
  // The purchase, if any, arrives through the store listener above.
  await rc.Purchases.presentCodeRedemptionSheet().catch(() => {});
}

export async function restore(): Promise<PurchaseOutcome> {
  if (!rc || !configured) return 'failed';
  const at = identity;
  try {
    await rc.Purchases.restorePurchases();
  } catch (e) {
    return String((e as { code?: unknown }).code ?? '') === rc.NETWORK ? 'network' : 'failed';
  }
  if (at !== identity) return 'cancelled';
  return (await syncAfterStore()) ? 'active' : 'notFound';
}

/** The store's own subscription page: change or cancel is done there. */
export async function manageSubscription(): Promise<void> {
  if (rc && configured) {
    try {
      if (Platform.OS === 'ios') {
        await rc.Purchases.showManageSubscriptions();
        return;
      }
      // The exact page for this subscription (Google Play, or Apple when bought on another device).
      const url = (await rc.Purchases.getCustomerInfo()).managementURL;
      if (url) {
        await Linking.openURL(url);
        return;
      }
    } catch {
      /* fall back to the general link */
    }
  }
  await Linking.openURL(
    Platform.OS === 'android'
      ? 'https://play.google.com/store/account/subscriptions'
      : 'https://apps.apple.com/account/subscriptions',
  ).catch(() => {});
}
