// POST /functions/v1/payments -- subscriptions (see _shared/payments/payments.ts).
//
// Secrets: REVENUECAT_SECRET_KEY (RevenueCat secret API key, sk_...) and
// REVENUECAT_WEBHOOK_AUTH (the Authorization value set on the RevenueCat webhook).
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY come from the platform.
// verify_jwt is off in config.toml: RevenueCat has no Supabase JWT, so this
// function checks the webhook secret or the user's JWT itself.
import { createClient } from "npm:@supabase/supabase-js@2";
import { handlePayments, type PaymentsDeps } from "../_shared/payments/payments.ts";
import { log } from "../_shared/chat/log.ts";

const url = Deno.env.get("SUPABASE_URL")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const rcKey = Deno.env.get("REVENUECAT_SECRET_KEY") ?? "";
const webhookAuth = Deno.env.get("REVENUECAT_WEBHOOK_AUTH") ?? "";

const service = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const auth = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
const RC_TIMEOUT_MS = 10_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

const deps: PaymentsDeps = {
  webhookAuth,
  async userFromToken(token) {
    // deno-lint-ignore no-explicit-any
    const a = auth.auth as any;
    if (typeof a.getClaims === "function") {
      const { data, error } = await a.getClaims(token);
      if (error || !data?.claims?.sub || data.claims.role !== "authenticated") return null;
      return data.claims.sub as string;
    }
    const { data, error } = await auth.auth.getUser(token);
    return error || !data?.user ? null : data.user.id;
  },
  async entitlementId() {
    const { data } = await service.rpc("payments_config");
    return (data as { entitlement?: string } | null)?.entitlement ?? "members";
  },
  async fetchSubscriber(appUserId) {
    if (!rcKey) throw new Error("rc_key_missing");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), RC_TIMEOUT_MS);
    try {
      const r = await fetch(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`, {
        headers: { Authorization: `Bearer ${rcKey}`, "Content-Type": "application/json" },
        signal: ctl.signal,
      });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`rc_${r.status}`);
      const body = (await r.json()) as { subscriber?: Record<string, unknown> };
      return body.subscriber ?? null;
    } finally {
      clearTimeout(timer);
    }
  },
  async apply(userId, s, event) {
    const { data, error } = await service.rpc("payments_apply", {
      p_user: userId,
      p_active: s.active,
      p_product: s.product,
      p_store: s.store,
      p_period_ends_at: s.periodEndsAt,
      p_will_renew: s.willRenew,
      p_event_id: event?.id ?? null,
      p_event_type: event?.type ?? null,
      p_billing_issue: s.billingIssue,
    });
    if (error) throw new Error(`apply_${error.code ?? "failed"}`);
    return data as { ok: boolean; active?: boolean; reason?: string };
  },
  now: () => Date.now(),
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { code: "METHOD_NOT_ALLOWED" });
  try {
    const body = await req.json().catch(() => null);
    const res = await handlePayments({ authorization: req.headers.get("Authorization"), body }, deps);
    log("payments", { status: res.status, active: typeof res.body.active === "boolean" ? res.body.active : null });
    return json(res.status, res.body);
  } catch (e) {
    log("payments_failed", { error: e instanceof Error ? e.message.slice(0, 64) : "unknown" });
    // 500 makes RevenueCat retry the webhook later.
    return json(500, { code: "PAYMENTS_FAILED" });
  }
});
