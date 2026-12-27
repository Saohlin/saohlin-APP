// Dictation (voice input) for the CLAUDIA AI chat. Plan: docs/voice/VOICE_INPUT_PLAN.md.
//
// POST /functions/v1/stt   Authorization: Bearer <user JWT>
// Body: { "path": "<user id>/<uuid>.m4a", "seconds": 23 }
// 200:  { "text": "…" }    otherwise: { "code": SttCode, "retryable": boolean }
//
// The app has already uploaded the recording to the private bucket stt-temp,
// into the caller's own folder. Here: check the path, measure the recording, check the
// limits and hold the credits (public.stt_begin), transcribe, and ALWAYS delete the recording, whatever
// happens. The audio and the text are never stored or logged; only the
// seconds (usage_ledger) and a content-free call row (ops.ai_calls).
//
// Everything that talks to the outside is in SttDeps, so the logic is tested
// with fakes (stt_test.ts).

import { measuredSeconds, recordingKey } from "./duration.ts";

export type SttCode =
  | "UNAUTHENTICATED" | "INVALID_INPUT" | "NOT_AVAILABLE" | "AI_PAUSED" | "TOO_LONG"
  | "RATE_LIMITED" | "DAILY_LIMIT" | "NO_CREDITS" | "NO_SPEECH" | "STT_FAILED";

export interface SttRequest { path: string; seconds: number }

export interface SttSettings {
  model: string;
  languages: string[];
  keywords: string[];       // published card names, in deck order
  perMinuteEur?: number | null;
}

export type BeginResult = ({ ok: true } & SttSettings) | { ok: false; code: SttCode; retryAfterSeconds?: number; maxSeconds?: number; available?: number; needed?: number };

export interface TranscribeResult { ok: boolean; status: number; text?: string }

export interface SttDeps {
  /** `key` names the recording by its content, so the same one is never charged twice. */
  begin(userId: string, seconds: number, key: string): Promise<BeginResult>;
  download(path: string): Promise<Blob | null>;
  remove(paths: string[]): Promise<void>;
  /** The caller's own leftover recordings (an upload whose transcription never ran). */
  listOld(userId: string, olderThanMs: number): Promise<string[]>;
  transcribe(form: FormData): Promise<TranscribeResult>;
  /** Counts the seconds and, with a key, charges the credits held for that recording. */
  logUsage(userId: string, seconds: number, key: string | null): Promise<void>;
  /** Gives the held credits back: it failed, or there was nothing to hear. */
  release(userId: string, key: string): Promise<void>;
  logCall(userId: string, call: { model: string; ok: boolean; errorCode?: string; durationMs: number; costEur: number }): Promise<void>;
  now?(): number;
}

export interface SttResponse { status: number; body: { text: string } | { code: SttCode; retryable: boolean; retryAfterSeconds?: number; maxSeconds?: number; available?: number; needed?: number } }

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PATH = new RegExp(`^(${UUID})/(${UUID})\\.(m4a|mp4|aac|wav|mp3)$`, "i");
/** OpenAI's upload limit. The bucket allows 10 MB, so this only guards against a changed bucket. */
const MAX_BYTES = 25 * 1024 * 1024;
/** Leftover recordings older than this are deleted on the caller's next dictation. */
export const LEFTOVER_MS = 10 * 60 * 1000;

/** Her vocabulary, sent as keywords so the names come out right. Card names are added from the deck. */
export const BASE_KEYWORDS = ["SAOHLIN", "CLAUDIA AI", "Claudia Simon", "Stvořitel", "Posvátná pauza", "Kabala"];
/** Context for the model, in Czech, without any personal detail. */
export const STT_PROMPT =
  "Hlasová zpráva v češtině pro spirituální průvodkyni CLAUDIA AI v aplikaci SAOHLIN. " +
  "Člověk mluví o svém životě, vztazích, emocích a spiritualitě a o kartách SAOHLIN.";

/** Models that take `languages[]` and `keywords[]`; older ones take one `language` and a prompt only. */
export function isNewApi(model: string): boolean {
  return /^gpt-transcribe/.test(model);
}

export function parseSttRequest(body: unknown, userId: string): SttRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (k !== "path" && k !== "seconds") return null;
  if (typeof b.path !== "string" || typeof b.seconds !== "number" || !Number.isFinite(b.seconds)) return null;
  const m = PATH.exec(b.path);
  // Only the caller's own folder. The user id comes from the token, never the body.
  if (!m || m[1].toLowerCase() !== userId.toLowerCase()) return null;
  if (b.seconds < 0) return null;
  return { path: b.path, seconds: Math.ceil(b.seconds) };
}

/** A keyword may not contain <, > or a line break (the API rejects the whole request). */
export function cleanKeywords(words: string[]): string[] {
  const out: string[] = [];
  for (const w of words) {
    const k = (w ?? "").replace(/[<>\r\n]/g, " ").replace(/\s+/g, " ").trim();
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

export function buildForm(file: Blob, s: SttSettings, withHints = true): FormData {
  const f = new FormData();
  f.append("model", s.model);
  f.append("file", file, "voice.m4a");
  f.append("response_format", "json");
  const langs = s.languages.length ? s.languages : ["cs"];
  const keywords = cleanKeywords([...BASE_KEYWORDS, ...s.keywords]);
  if (isNewApi(s.model)) {
    for (const l of langs) f.append("languages[]", l);
    if (withHints) {
      f.append("prompt", STT_PROMPT);
      for (const k of keywords) f.append("keywords[]", k);
    }
  } else {
    // whisper-1, gpt-4o-transcribe, gpt-4o-mini-transcribe: one language, names in the prompt.
    f.append("language", langs[0]);
    if (withHints) f.append("prompt", `${STT_PROMPT} Jména: ${keywords.join(", ")}.`);
  }
  return f;
}

const fail = (status: number, code: SttCode, retryable: boolean, extra: Record<string, number> = {}): SttResponse =>
  ({ status, body: { code, retryable, ...extra } });

export async function handleStt(deps: SttDeps, userId: string, body: unknown): Promise<SttResponse> {
  const now = deps.now ?? (() => Date.now());
  const req = parseSttRequest(body, userId);
  if (!req) return fail(400, "INVALID_INPUT", false);

  // Tidy up the caller's own leftovers first (an upload whose transcription
  // never ran: the app was killed). Best effort, never blocks the request.
  try {
    const old = (await deps.listOld(userId, LEFTOVER_MS)).filter((p) => p !== req.path);
    if (old.length) await deps.remove(old);
  } catch { /* the next dictation tries again */ }

  let held: string | null = null;
  const giveBack = async () => {
    if (held) await deps.release(userId, held).catch(() => {}); // else the sweep does it
    held = null;
  };

  try {
    const file = await deps.download(req.path);
    if (!file) return fail(400, "INVALID_INPUT", false);
    if (file.size === 0) return fail(422, "NO_SPEECH", false);
    if (file.size > MAX_BYTES) return fail(413, "TOO_LONG", false);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const seconds = measuredSeconds(bytes, req.seconds);
    const key = await recordingKey(bytes);

    const gate = await deps.begin(userId, seconds, key);
    if (!gate.ok) {
      const status = gate.code === "TOO_LONG" ? 413 : gate.code === "NO_CREDITS" ? 402 : gate.code === "RATE_LIMITED" || gate.code === "DAILY_LIMIT" ? 429 : 403;
      const extra: Record<string, number> = {};
      if (gate.retryAfterSeconds) extra.retryAfterSeconds = gate.retryAfterSeconds;
      if (gate.maxSeconds) extra.maxSeconds = gate.maxSeconds;
      if (gate.code === "NO_CREDITS") {
        extra.available = gate.available ?? 0;
        extra.needed = gate.needed ?? 0;
      }
      // Retryable: the phone keeps the recording, so it is not lost while credits are bought.
      return fail(status, gate.code, gate.code === "RATE_LIMITED" || gate.code === "NO_CREDITS", extra);
    }
    held = key;

    const t0 = now();
    let res = await deps.transcribe(buildForm(file, gate));
    // A rejected hint (a keyword the API does not accept) must not cost her the
    // recording: try once more with the model and languages only.
    if (!res.ok && res.status === 400) res = await deps.transcribe(buildForm(file, gate, false));
    const durationMs = now() - t0;
    const costEur = gate.perMinuteEur ? (seconds / 60) * gate.perMinuteEur : 0;

    if (!res.ok) {
      await giveBack();
      await deps.logCall(userId, { model: gate.model, ok: false, errorCode: `http_${res.status}`, durationMs, costEur: 0 }).catch(() => {});
      return fail(502, "STT_FAILED", true);
    }
    await deps.logCall(userId, { model: gate.model, ok: true, durationMs, costEur }).catch(() => {});
    const text = (res.text ?? "").trim();
    if (!text) {
      await giveBack();
      await deps.logUsage(userId, seconds, null).catch(() => {});
      return fail(422, "NO_SPEECH", false);
    }
    await deps.logUsage(userId, seconds, key).catch(() => {});
    held = null;
    return { status: 200, body: { text } };
  } catch {
    await giveBack();
    return fail(502, "STT_FAILED", true);
  } finally {
    // The recording is never kept: success, refusal or failure.
    await deps.remove([req.path]).catch(() => {});
  }
}
