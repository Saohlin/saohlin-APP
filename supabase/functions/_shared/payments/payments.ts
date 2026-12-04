/**
 * Subscriptions (Claudia, 24 Nov 2026: no free trial, subscribe to use the app).
 *
 * Two ways in, one way to the database:
 *   - RevenueCat's webhook, authorised by a shared secret (REVENUECAT_WEBHOOK_AUTH);
 *   - the app right after a purchase or restore (`sync`), authorised by the user's JWT,
 *     so access opens at once instead of waiting for the webhook.
 * Either way the subscriber is read from RevenueCat's REST API, never taken from
 * the request body, and stored with payments_apply. The app user id in RevenueCat
 * is the Supabase user id (Purchases.logIn(userId) in the app).
 */

export type Subscriber = {
  active: boolean;
  product: string | null;
  store: string | null;
  periodEndsAt: string | null;
  willRenew: boolean | null;
  /** Apple or Google could not charge the card; access continues in the grace period. */
  billingIssue: boolean;
};

export type ApplyResult = { ok: boolean; active?: boolean; reason?: string; duplicate?: boolean; testAccess?: boolean };

export type PaymentsDeps = {
  webhookAuth: string;
  /** Verified user id from a JWT, or null. */
  userFromToken(token: string): Promise<string | null>;
  entitlementId(): Promise<string>;
  /** RevenueCat GET /v1/subscribers/{id}: the raw `subscriber` object, or null if unknown. */
  fetchSubscriber(appUserId: string): Promise<Record<string, unknown> | null>;
  apply(userId: string, s: Subscriber, event?: { id: string; type: string }): Promise<ApplyResult>;
  now(): number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_TYPE = /^[A-Z_]{1,64}$/;

/** Constant-time comparison for the webhook secret. */
export function sameSecret(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The Supabase user among the ids RevenueCat sends (anonymous ids look like $RCAnonymousID:...). */
export function userIdOf(event: Record<string, unknown>): string | null {
  const ids = [event.app_user_id, event.original_app_user_id, ...(Array.isArray(event.aliases) ? event.aliases : [])];
  for (const id of ids) if (typeof id === "string" && UUID.test(id)) return id.toLowerCase();
  return null;
}

/**
 * The users an event touches. A TRANSFER (a purchase restored on another
 * account) moves the subscription from one user to another: both are synced.
 */
export function usersOf(event: Record<string, unknown>): string[] {
  if (event.type === "TRANSFER") {
    const all = [
      ...(Array.isArray(event.transferred_to) ? event.transferred_to : []),
      ...(Array.isArray(event.transferred_from) ? event.transferred_from : []),
    ];
    return [...new Set(all.filter((id): id is string => typeof id === "string" && UUID.test(id)).map((id) => id.toLowerCase()))];
  }
  const one = userIdOf(event);
  return one ? [one] : [];
}

const time = (v: unknown): number | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);

/** Reduce RevenueCat's subscriber object to what the app needs. */
export function readSubscriber(sub: Record<string, unknown> | null, entitlement: string, now: number): Subscriber {
  const none: Subscriber = { active: false, product: null, store: null, periodEndsAt: null, willRenew: null, billingIssue: false };
  if (!sub) return none;
  const ents = (sub.entitlements ?? {}) as Record<string, Record<string, unknown>>;
  const ent = ents[entitlement];
  if (!ent) return none;
  const product = typeof ent.product_identifier === "string" ? ent.product_identifier : null;
  const subs = (sub.subscriptions ?? {}) as Record<string, Record<string, unknown>>;
  const s = product ? subs[product] : undefined;
  // Apple's billing grace period keeps access while a card is being retried.
  const ends = Math.max(time(ent.expires_date) ?? -Infinity, time(ent.grace_period_expires_date) ?? -Infinity);
  const lifetime = ent.expires_date === null;
  const refunded = s?.refunded_at != null;
  const active = (lifetime || (Number.isFinite(ends) && ends > now)) && !refunded;
  return {
    active,
    product,
    store: typeof s?.store === "string" ? s.store : null,
    periodEndsAt: lifetime || !Number.isFinite(ends) ? null : new Date(ends).toISOString(),
    willRenew: s ? s.unsubscribe_detected_at == null && s.billing_issues_detected_at == null && !refunded : null,
    billingIssue: active && s?.billing_issues_detected_at != null,
  };
}

export type PaymentsResponse = { status: number; body: Record<string, unknown> };

export async function handlePayments(
  req: { authorization: string | null; body: unknown },
  deps: PaymentsDeps,
): Promise<PaymentsResponse> {
  const auth = req.authorization?.trim() ?? "";
  const bearer = auth.replace(/^Bearer\s+/i, "");

  // RevenueCat sends the Authorization header exactly as set in its dashboard.
  if (deps.webhookAuth && (sameSecret(auth, deps.webhookAuth) || sameSecret(bearer, deps.webhookAuth))) {
    const event = ((req.body ?? {}) as { event?: Record<string, unknown> }).event;
    if (!event || typeof event.id !== "string" || typeof event.type !== "string" || !EVENT_TYPE.test(event.type)) {
      return { status: 400, body: { code: "INVALID_INPUT" } };
    }
    if (event.type === "TEST") return { status: 200, body: { ok: true, test: true } };
    const users = usersOf(event);
    // Not one of ours (an anonymous purchase before logIn): acknowledge so RevenueCat stops retrying.
    if (!users.length) return { status: 200, body: { ok: true, ignored: "no_user" } };
    const entitlement = await deps.entitlementId();
    let ok = true;
    for (const [i, userId] of users.entries()) {
      const sub = readSubscriber(await deps.fetchSubscriber(userId), entitlement, deps.now());
      // The event id marks the event as handled; it goes with the first user only.
      const r = await deps.apply(userId, sub, i === 0 ? { id: event.id.slice(0, 200), type: event.type } : undefined);
      ok &&= r.ok;
    }
    return { status: 200, body: ok ? { ok: true } : { ok: false, ignored: "no_user" } };
  }

  // The app: sync the signed-in user after a purchase or restore.
  const userId = bearer ? await deps.userFromToken(bearer) : null;
  if (!userId) return { status: 401, body: { code: "UNAUTHENTICATED" } };
  const action = ((req.body ?? {}) as { action?: unknown }).action;
  if (action !== "sync") return { status: 400, body: { code: "INVALID_INPUT" } };
  const sub = readSubscriber(await deps.fetchSubscriber(userId), await deps.entitlementId(), deps.now());
  const r = await deps.apply(userId, sub);
  if (!r.ok) return { status: 500, body: { code: "SYNC_FAILED" } };
  return { status: 200, body: { active: r.active === true, periodEndsAt: sub.periodEndsAt, willRenew: sub.willRenew } };
}
