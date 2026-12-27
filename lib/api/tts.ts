/**
 * Voice replies: CLAUDIA AI's answer read aloud in Claudia's voice.
 * Plan: docs/voice/VOICE_REPLIES.md (sections 4 and 5).
 *
 * POST tts {messageId} starts (or joins, or replays) an answer; POST tts {job} says
 * how many parts are ready; GET tts-part downloads one ready part into the cache
 * folder. The phone never asks the server to wait for a part: on Android a download
 * gives up after about 10 s without an answer, so it asks first and downloads only
 * what is ready. Errors come as codes from the JSON calls; a download that fails
 * throws and is treated as TTS_FAILED.
 *
 * Plain fetch with its own timeouts, not the supabase client (as lib/api/stt.ts).
 */
import { Directory, File, Paths } from 'expo-file-system';

import { supabase } from '../supabase';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL!;
const anonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY!;

const CALL_TIMEOUT_MS = 15_000;

/**
 * Run the voice functions in Frankfurt, next to the database and storage. Without it,
 * Supabase runs a function at the edge nearest the phone; from far away every database
 * step then crosses continents (measured 15 Dec from Pakistan: 300-800 ms per step).
 * https://supabase.com/docs/guides/functions/regional-invocation
 */
const FUNCTION_REGION = 'eu-central-1';
const DOWNLOAD_TIMEOUT_MS = 30_000;

/** The server's codes (supabase/functions/_shared/tts/tts.ts), plus the phone's own. */
export type TtsErrorCode =
  | 'UNAUTHENTICATED' | 'INVALID_INPUT' | 'NOT_AVAILABLE' | 'AI_PAUSED' | 'NOT_FOUND' | 'TOO_LONG'
  | 'RATE_LIMITED' | 'DAILY_LIMIT' | 'NO_CREDITS' | 'TTS_BUSY' | 'TTS_QUOTA' | 'TTS_FAILED' | 'PART_NOT_READY' | 'OFFLINE';

export type TtsError = { kind: 'error'; code: TtsErrorCode; retryable: boolean };
/**
 * `urls`: short-lived Storage links to the parts that are ready, in order (servers from
 * 15 Dec). The phone downloads them directly; without them it falls back to tts-part.
 */
/** Server milliseconds per step (auth, begin, el, upload, part0, link), for the dev log. */
export type TtsTiming = Record<string, number>;
export type TtsStart =
  | { kind: 'saved'; url: string; timing?: TtsTiming }
  | { kind: 'job'; job: string; parts: number | null; partsReady: number; urls: string[]; timing?: TtsTiming }
  | TtsError;
export type TtsProgress =
  | { kind: 'progress'; status: 'generating' | 'ready'; partsReady: number; partsTotal: number | null; urls: string[] }
  | TtsError;

const timingOf = (v: unknown): TtsTiming | undefined =>
  v && typeof v === 'object' ? (Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number')) as TtsTiming) : undefined;

const links = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((u): u is string => typeof u === 'string' && u.startsWith('https://')) : [];

const CODES = new Set<string>([
  'UNAUTHENTICATED', 'INVALID_INPUT', 'NOT_AVAILABLE', 'AI_PAUSED', 'NOT_FOUND', 'TOO_LONG',
  'RATE_LIMITED', 'DAILY_LIMIT', 'NO_CREDITS', 'TTS_BUSY', 'TTS_QUOTA', 'TTS_FAILED', 'PART_NOT_READY',
]);

/** Should the speaker play for this account (tts.access: testers first, then everyone)? */
export async function ttsAvailable(): Promise<boolean> {
  const { data, error } = await supabase.rpc('tts_available');
  return !error && data === true;
}

async function headers(): Promise<Record<string, string> | null> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  return token ? { Authorization: `Bearer ${token}`, apikey: anonKey, 'x-region': FUNCTION_REGION } : null;
}

async function call(body: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> } | TtsError> {
  const h = await headers();
  if (!h) return { kind: 'error', code: 'UNAUTHENTICATED', retryable: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetch(`${url}/functions/v1/tts`, {
      method: 'POST',
      headers: { ...h, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (__DEV__) {
      // eslint-disable-next-line no-console
      console.log(`[tts]   function ran in ${res.headers.get('x-sb-edge-region') ?? '?'}`);
    }
    return { status: res.status, json };
  } catch (e) {
    // An abort is our timeout; anything else is the network.
    const aborted = (e as { name?: string })?.name === 'AbortError';
    return { kind: 'error', code: aborted ? 'TTS_FAILED' : 'OFFLINE', retryable: true };
  } finally {
    clearTimeout(timer);
  }
}

function asError(status: number, json: Record<string, unknown>): TtsError {
  const code = typeof json.code === 'string' && CODES.has(json.code) ? (json.code as TtsErrorCode) : 'TTS_FAILED';
  return { kind: 'error', code, retryable: json.retryable === true || status >= 500 };
}

/** Start reading an answer aloud: a saved file to play, or a job to follow. */
export async function requestReplyAudio(messageId: string): Promise<TtsStart> {
  const r = await call({ messageId });
  if ('kind' in r) return r;
  if (r.status === 200 && typeof r.json.saved === 'string') return { kind: 'saved', url: r.json.saved, timing: timingOf(r.json.timing) };
  if (r.status === 200 && typeof r.json.job === 'string') {
    return {
      kind: 'job',
      job: r.json.job,
      parts: typeof r.json.parts === 'number' ? r.json.parts : null,
      partsReady: typeof r.json.partsReady === 'number' ? r.json.partsReady : 0,
      urls: links(r.json.urls),
      timing: timingOf(r.json.timing),
    };
  }
  return asError(r.status, r.json);
}

/** How many parts of a job are ready. */
export async function partStatus(job: string): Promise<TtsProgress> {
  const r = await call({ job });
  if ('kind' in r) return r;
  if (r.status === 200 && (r.json.status === 'generating' || r.json.status === 'ready')) {
    return {
      kind: 'progress',
      status: r.json.status,
      partsReady: typeof r.json.partsReady === 'number' ? r.json.partsReady : 0,
      partsTotal: typeof r.json.partsTotal === 'number' ? r.json.partsTotal : null,
      urls: links(r.json.urls),
    };
  }
  return asError(r.status, r.json);
}

// Local files -----------------------------------------------------------------------------

/** Downloaded parts and saved files live here only while the chat is open. */
function cacheDir(): Directory {
  const dir = new Directory(Paths.cache, 'tts');
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

/** Deletes every downloaded voice file (chat closed, sign-out, app start). */
export function clearReplyAudioFiles(): void {
  try {
    const dir = new Directory(Paths.cache, 'tts');
    if (dir.exists) dir.delete();
  } catch {
    // Nothing to delete, or the OS cleared the cache already.
  }
}

async function download(from: string, name: string, h: Record<string, string> | null, signal?: AbortSignal): Promise<File | TtsError> {
  const dest = new File(cacheDir(), name);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop);
  try {
    return await File.downloadFileAsync(from, dest, { headers: h ?? undefined, idempotent: true, signal: controller.signal });
  } catch {
    // Non-200 answers throw too ("response has status 403"); the JSON calls carry the codes.
    return { kind: 'error', code: 'TTS_FAILED', retryable: true };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** One ready part of a job, as a local file. */
export async function downloadPart(job: string, index: number, signal?: AbortSignal): Promise<File | TtsError> {
  const h = await headers();
  if (!h) return { kind: 'error', code: 'UNAUTHENTICATED', retryable: false };
  return download(`${url}/functions/v1/tts-part?job=${encodeURIComponent(job)}&i=${index}`, `${job}-${index}.mp3`, h, signal);
}

/** One ready part from its Storage link (no login needed: the link itself is the permission). */
export async function downloadPartLink(link: string, job: string, index: number, signal?: AbortSignal): Promise<File | TtsError> {
  return download(link, `${job}-${index}.mp3`, null, signal);
}

/** The saved answer (a signed link, valid for an hour), as a local file. */
export async function downloadSaved(signedUrl: string, messageId: string, signal?: AbortSignal): Promise<File | TtsError> {
  return download(signedUrl, `${messageId}.mp3`, null, signal);
}

export const isTtsError = (x: unknown): x is TtsError => !!x && typeof x === 'object' && (x as TtsError).kind === 'error';
