/**
 * Dictation (voice input) for the CLAUDIA AI chat. Plan: docs/voice/VOICE_INPUT_PLAN.md.
 *
 * The recording is uploaded to the private bucket `stt-temp`, into the user's
 * own folder, and the `stt` Edge Function turns it into text and deletes it.
 * The text goes into the message box; the user checks it and sends it.
 *
 * Plain fetch with long timeouts here, not the supabase client: its fetch
 * gives up after 10 s, and a 10-minute recording takes longer than that to
 * upload on a slow connection and to transcribe.
 */
import { File, UploadType } from 'expo-file-system';

import { supabase } from '../supabase';
import { uuidv4 } from '../chat/uuid';

const url = process.env.EXPO_PUBLIC_SUPABASE_URL!;
const anonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY!;

const UPLOAD_TIMEOUT_MS = 90_000;
const TRANSCRIBE_TIMEOUT_MS = 150_000;

/** The server's codes (supabase/functions/_shared/stt/stt.ts), plus the phone's own. */
export type SttErrorCode =
  | 'UNAUTHENTICATED' | 'INVALID_INPUT' | 'NOT_AVAILABLE' | 'AI_PAUSED' | 'TOO_LONG'
  | 'RATE_LIMITED' | 'DAILY_LIMIT' | 'NO_CREDITS' | 'NO_SPEECH' | 'STT_FAILED' | 'OFFLINE';

export type SttResult = { kind: 'ok'; text: string } | { kind: 'error'; code: SttErrorCode; retryable: boolean };

/** Does the mic record for this account (stt.access: testers first, then everyone)? */
export async function sttAvailable(): Promise<boolean> {
  const { data, error } = await supabase.rpc('stt_available');
  return !error && data === true;
}

async function timed(input: string, init: RequestInit, ms: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Upload one finished recording and return its text. Never sends a message by itself. */
export async function transcribe(fileUri: string, seconds: number): Promise<SttResult> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const userId = data.session?.user.id;
  if (!token || !userId) return { kind: 'error', code: 'UNAUTHENTICATED', retryable: false };

  const path = `${userId}/${uuidv4()}.m4a`;
  try {
    // Native upload straight from the file. Reading it into a Blob with
    // fetch(file://) and posting that was unreliable on iOS: the request never
    // reached storage.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    let up: { status: number };
    try {
      up = await new File(fileUri).upload(`${url}/storage/v1/object/stt-temp/${path}`, {
        httpMethod: 'POST',
        uploadType: UploadType.BINARY_CONTENT,
        headers: { Authorization: `Bearer ${token}`, apikey: anonKey, 'Content-Type': 'audio/m4a', 'x-upsert': 'false' },
        mimeType: 'audio/m4a',
        sessionType: 'foreground',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (up.status < 200 || up.status >= 300) {
      // 413 = over the bucket's 10 MB; anything else is worth another try.
      return up.status === 413 ? { kind: 'error', code: 'TOO_LONG', retryable: false } : { kind: 'error', code: 'STT_FAILED', retryable: true };
    }

    const res = await timed(
      `${url}/functions/v1/stt`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, seconds: Math.max(1, Math.round(seconds)) }),
      },
      TRANSCRIBE_TIMEOUT_MS,
    );
    const body = (await res.json().catch(() => ({}))) as { text?: string; code?: SttErrorCode; retryable?: boolean };
    if (res.ok && typeof body.text === 'string') return { kind: 'ok', text: body.text };
    return { kind: 'error', code: body.code ?? 'STT_FAILED', retryable: body.retryable ?? res.status >= 500 };
  } catch {
    // No connection, or it timed out. The recording stays on the phone for another try.
    return { kind: 'error', code: 'OFFLINE', retryable: true };
  }
}
