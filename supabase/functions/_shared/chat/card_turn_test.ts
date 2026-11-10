// A card reading through the whole turn, with a scripted database and model:
// the drawn card (from turn_context.card) reaches the prompt with its meaning,
// the opening reply is a reading (mode KARTA), the knowledge base is searched
// for the card, and Claudia's card texts never reach the crisis screen.
// No database, no network.
//
//   deno test -A supabase/functions/_shared/chat/card_turn_test.ts
import { deepStrictEqual, ok } from "node:assert";
import type { ChatEvent, ChatRequest } from "./contract.ts";
import type { AI, CallOpts, ChatMessage } from "./openai.ts";
import { type Db, resetKbCache, runTurn } from "./turn.ts";

const eq = (a: unknown, b: unknown, m?: string) => deepStrictEqual(a, b, m);
const USER = "00000000-0000-0000-0000-0000000000c1";

const CARD = {
  drawId: "d1", drawDay: "2026-11-11", name: "Důvěra", keywords: ["Odevzdání", "Jistota", "Neznámo"],
  quote: "Mám jistotu, že zítra vyjde slunce.", message: "Důvěřuj vedení.", step: "Všimni si, kde kontroluješ.",
  mantra: "Důvěřuji plánu své duše.", meaning: "VYZNAMDUVERA Důvěra je odevzdání bez záruk.",
};

const item = (id: string, text: string) =>
  ({ id, topic: id, text, wordCount: text.split(" ").length, meta: { source_file: `1/${id}.docx`, depth: "prakticka" } });
const STATIC = {
  persona: { version: "test", styleCard: "# STYLOVÁ KARTA\nPiš krátce.", identitySentence: "Jsem CLAUDIA AI." },
  checkRules: { rules: { style_rules: { forbidden_ezo: [], broadcast_leakage: [], spoken_fillers: [] } } },
  collections: {
    style_source: [item("Safety boundaries", "Bezpečnost."), item("Claudia AI — Identity & Role", "Identita.")],
    guide_principle: [], framework: [item("f0", "Rámec karty.")], guide_map: [],
  },
};

type Ctx = { exchangeCount: number; card: typeof CARD | null; message: string };

class FakeDb implements Db {
  finished: Record<string, unknown> | null = null;
  constructor(private ctx: Ctx, private variants: Record<string, string> = {}) {}
  async config() {
    return { "crisis.resources": [], "model.reply": "reply-model", "model.planner": "planner-model", "chat.variants": this.variants };
  }
  async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const r: Record<string, unknown> = {
      start_turn: {
        kind: "turn", conversationId: "c1", userMessageId: "m1", trialRemaining: null,
        context: {
          message: this.ctx.message, history: [], profile: { displayName: "Eva", gender: "female" },
          conversation: { id: "c1", origin: this.ctx.card ? "guide_draw" : "chat", exchangeCount: this.ctx.exchangeCount },
          card: this.ctx.card,
        },
      },
      get_kb_static: STATIC,
      retrieve_all: { knowledge: [], video: [], guide: [], realclient: [], pinned: [], exemplars: [], memory: [] },
      finish_turn: { assistantMessageId: "a1" },
    };
    if (fn === "finish_turn") this.finished = args;
    return (fn in r ? r[fn] : null) as T;
  }
}

class FakeAI implements AI {
  calls: { kind: string; text: string; messages?: ChatMessage[] }[] = [];
  constructor(private crisis = '{"level":"none"}') {}
  async chat(messages: ChatMessage[], _o: CallOpts) {
    const isCrisis = messages[0].content.startsWith("Posuzuješ jednu zprávu");
    this.calls.push({ kind: isCrisis ? "crisis" : "planner", text: messages.map((m) => m.content).join("\n"), messages });
    return { text: isCrisis ? this.crisis : '{"mode":"PROZKOUMANI","vim":[],"chybi":"","otazka":""}', usage: {} };
  }
  async *chatStream(messages: ChatMessage[], _o: CallOpts) {
    this.calls.push({ kind: "reply", text: "", messages });
    yield { delta: "Evo, karta Důvěra ti dnes říká, že nemusíš mít všechno pod kontrolou. Co se v tobě ozve, když to slyšíš? " };
    yield { usage: {} };
  }
  async embed(t: string) {
    this.calls.push({ kind: "embed", text: t });
    return { vector: Array.from({ length: 1024 }, () => 0), usage: {} };
  }
}

async function turn(ctx: Ctx, opts: { variants?: Record<string, string>; crisis?: string } = {}) {
  resetKbCache();
  const db = new FakeDb(ctx, opts.variants);
  const ai = new FakeAI(opts.crisis);
  const events: ChatEvent[] = [];
  const req: ChatRequest = {
    clientMsgId: crypto.randomUUID(), conversationId: "c1", text: ctx.message, inputMethod: "text",
    resumeMessageId: null, origin: "guide_draw",
  };
  await runTurn({ db, ai, production: false }, USER, req, (e) => events.push(e));
  const prompt = ai.calls.find((c) => c.kind === "reply")!.messages!;
  return { db, ai, events, prompt };
}

const cardMessage = (prompt: ChatMessage[]) => prompt.find((m) => m.content.startsWith("=== KARTA SAOHLIN"));

Deno.test("the opening of a card reading: the card and its meaning in the prompt, mode KARTA", async () => {
  const { db, ai, events, prompt } = await turn({ exchangeCount: 0, card: CARD, message: "Chci svůj výklad karty Důvěra." });
  eq(events.at(-1)?.event, "done");
  const block = cardMessage(prompt);
  ok(block, "the card is its own system message");
  eq(block!.role, "system");
  ok(block!.content.includes("Karta: Důvěra"));
  ok(block!.content.includes("Klíčová slova: Odevzdání, Jistota, Neznámo"));
  ok(block!.content.includes("Citát na kartě: „Mám jistotu, že zítra vyjde slunce.“"));
  ok(block!.content.includes("<vyznam>\nVYZNAMDUVERA Důvěra je odevzdání bez záruk.\n</vyznam>"));
  ok(block!.content.includes("neopisuj ho"), "principles, not her wording (Claudia, 1 Nov)");
  ok(prompt.indexOf(block!) < prompt.length - 1, "before the user's message");
  eq(prompt.at(-1), { role: "user", content: "Chci svůj výklad karty Důvěra." });
  eq(db.finished?.p_mode, "KARTA", "the opening reply is stored as a reading");
  ok(ai.calls.find((c) => c.kind === "embed")!.text.startsWith("Důvěra. Odevzdání. Jistota. Neznámo. Důvěřuj vedení."),
    "the knowledge base is searched for the card");
  for (const c of ai.calls.filter((c) => c.kind === "crisis" || c.kind === "planner")) {
    ok(!c.text.includes("VYZNAMDUVERA"), "her card texts never reach the crisis screen or the planner");
  }
});

Deno.test("the same card in version C (Claudia's test configuration)", async () => {
  const { prompt } = await turn({ exchangeCount: 0, card: CARD, message: "Chci svůj výklad karty Důvěra." }, { variants: { [USER]: "C" } });
  const block = cardMessage(prompt);
  ok(block?.content.includes("VYZNAMDUVERA"), "C carries the card and its meaning too");
  ok(prompt[0].content.startsWith("Jsi CLAUDIA AI, spirituální průvodkyně"));
  eq(prompt.at(-1), { role: "user", content: "Chci svůj výklad karty Důvěra." });
});

Deno.test("later in the reading: the card stays in the prompt, the planner chooses the mode again", async () => {
  const { db, prompt } = await turn({ exchangeCount: 2, card: CARD, message: "A jak to mám udělat v práci?" });
  ok(cardMessage(prompt), "the conversation is still about the card");
  eq(db.finished?.p_mode, "PROZKOUMANI");
});

Deno.test("an acute crisis still wins over the reading", async () => {
  const { db } = await turn({ exchangeCount: 0, card: CARD, message: "Chci svůj výklad. Už nechci žít." }, { crisis: '{"level":"acute"}' });
  eq(db.finished?.p_mode, "HRANICE");
});

Deno.test("an ordinary conversation has no card block", async () => {
  const { prompt } = await turn({ exchangeCount: 0, card: null, message: "Ahoj, jak se máš?" });
  eq(cardMessage(prompt), undefined);
});
