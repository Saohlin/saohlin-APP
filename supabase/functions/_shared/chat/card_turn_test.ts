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

type Ctx = {
  exchangeCount: number; card: typeof CARD | null; message: string;
  /** Card meanings the database found (retrieve_all "card"), and the deck's names. */
  found?: Record<string, unknown>[]; names?: string[];
  history?: { role: string; text: string }[]; previousUserText?: string;
  /** Knowledge-base passages the database found (retrieve_all), by collection. */
  kb?: Partial<Record<"knowledge" | "video" | "guide" | "realclient", Record<string, unknown>[]>>;
};

class FakeDb implements Db {
  finished: Record<string, unknown> | null = null;
  retrieved: Record<string, unknown> | null = null;
  constructor(private ctx: Ctx, private variants: Record<string, string> = {}, private extra: Record<string, unknown> = {}) {}
  async config() {
    return { "crisis.resources": [], "model.reply": "reply-model", "model.planner": "planner-model", "chat.variants": this.variants, ...this.extra };
  }
  async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const r: Record<string, unknown> = {
      start_turn: {
        kind: "turn", conversationId: "c1", userMessageId: "m1", trialRemaining: null,
        context: {
          message: this.ctx.message, history: this.ctx.history ?? [], previousUserText: this.ctx.previousUserText ?? null, profile: { displayName: "Eva", gender: "female" },
          conversation: { id: "c1", origin: this.ctx.card ? "guide_draw" : "chat", exchangeCount: this.ctx.exchangeCount },
          card: this.ctx.card,
        },
      },
      get_kb_static: STATIC,
      retrieve_all: {
        knowledge: this.ctx.kb?.knowledge ?? [], video: this.ctx.kb?.video ?? [], guide: this.ctx.kb?.guide ?? [],
        realclient: this.ctx.kb?.realclient ?? [], pinned: [], exemplars: [], memory: [],
        card: this.ctx.found ?? [], cardNames: this.ctx.names ?? [],
      },
      finish_turn: { assistantMessageId: "a1" },
    };
    if (fn === "finish_turn") this.finished = args;
    if (fn === "retrieve_all") this.retrieved = args;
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

async function turn(ctx: Ctx, opts: { variants?: Record<string, string>; crisis?: string; config?: Record<string, unknown> } = {}) {
  resetKbCache();
  const db = new FakeDb(ctx, opts.variants, opts.config);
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

// Card meanings outside a reading (collection "card" in the knowledge base) ----------------

const meaning = (name: string, named: boolean, score: number | null = null) => ({
  id: `card:${name}`, topic: name, guideName: name, text: `VYZNAM ${name}.`, wordCount: 2, named, score,
  meta: { source_file: `card/${name}`, origin: "card" },
});
const NAMES = ["Důvěra", "Odpuštění", "Lev"];
const knowledge = (prompt: ChatMessage[]) => prompt.find((m) => m.content.startsWith("=== KARTY SAOHLIN: VÝZNAMY"));

Deno.test("asking about a card in an ordinary chat: its meaning and the deck are in the prompt", async () => {
  const { db, prompt } = await turn({
    exchangeCount: 0, card: null, message: "Co znamená karta Odpuštění?",
    found: [meaning("Odpuštění", true), meaning("Důvěra", false, 0.4)], names: NAMES,
  });
  const block = knowledge(prompt);
  ok(block, "the card meanings are their own system message");
  eq(block!.role, "system");
  ok(block!.content.includes("--- Karta: Odpuštění ---\nVYZNAM Odpuštění."));
  ok(!block!.content.includes("VYZNAM Důvěra"), "a card that was not named is left out when one was");
  ok(block!.content.includes("Všechny karty SAOHLIN (3): Důvěra, Odpuštění, Lev."));
  ok(block!.content.includes("neopisuj ho"), "principles, not her wording");
  eq(prompt.at(-1), { role: "user", content: "Co znamená karta Odpuštění?" });
  eq(db.retrieved?.p_said, "Co znamená karta Odpuštění?", "the card is looked for in the person's own words");
  eq((db.retrieved?.p_limits as Record<string, number>).card, 2);
  eq((db.finished?.p_retrievals as { collection: string; itemId: string }[]).filter((r) => r.collection === "card").map((r) => r.itemId),
    ["card:Odpuštění"], "which card meaning was used is stored with the reply");
});

Deno.test("talking about cards without naming one: the nearest card only", async () => {
  const { prompt } = await turn({
    exchangeCount: 0, card: null, message: "Jakou kartu bys mi dala na strach?",
    found: [meaning("Lev", false, 0.6), meaning("Důvěra", false, 0.5)], names: NAMES,
  });
  const block = knowledge(prompt)!;
  ok(block.content.includes("VYZNAM Lev.") && !block.content.includes("VYZNAM Důvěra"));
});

Deno.test("a card name that is an everyday word does not pull the card into another conversation", async () => {
  const { db, prompt } = await turn({
    exchangeCount: 0, card: null, message: "Nemám důvěru v sebe ani v lidi kolem.",
    found: [meaning("Důvěra", true, 0.7)], names: NAMES,
  });
  eq(knowledge(prompt), undefined);
  eq((db.finished?.p_retrievals as { collection: string }[]).filter((r) => r.collection === "card"), []);
});

Deno.test("a follow-up still has the card asked about one message earlier", async () => {
  const { db, prompt } = await turn({
    exchangeCount: 1, card: null, message: "A co mi tím říká?",
    history: [{ role: "user", text: "Vytáhla jsem si Odpuštění." }, { role: "assistant", text: "Rozumím." }],
    previousUserText: "Vytáhla jsem si Odpuštění.",
    found: [meaning("Odpuštění", true)], names: NAMES,
  });
  ok(knowledge(prompt)?.content.includes("VYZNAM Odpuštění."));
  eq(db.retrieved?.p_said, "Vytáhla jsem si Odpuštění.\nA co mi tím říká?");
});

Deno.test("inside a reading: the drawn card is not repeated, another named card is added, a nearest one never", async () => {
  const opening = await turn({
    exchangeCount: 0, card: CARD, message: "Chci svůj výklad ke kartě Důvěra.",
    found: [meaning("Důvěra", true, 0.9), meaning("Lev", false, 0.5)], names: NAMES,
  });
  eq(knowledge(opening.prompt), undefined, "the reading's own card has its block already");
  ok(cardMessage(opening.prompt));

  const later = await turn({
    exchangeCount: 2, card: CARD, message: "Minule mi vyšla karta Lev, jak to spolu souvisí?",
    found: [meaning("Lev", true), meaning("Důvěra", false, 0.8)], names: NAMES,
  });
  const block = knowledge(later.prompt)!;
  ok(block.content.includes("VYZNAM Lev.") && !block.content.includes("VYZNAM Důvěra"));
  ok(later.prompt.indexOf(cardMessage(later.prompt)!) < later.prompt.indexOf(block), "after the drawn card");
});

Deno.test("version C gets the card meanings too", async () => {
  const { db, prompt } = await turn({
    exchangeCount: 0, card: null, message: "Co znamená karta Odpuštění?",
    found: [meaning("Odpuštění", true)], names: NAMES,
  }, { variants: { [USER]: "C" } });
  ok(prompt[0].content.startsWith("Jsi CLAUDIA AI, spirituální průvodkyně"));
  ok(knowledge(prompt)?.content.includes("VYZNAM Odpuštění."));
  eq((db.finished?.p_retrievals as { collection: string }[]).map((r) => r.collection), ["card"],
    "in C the card meaning is the only knowledge used, and it is recorded");
});

// Version D (Claudia, 20 Nov 2026): C plus the rest of her knowledge base.
const KB = {
  knowledge: [item("Self-Worth", "UCENI Jsi dost."), item("Fear", "UCENI2 Strach je signál.")],
  video: [{ ...item("Sebehodnota", "VIDEO Vítejte u videa."), topic: "Sebehodnota" }],
  realclient: [item("01 — REAL CLIENT", "KLIENTKA Zeptala jsem se jí, odkud to je.")],
  guide: [{ ...item("Lev", "PRUVODCE Lev je odvaha."), guideName: "Lev" }],
};
const kbBlock = (prompt: ChatMessage[]) => prompt.find((m) => m.content.startsWith("=== ZNALOSTNÍ BÁZE CLAUDIE: JEJÍ UČENÍ"));

Deno.test("version D: C's instructions plus her knowledge base, recorded as used", async () => {
  const { db, prompt } = await turn({ exchangeCount: 0, card: null, message: "Pořád mám pocit, že nejsem dost dobrá.", kb: KB },
    { variants: { [USER]: "D" } });
  ok(prompt[0].content.startsWith("Jsi CLAUDIA AI, spirituální průvodkyně"), "C's instructions");
  ok(!prompt[0].content.includes("STYLOVÁ KARTA"), "not A's style card or rule documents");
  const block = kbBlock(prompt);
  ok(block, "the knowledge base is its own system message");
  for (const s of ["UCENI Jsi dost.", "VIDEO", "KLIENTKA", "PRUVODCE", "NE karty SAOHLIN"]) ok(block!.content.includes(s), s);
  ok(prompt.indexOf(block!) === 1, "right after the instructions");
  ok(!prompt.some((m, i) => i > 1 && m.role === "user" && m.content === "Situace"), "no example answers");
  const used = (db.finished?.p_retrievals as { collection: string }[]).map((r) => r.collection);
  for (const c of ["knowledge", "video", "realclient", "guide"]) ok(used.includes(c), `recorded: ${c}`);
});

Deno.test("version D sizes a first, exploring turn like guidance, not 2 passages", async () => {
  const many = Array.from({ length: 6 }, (_, i) => item(`k${i}`, `UCENI${i} text.`));
  const { prompt } = await turn({ exchangeCount: 0, card: null, message: "Ahoj, nevím, kde začít.", kb: { knowledge: many } },
    { variants: { [USER]: "D" } });
  const n = many.filter((m) => kbBlock(prompt)!.content.includes(String(m.text))).length;
  ok(n >= 4, `${n} passages: the guidance size (5), not the exploring size (2)`);
});

Deno.test("version D: a collection can be left out by config, without a deploy", async () => {
  const { prompt } = await turn({ exchangeCount: 0, card: null, message: "Pořád mám pocit, že nejsem dost dobrá.", kb: KB },
    { variants: { [USER]: "D" }, config: { "chat.variant_d.exclude": ["guide"] } });
  const block = kbBlock(prompt)!;
  ok(block.content.includes("UCENI") && !block.content.includes("PRUVODCE"), "guides left out, the rest kept");
});

Deno.test("version C is unchanged by D: no knowledge-base block", async () => {
  const { prompt } = await turn({ exchangeCount: 0, card: null, message: "Pořád mám pocit, že nejsem dost dobrá.", kb: KB },
    { variants: { [USER]: "C" } });
  ok(!kbBlock(prompt), "C stays as it was");
  ok(!prompt.some((m) => m.content.includes("UCENI")));
});
