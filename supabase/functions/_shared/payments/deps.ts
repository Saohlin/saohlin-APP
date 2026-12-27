// RevenueCat and database access shared by the payments and jobs functions.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { CheckDeps, PackKind, PaymentsConfig, StoreFacts } from "./packs.ts";

const RC_TIMEOUT_MS = 10_000;

/** RevenueCat GET /v1/subscribers/{id}: the raw `subscriber` object, or null if unknown. */
export async function fetchSubscriber(appUserId: string): Promise<Record<string, unknown> | null> {
  const rcKey = Deno.env.get("REVENUECAT_SECRET_KEY") ?? "";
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
}

async function rpc<T>(service: SupabaseClient, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await service.rpc(name, args);
  if (error) throw new Error(`${name}_${error.code ?? "failed"}`);
  return data as T;
}

export async function paymentsConfig(service: SupabaseClient): Promise<PaymentsConfig> {
  const c = await rpc<Partial<PaymentsConfig> | null>(service, "payments_config");
  return { entitlement: c?.entitlement ?? "members", packs: c?.packs ?? [], syncPurchases: c?.syncPurchases === true };
}

export const creditPack = (service: SupabaseClient) => (userId: string, kind: PackKind, facts: StoreFacts) =>
  rpc<{ ok: boolean; changed?: number; reason?: string; note?: string }>(service, "credits_purchase", {
    p_user: userId, p_kind: kind, p: facts,
  });

export const recordEvent = (service: SupabaseClient) => async (id: string, userId: string, type: string, facts: StoreFacts) => {
  await rpc(service, "payments_event", { p_event_id: id, p_user: userId, p_type: type, p: facts });
};

export function checkDeps(service: SupabaseClient): CheckDeps {
  return {
    config: () => paymentsConfig(service),
    people: async () => (await rpc<string[] | null>(service, "purchases_people")) ?? [],
    fetchSubscriber,
    missing: async (list) => (await rpc<string[] | null>(service, "purchases_missing", { p: list })) ?? [],
    credit: creditPack(service),
    done: async (r) => {
      await rpc(service, "purchases_checked", {
        p_people: r.people, p_purchases: r.purchases, p_missing: r.missing, p_added: r.added, p_failed: r.failed,
      });
    },
  };
}
