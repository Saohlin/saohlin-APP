// Subscription logic with fakes: no network, no database.
//
//   deno test -A --config supabase/functions/deno.json supabase/functions/_shared/payments/
import { deepStrictEqual } from "node:assert";
const assertEquals = (a: unknown, b: unknown, msg?: string) => deepStrictEqual(a, b, msg);
import { handlePayments, readSubscriber, sameSecret, userIdOf, type PaymentsDeps, type Subscriber } from "./payments.ts";

const NOW = Date.parse("2026-12-01T10:00:00Z");
const USER = "00000000-0000-4000-8000-0000000000a1";
const SECRET = "whsec_test_123";

const sub = (over: Record<string, unknown> = {}, subOver: Record<string, unknown> = {}) => ({
  entitlements: { members: { expires_date: "2026-12-31T10:00:00Z", product_identifier: "saohlin_monthly", ...over } },
  subscriptions: {
    saohlin_monthly: { store: "app_store", expires_date: "2026-12-31T10:00:00Z", unsubscribe_detected_at: null,
      billing_issues_detected_at: null, refunded_at: null, ...subOver },
  },
});

function deps(over: Partial<PaymentsDeps> = {}) {
  const applied: { userId: string; s: Subscriber; event?: { id: string; type: string } }[] = [];
  const fetched: string[] = [];
  const d: PaymentsDeps = {
    webhookAuth: SECRET,
    userFromToken: async (t) => (t === "good-jwt" ? USER : null),
    entitlementId: async () => "members",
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
  return { d, applied, fetched };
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
  assertEquals(applied[0].event, { id: "evt-1", type: "INITIAL_PURCHASE" });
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
