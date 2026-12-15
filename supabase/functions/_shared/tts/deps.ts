// The real TtsDeps / CleanupDeps: Supabase (service role) and ElevenLabs.
// Shared by the tts, tts-part and jobs functions. Logic: tts.ts.
//
// Secrets: ELEVENLABS_API_KEY (restricted: Text to Speech + History write, with a
// credit limit). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY come from the platform.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { BeginResult, CleanupDeps, JobState, SpeakResult, TtsDeps } from "./tts.ts";

export const BUCKET = "tts-audio";
const EL = "https://api.elevenlabs.io/v1";
const OUTPUT_FORMAT = "mp3_44100_64";
/** One part is at most ~1,500 characters: a few seconds. Generous. */
const SPEAK_TIMEOUT_MS = 30_000;
const SIGNED_URL_SECONDS = 3600;
/** Links to single parts: only needed while the answer is being played. */
const PART_URL_SECONDS = 600;

export function serviceClient(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export const elevenKey = () => Deno.env.get("ELEVENLABS_API_KEY") ?? "";

/** EdgeRuntime.waitUntil: finish after the response has gone. */
export function later(p: Promise<unknown>) {
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p);
  else void p;
}

async function rpc<T>(db: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(error.code ?? fn);
  return data as T;
}

export async function deleteHistoryItem(id: string): Promise<boolean> {
  try {
    const res = await fetch(`${EL}/history/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "xi-api-key": elevenKey() },
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    return res.ok || res.status === 404;   // 404: already gone
  } catch {
    return false;
  }
}

export function ttsDeps(db: SupabaseClient): TtsDeps {
  const bucket = () => db.storage.from(BUCKET);
  return {
    begin: (userId, messageId) => rpc<BeginResult>(db, "tts_begin", { p_user: userId, p_message_id: messageId }),
    state: (userId, job) => rpc<JobState | null>(db, "tts_state", { p_user: userId, p_job: job }),
    setParts: (job, parts) => rpc<void>(db, "tts_set_parts", { p_job: job, p_parts: parts }),
    partDone: (job, index) => rpc<void>(db, "tts_part_done", { p_job: job, p_index: index }),
    finish: (job, ok, path, bytes) =>
      rpc<void>(db, "tts_finish", { p_job: job, p_ok: ok, p_path: path ?? null, p_bytes: bytes ?? null, p_ai_marked: ok }),
    historyFailed: (id) => rpc<void>(db, "tts_history_failed", { p_history_item_id: id }),
    logCall: (userId, messageId, c) =>
      rpc<void>(db, "log_ai_calls", {
        p_user: userId,
        p_message_id: messageId,
        p_calls: [{ purpose: "tts", provider: "elevenlabs", model: c.model, ok: c.ok, errorCode: c.errorCode ?? null, durationMs: c.durationMs, costEur: c.costEur }],
      }),

    async speak({ voiceId, body }): Promise<SpeakResult> {
      const res = await fetch(`${EL}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${OUTPUT_FORMAT}`, {
        method: "POST",
        headers: { "xi-api-key": elevenKey(), "Content-Type": "application/json", Accept: "audio/mpeg" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SPEAK_TIMEOUT_MS),
      });
      const historyItemId = res.headers.get("history-item-id");
      if (!res.ok) {
        // Keep only ElevenLabs' code (e.g. quota_exceeded), never their message text.
        let providerCode: string | null = null;
        try {
          const code = (await res.json())?.detail?.code;
          if (typeof code === "string" && /^[a-z0-9_]{1,48}$/.test(code)) providerCode = code;
        } catch { /* not json */ }
        return { ok: false, status: res.status, historyItemId, providerCode };
      }
      return { ok: true, status: res.status, audio: new Uint8Array(await res.arrayBuffer()), historyItemId };
    },
    deleteHistory: deleteHistoryItem,

    async upload(path, audio) {
      const { error } = await bucket().upload(path, audio, { contentType: "audio/mpeg", upsert: true });
      if (error) throw new Error("storage_upload");
    },
    async download(path) {
      const { data, error } = await bucket().download(path);
      if (error || !data) return null;
      return new Uint8Array(await data.arrayBuffer());
    },
    async signedUrl(path) {
      const { data, error } = await bucket().createSignedUrl(path, SIGNED_URL_SECONDS);
      return error ? null : data?.signedUrl ?? null;
    },
    async signedUrls(paths) {
      const { data, error } = await bucket().createSignedUrls(paths, PART_URL_SECONDS);
      if (error || !data) return paths.map(() => null);
      const byPath = new Map(data.map((d) => [d.path, d.error ? null : d.signedUrl]));
      return paths.map((p) => byPath.get(p) ?? null);
    },
    later,
  };
}

export function cleanupDeps(db: SupabaseClient): CleanupDeps {
  return {
    async take(limit) {
      const r = await rpc<{ paths: string[]; history: string[] }>(db, "tts_cleanup_take", { p_limit: limit });
      return { paths: r?.paths ?? [], history: r?.history ?? [] };
    },
    async removeFiles(paths) {
      // Missing files are not an error for the Storage API: they are simply not in `data`.
      // Either way they are gone, so everything asked for counts as removed when there is no error.
      const { error } = await db.storage.from(BUCKET).remove(paths);
      return error ? [] : paths;
    },
    deleteHistory: deleteHistoryItem,
    done: (paths, history) => rpc<void>(db, "tts_cleanup_done", { p_paths: paths, p_history: history }),
  };
}

/** The verified user id from the Authorization header, or null. */
export async function userIdFrom(req: Request, auth: SupabaseClient): Promise<string | null> {
  const token = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  // deno-lint-ignore no-explicit-any
  const a = auth.auth as any;
  if (typeof a.getClaims === "function") {
    const { data, error } = await a.getClaims(token);
    if (error || !data?.claims?.sub || data.claims.role !== "authenticated") return null;
    return data.claims.sub as string;
  }
  const { data, error } = await auth.auth.getUser(token);
  return error || !data?.user ? null : data.user.id;
}
