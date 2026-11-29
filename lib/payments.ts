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
 * Keys: EXPO_PUBLIC_REVENUECAT_IOS_KEY (appl_...) and
 * EXPO_PUBLIC_REVENUECAT_ANDROID_KEY (goog_...): RevenueCat public SDK keys,
 * safe to ship in the app. The secret key lives only in the Edge Function.
 */
import type * as RC from 'react-native-purchases';
import { Linking, Platform } from 'react-native';

import { supabase } from './supabase';

type PurchasesModule = typeof RC.default;
type Package = RC.PurchasesPackage;

function load(): { Purchases: PurchasesModule; CANCELLED: string; PENDING: string } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-purchases') as typeof RC;
    const Purchases = mod.default;
    if (!Purchases?.configure) return null;
    const codes = Purchases.PURCHASES_ERROR_CODE;
    return { Purchases, CANCELLED: String(codes.PURCHASE_CANCELLED_ERROR), PENDING: String(codes.PAYMENT_PENDING_ERROR) };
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
 * Configure once and identify the signed-in user, so RevenueCat's app user id
 * is the Supabase user id (the webhook maps purchases back by it).
 */
export async function startPayments(userId: string | null): Promise<void> {
  if (!rc || !apiKey || !userId || userId === currentUser) return;
  try {
    if (!configured) {
      rc.Purchases.configure({ apiKey, appUserID: userId });
      configured = true;
    } else {
      await rc.Purchases.logIn(userId);
    }
    currentUser = userId;
  } catch {
    /* tried again on the next screen that needs it */
  }
}

/** On sign-out, so the next account on this phone starts clean. */
export async function stopPayments(): Promise<void> {
  if (!rc || !configured || !currentUser) return;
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

export type PurchaseOutcome = 'active' | 'cancelled' | 'pending' | 'notFound' | 'failed';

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
  try {
    await rc.Purchases.purchasePackage(offer.pkg);
  } catch (e) {
    const code = String((e as { code?: unknown }).code ?? '');
    if (code === rc.CANCELLED || (e as { userCancelled?: boolean }).userCancelled) return 'cancelled';
    if (code === rc.PENDING) return 'pending';
    return 'failed';
  }
  return (await syncAfterStore()) ? 'active' : 'failed';
}

export async function restore(): Promise<PurchaseOutcome> {
  if (!rc || !configured) return 'failed';
  try {
    await rc.Purchases.restorePurchases();
  } catch {
    return 'failed';
  }
  return (await syncAfterStore()) ? 'active' : 'notFound';
}

/** The store's own subscription page: change or cancel is done there. */
export async function manageSubscription(): Promise<void> {
  if (rc && configured && Platform.OS === 'ios') {
    try {
      await rc.Purchases.showManageSubscriptions();
      return;
    } catch {
      /* fall back to the link */
    }
  }
  await Linking.openURL(
    Platform.OS === 'android'
      ? 'https://play.google.com/store/account/subscriptions'
      : 'https://apps.apple.com/account/subscriptions',
  ).catch(() => {});
}
