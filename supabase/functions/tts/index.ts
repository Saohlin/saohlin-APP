// POST /functions/v1/tts -- voice replies (docs/voice/VOICE_REPLIES.md, 4.1 and 4.3).
//
//   {"messageId": "<uuid>"}  start (or join, or replay) reading an answer aloud
//                            → {saved: "<signed link>"} | {job, parts} | {code, retryable}
//   {"job": "<uuid>"}        how far the job is → {status, partsReady, partsTotal} | {code, retryable}
//
// The parts themselves come from the tts-part function. Logic: _shared/tts/tts.ts.
import { createClient } from "npm:@supabase/supabase-js@2";
import { handleStart, handleStatus } from "../_shared/tts/tts.ts";
import { elevenKey, serviceClient, ttsDeps, userIdFrom } from "../_shared/tts/deps.ts";
import { log } from "../_shared/chat/log.ts";

const auth = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const deps = ttsDeps(serviceClient());

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json(405, { code: "INVALID_INPUT", retryable: false });

  const t0 = Date.now();
  const userId = await userIdFrom(req, auth);
  const authMs = Date.now() - t0;
  if (!userId) return json(401, { code: "UNAUTHENTICATED", retryable: false });
  if (!elevenKey()) return json(403, { code: "NOT_AVAILABLE", retryable: false });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { code: "INVALID_INPUT", retryable: false });
  }

  if ("job" in body) {
    const res = await handleStatus(deps, userId, body.job);
    return json(res.status, res.body);
  }
  const res = await handleStart(deps, userId, body.messageId);
  if (res.body.timing && typeof res.body.timing === "object") (res.body.timing as Record<string, number>).auth = authMs;
  // Ids, codes and counts only (log.ts redacts anything else).
  log("tts.start", { status: res.status, code: (res.body.code as string) ?? null, parts: (res.body.parts as number) ?? null, saved: "saved" in res.body, ms: Date.now() - t0, auth_ms: authMs });
  return json(res.status, res.body);
});
