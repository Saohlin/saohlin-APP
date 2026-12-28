// The admin API: every request from the admin web app goes through here.
//
// Three checks before any database call: a verified token for a signed-in
// user, two-factor done in this session (aal2), and the admin flag in
// app_metadata (which users cannot edit). The admin id passed to the database
// comes from the token, never from the body, and every admin_* database
// function checks the flag again.
//
// Pure: the token check, the database and the embedding model are passed in,
// so this is tested without Supabase or OpenAI (handler_test.ts). index.ts
// wires the real ones.
import { chunkText } from "../_shared/kb/chunk.ts";
import { maxLimits, retrievalQuery } from "../_shared/pipeline/query.ts";

export type Claims = {
  sub: string;
  role?: string;
  aal?: string;
  email?: string;
  app_metadata?: Record<string, unknown>;
};

export type DbError = { code?: string; message?: string } | null;
export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: DbError }>;
export type Log = (event: string, fields?: Record<string, string | number | boolean | null | undefined>) => void;

/** The card-art storage bucket. */
export type CardArt = {
  /** A one-time upload URL for this path, or null when storage refuses. */
  signUpload: (path: string) => Promise<{ signedUrl: string; token: string; path: string } | null>;
  /** Removes files no card uses any more. Failures are logged, never fatal. */
  remove: (paths: string[]) => Promise<void>;
};

/**
 * The locked embedding model (text-embedding-3-large, 1,024 dimensions, as in
 * kb.embedding_lock): one vector per text, in order. Throws when unavailable.
 */
export type Embed = (texts: string[]) => Promise<number[][]>;

export type Deps = {
  /** Verifies the token and returns its claims, or null when it is not valid. */
  verify: (token: string) => Promise<Claims | null>;
  rpc: Rpc;
  log: Log;
  art: CardArt;
  embed: Embed;
};

export const MARKS = ["right", "too_generic", "should_have_asked", "wrong_guide"] as const;
export const STATUSES = ["new", "in_progress", "fixed", "wont_fix"] as const;
/** Why a user reported an answer. Reports share the statuses above. */
export const REPORT_REASONS = ["harmful", "offensive", "wrong", "other"] as const;
export const CARD_STATUSES = ["draft", "published"] as const;
export const ART_TYPES = ["png", "jpg", "webp"] as const;
/** Longest allowed length of each card text, as in the cards table. */
export const CARD_LIMITS = { name: 60, keyword: 40, quote: 300, message: 2000, step: 3000, mantra: 500, meaning: 30000 } as const;
/** The searched collections; new material goes into knowledge or video. */
export const KB_COLLECTIONS = ["knowledge", "video", "guide", "realclient"] as const;
export const KB_NEW_COLLECTIONS = ["knowledge", "video"] as const;
export const KB_STATUSES = ["pending_approval", "approved", "archived"] as const;
export const KB_LIMITS = { title: 200, text: 400_000, passage: 20_000, passages: 500, query: 200, test: 2_000 } as const;
/** Passages sent to the embedding model in one request. */
const EMBED_BATCH = 64;
/** Passage ids come from file names (Czech, spaces, punctuation): any printable text. */
const CHUNK_ID = /^[^\u0000-\u001f\u007f]{1,400}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Invalid extends Error {}
/**
 * The embedding model could not be reached; nothing was changed by the failed
 * step. The message is the short reason from reason() and goes back to the
 * admin panel, which only admins see, so the failure can be read off the
 * screen instead of the function log.
 */
class AiDown extends Error {}

/**
 * Why a call to the embedding model failed, for the function log: our own
 * short text ("no OpenAI key", "embeddings 401", "TimeoutError"), never a key
 * or anything from the request.
 */
function reason(e: unknown): string {
  if (e instanceof Error) return (e.name === "Error" ? e.message : e.name).slice(0, 80);
  return "unknown";
}

type Payload = Record<string, unknown>;

function oneOf<T extends string>(v: unknown, allowed: readonly T[], optional: boolean): T | null {
  if (v === undefined || v === null) {
    if (optional) return null;
    throw new Invalid();
  }
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw new Invalid();
  return v as T;
}

function int(v: unknown, fallback: number, min: number, max: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Invalid();
  return v;
}

function uuid(v: unknown): string {
  if (typeof v !== "string" || !UUID.test(v)) throw new Invalid();
  return v;
}

function comment(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > 2000) throw new Invalid();
  return v;
}

function uuids(v: unknown, max: number): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > max) throw new Invalid();
  return v.map(uuid);
}

function text(v: unknown, max: number): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > max) throw new Invalid();
  return v;
}

/** A card from the admin form: every field checked against the table's limits. */
function cardInput(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Invalid();
  const c = v as Payload;
  const name = text(c.name, CARD_LIMITS.name)?.trim();
  if (!name) throw new Invalid();
  const keywords = c.keywords ?? [];
  if (!Array.isArray(keywords) || keywords.length > 5) throw new Invalid();
  return {
    name,
    keywords: keywords.map((k) => text(k, CARD_LIMITS.keyword) ?? ""),
    quote: text(c.quote, CARD_LIMITS.quote),
    message: text(c.message, CARD_LIMITS.message),
    step: text(c.step, CARD_LIMITS.step),
    mantra: text(c.mantra, CARD_LIMITS.mantra),
    meaning: text(c.meaning, CARD_LIMITS.meaning),
    ...(c.status === undefined || c.status === null ? {} : { status: oneOf(c.status, CARD_STATUSES, false) }),
  };
}

function chunkId(v: unknown): string {
  if (typeof v !== "string" || !CHUNK_ID.test(v)) throw new Invalid();
  return v;
}

function bool(v: unknown): boolean {
  if (typeof v !== "boolean") throw new Invalid();
  return v;
}

/** Required text, trimmed, 1..max characters. */
function required(v: unknown, max: number): string {
  const t = text(v, max)?.trim();
  if (!t) throw new Invalid();
  return t;
}

/** The artwork path the database hands back for removal, if any. */
function removable(data: unknown): string | null {
  const v = (data as { removeArt?: unknown } | null)?.removeArt;
  return typeof v === "string" ? v : null;
}

type Call = {
  fn: string;
  args: Record<string, unknown>;
  /** Runs before the database call (embedding what an approval needs). */
  before?: (deps: Deps) => Promise<Record<string, unknown> | void>;
  /** Runs after the database call succeeds; its result is what the caller gets. */
  after?: (data: unknown, deps: Deps) => Promise<unknown>;
};

/**
 * Embeds every passage of one document whose vector is missing or out of
 * date. Best effort: returns false when the model could not be reached, and
 * the document then shows its passages as waiting (retry with kb.embed).
 */
async function embedDocument(admin: string, docId: string, deps: Deps): Promise<boolean> {
  for (let round = 0; round < 5; round++) {
    const q = await deps.rpc("admin_kb_embed_queue", { p_admin: admin, p_id: docId });
    if (q.error) throw new Error("DB");
    const items = (q.data ?? []) as { id: string; hash: string; input: string }[];
    if (!items.length) return true;
    for (let i = 0; i < items.length; i += EMBED_BATCH) {
      const batch = items.slice(i, i + EMBED_BATCH);
      let vectors: number[][];
      try {
        vectors = await deps.embed(batch.map((b) => b.input));
        if (vectors.length !== batch.length || vectors.some((v) => v.length !== 1024)) throw new Error("shape");
      } catch (e) {
        deps.log("admin.embed_failed", { document: docId, passages: batch.length, reason: reason(e) });
        return false;
      }
      const w = await deps.rpc("admin_kb_set_embeddings", {
        p_admin: admin,
        p_items: batch.map((b, k) => ({ id: b.id, hash: b.hash, embedding: vectors[k] })),
      });
      if (w.error) throw new Error("DB");
    }
  }
  return true;
}

/**
 * Embeds every card meaning whose vector is missing or out of date (the
 * passages the database keeps in step with public.cards, collection "card").
 * Runs after a card is saved, published or copied, so an edited meaning is
 * searchable seconds later. Best effort and never fatal: the card is already
 * saved, a card is found by its name without a vector, and whatever still
 * waits is picked up by the next save or by cards.embed.
 */
async function embedCards(admin: string, deps: Deps): Promise<{ embedded: number; waiting: number | null; failed: boolean }> {
  let embedded = 0;
  let waiting: number | null = null;
  try {
    const q = await deps.rpc("admin_cards_embed_queue", { p_admin: admin });
    if (q.error) throw new Error("DB");
    const items = (q.data ?? []) as { id: string; hash: string; input: string }[];
    waiting = items.length;
    for (let i = 0; i < items.length; i += EMBED_BATCH) {
      const batch = items.slice(i, i + EMBED_BATCH);
      const vectors = await deps.embed(batch.map((b) => b.input));
      if (vectors.length !== batch.length || vectors.some((v) => v.length !== 1024)) throw new Error("shape");
      const w = await deps.rpc("admin_cards_set_embeddings", {
        p_admin: admin,
        p_items: batch.map((b, k) => ({ id: b.id, hash: b.hash, embedding: vectors[k] })),
      });
      if (w.error) throw new Error("DB");
      const r = (w.data ?? {}) as { updated?: number; waiting?: number };
      embedded += r.updated ?? 0;
      waiting = r.waiting ?? null;
    }
    return { embedded, waiting, failed: false };
  } catch (e) {
    deps.log("admin.embed_failed", { action: "cards", reason: reason(e) });
    return { embedded, waiting, failed: true };
  }
}

/** The database's answer, unchanged, once the card meanings have been embedded. */
const thenEmbedCards = (admin: string) => async (data: unknown, deps: Deps): Promise<unknown> => {
  await embedCards(admin, deps);
  return data;
};

/** One page of a document's passages: never the whole document at once. */
type Page = { p_limit: number; p_offset: number };
const KB_PASSAGE_PAGE = 25;
function page(p: Payload): Page {
  return { p_limit: int(p.limit, KB_PASSAGE_PAGE, 1, 100), p_offset: int(p.offset, 0, 0, 100_000) };
}

/** The document with the page of passages the admin is looking at. */
async function readPage(admin: string, docId: string, pg: Page, deps: Deps): Promise<Record<string, unknown>> {
  const d = await deps.rpc("admin_kb_get", { p_admin: admin, p_id: docId, ...pg });
  if (d.error) throw new Error("DB");
  return d.data as Record<string, unknown>;
}

/** The document after an embedding pass, flagged when the model was unreachable. */
async function embedded(admin: string, docId: string, pg: Page, deps: Deps): Promise<unknown> {
  const ok = await embedDocument(admin, docId, deps);
  return { ...(await readPage(admin, docId, pg, deps)), embedFailed: !ok };
}

const docIdOf = (data: unknown): string => {
  const id = (data as { id?: unknown } | null)?.id;
  if (typeof id !== "string") throw new Error("shape");
  return id;
};

async function removeArt(data: unknown, deps: Deps) {
  const path = removable(data);
  if (path) await deps.art.remove([path]).catch(() => deps.log("admin.art_remove_failed", { path }));
}

/** Each action: check the payload, then name the database function and its arguments. */
const ACTIONS: Record<string, (admin: string, p: Payload) => Call> = {
  "testing.list": (admin, p) => ({
    fn: "admin_testing_list",
    args: {
      p_admin: admin,
      p_mark: oneOf(p.mark, MARKS, true),
      p_status: oneOf(p.status, STATUSES, true),
      p_limit: int(p.limit, 25, 1, 100),
      p_offset: int(p.offset, 0, 0, 1_000_000),
    },
  }),
  "testing.get": (admin, p) => ({
    fn: "admin_testing_get",
    args: { p_admin: admin, p_mark_id: uuid(p.markId) },
  }),
  "testing.review": (admin, p) => ({
    fn: "admin_testing_review",
    args: {
      p_admin: admin,
      p_mark_id: uuid(p.markId),
      p_status: oneOf(p.status, STATUSES, false),
      p_comment: comment(p.comment),
    },
  }),

  "reports.list": (admin, p) => ({
    fn: "admin_reports_list",
    args: {
      p_admin: admin,
      p_reason: oneOf(p.reason, REPORT_REASONS, true),
      p_status: oneOf(p.status, STATUSES, true),
      p_limit: int(p.limit, 25, 1, 100),
      p_offset: int(p.offset, 0, 0, 1_000_000),
    },
  }),
  "reports.new": (admin) => ({ fn: "admin_reports_new", args: { p_admin: admin } }),
  "reports.get": (admin, p) => ({ fn: "admin_report_get", args: { p_admin: admin, p_id: uuid(p.reportId) } }),
  "reports.review": (admin, p) => ({
    fn: "admin_report_review",
    args: {
      p_admin: admin,
      p_id: uuid(p.reportId),
      p_status: oneOf(p.status, STATUSES, false),
      p_comment: comment(p.comment),
    },
  }),

  "cards.list": (admin) => ({ fn: "admin_cards_list", args: { p_admin: admin } }),
  "cards.get": (admin, p) => ({ fn: "admin_cards_get", args: { p_admin: admin, p_id: uuid(p.id) } }),
  "cards.save": (admin, p) => ({
    fn: "admin_cards_save",
    args: { p_admin: admin, p_id: p.id === undefined || p.id === null ? null : uuid(p.id), p_card: cardInput(p.card) },
    after: thenEmbedCards(admin),
  }),
  "cards.status": (admin, p) => ({
    fn: "admin_cards_set_status",
    args: { p_admin: admin, p_ids: uuids(p.ids, 500), p_status: oneOf(p.status, CARD_STATUSES, false) },
    after: thenEmbedCards(admin),
  }),
  "cards.reorder": (admin, p) => ({ fn: "admin_cards_reorder", args: { p_admin: admin, p_ids: uuids(p.ids, 500) } }),
  "cards.duplicate": (admin, p) => ({
    fn: "admin_cards_duplicate",
    args: { p_admin: admin, p_id: uuid(p.id) },
    after: thenEmbedCards(admin),
  }),
  // Makes every card meaning searchable now: { embedded, waiting, failed }.
  "cards.embed": (admin) => ({
    fn: "admin_cards_list",
    args: { p_admin: admin },
    after: (_data, deps) => embedCards(admin, deps),
  }),
  "cards.delete": (admin, p) => ({
    fn: "admin_cards_delete",
    args: { p_admin: admin, p_id: uuid(p.id) },
    after: async (data, deps) => {
      await removeArt(data, deps);
      return { deleted: true };
    },
  }),
  // A signed upload for new artwork. The card lookup re-checks the admin flag and
  // that the card exists; the file lands in the card's own folder under a new name.
  "cards.uploadUrl": (admin, p) => {
    const id = uuid(p.id);
    const ext = oneOf(p.type, ART_TYPES, false);
    return {
      fn: "admin_cards_get",
      args: { p_admin: admin, p_id: id },
      after: async (_data, deps) => {
        const signed = await deps.art.signUpload(`${id}/${crypto.randomUUID()}.${ext}`);
        if (!signed) throw new Error("STORAGE");
        return signed;
      },
    };
  },
  "cards.setArt": (admin, p) => ({
    fn: "admin_cards_set_art",
    args: {
      p_admin: admin,
      p_id: uuid(p.id),
      p_path: p.path === undefined || p.path === null ? null : text(p.path, 120),
    },
    after: async (data, deps) => {
      await removeArt(data, deps);
      return (data as { card?: unknown } | null)?.card ?? null;
    },
  }),
};

// Knowledge base -----------------------------------------------------------------

Object.assign(ACTIONS, {
  // Counts for the Overview: knowledge base and cards (no text, nothing per person).
  "dashboard": (admin: string): Call => ({ fn: "admin_dashboard", args: { p_admin: admin } }),
  // "Členství a náklady": members, usage and AI costs; counts and sums only.
  "membership": (admin: string, p: Payload): Call => ({
    fn: "admin_membership",
    args: { p_admin: admin, p_days: [7, 30, 90].includes(p.days as number) ? p.days : 30 },
  }),
  "kb.list": (admin: string, p: Payload): Call => ({
    fn: "admin_kb_list",
    args: {
      p_admin: admin,
      p_collection: oneOf(p.collection, KB_COLLECTIONS, true),
      p_status: oneOf(p.status, KB_STATUSES, true),
      p_query: text(p.query, KB_LIMITS.query)?.trim() || null,
      p_limit: int(p.limit, 25, 1, 100),
      p_offset: int(p.offset, 0, 0, 1_000_000),
    },
  }),
  "kb.get": (admin: string, p: Payload): Call => ({ fn: "admin_kb_get", args: { p_admin: admin, p_id: uuid(p.id), ...page(p) } }),
  // New material: split into passages here, saved as waiting, then embedded so
  // the test box can already find it before it is approved.
  "kb.create": (admin: string, p: Payload): Call => {
    const passages = chunkText(required(p.text, KB_LIMITS.text));
    if (!passages.length || passages.length > KB_LIMITS.passages || passages.some((x) => x.length > KB_LIMITS.passage)) {
      throw new Invalid();
    }
    return {
      fn: "admin_kb_create",
      args: {
        p_admin: admin,
        p_collection: oneOf(p.collection, KB_NEW_COLLECTIONS, false),
        p_title: required(p.title, KB_LIMITS.title),
        p_passages: passages,
      },
      after: (data, deps) => embedded(admin, docIdOf(data), page({}), deps),
    };
  },
  // Changes to a document answer with the page of passages the admin is on.
  "kb.rename": (admin: string, p: Payload): Call => {
    const pg = page(p);
    return {
      fn: "admin_kb_rename",
      args: { p_admin: admin, p_id: uuid(p.id), p_title: required(p.title, KB_LIMITS.title) },
      after: (data, deps) => embedded(admin, docIdOf(data), pg, deps),
    };
  },
  "kb.savePassage": (admin: string, p: Payload): Call => {
    const pg = page(p);
    return {
      fn: "admin_kb_save_passage",
      args: { p_admin: admin, p_chunk: chunkId(p.id), p_text: required(p.text, KB_LIMITS.passage) },
      after: (data, deps) => embedded(admin, docIdOf(data), pg, deps),
    };
  },
  "kb.hidePassage": (admin: string, p: Payload): Call => {
    const pg = page(p);
    return {
      fn: "admin_kb_hide_passage",
      args: { p_admin: admin, p_chunk: chunkId(p.id), p_hidden: bool(p.hidden) },
      after: (data, deps) => readPage(admin, docIdOf(data), pg, deps),
    };
  },
  "kb.deletePassage": (admin: string, p: Payload): Call => {
    const pg = page(p);
    return {
      fn: "admin_kb_delete_passage",
      args: { p_admin: admin, p_chunk: chunkId(p.id) },
      after: (data, deps) => readPage(admin, docIdOf(data), pg, deps),
    };
  },
  "kb.embed": (admin: string, p: Payload): Call => {
    const id = uuid(p.id);
    const pg = page(p);
    return { fn: "admin_kb_get", args: { p_admin: admin, p_id: id, p_limit: 1, p_offset: 0 }, after: (_d, deps) => embedded(admin, id, pg, deps) };
  },
  // Approve, enable or disable. Before approving, anything still waiting for
  // its vector is embedded, so one click is enough.
  "kb.status": (admin: string, p: Payload): Call => {
    const ids = uuids(p.ids, 500);
    const status = oneOf(p.status, ["approved", "archived"] as const, false);
    return {
      fn: "admin_kb_set_status",
      args: { p_admin: admin, p_ids: ids, p_status: status },
      before: status === "approved"
        ? async (deps) => {
          for (const id of ids) await embedDocument(admin, id, deps);
        }
        : undefined,
    };
  },
  "kb.delete": (admin: string, p: Payload): Call => ({ fn: "admin_kb_delete", args: { p_admin: admin, p_id: uuid(p.id) } }),
  // What the chat would retrieve for this message: the same query text (a
  // first message has no previous turn), the same model, the same limits.
  "kb.test": (admin: string, p: Payload): Call => {
    const message = required(p.text, KB_LIMITS.test);
    const query = retrievalQuery(message, null);
    return {
      fn: "admin_kb_test",
      args: { p_admin: admin, q_text: query, p_limits: maxLimits() },
      before: async (deps) => {
        let v: number[][];
        try {
          v = await deps.embed([query]);
        } catch (e) {
          deps.log("admin.embed_failed", { action: "kb.test", reason: reason(e) });
          throw new AiDown(reason(e));
        }
        if (v.length !== 1 || v[0].length !== 1024) throw new AiDown("bad embedding");
        return { q_embedding: JSON.stringify(v[0]) };
      },
      after: async (data) => ({ ...(data as Record<string, unknown>), limits: maxLimits() }),
    };
  },
});

export const ACTION_NAMES = ["me", ...Object.keys(ACTIONS)];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Database errors to HTTP, by the codes the admin functions raise. Never passes on the message. */
// App texts (Claudia, 24 Nov 2026: edit the app's copy from the admin panel) -------

export const TEXT_LOCALES = ["cs", "en"] as const;
/** Longest text, as in the app_texts table (the legal documents are the long ones). */
export const TEXT_MAX = 30_000;
/** An i18n path ("membership.gateTitle", plural forms "x.y.one") or one of the legal documents. */
const TEXT_KEY = /^([a-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+){1,5}|legal:(terms|privacy|membership|ai))$/;

function textKey(v: unknown): string {
  if (typeof v !== "string" || !TEXT_KEY.test(v)) throw new Invalid();
  return v;
}

/** The catalogue from scripts/texts-catalog.ts: every shipped text, both languages. */
function catalogRows(v: unknown): { key: string; locale: string; value: string }[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 5000) throw new Invalid();
  return v.map((r) => {
    if (typeof r !== "object" || r === null) throw new Invalid();
    const row = r as Payload;
    const value = text(row.value, TEXT_MAX);
    if (value === null) throw new Invalid();
    return { key: textKey(row.key), locale: oneOf(row.locale, TEXT_LOCALES, false)!, value };
  });
}

Object.assign(ACTIONS, {
  "texts.list": (admin: string, p: Payload): Call => ({
    fn: "admin_texts_list",
    args: { p_admin: admin, p_locale: oneOf(p.locale, TEXT_LOCALES, false) },
  }),
  "texts.save": (admin: string, p: Payload): Call => ({
    fn: "admin_texts_save",
    args: {
      p_admin: admin,
      p_key: textKey(p.key),
      p_locale: oneOf(p.locale, TEXT_LOCALES, false),
      p_value: required(p.value, TEXT_MAX),
    },
  }),
  "texts.reset": (admin: string, p: Payload): Call => ({
    fn: "admin_texts_reset",
    args: { p_admin: admin, p_key: textKey(p.key), p_locale: oneOf(p.locale, TEXT_LOCALES, false) },
  }),
  "texts.catalog": (admin: string, p: Payload): Call => ({
    fn: "admin_texts_catalog",
    args: { p_admin: admin, p_rows: catalogRows(p.rows) },
  }),
});

function fromDb(error: NonNullable<DbError>): Response {
  const code = error.code ?? "";
  const msg = error.message ?? "";
  if (code === "42501" || msg === "FORBIDDEN") return json(403, { code: "FORBIDDEN" });
  if (code === "P0002" || msg === "NOT_FOUND") return json(404, { code: "NOT_FOUND" });
  if (code === "22023" || code === "23514" || msg === "INVALID_INPUT") return json(400, { code: "INVALID_INPUT" });
  if (msg === "NO_ART") return json(409, { code: "NO_ART" });
  if (msg === "PROTECTED") return json(409, { code: "PROTECTED" });
  // A changed text must keep the shipped text's {placeholders}.
  if (msg === "PLACEHOLDERS") return json(409, { code: "PLACEHOLDERS" });
  return json(500, { code: "INTERNAL" });
}

export function makeHandler(deps: Deps) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return json(405, { code: "METHOD_NOT_ALLOWED" });

    const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const claims = token ? await deps.verify(token).catch(() => null) : null;
    if (!claims?.sub || claims.role !== "authenticated") return json(401, { code: "UNAUTHENTICATED" });
    if (claims.aal !== "aal2") return json(403, { code: "MFA_REQUIRED" });
    if (claims.app_metadata?.saohlin_admin !== true) {
      deps.log("admin.refused", { user: claims.sub, reason: "not_admin" });
      return json(403, { code: "FORBIDDEN" });
    }
    const admin = claims.sub;

    let action: string;
    let payload: Payload;
    try {
      const body = await req.json();
      if (typeof body !== "object" || body === null || typeof body.action !== "string") throw new Invalid();
      action = body.action;
      payload = body.payload ?? {};
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new Invalid();
    } catch {
      return json(400, { code: "INVALID_INPUT" });
    }

    if (action === "me") {
      const { data, error } = await deps.rpc("admin_overview", { p_admin: admin });
      if (error) {
        deps.log("admin.failed", { action, code: error.code ?? "unknown" });
        return fromDb(error);
      }
      return json(200, { data: { id: admin, email: claims.email ?? null, overview: data } });
    }

    const build = ACTIONS[action];
    if (!build) return json(400, { code: "INVALID_INPUT" });

    let call: Call;
    try {
      call = build(admin, payload);
    } catch {
      return json(400, { code: "INVALID_INPUT" });
    }

    if (call.before) {
      try {
        const extra = await call.before(deps);
        if (extra) call.args = { ...call.args, ...extra };
      } catch (e) {
        deps.log("admin.failed", { action, code: e instanceof AiDown ? "ai" : "before" });
        return e instanceof AiDown
          ? json(503, { code: "AI_UNAVAILABLE", detail: e.message || undefined })
          : json(500, { code: "INTERNAL" });
      }
    }

    const { data, error } = await deps.rpc(call.fn, call.args);
    if (error) {
      deps.log("admin.failed", { action, code: error.code ?? "unknown" });
      return fromDb(error);
    }
    let result = data;
    if (call.after) {
      try {
        result = await call.after(data, deps);
      } catch {
        deps.log("admin.failed", { action, code: "after" });
        return json(500, { code: "INTERNAL" });
      }
    }
    deps.log("admin.ok", { action, admin });
    return json(200, { data: result });
  };
}
