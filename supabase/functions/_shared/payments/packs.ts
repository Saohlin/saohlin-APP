/**
 * Credit packs: what a RevenueCat event, or RevenueCat's list of a customer's
 * purchases, says about a store transaction. What a pack is worth and whether it
 * was already credited is decided in the database (credits_purchase).
 */

export type PackKind = "purchase" | "refund" | "reversed";

/** Sent to credits_purchase and payments_event as is; unknown values are null. */
export type StoreFacts = {
  store: string | null;
  transactionId: string | null;
  productId: string | null;
  sandbox: boolean;
  reason: string | null;
  quantity: number | null;
  eventMs: number | null;
  purchasedMs: number | null;
  price: number | null;
  priceUsd: number | null;
  currency: string | null;
  taxRate: number | null;
  storeRate: number | null;
};

export type PaymentsConfig = { entitlement: string; packs: string[]; syncPurchases: boolean };

const TRANSACTION = /^[A-Za-z0-9._:-]{1,200}$/;
const STORES = ["app_store", "play_store", "test_store"];

const text = (v: unknown, max = 200): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const whole = (v: unknown): number | null => (Number.isSafeInteger(v) ? (v as number) : null);
const matching = (v: unknown, re: RegExp): string | null => (typeof v === "string" && re.test(v) ? v : null);

/** Google can add ":<purchase option>" to a product id. */
export function packOf(productId: string | null, packs: string[]): string | null {
  const base = productId?.split(":")[0] ?? null;
  return base && packs.includes(base) ? base : null;
}

export function factsOf(event: Record<string, unknown>): StoreFacts {
  return {
    store: text(event.store)?.toLowerCase() ?? null,
    transactionId: matching(event.transaction_id, TRANSACTION),
    productId: text(event.product_id),
    // Anything not marked as a real purchase counts as a test.
    sandbox: event.environment !== "PRODUCTION",
    reason: matching(event.cancel_reason ?? event.expiration_reason, /^[A-Z_]{1,64}$/),
    quantity: whole(event.quantity),
    eventMs: whole(event.event_timestamp_ms),
    purchasedMs: whole(event.purchased_at_ms),
    price: num(event.price_in_purchased_currency),
    priceUsd: num(event.price),
    currency: matching(event.currency, /^[A-Z]{3}$/),
    taxRate: num(event.tax_percentage),
    storeRate: num(event.commission_percentage),
  };
}

/** What an event means for a pack; null when it changes nothing. */
export function packKind(type: string): PackKind | null {
  if (type === "NON_RENEWING_PURCHASE") return "purchase";
  // A pack does not renew, so the only thing that can be cancelled is the payment: a refund.
  if (type === "CANCELLATION") return "refund";
  if (type === "REFUND_REVERSED") return "reversed";
  return null;
}

/**
 * The store's id of the whole subscription, for the welcome credits: the same for
 * every renewal and after a restore on another account. Null for packs, gifts and tests.
 */
export function welcomeKey(event: Record<string, unknown>, facts: StoreFacts, isPack: boolean): string | null {
  const id = matching(event.original_transaction_id, TRANSACTION);
  if (!id || isPack || !facts.store || !STORES.includes(facts.store)) return null;
  // Google numbers renewals "GPA.1234..0", "..1": the part before is the subscription.
  return `${facts.store}:${id.split("..")[0]}`;
}

/** The packs in RevenueCat's subscriber object (`non_subscriptions`), newest first. */
export function packsOf(sub: Record<string, unknown> | null, packs: string[]): StoreFacts[] {
  const all = (sub?.non_subscriptions ?? {}) as Record<string, unknown>;
  const out: StoreFacts[] = [];
  for (const [product, list] of Object.entries(all)) {
    const productId = packOf(product, packs);
    if (!productId || !Array.isArray(list)) continue;
    for (const p of list as Record<string, unknown>[]) {
      const store = text(p?.store)?.toLowerCase() ?? null;
      const transactionId = matching(p?.store_transaction_id, TRANSACTION);
      if (!store || !STORES.includes(store) || !transactionId) continue;
      const at = typeof p.purchase_date === "string" ? Date.parse(p.purchase_date) : NaN;
      out.push({
        store, transactionId, productId, sandbox: p.is_sandbox !== false, reason: null, quantity: null, eventMs: null,
        purchasedMs: Number.isNaN(at) ? null : at, price: null, priceUsd: null, currency: null, taxRate: null, storeRate: null,
      });
    }
  }
  return out.sort((a, b) => (b.purchasedMs ?? 0) - (a.purchasedMs ?? 0));
}

export type CheckDeps = {
  config(): Promise<PaymentsConfig>;
  people(): Promise<string[]>;
  fetchSubscriber(userId: string): Promise<Record<string, unknown> | null>;
  missing(list: StoreFacts[]): Promise<string[]>;
  credit(userId: string, kind: PackKind, facts: StoreFacts): Promise<{ ok: boolean; changed?: number }>;
  done(r: CheckResult): Promise<void>;
};
export type CheckResult = { people: number; purchases: number; missing: number; added: number; failed: number };

/** Every night: packs RevenueCat knows and the database does not. */
export async function checkPurchases(deps: CheckDeps): Promise<CheckResult> {
  const { packs, syncPurchases } = await deps.config();
  const r: CheckResult = { people: 0, purchases: 0, missing: 0, added: 0, failed: 0 };
  for (const userId of await deps.people()) {
    r.people++;
    try {
      const list = packsOf(await deps.fetchSubscriber(userId), packs);
      if (!list.length) continue;
      r.purchases += list.length;
      const unknown = new Set(await deps.missing(list));
      r.missing += unknown.size;
      if (!syncPurchases) continue;
      for (const f of list.filter((p) => unknown.has(p.transactionId!))) {
        const c = await deps.credit(userId, "purchase", f);
        if (c.ok && (c.changed ?? 0) > 0) r.added++;
      }
    } catch {
      r.failed++; // one customer who cannot be read does not stop the rest
    }
  }
  await deps.done(r);
  return r;
}
