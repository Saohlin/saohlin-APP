// Subscription logic with fakes: no network, no database.
//
//   deno test -A --config supabase/functions/deno.json supabase/functions/_shared/payments/
import { deepStrictEqual } from "node:assert";
const assertEquals = (a: unknown, b: unknown, msg?: string) => deepStrictEqual(a, b, msg);
import { handlePayments, readSubscriber, sameSecret, userIdOf, type PaymentsDeps, type StoreEvent, type Subscriber } from "./payments.ts";
import { checkPurchases, packsOf, type CheckResult, type PackKind, type StoreFacts } from "./packs.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const USER = "00000000-0000-4000-8000-0000000000a1";
const SECRET = "whsec_test_123";
const PACKS = ["saohlin_credits_400", "saohlin_credits_850"];

const sub = (over: Record<string, unknown> = {}, subOver: Record<string, unknown> = {}) => ({
  entitlements: { members: { expires_date: "2026-12-31T10:00:00Z", product_identifier: "saohlin_monthly", ...over } },
  subscriptions: {
    saohlin_monthly: { store: "app_store", expires_date: "2026-12-31T10:00:00Z", unsubscribe_detected_at: null,
      billing_issues_detected_at: null, refunded_at: null, ...subOver },
  },
});

function deps(over: Partial<PaymentsDeps> = {}) {
  const applied: { userId: string; s: Subscriber; event?: StoreEvent }[] = [];
  const credited: { userId: string; kind: PackKind; f: StoreFacts }[] = [];
  const recorded: { id: string; userId: string; type: string; f: StoreFacts }[] = [];
  const fetched: string[] = [];
  const d: PaymentsDeps = {
    webhookAuth: SECRET,
    userFromToken: async (t) => (t === "good-jwt" ? USER : null),
    config: async () => ({ entitlement: "members", packs: PACKS, syncPurchases: false }),
    credit: async (userId, kind, f) => {
      credited.push({ userId, kind, f });
      return { ok: true };
    },
    record: async (id, userId, type, f) => {
      recorded.push({ id, userId, type, f });
    },
    log: () => {},
    fetchSubscriber: async (id) => {
      fetched.push(id);
      return sub();
    },
    apply: async (userId, s, event) => {
      applied.push({ userId, s, event });
      return { ok: true, active: s.active };
    },
    now: () => NOW,
    ...over,
  };
  return { d, applied, fetched, credited, recorded };
}

Deno.test("secret comparison", () => {
  assertEquals(sameSecret("abc", "abc"), true);
  assertEquals(sameSecret("abc", "abd"), false);
  assertEquals(sameSecret("", ""), false);
  assertEquals(sameSecret("abc", "abcd"), false);
});

Deno.test("finds the Supabase user among RevenueCat ids", () => {
  assertEquals(userIdOf({ app_user_id: "$RCAnonymousID:x", aliases: ["$RCAnonymousID:x", USER.toUpperCase()] }), USER);
  assertEquals(userIdOf({ app_user_id: "$RCAnonymousID:x" }), null);
});

Deno.test("reads an active subscription", () => {
  assertEquals(readSubscriber(sub(), "members", NOW), {
    active: true, product: "saohlin_monthly", store: "app_store", periodEndsAt: "2026-12-31T10:00:00.000Z", willRenew: true,
    billingIssue: false,
  });
});

Deno.test("expired, refunded, cancelled, grace period, unknown entitlement", () => {
  assertEquals(readSubscriber(sub({ expires_date: "2026-11-30T10:00:00Z" }), "members", NOW).active, false);
  assertEquals(readSubscriber(sub({}, { refunded_at: "2026-12-01T09:00:00Z" }), "members", NOW).active, false);
  const cancelled = readSubscriber(sub({}, { unsubscribe_detected_at: "2026-12-01T09:00:00Z" }), "members", NOW);
  assertEquals([cancelled.active, cancelled.willRenew], [true, false], "cancelled keeps access to the period end");
  const grace = readSubscriber(sub({ expires_date: "2026-11-30T10:00:00Z", grace_period_expires_date: "2026-12-05T10:00:00Z" },
    { billing_issues_detected_at: "2026-11-30T10:00:00Z" }), "members", NOW);
  assertEquals([grace.active, grace.willRenew, grace.billingIssue], [true, false, true], "billing grace period keeps access, flagged");
  assertEquals(readSubscriber(sub(), "other", NOW).active, false);
  assertEquals(readSubscriber(null, "members", NOW).active, false);
});

Deno.test("webhook: secret required, subscriber read from RevenueCat, event id recorded", async () => {
  const { d, applied, fetched } = deps();
  const body = { event: { id: "evt-1", type: "INITIAL_PURCHASE", app_user_id: USER, expiration_at_ms: 0 } };
  const res = await handlePayments({ authorization: SECRET, body }, d);
  assertEquals(res.status, 200);
  assertEquals(fetched, [USER]);
  assertEquals(applied[0].event, { id: "evt-1", type: "INITIAL_PURCHASE", welcomeKey: null, sandbox: true });
  assertEquals(applied[0].s.active, true);

  const bearer = await handlePayments({ authorization: `Bearer ${SECRET}`, body }, d);
  assertEquals(bearer.status, 200, "also accepts the secret as a Bearer value");
});

Deno.test("webhook: wrong secret is treated as a user call and refused", async () => {
  const { d, applied } = deps();
  const res = await handlePayments({ authorization: "nope", body: { event: { id: "e", type: "RENEWAL", app_user_id: USER } } }, d);
  assertEquals(res.status, 401);
  assertEquals(applied.length, 0);
});

Deno.test("webhook: test event, anonymous user, bad body", async () => {
  const { d, applied } = deps();
  assertEquals((await handlePayments({ authorization: SECRET, body: { event: { id: "t", type: "TEST" } } }, d)).body.test, true);
  const anon = await handlePayments({ authorization: SECRET, body: { event: { id: "a", type: "INITIAL_PURCHASE", app_user_id: "$RCAnonymousID:1" } } }, d);
  assertEquals([anon.status, anon.body.ignored], [200, "no_user"]);
  assertEquals((await handlePayments({ authorization: SECRET, body: { event: { id: "x", type: "bad type" } } }, d)).status, 400);
  assertEquals((await handlePayments({ authorization: SECRET, body: {} }, d)).status, 400);
  assertEquals(applied.length, 0);
});

Deno.test("app sync: needs a valid JWT and action sync; never trusts the body", async () => {
  const { d, applied } = deps();
  assertEquals((await handlePayments({ authorization: null, body: { action: "sync" } }, d)).status, 401);
  assertEquals((await handlePayments({ authorization: "Bearer bad", body: { action: "sync" } }, d)).status, 401);
  assertEquals((await handlePayments({ authorization: "Bearer good-jwt", body: { action: "grant" } }, d)).status, 400);
  const res = await handlePayments({ authorization: "Bearer good-jwt", body: { action: "sync", active: false } }, d);
  assertEquals(res.status, 200);
  assertEquals(res.body.active, true);
  assertEquals(applied[0].userId, USER);
  assertEquals(applied[0].event, undefined);
});

Deno.test("app sync: unknown subscriber closes access", async () => {
  const { d } = deps({ fetchSubscriber: async () => null });
  const res = await handlePayments({ authorization: "Bearer good-jwt", body: { action: "sync" } }, d);
  assertEquals(res.body.active, false);
});

Deno.test("webhook: a transfer syncs both accounts, the event recorded once", async () => {
  const OTHER = "00000000-0000-4000-8000-0000000000b2";
  const { d, applied, fetched } = deps();
  const body = { event: { id: "evt-t", type: "TRANSFER", transferred_from: [USER], transferred_to: ["$RCAnonymousID:x", OTHER] } };
  const res = await handlePayments({ authorization: SECRET, body }, d);
  assertEquals(res.status, 200);
  assertEquals(fetched, [OTHER, USER]);
  assertEquals(applied.map((a) => [a.userId, a.event?.id ?? null]), [[OTHER, "evt-t"], [USER, null]]);
});

Deno.test("android: a Play Store subscription reads the same way", () => {
  const s = readSubscriber(sub({}, { store: "play_store" }), "members", NOW);
  assertEquals([s.active, s.store], [true, "play_store"]);
});

// Credit packs ---------------------------------------------------------------------------

/** RevenueCat's sample NON_RENEWING_PURCHASE, with our ids. */
const bought = (over: Record<string, unknown> = {}) => ({
  event: {
    id: "evt-p", type: "NON_RENEWING_PURCHASE", app_user_id: USER, aliases: [USER], original_app_user_id: USER,
    product_id: "saohlin_credits_400", transaction_id: "2000001", original_transaction_id: "2000001",
    environment: "PRODUCTION", store: "APP_STORE", currency: "CZK", price: 5.8, price_in_purchased_currency: 129,
    tax_percentage: 0.1736, commission_percentage: 0.1239, event_timestamp_ms: 1798000005000, purchased_at_ms: 1798000000000,
    ...over,
  },
});
const post = (body: unknown, d: PaymentsDeps) => handlePayments({ authorization: SECRET, body }, d);

Deno.test("pack: the webhook's transaction is credited and its price recorded", async () => {
  const { d, credited, recorded, applied } = deps();
  assertEquals((await post(bought(), d)).status, 200);
  const f: StoreFacts = {
    store: "app_store", transactionId: "2000001", productId: "saohlin_credits_400", sandbox: false, reason: null,
    quantity: null, eventMs: 1798000005000, purchasedMs: 1798000000000, price: 129, priceUsd: 5.8, currency: "CZK",
    taxRate: 0.1736, storeRate: 0.1239,
  };
  assertEquals(credited, [{ userId: USER, kind: "purchase", f }]);
  assertEquals(recorded, [{ id: "evt-p", userId: USER, type: "NON_RENEWING_PURCHASE", f }]);
  assertEquals(applied[0].event?.welcomeKey, null, "a pack brings no welcome credits");
});

Deno.test("pack: also without an active membership", async () => {
  const { d, credited, applied } = deps({ fetchSubscriber: async () => null });
  assertEquals((await post(bought(), d)).status, 200);
  assertEquals([credited.length, applied[0].s.active], [1, false]);
});

Deno.test("pack: refund and reversed refund", async () => {
  const { d, credited, recorded } = deps();
  await post(bought({ id: "r1", type: "CANCELLATION", cancel_reason: "CUSTOMER_SUPPORT", price: -5.8, price_in_purchased_currency: -129 }), d);
  await post(bought({ id: "r2", type: "REFUND_REVERSED" }), d);
  assertEquals(credited.map((c) => c.kind), ["refund", "reversed"]);
  assertEquals([recorded[0].f.reason, recorded[0].f.price], ["CUSTOMER_SUPPORT", -129]);
});

Deno.test("pack: test purchases are marked, also when the environment is missing", async () => {
  const { d, credited } = deps();
  await post(bought({ environment: "SANDBOX" }), d);
  await post(bought({ environment: undefined }), d);
  assertEquals(credited.map((c) => c.f.sandbox), [true, true]);
});

Deno.test("pack: Google's product suffix, and a transfer credits nobody", async () => {
  const { d, credited } = deps();
  await post(bought({ product_id: "saohlin_credits_850:buy", store: "PLAY_STORE", transaction_id: "GPA.1-2-3" }), d);
  assertEquals([credited[0].f.productId, credited[0].f.store], ["saohlin_credits_850", "play_store"]);
  await post({ event: { id: "t", type: "TRANSFER", transferred_from: [USER], transferred_to: ["00000000-0000-4000-8000-0000000000b2"] } }, d);
  assertEquals(credited.length, 1);
});

Deno.test("pack: a paid product nobody knows, or no transaction id, is not swallowed", async () => {
  const { d, credited, recorded } = deps();
  assertEquals((await post(bought({ product_id: "something_new" }), d)).status, 500);
  assertEquals((await post(bought({ transaction_id: null }), d)).status, 500);
  assertEquals(credited.length, 0);
  assertEquals(recorded.length, 2, "still on record");
  // A test of an unknown product, or a gift from the dashboard, is no problem.
  assertEquals((await post(bought({ product_id: "something_new", environment: "SANDBOX" }), d)).status, 200);
  assertEquals((await post(bought({ product_id: "rc_promo_members", store: "PROMOTIONAL" }), d)).status, 200);
});

Deno.test("pack: a database error makes RevenueCat retry; the pack does not wait for RevenueCat's API", async () => {
  const failing = deps({ credit: async () => { throw new Error("db"); } });
  let threw = false;
  await post(bought(), failing.d).catch(() => (threw = true));
  assertEquals([threw, failing.recorded.length], [true, 0]);
  const slow = deps({ fetchSubscriber: async () => { throw new Error("rc_503"); } });
  await post(bought(), slow.d).catch(() => {});
  assertEquals(slow.credited.length, 1);
});

Deno.test("welcome credits: one key for the whole subscription", async () => {
  const { d, applied } = deps();
  const e = { app_user_id: USER, product_id: "saohlin_monthly", environment: "PRODUCTION" };
  await post({ event: { ...e, id: "1", type: "INITIAL_PURCHASE", store: "APP_STORE", transaction_id: "1", original_transaction_id: "1" } }, d);
  await post({ event: { ...e, id: "2", type: "RENEWAL", store: "APP_STORE", transaction_id: "2", original_transaction_id: "1" } }, d);
  await post({ event: { ...e, id: "3", type: "RENEWAL", store: "PLAY_STORE", original_transaction_id: "GPA.1-2..3" } }, d);
  await post({ event: { ...e, id: "4", type: "NON_RENEWING_PURCHASE", store: "PROMOTIONAL", original_transaction_id: "x" } }, d);
  assertEquals(applied.map((a) => a.event?.welcomeKey), ["app_store:1", "app_store:1", "play_store:GPA.1-2", null]);
  assertEquals(applied[0].event?.sandbox, false);
});

const withPacks = {
  ...sub(),
  non_subscriptions: {
    saohlin_credits_400: [
      { id: "rc1", is_sandbox: false, purchase_date: "2026-12-01T09:00:00Z", store: "app_store", store_transaction_id: "2000001" },
      { id: "rc2", is_sandbox: true, purchase_date: "2026-12-01T09:30:00Z", store: "app_store", store_transaction_id: "2000002" },
      { id: "rc3", is_sandbox: false, purchase_date: "2026-12-01T09:40:00Z", store: "app_store" },
    ],
    other: [{ id: "rc4", is_sandbox: false, store: "app_store", store_transaction_id: "9" }],
  },
};

Deno.test("app sync: packs only when switched on, from RevenueCat's list, never the body", async () => {
  const call = { authorization: "Bearer good-jwt", body: { action: "sync", non_subscriptions: { saohlin_credits_850: [{}] } } };
  const off = deps({ fetchSubscriber: async () => withPacks });
  await handlePayments(call, off.d);
  assertEquals(off.credited.length, 0);
  const on = deps({ fetchSubscriber: async () => withPacks, config: async () => ({ entitlement: "members", packs: PACKS, syncPurchases: true }) });
  assertEquals((await handlePayments(call, on.d)).status, 200);
  assertEquals(on.credited.map((c) => [c.kind, c.f.transactionId, c.f.sandbox]), [["purchase", "2000002", true], ["purchase", "2000001", false]]);
  const broken = deps({ ...on.d, credit: async () => { throw new Error("db"); } });
  assertEquals((await handlePayments(call, broken.d)).body.active, true, "membership opens even if a pack fails");
});

Deno.test("nightly check: finds what is missing, adds it only when switched on, goes on after an error", async () => {
  const run = async (syncPurchases: boolean) => {
    const added: string[] = [];
    let saved: CheckResult | null = null;
    const r = await checkPurchases({
      config: async () => ({ entitlement: "members", packs: PACKS, syncPurchases }),
      people: async () => ["broken", USER, "nothing"],
      fetchSubscriber: async (id) => {
        if (id === "broken") throw new Error("rc_500");
        return id === USER ? withPacks : null;
      },
      missing: async (list) => list.map((p) => p.transactionId!).filter((t) => t === "2000001"),
      credit: async (_u, _k, f) => (added.push(f.transactionId!), { ok: true, changed: 400 }),
      done: async (x) => { saved = x; },
    });
    assertEquals(saved, r);
    return { r, added };
  };
  assertEquals(await run(false), { r: { people: 3, purchases: 2, missing: 1, added: 0, failed: 1 }, added: [] });
  assertEquals(await run(true), { r: { people: 3, purchases: 2, missing: 1, added: 1, failed: 1 }, added: ["2000001"] });
  assertEquals(packsOf(null, PACKS), []);
});
