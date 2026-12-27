// POST /functions/v1/stt -- dictation for the CLAUDIA AI chat (see _shared/stt/stt.ts).
//
// Secrets: OPENAI_API_KEY (the same key as chat). SUPABASE_URL, SUPABASE_ANON_KEY
// and SUPABASE_SERVICE_ROLE_KEY are provided by the platform.
import { createClient } from "npm:@supabase/supabase-js@2";
import { handleStt, type BeginResult, type SttDeps } from "../_shared/stt/stt.ts";
import { log } from "../_shared/chat/log.ts";

const url = Deno.env.get("SUPABASE_URL")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const openaiKey = Deno.env.get("OPENAI_API_KEY") ?? "";

const service = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const auth = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
const BUCKET = "stt-temp";
/** Long recordings take a while to transcribe; well inside the Edge Function wall clock. */
const PROVIDER_TIMEOUT_MS = 120_000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-region",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function userIdFrom(req: Request): Promise<string | null> {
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

const deps: SttDeps = {
  async begin(userId, seconds, key) {
    const { data, error } = await service.rpc("stt_begin", { p_user: userId, p_seconds: seconds, p_key: key });
    if (error) throw new Error(error.code ?? "stt_begin");
    const d = data as Record<string, unknown>;
    if (d.ok !== true) return d as unknown as BeginResult;
    return {
      ok: true,
      model: String(d.model ?? "gpt-transcribe"),
      languages: Array.isArray(d.languages) ? d.languages.map(String) : ["cs"],
      keywords: Array.isArray(d.keywords) ? d.keywords.map(String) : [],
      perMinuteEur: typeof d.perMinuteEur === "number" ? d.perMinuteEur : null,
    };
  },
  async download(path) {
    const { data, error } = await service.storage.from(BUCKET).download(path);
    return error ? null : data;
  },
  async remove(paths) {
    if (paths.length) await service.storage.from(BUCKET).remove(paths);
  },
  async listOld(userId, olderThanMs) {
    const { data, error } = await service.storage.from(BUCKET).list(userId, { limit: 100 });
    if (error || !data) return [];
    const cutoff = Date.now() - olderThanMs;
    return data
      .filter((o) => o.created_at && Date.parse(o.created_at) < cutoff)
      .map((o) => `${userId}/${o.name}`);
  },
  async transcribe(form) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), PROVIDER_TIMEOUT_MS);
    try {
      const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${openaiKey}` },
        body: form,
        signal: ctl.signal,
      });
      if (!r.ok) {
        await r.body?.cancel();
        return { ok: false, status: r.status };
      }
      const j = await r.json() as { text?: string };
      return { ok: true, status: r.status, text: j.text ?? "" };
    } catch {
      return { ok: false, status: 0 };
    } finally {
      clearTimeout(timer);
    }
  },
  async logUsage(userId, seconds, key) {
    const { error } = await service.rpc("stt_log", { p_user: userId, p_seconds: seconds, p_key: key });
    if (error) log("stt.log_failed", { db: error.code ?? "unknown" });
  },
  async release(userId, key) {
    const { error } = await service.rpc("stt_release", { p_user: userId, p_key: key });
    if (error) log("stt.release_failed", { db: error.code ?? "unknown" });
  },
  async logCall(userId, c) {
    await service.rpc("log_ai_calls", {
      p_user: userId, p_message_id: null,
      p_calls: [{ purpose: "stt", model: c.model, ok: c.ok, errorCode: c.errorCode, durationMs: c.durationMs, costEur: c.costEur }],
    });
  },
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { code: "INVALID_INPUT", retryable: false });

  const userId = await userIdFrom(req);
  if (!userId) return json(401, { code: "UNAUTHENTICATED", retryable: false });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { code: "INVALID_INPUT", retryable: false });
  }

  const t0 = Date.now();
  const res = await handleStt(deps, userId, body);
  // Codes and timings only: never the path, the audio or the text.
  log("stt.done", { status: res.status, code: "code" in res.body ? res.body.code : "ok", ms: Date.now() - t0 });
  return json(res.status, res.body);
});
