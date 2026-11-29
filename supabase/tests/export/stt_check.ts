// Spot check of Czech dictation (plan step 2, BUILD_SPEC A7) before the app build.
// Sends local recordings straight to OpenAI with the same settings as the stt
// function and prints the text. Nothing is stored anywhere.
//
// Record a few voice memos on the iPhone (Voice Memos → Share → Save to Files, .m4a),
// then from the repo root:
//   deno run --allow-read --allow-env --allow-net --config supabase/functions/deno.json \
//     supabase/tests/export/stt_check.ts ~/Desktop/memo1.m4a ~/Desktop/memo2.m4a
//
// Uses OPENAI_API_KEY from supabase/.env.journeys (or the environment).
import { buildForm } from "../../functions/_shared/stt/stt.ts";

const file: Record<string, string> = {};
try {
  const text = Deno.readTextFileSync(new URL("../../.env.journeys", import.meta.url));
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#")) file[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
} catch { /* environment only */ }
const key = Deno.env.get("OPENAI_API_KEY") ?? file.OPENAI_API_KEY;
if (!key) throw new Error("OPENAI_API_KEY is not set (supabase/.env.journeys or the environment).");
const model = Deno.env.get("STT_MODEL") ?? "gpt-transcribe";
if (!Deno.args.length) throw new Error("Give one or more .m4a files.");

for (const path of Deno.args) {
  const bytes = await Deno.readFile(path);
  const form = buildForm(new Blob([bytes], { type: "audio/m4a" }), { model, languages: ["cs"], keywords: [] });
  const t0 = Date.now();
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form,
  });
  const body = await r.text();
  console.log(`\n=== ${path} (${(bytes.length / 1024).toFixed(0)} KB, ${Date.now() - t0} ms, HTTP ${r.status}, ${model})`);
  try {
    console.log(JSON.parse(body).text ?? body);
  } catch {
    console.log(body);
  }
}
