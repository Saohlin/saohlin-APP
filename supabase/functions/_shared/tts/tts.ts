// Voice replies: a CLAUDIA AI answer read aloud in Claudia's cloned voice.
// Plan: docs/voice/VOICE_REPLIES.md (version 3.1).
//
//   POST /functions/v1/tts      {messageId}  → {saved: url} | {job, parts}     (handleStart)
//   POST /functions/v1/tts      {job}        → {status, partsReady, ...}       (handleStatus)
//   GET  /functions/v1/tts-part?job=&i=      → audio/mpeg of one part          (handlePart)
//   jobs function, task tts_cleanup          → files and history ids removed   (runCleanup)
//
// The text never comes from the phone: public.tts_begin reads the caller's own
// finished answer. The answer is split into parts (parts.ts); part 0 is one or two
// sentences, so the phone can start playing after about a second while the rest is
// made. Each part is marked as AI-generated (EU AI Act Art. 50) and saved; the phone
// asks which parts are ready and downloads them. At the end the parts are joined into
// one saved file for replays. Every ElevenLabs history item is deleted at once (the
// plan keeps texts there); a failed delete is queued and retried.
//
// Everything that talks to the outside is in TtsDeps, so the logic is tested with
// fakes (tts_test.ts).

import { audioFrames, joinMp3, nextText, previousText, splitParts, withoutId3 } from "./parts.ts";

export type TtsCode =
  | "UNAUTHENTICATED" | "INVALID_INPUT" | "NOT_AVAILABLE" | "AI_PAUSED" | "NOT_FOUND"
  | "TOO_LONG" | "RATE_LIMITED" | "DAILY_LIMIT" | "TTS_BUSY" | "TTS_QUOTA" | "TTS_FAILED" | "PART_NOT_READY";

export interface JobSettings {
  text: string;
  voiceId: string;
  model: string;
  mode?: string;
  voiceSettings?: Record<string, unknown> | null;
  replacements?: Record<string, string>;
  perKCharsEur?: number | null;
}

export type BeginResult =
  | { ok: true; saved: string }
  | { ok: true; job: string; isNew: false; parts: number | null }
  | ({ ok: true; job: string; isNew: true } & JobSettings)
  | { ok: false; code: TtsCode; retryAfterSeconds?: number; maxChars?: number };

export interface JobState {
  status: "generating" | "ready" | "failed";
  partsReady: number;
  partsTotal: number | null;
  saved?: string | null;
}

export interface SpeakResult {
  ok: boolean;
  status: number;
  audio?: Uint8Array;
  historyItemId?: string | null;
  /** ElevenLabs' own error code, e.g. quota_exceeded. Never any text. */
  providerCode?: string | null;
}

export interface CallLog {
  model: string;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  costEur: number;
}

export interface TtsDeps {
  begin(userId: string, messageId: string): Promise<BeginResult>;
  state(userId: string, job: string): Promise<JobState | null>;
  setParts(job: string, parts: number): Promise<void>;
  partDone(job: string, index: number): Promise<void>;
  finish(job: string, ok: boolean, path?: string, bytes?: number): Promise<void>;
  speak(req: { voiceId: string; body: Record<string, unknown> }): Promise<SpeakResult>;
  /** true = deleted. */
  deleteHistory(historyItemId: string): Promise<boolean>;
  historyFailed(historyItemId: string): Promise<void>;
  upload(path: string, audio: Uint8Array): Promise<void>;
  download(path: string): Promise<Uint8Array | null>;
  signedUrl(path: string): Promise<string | null>;
  logCall(userId: string, messageId: string, call: CallLog): Promise<void>;
  /** Run after the response (EdgeRuntime.waitUntil in production). */
  later(p: Promise<unknown>): void;
  sleep?(ms: number): Promise<void>;
  random?(): number;
  now?(): number;
}

export type JsonResponse = { status: number; body: Record<string, unknown> };
export type PartResponse = { status: 200; audio: Uint8Array } | JsonResponse;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);

const fail = (status: number, code: TtsCode, retryable: boolean, extra: Record<string, number> = {}): JsonResponse =>
  ({ status, body: { code, retryable, ...extra } });

/** Where part i of a job is kept. Same as private.tts_part_path in the database. */
export const partPath = (userId: string, job: string, i: number) => `${userId}/parts/${job}/${i}.mp3`;
/** Where the joined file is kept. */
export const savedPath = (userId: string, job: string) => `${userId}/${job}.mp3`;

// Text ------------------------------------------------------------------------------------

/** Plain spoken text: no markdown, links or emoji; the agreed pronunciations applied. */
export function speakableText(text: string, replacements: Record<string, string> = {}): string {
  let t = text
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")          // [label](url) -> label
    .replace(/https?:\/\/\S+/g, "")                       // bare links
    .replace(/[*_`#>]+/g, "")                             // markdown marks
    .replace(/^\s*[-•]\s+/gm, "")                         // list bullets
    .replace(/\p{Extended_Pictographic}️?/gu, "")    // emoji
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Longest first, so "CLAUDIA AI" wins over "CLAUDIA".
  for (const [from, to] of Object.entries(replacements).sort((a, b) => b[0].length - a[0].length)) {
    if (!from || typeof to !== "string") continue;
    t = t.split(from).join(to);
  }
  return t;
}

/**
 * The ElevenLabs body for one part. previous_text / next_text keep the tone across
 * the joins (ElevenLabs' advice for split text). language_code only where the model
 * takes it: Multilingual v2 ignores it. No enable_logging=false: Enterprise only, and
 * it would switch off stitching.
 */
export function requestBody(
  s: Pick<JobSettings, "model" | "voiceSettings">,
  text: string,
  previous?: string,
  next?: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = { text, model_id: s.model };
  if (s.model !== "eleven_multilingual_v2") body.language_code = "cs";
  if (s.voiceSettings && typeof s.voiceSettings === "object") body.voice_settings = s.voiceSettings;
  if (previous) body.previous_text = previous;
  if (next) body.next_text = next;
  return body;
}

// AI marking (EU AI Act Art. 50) ---------------------------------------------------------
// An ID3v2.4 tag in front of the mp3. Players skip it; any tool can read it.

export const AI_MARK_DISCLOSURE = "Tento zvuk byl vytvořen umělou inteligencí (CLAUDIA AI, SAOHLIN).";

function syncsafe(n: number): Uint8Array {
  return new Uint8Array([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function frame(id: string, payload: Uint8Array): Uint8Array {
  const enc = new TextEncoder();
  return concat([enc.encode(id), syncsafe(payload.length), new Uint8Array([0, 0]), payload]);
}

export function aiTag(model: string): Uint8Array {
  const enc = new TextEncoder();
  const txxx = (desc: string, value: string) => frame("TXXX", concat([new Uint8Array([3]), enc.encode(desc), new Uint8Array([0]), enc.encode(value)]));
  const frames = concat([
    txxx("AI_GENERATED", "true"),
    txxx("GENERATOR", `SAOHLIN CLAUDIA AI via ElevenLabs ${model}`),
    txxx("C2PA_ASSERTION", "c2pa.ai_generated"),
    frame("COMM", concat([new Uint8Array([3]), enc.encode("ces"), new Uint8Array([0]), enc.encode(AI_MARK_DISCLOSURE)])),
  ]);
  return concat([enc.encode("ID3"), new Uint8Array([4, 0, 0]), syncsafe(frames.length), frames]);
}

/** Does this file start with our AI marker? (Read back before it leaves the server.) */
export function hasAiMark(file: Uint8Array): boolean {
  if (file.length < 10 || file[0] !== 0x49 || file[1] !== 0x44 || file[2] !== 0x33) return false;
  const size = (file[6] << 21) | (file[7] << 14) | (file[8] << 7) | file[9];
  const head = new TextDecoder().decode(file.subarray(10, 10 + size));
  return head.includes("AI_GENERATED\u0000true");
}

/** Our tag in place of ElevenLabs' own one. */
export function markAudio(audio: Uint8Array, model: string): Uint8Array {
  return concat([aiTag(model), withoutId3(audio)]);
}

// POST /tts {messageId} -----------------------------------------------------------------------

function gateFailure(code: TtsCode, extra: { retryAfterSeconds?: number; maxChars?: number }): JsonResponse {
  const status = code === "NOT_FOUND" ? 404 : code === "TOO_LONG" ? 413
    : code === "RATE_LIMITED" || code === "DAILY_LIMIT" ? 429 : 403;
  const more: Record<string, number> = {};
  if (extra.retryAfterSeconds) more.retryAfterSeconds = extra.retryAfterSeconds;
  if (extra.maxChars) more.maxChars = extra.maxChars;
  return fail(status, code, code === "RATE_LIMITED", more);
}

export async function handleStart(deps: TtsDeps, userId: string, messageId: unknown): Promise<JsonResponse> {
  if (!isUuid(messageId)) return fail(400, "INVALID_INPUT", false);
  const message = messageId.toLowerCase();

  let gate: BeginResult;
  try {
    gate = await deps.begin(userId, message);
  } catch {
    return fail(502, "TTS_FAILED", true);
  }
  if (!gate.ok) return gateFailure(gate.code, gate);

  if ("saved" in gate) {
    const url = await deps.signedUrl(gate.saved).catch(() => null);
    return url ? { status: 200, body: { saved: url } } : fail(502, "TTS_FAILED", true);
  }
  if (!gate.isNew) return { status: 200, body: { job: gate.job, parts: gate.parts } };

  const text = speakableText(gate.text, gate.replacements ?? {});
  if (!text) {
    await deps.finish(gate.job, false).catch(() => {});
    return fail(404, "NOT_FOUND", false);
  }
  const parts = gate.mode === "whole" ? [text] : splitParts(text);
  try {
    await deps.setParts(gate.job, parts.length);
  } catch {
    await deps.finish(gate.job, false).catch(() => {});
    return fail(502, "TTS_FAILED", true);
  }
  deps.later(makeParts(deps, userId, message, gate.job, gate, parts));
  return { status: 200, body: { job: gate.job, parts: parts.length } };
}

// The background work: every part in order, then the joined file ------------------------------

const RETRYABLE = (r: SpeakResult) => r.status === 0 || r.status === 429 || r.status >= 500;

async function speakOnce(deps: TtsDeps, voiceId: string, body: Record<string, unknown>): Promise<SpeakResult> {
  const first = await deps.speak({ voiceId, body }).catch(() => ({ ok: false, status: 0 } as SpeakResult));
  if (first.ok || !RETRYABLE(first)) return first;
  // ElevenLabs busy (too_many_concurrent_requests, system_busy) or a 5xx: once more, after a short random wait.
  const wait = 300 + Math.floor((deps.random ?? Math.random)() * 500);
  await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(wait);
  return await deps.speak({ voiceId, body }).catch(() => ({ ok: false, status: 0 } as SpeakResult));
}

async function forget(deps: TtsDeps, historyItemId: string | null | undefined) {
  if (!historyItemId) return;
  const gone = await deps.deleteHistory(historyItemId).catch(() => false);
  if (!gone) await deps.historyFailed(historyItemId).catch(() => {});
}

export async function makeParts(
  deps: TtsDeps,
  userId: string,
  messageId: string,
  job: string,
  s: JobSettings,
  parts: string[],
): Promise<void> {
  const now = deps.now ?? (() => Date.now());
  const t0 = now();
  const raw: Uint8Array[] = [];
  let errorCode: string | undefined;

  try {
    for (let i = 0; i < parts.length; i++) {
      const body = requestBody(s, parts[i], previousText(parts, i), nextText(parts, i));
      const res = await speakOnce(deps, s.voiceId, body);
      await forget(deps, res.historyItemId);
      if (!res.ok || !res.audio || res.audio.length === 0) {
        errorCode = res.providerCode ? `el_${res.providerCode}`.slice(0, 64) : `http_${res.status}`;
        break;
      }
      audioFrames(res.audio); // throws if ElevenLabs sent something that is not an mp3
      const marked = markAudio(res.audio, s.model);
      if (!hasAiMark(marked)) {
        errorCode = "not_marked";
        break;
      }
      await deps.upload(partPath(userId, job, i), marked);
      await deps.partDone(job, i);
      raw.push(res.audio);
    }

    if (!errorCode) {
      const joined = joinMp3(raw, aiTag(s.model));
      if (!hasAiMark(joined)) throw new Error("not_marked");
      const path = savedPath(userId, job);
      await deps.upload(path, joined);
      await deps.finish(job, true, path, joined.length);
      const chars = parts.reduce((n, p) => n + p.length, 0);
      const costEur = s.perKCharsEur ? (chars / 1000) * s.perKCharsEur : 0;
      await deps.logCall(userId, messageId, { model: s.model, ok: true, durationMs: now() - t0, costEur }).catch(() => {});
      return;
    }
  } catch (e) {
    errorCode = errorCode ?? ((e as Error)?.message === "no mp3 frames" ? "not_mp3" : "server_error");
  }

  await deps.finish(job, false).catch(() => {});
  await deps.logCall(userId, messageId, { model: s.model, ok: false, errorCode, durationMs: now() - t0, costEur: 0 }).catch(() => {});
}

// POST /tts {job} -----------------------------------------------------------------------------

export async function handleStatus(deps: TtsDeps, userId: string, job: unknown): Promise<JsonResponse> {
  if (!isUuid(job)) return fail(400, "INVALID_INPUT", false);
  let st: JobState | null;
  try {
    st = await deps.state(userId, job.toLowerCase());
  } catch {
    return fail(502, "TTS_FAILED", true);
  }
  if (!st) return fail(404, "NOT_FOUND", false);
  if (st.status === "failed") return fail(502, "TTS_FAILED", true);
  return { status: 200, body: { status: st.status, partsReady: st.partsReady, partsTotal: st.partsTotal } };
}

// GET /tts-part?job=&i= -------------------------------------------------------------------------

export async function handlePart(deps: TtsDeps, userId: string, job: unknown, index: unknown): Promise<PartResponse> {
  const i = typeof index === "string" && /^\d{1,3}$/.test(index) ? Number(index) : NaN;
  if (!isUuid(job) || !Number.isInteger(i)) return fail(400, "INVALID_INPUT", false);
  const id = job.toLowerCase();
  let st: JobState | null;
  try {
    st = await deps.state(userId, id);
  } catch {
    return fail(502, "TTS_FAILED", true);
  }
  if (!st) return fail(404, "NOT_FOUND", false);
  if (st.status === "failed") return fail(502, "TTS_FAILED", true);
  if (st.partsTotal === null || i >= st.partsTotal) {
    return st.partsTotal === null ? fail(409, "PART_NOT_READY", true) : fail(400, "INVALID_INPUT", false);
  }
  if (i >= st.partsReady) return fail(409, "PART_NOT_READY", true);
  const audio = await deps.download(partPath(userId, id, i)).catch(() => null);
  // Gone (the sweep removes part files 10 minutes after the job ended): ask tts again.
  if (!audio) return fail(502, "TTS_FAILED", true);
  return { status: 200, audio };
}

// Cleanup (jobs function, task tts_cleanup) -------------------------------------------------------

export interface CleanupDeps {
  take(limit: number): Promise<{ paths: string[]; history: string[] }>;
  removeFiles(paths: string[]): Promise<string[]>;   // the paths that are gone now
  deleteHistory(historyItemId: string): Promise<boolean>;
  done(paths: string[], history: string[]): Promise<void>;
}

export async function runCleanup(deps: CleanupDeps, limit = 200): Promise<{ files: number; history: number }> {
  const { paths, history } = await deps.take(limit);
  const removed = paths.length ? await deps.removeFiles(paths).catch(() => [] as string[]) : [];
  const forgotten: string[] = [];
  for (const id of history) {
    if (await deps.deleteHistory(id).catch(() => false)) forgotten.push(id);
  }
  if (removed.length || forgotten.length) await deps.done(removed, forgotten);
  return { files: removed.length, history: forgotten.length };
}
