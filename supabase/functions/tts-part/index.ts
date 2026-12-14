// GET /functions/v1/tts-part?job=<uuid>&i=<n> -- one ready part of a voice reply
// (docs/voice/VOICE_REPLIES.md, 4.3). The phone asks tts {job} first and only
// downloads parts that are ready: this function never waits for a part to be made,
// because Android's download gives up after about 10 s without an answer.
//
// 200 audio/mpeg with Content-Length (the part, marked as AI-generated), otherwise
// JSON {code, retryable}. The phone's download throws on anything but 200.
import { createClient } from "npm:@supabase/supabase-js@2";
import { handlePart } from "../_shared/tts/tts.ts";
import { serviceClient, ttsDeps, userIdFrom } from "../_shared/tts/deps.ts";

const auth = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const deps = ttsDeps(serviceClient());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

Deno.serve(async (req) => {
  if (req.method !== "GET") return json(405, { code: "INVALID_INPUT", retryable: false });
  const userId = await userIdFrom(req, auth);
  if (!userId) return json(401, { code: "UNAUTHENTICATED", retryable: false });

  const q = new URL(req.url).searchParams;
  const res = await handlePart(deps, userId, q.get("job"), q.get("i"));
  if (!("audio" in res)) return json(res.status, res.body);
  return new Response(res.audio.slice().buffer, {
    status: 200,
    headers: {
      "Content-Type": "audio/mpeg",
      "Content-Length": String(res.audio.length),
      "Cache-Control": "private, no-store",
    },
  });
});
