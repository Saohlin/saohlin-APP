// The knowledge base actions of the admin API, with a scripted database and a
// fake embedding model.
import assert from "node:assert/strict";
import { makeHandler, type Claims, type DbError } from "./handler.ts";

const ADMIN = "00000000-0000-0000-0000-0000000000ad";
const DOC = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const admin: Claims = { sub: ADMIN, role: "authenticated", aal: "aal2", app_metadata: { saohlin_admin: true } };

type Answer = { data?: unknown; error?: DbError };

function setup(answers: Record<string, Answer | Answer[]>, embed?: (t: string[]) => Promise<number[][]>) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const embedded: string[][] = [];
  const logs: string[] = [];
  const queue: Record<string, Answer[]> = {};
  for (const [k, v] of Object.entries(answers)) queue[k] = Array.isArray(v) ? [...v] : [v];
  const handle = makeHandler({
    verify: () => Promise.resolve(admin),
    rpc: (fn, args) => {
      calls.push({ fn, args });
      const q = queue[fn] ?? [];
      const a = q.length > 1 ? q.shift()! : q[0] ?? {};
      return Promise.resolve({ data: a.data ?? null, error: a.error ?? null });
    },
    log: (e, f) => logs.push(`${e} ${JSON.stringify(f ?? {})}`),
    art: { signUpload: () => Promise.resolve(null), remove: () => Promise.resolve() },
    embed: (texts) => {
      embedded.push(texts);
      return embed ? embed(texts) : Promise.resolve(texts.map(() => Array(1024).fill(0.01)));
    },
  });
  return { handle, calls, embedded, logs };
}

const post = (action: string, payload: unknown) =>
  new Request("http://x/admin", { method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify({ action, payload }) });
const read = async (r: Response) => ({ status: r.status, body: await r.json() });

const words = (n: number, w = "slovo") => Array.from({ length: n }, (_, i) => `${w}${i}`).join(" ") + ".";

Deno.test("kb.list passes filters through and refuses unknown ones", async () => {
  const t = setup({ admin_kb_list: { data: { items: [], total: 0 } } });
  assert.equal((await t.handle(post("kb.list", { collection: "video", status: "pending_approval", query: "  hojnost ", limit: 10 }))).status, 200);
  assert.deepEqual(t.calls[0], {
    fn: "admin_kb_list",
    args: { p_admin: ADMIN, p_collection: "video", p_status: "pending_approval", p_query: "hojnost", p_limit: 10, p_offset: 0 },
  });
  assert.equal((await t.handle(post("kb.list", { collection: "style_source" }))).status, 400);
  assert.equal((await t.handle(post("kb.list", { status: "draft" }))).status, 400);
});

Deno.test("kb.create splits the text, saves it as waiting and embeds every passage", async () => {
  const text = `# Hojnost\n${words(400, "a")}\n\n${words(400, "b")}\n${words(300, "c")}`;
  const t = setup({
    admin_kb_create: { data: { id: DOC } },
    admin_kb_embed_queue: [
      { data: [{ id: "x0", hash: "h0", input: "T\n\na" }, { id: "x1", hash: "h1", input: "T\n\nb" }] },
      { data: [] },
    ],
    admin_kb_set_embeddings: { data: { updated: 2 } },
    admin_kb_get: { data: { id: DOC, status: "pending_approval", waiting: 0 } },
  });
  const res = await read(await t.handle(post("kb.create", { collection: "knowledge", title: " Hojnost ", text })));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { id: DOC, status: "pending_approval", waiting: 0, embedFailed: false });

  const create = t.calls[0];
  assert.equal(create.fn, "admin_kb_create");
  assert.equal(create.args.p_title, "Hojnost");
  const passages = create.args.p_passages as string[];
  assert.ok(passages.length >= 2, "1,100 words become more than one passage");
  assert.ok(passages[0].startsWith("Hojnost\n"), "the heading stays with its text");
  assert.deepEqual(t.calls.map((c) => c.fn), [
    "admin_kb_create", "admin_kb_embed_queue", "admin_kb_set_embeddings", "admin_kb_embed_queue", "admin_kb_get",
  ]);
  assert.deepEqual(t.embedded, [["T\n\na", "T\n\nb"]]);
  const written = (t.calls[2].args.p_items as { id: string; hash: string; embedding: number[] }[]);
  assert.deepEqual(written.map((w) => [w.id, w.hash, w.embedding.length]), [["x0", "h0", 1024], ["x1", "h1", 1024]]);
});

Deno.test("kb.create keeps the document when the model is down, and says so", async () => {
  const t = setup({
    admin_kb_create: { data: { id: DOC } },
    admin_kb_embed_queue: { data: [{ id: "x0", hash: "h0", input: "a" }] },
    admin_kb_get: { data: { id: DOC, waiting: 1 } },
  }, () => Promise.reject(new Error("503")));
  const res = await read(await t.handle(post("kb.create", { collection: "video", title: "Přepis", text: "Krátký přepis." })));
  assert.equal(res.status, 200);
  assert.equal(res.body.data.embedFailed, true);
  assert.ok(!t.calls.some((c) => c.fn === "admin_kb_set_embeddings"));
});

Deno.test("kb.create refuses empty text, other collections and a missing title", async () => {
  const t = setup({});
  for (const p of [
    { collection: "knowledge", title: "T", text: "   " },
    { collection: "guide", title: "T", text: "Text." },
    { collection: "realclient", title: "T", text: "Text." },
    { collection: "knowledge", title: " ", text: "Text." },
    { collection: "knowledge", title: "T", text: "x".repeat(400_001) },
  ]) assert.equal((await t.handle(post("kb.create", p))).status, 400);
  assert.equal(t.calls.length, 0);
});

Deno.test("approving embeds anything still waiting first, then sets the status", async () => {
  const t = setup({
    admin_kb_embed_queue: [{ data: [{ id: "x0", hash: "h", input: "a" }] }, { data: [] }],
    admin_kb_set_embeddings: { data: { updated: 1 } },
    admin_kb_set_status: { data: { changed: 1, notReady: [] } },
  });
  const res = await read(await t.handle(post("kb.status", { ids: [DOC], status: "approved" })));
  assert.deepEqual(res, { status: 200, body: { data: { changed: 1, notReady: [] } } });
  assert.deepEqual(t.calls.map((c) => c.fn), ["admin_kb_embed_queue", "admin_kb_set_embeddings", "admin_kb_embed_queue", "admin_kb_set_status"]);

  const off = setup({ admin_kb_set_status: { data: { changed: 1, notReady: [] } } });
  await off.handle(post("kb.status", { ids: [DOC], status: "archived" }));
  assert.deepEqual(off.calls.map((c) => c.fn), ["admin_kb_set_status"], "disabling needs no embedding");
  assert.equal((await off.handle(post("kb.status", { ids: [DOC], status: "pending_approval" }))).status, 400);
});

Deno.test("an edited passage is embedded again", async () => {
  const t = setup({
    admin_kb_save_passage: { data: { id: DOC } },
    admin_kb_embed_queue: [{ data: [{ id: "3. Claudia AI/Samota.docx#k0", hash: "h", input: "a" }] }, { data: [] }],
    admin_kb_set_embeddings: { data: { updated: 1 } },
    admin_kb_get: { data: { id: DOC } },
  });
  const res = await t.handle(post("kb.savePassage", { id: "3. Claudia AI/Samota.docx#k0", text: " Nový text. " }));
  assert.equal(res.status, 200);
  assert.deepEqual(t.calls[0].args, { p_admin: ADMIN, p_chunk: "3. Claudia AI/Samota.docx#k0", p_text: "Nový text." });
  assert.equal(t.embedded.length, 1);
});

Deno.test("deleting original material is 409 PROTECTED", async () => {
  const t = setup({ admin_kb_delete: { error: { code: "P0001", message: "PROTECTED" } } });
  assert.deepEqual(await read(await t.handle(post("kb.delete", { id: DOC }))), { status: 409, body: { code: "PROTECTED" } });
});

Deno.test("kb.test embeds the message as the chat would and asks with the chat's limits", async () => {
  const t = setup({ admin_kb_test: { data: { live: {}, notLive: [] } } });
  const res = await read(await t.handle(post("kb.test", { text: "Bojím se samoty." })));
  assert.equal(res.status, 200);
  assert.deepEqual(t.embedded, [["Bojím se samoty."]]);
  const args = t.calls[0].args;
  assert.equal(args.q_text, "Bojím se samoty.");
  assert.equal(JSON.parse(args.q_embedding as string).length, 1024);
  assert.deepEqual(Object.keys(args.p_limits as object).sort(), ["guide", "knowledge", "realclient", "video"]);
  assert.ok("limits" in res.body.data);
});

Deno.test("kb.test with the model down is 503 and touches nothing", async () => {
  const t = setup({}, () => Promise.reject(new Error("down")));
  assert.deepEqual(await read(await t.handle(post("kb.test", { text: "Ahoj" }))), {
    status: 503,
    body: { code: "AI_UNAVAILABLE", detail: "down" },
  });
  assert.equal(t.calls.length, 0);
  assert.equal((await t.handle(post("kb.test", { text: "" }))).status, 400);
});

Deno.test("passage ids may hold Czech file names but no control characters", async () => {
  const t = setup({ admin_kb_hide_passage: { data: { id: DOC } }, admin_kb_get: { data: { id: DOC } } });
  assert.equal((await t.handle(post("kb.hidePassage", { id: "video::Výklad — Jak na to (2)#3", hidden: true }))).status, 200);
  assert.equal((await t.handle(post("kb.hidePassage", { id: "a\u0000b", hidden: true }))).status, 400);
  assert.equal((await t.handle(post("kb.hidePassage", { id: "k1", hidden: "yes" }))).status, 400);
});

Deno.test("passages come one page at a time, and changes answer with the page the admin is on", async () => {
  const t = setup({
    admin_kb_get: { data: { id: DOC, items: [] } },
    admin_kb_hide_passage: { data: { id: DOC } },
    admin_kb_delete_passage: { data: { id: DOC } },
  });
  await t.handle(post("kb.get", { id: DOC }));
  assert.deepEqual(t.calls[0].args, { p_admin: ADMIN, p_id: DOC, p_limit: 25, p_offset: 0 }, "25 by default");
  await t.handle(post("kb.get", { id: DOC, limit: 10, offset: 50 }));
  assert.deepEqual(t.calls[1].args, { p_admin: ADMIN, p_id: DOC, p_limit: 10, p_offset: 50 });
  assert.equal((await t.handle(post("kb.get", { id: DOC, limit: 101 }))).status, 400, "never more than 100");
  assert.equal((await t.handle(post("kb.get", { id: DOC, offset: -1 }))).status, 400);

  await t.handle(post("kb.hidePassage", { id: "k1", hidden: true, limit: 25, offset: 75 }));
  await t.handle(post("kb.deletePassage", { id: "k2", limit: 25, offset: 25 }));
  const reads = t.calls.filter((c) => c.fn === "admin_kb_get").slice(2).map((c) => c.args.p_offset);
  assert.deepEqual(reads, [75, 25]);
});

// Card meanings: embedded after a card is saved (collection "card") -----------------------

const CARD_ID = "11111111-2222-4333-8444-555555555555";

Deno.test("saving a card embeds the card meanings that wait and answers with the card", async () => {
  const t = setup({
    admin_cards_save: { data: { id: CARD_ID, name: "Důvěra" } },
    admin_cards_embed_queue: { data: [{ id: `card:${CARD_ID}`, hash: "h", input: "Důvěra\n\nVýznam." }] },
    admin_cards_set_embeddings: { data: { updated: 1, waiting: 0 } },
  });
  const res = await read(await t.handle(post("cards.save", { id: CARD_ID, card: { name: "Důvěra", meaning: "Význam." } })));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { id: CARD_ID, name: "Důvěra" });
  assert.deepEqual(t.calls.map((c) => c.fn), ["admin_cards_save", "admin_cards_embed_queue", "admin_cards_set_embeddings"]);
  assert.deepEqual(t.embedded, [["Důvěra\n\nVýznam."]]);
  const items = t.calls[2].args.p_items as { id: string; hash: string; embedding: number[] }[];
  assert.equal(items[0].id, `card:${CARD_ID}`);
  assert.equal(items[0].hash, "h");
  assert.equal(items[0].embedding.length, 1024);
});

Deno.test("a card is still saved when the embedding model is down", async () => {
  const t = setup({
    admin_cards_save: { data: { id: CARD_ID } },
    admin_cards_embed_queue: { data: [{ id: `card:${CARD_ID}`, hash: "h", input: "x" }] },
  }, () => Promise.reject(new Error("embeddings 401")));
  const res = await read(await t.handle(post("cards.save", { id: CARD_ID, card: { name: "Důvěra" } })));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { id: CARD_ID });
  assert.ok(t.logs.some((l) => l.startsWith("admin.embed_failed") && l.includes("embeddings 401")));
  assert.ok(!t.calls.some((c) => c.fn === "admin_cards_set_embeddings"));
});

Deno.test("nothing waiting: saving a card calls no model", async () => {
  const t = setup({ admin_cards_set_status: { data: { changed: 1 } }, admin_cards_embed_queue: { data: [] } });
  assert.equal((await t.handle(post("cards.status", { ids: [CARD_ID], status: "published" }))).status, 200);
  assert.deepEqual(t.embedded, []);
});

Deno.test("cards.embed embeds everything that waits, in batches, and reports", async () => {
  const waiting = Array.from({ length: 70 }, (_, i) => ({ id: `card:${i}`, hash: `h${i}`, input: `t${i}` }));
  const t = setup({
    admin_cards_list: { data: { items: [] } },
    admin_cards_embed_queue: { data: waiting },
    admin_cards_set_embeddings: [{ data: { updated: 64, waiting: 6 } }, { data: { updated: 6, waiting: 0 } }],
  });
  const res = await read(await t.handle(post("cards.embed", {})));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, { embedded: 70, waiting: 0, failed: false });
  assert.deepEqual(t.embedded.map((b) => b.length), [64, 6]);
});
