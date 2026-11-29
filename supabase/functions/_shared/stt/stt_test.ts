// Dictation logic with fakes: no network, no database.
//
//   deno test -A --config supabase/functions/deno.json supabase/functions/_shared/stt/
import { deepStrictEqual, ok } from "node:assert";
import { buildForm, cleanKeywords, handleStt, LEFTOVER_MS, parseSttRequest, type SttDeps, type SttSettings } from "./stt.ts";

const eq = (a: unknown, b: unknown, m?: string) => deepStrictEqual(a, b, m);
const U = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const F = "33333333-3333-4333-8333-333333333333";
const path = `${U}/${F}.m4a`;
const settings: SttSettings = { model: "gpt-transcribe", languages: ["cs"], keywords: ["Důvěra", "Orel"], perMinuteEur: 0.01 };

function fake(over: Partial<SttDeps> = {}) {
  const removed: string[][] = [];
  const forms: FormData[] = [];
  const usage: number[] = [];
  const calls: { ok: boolean; errorCode?: string; costEur: number }[] = [];
  const deps: SttDeps = {
    begin: () => Promise.resolve({ ok: true, ...settings }),
    download: () => Promise.resolve(new Blob([new Uint8Array(2000)], { type: "audio/m4a" })),
    remove: (p) => (removed.push(p), Promise.resolve()),
    listOld: () => Promise.resolve([]),
    transcribe: (f) => (forms.push(f), Promise.resolve({ ok: true, status: 200, text: "  Ahoj, dnes jsem si vytáhla kartu Důvěra.  " })),
    logUsage: (_u, s) => (usage.push(s), Promise.resolve()),
    logCall: (_u, c) => (calls.push(c), Promise.resolve()),
    ...over,
  };
  return { deps, removed, forms, usage, calls };
}

Deno.test("request: only a recording in the caller's own folder, with non-negative seconds", () => {
  eq(parseSttRequest({ path, seconds: 12.2 }, U), { path, seconds: 13 });
  eq(parseSttRequest({ path: `${OTHER}/${F}.m4a`, seconds: 5 }, U), null, "another user's folder");
  eq(parseSttRequest({ path: `${U}/../${OTHER}/${F}.m4a`, seconds: 5 }, U), null, "no path tricks");
  eq(parseSttRequest({ path: `${U}/${F}.exe`, seconds: 5 }, U), null, "audio files only");
  eq(parseSttRequest({ path, seconds: -1 }, U), null);
  eq(parseSttRequest({ path, seconds: "5" }, U), null);
  eq(parseSttRequest({ path, seconds: 5, user: OTHER }, U), null, "unknown fields are rejected");
});

Deno.test("success: text trimmed, usage and a content-free call logged, recording deleted", async () => {
  const f = fake();
  const res = await handleStt(f.deps, U, { path, seconds: 30 });
  eq(res, { status: 200, body: { text: "Ahoj, dnes jsem si vytáhla kartu Důvěra." } });
  eq(f.usage, [30]);
  eq(f.calls.length, 1);
  ok(f.calls[0].ok && Math.abs(f.calls[0].costEur - 0.005) < 1e-9, "cost from the per-minute price");
  eq(f.removed, [[path]]);
});

Deno.test("refusals map to status codes and still delete the recording", async () => {
  for (const [code, status, retryable] of [
    ["NOT_AVAILABLE", 403, false], ["AI_PAUSED", 403, false], ["TOO_LONG", 413, false],
    ["DAILY_LIMIT", 429, false], ["RATE_LIMITED", 429, true],
  ] as const) {
    const f = fake({ begin: () => Promise.resolve({ ok: false, code }) });
    const res = await handleStt(f.deps, U, { path, seconds: 30 });
    eq(res.status, status, code);
    eq(res.body, { code, retryable }, code);
    eq(f.forms.length, 0, `${code}: no provider call`);
    eq(f.removed, [[path]], `${code}: deleted`);
  }
});

Deno.test("provider failure: retryable, deleted, no usage counted", async () => {
  const f = fake({ transcribe: () => Promise.resolve({ ok: false, status: 500 }) });
  const res = await handleStt(f.deps, U, { path, seconds: 30 });
  eq(res, { status: 502, body: { code: "STT_FAILED", retryable: true } });
  eq(f.usage, []);
  eq(f.calls[0].errorCode, "http_500");
  eq(f.removed, [[path]]);
});

Deno.test("a rejected hint (400) is retried once without prompt and keywords", async () => {
  let n = 0;
  const f = fake({
    transcribe: (form) => {
      f.forms.push(form);
      return Promise.resolve(++n === 1 ? { ok: false, status: 400 } : { ok: true, status: 200, text: "Ahoj" });
    },
  });
  const res = await handleStt(f.deps, U, { path, seconds: 3 });
  eq(res.status, 200);
  eq(f.forms.length, 2);
  ok(f.forms[0].getAll("keywords[]").length > 0 && f.forms[1].getAll("keywords[]").length === 0);
  eq(f.forms[1].getAll("languages[]"), ["cs"], "the language is kept");
});

Deno.test("silence or an empty file: NO_SPEECH, not an error", async () => {
  eq((await handleStt(fake({ transcribe: () => Promise.resolve({ ok: true, status: 200, text: "  " }) }).deps, U, { path, seconds: 4 })).body,
    { code: "NO_SPEECH", retryable: false });
  eq((await handleStt(fake({ download: () => Promise.resolve(new Blob([])) }).deps, U, { path, seconds: 4 })).body,
    { code: "NO_SPEECH", retryable: false });
});

Deno.test("a missing upload or a thrown error never leaves the recording behind", async () => {
  const a = fake({ download: () => Promise.resolve(null) });
  eq((await handleStt(a.deps, U, { path, seconds: 4 })).body, { code: "INVALID_INPUT", retryable: false });
  eq(a.removed, [[path]]);
  const b = fake({ begin: () => Promise.reject(new Error("db down")) });
  eq((await handleStt(b.deps, U, { path, seconds: 4 })).body, { code: "STT_FAILED", retryable: true });
  eq(b.removed, [[path]]);
});

Deno.test("leftovers in the caller's folder are tidied, never the current recording", async () => {
  const old = `${U}/44444444-4444-4444-8444-444444444444.m4a`;
  let asked = 0;
  const f = fake({ listOld: (u, ms) => (asked = ms, Promise.resolve(u === U ? [old, path] : [])) });
  await handleStt(f.deps, U, { path, seconds: 4 });
  eq(asked, LEFTOVER_MS);
  eq(f.removed, [[old], [path]]);
});

Deno.test("form: gpt-transcribe gets languages[] and keywords[]; older models one language and names in the prompt", () => {
  const blob = new Blob([new Uint8Array(10)]);
  const a = buildForm(blob, settings);
  eq(a.get("model"), "gpt-transcribe");
  eq(a.getAll("languages[]"), ["cs"]);
  eq(a.get("language"), null, "never both language fields");
  ok(a.getAll("keywords[]").includes("Stvořitel") && a.getAll("keywords[]").includes("Důvěra"));
  const b = buildForm(blob, { ...settings, model: "gpt-4o-transcribe" });
  eq(b.get("language"), "cs");
  eq(b.getAll("languages[]"), []);
  eq(b.getAll("keywords[]"), []);
  ok(String(b.get("prompt")).includes("Důvěra"));
  eq(cleanKeywords(["Modrý <anděl>", "a\nb", "Lev", "Lev", " "]), ["Modrý anděl", "a b", "Lev"]);
});
