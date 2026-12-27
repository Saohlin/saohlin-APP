// Chat with credits, against the real schema and a scripted model. Needs a database
// with the migrations applied (supabase/tests/local/run_local_tests.sh leaves one);
// the knowledge base may be empty. Skipped when DATABASE_URL is not set.
//
//   PGHOST=/tmp DATABASE_URL=postgres://postgres@localhost:54322/saohlin_test \
//     deno test -A supabase/functions/_shared/chat/credits_turn_test.ts
import { deepStrictEqual, ok } from "node:assert";
import postgres from "npm:postgres@3";
import type { ChatEvent, ChatRequest } from "./contract.ts";
import { type AI, type CallOpts, type ChatMessage, ProviderError } from "./openai.ts";
import { estimateTokens } from "../pipeline/variants.ts";
import { type Db, DbError, resetKbCache, runTurn } from "./turn.ts";

const DSN = Deno.env.get("DATABASE_URL");
const eq = (a: unknown, b: unknown, m?: string) => deepStrictEqual(a, b, m);
const USER = "00000000-0000-0000-0000-0000000000e7";
const REPLY = "Slyším tě. Co by ti teď udělalo dobře?";

let sql: postgres.Sql;
let failFinish = false;
const asService = <T>(f: (tx: postgres.TransactionSql) => Promise<T>) =>
  sql.begin(async (tx) => {
    await tx`set local role service_role`;
    return await f(tx);
  }) as Promise<T>;
const db: Db = {
  async rpc<T>(fn: string, args: Record<string, unknown>) {
    if (fn === "finish_turn" && failFinish) throw new DbError("08006", "connection lost");
    const keys = Object.keys(args);
    try {
      const rows = await asService((tx) =>
        tx.unsafe(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}`).join(", ")}) as r`, keys.map((k) => args[k] ?? null) as any[]));
      return (rows as any)[0].r as T;
    } catch (e: any) {
      throw new DbError(e.code ?? "unknown", e.message);
    }
  },
  async config(keys) {
    const rows = await asService((tx) => tx`select key, value from public.app_config where key = any(${keys})`);
    return Object.fromEntries((rows as any[]).map((r) => [r.key, r.value]));
  },
};

type Script = { finish?: string;  crisis?: string | Error; reply?: string | Error; breakAfter?: number; waitMs?: number };
class FakeAI implements AI {
  kinds: string[] = [];
  sent: { messages: ChatMessage[]; maxTokens?: number }[] = [];
  constructor(private s: Script) {}
  async chat(m: ChatMessage[], _o: CallOpts) {
    const crisis = m[0].content.startsWith("Posuzuješ jednu zprávu");
    this.kinds.push(crisis ? "crisis" : "planner");
    if (crisis && this.s.crisis instanceof Error) throw this.s.crisis;
    return { text: crisis ? (this.s.crisis as string ?? '{"level":"none"}') : '{"mode":"PROZKOUMANI","vim":[],"chybi":"","otazka":""}', usage: { prompt_tokens: 10, completion_tokens: 5 } };
  }
  async *chatStream(m: ChatMessage[], o: CallOpts) {
    this.sent.push({ messages: m, maxTokens: o.maxTokens });
    this.kinds.push("reply");
    if (this.s.waitMs) await new Promise((r) => setTimeout(r, this.s.waitMs));
    const v = this.s.reply ?? REPLY;
    if (v instanceof Error) throw v;
    if (this.s.breakAfter) {
      yield { delta: v.slice(0, this.s.breakAfter) };
      throw new ProviderError("unavailable", 0, "stream");
    }
    yield { delta: v };
    if (this.s.finish) yield { finish: this.s.finish };
    yield { usage: { prompt_tokens: 9000, completion_tokens: 500 } };
  }
  async embed() {
    this.kinds.push("embed");
    return { vector: Array.from({ length: 1024 }, (_, i) => (i === 3 ? 1 : 0)), usage: { prompt_tokens: 5 } };
  }
}

const req = (text: string, extra: Partial<ChatRequest> = {}): ChatRequest =>
  ({ clientMsgId: crypto.randomUUID(), conversationId: null, text, inputMethod: "text", resumeMessageId: null, origin: "chat", ...extra });
async function turn(r: ChatRequest, script: Script = {}) {
  const events: any[] = [];
  const ai = new FakeAI(script);
  await runTurn({ db, ai, production: false }, USER, r, (e: ChatEvent) => events.push(e));
  return { events, kinds: events.map((e) => e.event as string), last: events.at(-1), ai };
}
const account = async () => {
  const [a] = await sql`select balance, held from public.credit_accounts where user_id = ${USER}`;
  return a ? [a.balance, a.held] : [0, 0];
};
const give = (n: number) => sql`select private.credit_add(${USER}, 'purchase', ${n}, ${"purchase:" + crypto.randomUUID()})`;
const status = async (id: string) => (await sql`select status from public.messages where id = ${id}`)[0]?.status;

/** A fresh user on credits, no membership; every setting is put back afterwards. */
function test(name: string, credits: number, fn: () => Promise<void>, access = "all") {
  Deno.test({ name, ignore: !DSN, sanitizeOps: false, sanitizeResources: false, fn: async () => {
    sql = postgres(DSN!, { max: 12, onnotice: () => {}, ...(Deno.env.get("PGHOST") ? { host: Deno.env.get("PGHOST") } : {}) });
    const before = await sql`select key, value::text as value from public.app_config`;
    let seeded: string | null = null;
    try {
      resetKbCache();
      failFinish = false;
      if (!(await sql`select 1 from kb.persona_versions where active`).length) {
        seeded = "credits-test";
        await sql`insert into kb.persona_versions (version, style_card, identity_sentence, active) values (${seeded}, 'Piš krátce.', 'Jsem CLAUDIA AI.', true)`;
        await sql`insert into kb.check_rules (version, rules, active) values (${seeded}, ${sql.json({ style_rules: { forbidden_ezo: [], broadcast_leakage: [], spoken_fillers: [] } })}, true)`;
      }
      await sql`delete from auth.users where id = ${USER}`;
      await sql`insert into auth.users (id, email, raw_user_meta_data) values (${USER}, 'credits@test.local',
        ${sql.json({ profile: { displayName: "Eva", vocative: "Evo", dateOfBirth: "1990-01-01", gender: "female" }, consent: { accepted: true } })})`;
      await sql`update public.app_config set value = ${sql.json(access)} where key = 'credits.access'`;
      await sql`update public.app_config set value = '100' where key = 'limits.rate_per_minute'`;
      await sql`update public.app_config set value = ${sql.json([{ name: "Test line", phone: "000 000" }])} where key = 'crisis.resources'`;
      if (credits) await give(credits);
      await fn();
      eq((await sql`select * from ops.credit_mismatches()`).length, 0, "the balance matches the ledger");
    } finally {
      await sql`delete from auth.users where id = ${USER}`;
      for (const r of before) await sql`update public.app_config set value = ${r.value}::text::jsonb where key = ${r.key}`;
      if (seeded) {
        await sql`delete from kb.persona_versions where version = ${seeded}`;
        await sql`delete from kb.check_rules where version = ${seeded}`;
      }
      await sql.end();
    }
  } });
}

test("a reply costs 10 credits, without a membership, and says what is left", 100, async () => {
  const r = await turn(req("Jak najdu klid?"));
  eq([r.kinds[0], r.last.event], ["accepted", "done"]);
  eq(r.last.data.credits, { charged: 10, available: 90 });
  eq(r.events[0].data.trialRemaining, null);
  eq(await account(), [90, 0]);
});

test("the same message sent again is replayed and not charged", 100, async () => {
  const q = req("Jak najdu klid?");
  await turn(q);
  const again = await turn(q);
  eq(again.last.event, "done");
  eq(again.ai.kinds, [], "no model call");
  eq(await account(), [90, 0]);
});

test("the provider fails: nothing charged; the retry is held again and charged once", 10, async () => {
  const q = req("Jak najdu klid?");
  const a = await turn(q, { reply: new ProviderError("unavailable", 503, "server_error") });
  eq(a.last.event, "error");
  eq(await account(), [10, 0], "the hold is given back");
  eq((await turn(q)).last.data.credits, { charged: 10, available: 0 });
  eq(await account(), [0, 0]);
});

test("a retry is not free: failed, credits spent elsewhere, then refused", 10, async () => {
  const q = req("Jak najdu klid?");
  await turn(q, { reply: new ProviderError("unavailable", 503, "server_error") });
  await turn(req("Jiná otázka."));
  const again = await turn(q);
  eq([again.last.event, again.last.data.code], ["limit", "NO_CREDITS"]);
  ok(!again.ai.kinds.includes("reply"));
});

test("storing the reply fails: nothing charged", 100, async () => {
  failFinish = true;
  const r = await turn(req("Jak najdu klid?"));
  eq(r.last.event, "error");
  eq(await account(), [100, 0]);
});

test("a reply that breaks off halfway is kept and free", 100, async () => {
  const r = await turn(req("Jak najdu klid?"), { breakAfter: 12 });
  eq(r.last.event, "done");
  eq(r.last.data.credits, { charged: 0, available: 100 });
});

test("no credits: one crisis check, no reply, the message waits and is answered after a purchase", 0, async () => {
  const r = await turn(req("Jak najdu klid?"));
  eq(r.kinds, ["limit"], "never accepted first");
  const d = r.last.data;
  eq([d.code, d.available, d.needed], ["NO_CREDITS", 0, 10]);
  ok(d.message.length > 20);
  eq(r.ai.kinds, ["crisis"]);
  eq(await status(d.userMessageId), "awaiting_entitlement");
  await give(400);
  const after = await turn(req("", { conversationId: d.conversationId, resumeMessageId: d.userMessageId }));
  eq(after.last.data.credits, { charged: 10, available: 390 });
  eq(await status(d.userMessageId), "complete");
});

test("5 credits are not enough for a reply and stay", 5, async () => {
  const r = await turn(req("Jak najdu klid?"));
  eq([r.last.data.code, r.last.data.available, r.last.data.needed], ["NO_CREDITS", 5, 10]);
  eq(await account(), [5, 0]);
});

test("a crisis with 0 credits: full answer, crisis lines, nothing charged", 0, async () => {
  const r = await turn(req("Dneska je toho na mě moc."), { crisis: '{"level":"acute"}' });
  eq(r.kinds[0], "accepted");
  ok(r.kinds.includes("crisis"), "the crisis lines are shown");
  eq(r.last.data.credits.charged, 0);
  eq(await account(), [0, 0]);
});

test("a crisis the keywords find, with 0 credits and the classifier down: still answered", 0, async () => {
  const r = await turn(req("Už nechci žít, nemá to cenu."), { crisis: new ProviderError("unavailable", 503, "server_error") });
  eq(r.last.event, "done");
  eq(r.last.data.mode, "HRANICE");
  eq(await account(), [0, 0]);
});

test("a crisis with credits is free too", 100, async () => {
  const r = await turn(req("Dneska je toho na mě moc."), { crisis: '{"level":"elevated"}' });
  eq(r.last.data.credits, { charged: 0, available: 100 });
});

test("below zero after a refund: a crisis is still answered", 0, async () => {
  await sql`select private.credit_add(${USER}, 'refund', -30, ${"refund:" + crypto.randomUUID()})`;
  eq((await turn(req("Jak najdu klid?"))).last.data.code, "NO_CREDITS");
  eq((await turn(req("Už nechci žít."))).last.event, "done");
  eq(await account(), [-30, 0]);
});

test("two phones at once with 10 credits: one reply, one refusal", 10, async () => {
  const [a, b] = await Promise.all([turn(req("První."), { waitMs: 150 }), turn(req("Druhá."), { waitMs: 150 })]);
  eq([a.last.event, b.last.event].sort(), ["done", "limit"]);
  eq(await account(), [0, 0]);
});

test("the same message twice at the same time: one reply, one charge", 100, async () => {
  const q = req("Jak najdu klid?");
  const both = await Promise.all([turn(q, { waitMs: 100 }), turn(q, { waitMs: 160 })]);
  eq(both.map((r) => r.last.event), ["done", "done"]);
  eq(await account(), [90, 0]);
  eq((await sql`select count(*)::int as n from public.messages where user_id = ${USER} and role = 'assistant'`)[0].n, 1);
});

test("one of two parallel attempts fails: the other is still charged once", 100, async () => {
  const q = req("Jak najdu klid?");
  await Promise.all([turn(q, { waitMs: 200 }), turn(q, { reply: new ProviderError("unavailable", 503, "server_error") })]);
  eq(await account(), [90, 0]);
});

test("a limit per minute: the message in progress is not deleted by its own retry", 100, async () => {
  await sql`update public.app_config set value = '1' where key = 'limits.rate_per_minute'`;
  const q = req("Jak najdu klid?");
  const [a, b] = await Promise.all([
    turn(q, { waitMs: 250 }),
    new Promise<void>((r) => setTimeout(r, 100)).then(() => turn(q)),
  ]);
  eq(b.last.data.code, "RATE_LIMITED");
  eq(a.last.data.credits, { charged: 10, available: 90 });
});

test("40 replies in a day: no daily cap with credits", 400, async () => {
  for (let i = 0; i < 40; i++) eq((await turn(req(`Otázka ${i}`))).last.event, "done");
  eq(await account(), [0, 0]);
});

test("credits off: the trial and the paywall as before, no account made", 0, async () => {
  await sql`update public.app_config set value = '1' where key = 'trial.total_replies'`;
  const a = await turn(req("První."));
  eq(a.last.event, "done");
  eq(a.last.data.credits, undefined);
  eq((await turn(req("Druhá."))).last.data.code, "PAYWALL");
  eq((await sql`select count(*)::int as n from public.credit_accounts where user_id = ${USER}`)[0].n, 0);
}, "off");

test("the reply limit: 1,000 tokens, but not in a crisis", 100, async () => {
  eq((await turn(req("Jak najdu klid?"))).ai.sent[0].maxTokens, 1000);
  eq((await turn(req("Dneska je toho na mě moc."), { crisis: '{"level":"elevated"}' })).ai.sent[0].maxTokens, 4000);
});

test("a reply cut at the limit is marked", 100, async () => {
  const r = await turn(req("Napiš mi dlouhý text."), { finish: "length" });
  eq(r.last.event, "done");
  const [m] = await sql`select hard_failures from public.message_meta where message_id = ${r.last.data.assistantMessageId}`;
  ok(m.hard_failures.includes("cut_at_limit"));
});

test("a long conversation: the oldest messages are left out, the new one never", 100, async () => {
  const first = await turn(req("NEJSTARSI " + "a".repeat(3900)));
  const conversationId = first.events[0].data.conversationId;
  await turn(req("DRUHA " + "b".repeat(3900), { conversationId }));
  // Just under what the whole conversation needs: only the oldest message has to go.
  const full = estimateTokens((await turn(req("NOVA otázka", { conversationId }))).ai.sent[0].messages);
  await sql`update public.app_config set value = ${String(full - 1)}::text::jsonb where key = 'chat.reply_max_input'`;
  const r = await turn(req("NOVA otázka", { conversationId }));
  const all = r.ai.sent[0].messages.map((m) => m.content).join(" ");
  ok(!all.includes("NEJSTARSI"), "the oldest is gone");
  ok(all.includes("DRUHA") && all.includes("NOVA otázka"));
});
