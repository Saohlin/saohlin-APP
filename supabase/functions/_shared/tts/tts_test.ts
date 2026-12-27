// Voice replies logic with fakes: no network, no database.
//
//   deno test -A --config supabase/functions/deno.json supabase/functions/_shared/tts/
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  aiTag, handlePart, handleStart, handleStatus, hasAiMark, makeParts, markAudio, partPath, requestBody,
  runCleanup, savedPath, speakableText, type BeginResult, type JobState, type SpeakResult, type TtsDeps,
} from "./tts.ts";
import { audioFrames } from "./parts.ts";

const eq = (a: unknown, b: unknown, m?: string) => deepStrictEqual(a, b, m);
/** The step timings are numbers that change from run to run: checked for shape only. */
const noTiming = <T extends { body: Record<string, unknown> }>(r: T): T => {
  if ("timing" in r.body) {
    ok(Object.values(r.body.timing as Record<string, unknown>).every((v) => typeof v === "number"));
    delete r.body.timing;
  }
  return r;
};
const U = "11111111-1111-4111-8111-111111111111";
const M = "33333333-3333-4333-8333-333333333333";
const J = "44444444-4444-4444-8444-444444444444";

// A tiny valid mp3 as ElevenLabs sends it: its own ID3 tag, an Info frame, two audio frames.
function frame(fill: number, tag?: string): Uint8Array {
  const f = new Uint8Array(208).fill(fill);
  f.set([0xff, 0xfb, 0x50, 0xc4], 0);
  if (tag) f.set(new TextEncoder().encode(tag), 21);
  return f;
}
function elMp3(fill = 1): Uint8Array {
  const id3 = new Uint8Array(44);
  id3.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 34], 0);
  const parts = [id3, frame(0, "Info"), frame(fill), frame(fill)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), o += p.length);
  return out;
}

const LONG =
  "Claudi, tři roky žít v manželské krizi, dva roky bez intimity a zároveň se snažit udržet rodinu pohromadě kvůli dětem je obrovská emocionální zátěž. " +
  "Vnímám, že stojíš mezi dvěma silnými potřebami. Chceš chránit svou rodinu, ale zároveň toužíš po lásce, blízkosti a naplněném partnerství. " +
  "A právě tady je důležité uvědomění: chránit svou rodinu neznamená obětovat samu sebe.";

const newJob = (over: Partial<Extract<BeginResult, { isNew: true }>> = {}): BeginResult => ({
  ok: true, job: J, isNew: true, text: LONG, voiceId: "voice123", model: "eleven_multilingual_v2",
  mode: "parts", voiceSettings: null, replacements: {}, perKCharsEur: 0.2, ...over,
});

function fake(over: Partial<TtsDeps> = {}, speakWith?: (n: number) => SpeakResult) {
  const spoken: Record<string, unknown>[] = [];
  const uploads = new Map<string, Uint8Array>();
  const done: number[] = [];
  const finished: { ok: boolean; path?: string; bytes?: number }[] = [];
  const deleted: string[] = [];
  const queuedHistory: string[] = [];
  const calls: { ok: boolean; errorCode?: string; costEur: number }[] = [];
  const pending: Promise<unknown>[] = [];
  let setParts = -1;
  let n = 0;
  const deps: TtsDeps = {
    begin: () => Promise.resolve(newJob()),
    state: () => Promise.resolve(null),
    setParts: (_j, p) => (setParts = p, Promise.resolve()),
    partDone: (_j, i) => (done.push(i), Promise.resolve()),
    finish: (_j, ok, path, bytes) => (finished.push({ ok, path, bytes }), Promise.resolve()),
    speak: (r) => {
      spoken.push(r.body);
      n += 1;
      return Promise.resolve(speakWith ? speakWith(n) : { ok: true, status: 200, audio: elMp3(n), historyItemId: `h${n}` });
    },
    deleteHistory: (id) => (deleted.push(id), Promise.resolve(true)),
    historyFailed: (id) => (queuedHistory.push(id), Promise.resolve()),
    upload: (p, a) => (uploads.set(p, a), Promise.resolve()),
    download: (p) => Promise.resolve(uploads.get(p) ?? null),
    signedUrl: (p) => Promise.resolve(`https://signed/${p}`),
    signedUrls: (ps) => Promise.resolve(ps.map((p) => (uploads.has(p) ? `https://signed/${p}` : null))),
    logCall: (_u, _m, c) => (calls.push(c), Promise.resolve()),
    later: (p) => void pending.push(p),
    sleep: () => Promise.resolve(),
    random: () => 0,
    ...over,
  };
  const settle = () => Promise.all(pending);
  return { deps, spoken, uploads, done, finished, deleted, queuedHistory, calls, settle, setParts: () => setParts };
}

// Text and request ------------------------------------------------------------------------------

Deno.test("speakableText: strips markdown, links, emoji; applies pronunciations longest first", () => {
  eq(speakableText("Ahoj **ty** _tam_ 🌙 [web](https://saohlin.com) https://x.y/z"), "Ahoj ty tam web");
  eq(speakableText("- jedna\n- dvě"), "jedna\ndvě");
  eq(speakableText("CLAUDIA AI a CLAUDIA", { "CLAUDIA": "Klaudia", "CLAUDIA AI": "Klaudia Ej Aj" }), "Klaudia Ej Aj a Klaudia");
});

Deno.test("requestBody: no language_code on Multilingual v2, Czech elsewhere; context and voice settings", () => {
  eq(requestBody({ model: "eleven_multilingual_v2" }, "x"), { text: "x", model_id: "eleven_multilingual_v2" });
  eq(requestBody({ model: "eleven_flash_v2_5" }, "x").language_code, "cs");
  const b = requestBody({ model: "eleven_v4", voiceSettings: { stability: 0.4 } }, "x", "před", "po");
  eq([b.voice_settings, b.previous_text, b.next_text], [{ stability: 0.4 }, "před", "po"]);
  ok(!("enable_logging" in b));
});

Deno.test("markAudio: our AI tag replaces ElevenLabs' own one", () => {
  const marked = markAudio(elMp3(), "eleven_multilingual_v2");
  ok(hasAiMark(marked));
  strictEqual(marked.length, aiTag("eleven_multilingual_v2").length + elMp3().length - 44);
  ok(!hasAiMark(elMp3()));
});

// Start ------------------------------------------------------------------------------------------

Deno.test("start: a new job answers once part 0 is saved, with its link; the rest is made after", async () => {
  const f = fake();
  const res = noTiming(await handleStart(f.deps, U, M));
  eq(res, { status: 200, body: {
    job: J, parts: 2, status: "generating", partsReady: 1, partsTotal: 2, urls: [`https://signed/${partPath(U, J, 0)}`],
  } });
  strictEqual(f.setParts(), 2);
  eq(f.done, [0], "the answer waited for part 0 only");
  await f.settle();
  strictEqual(f.spoken.length, 2);
  eq(f.done, [0, 1]);
});

Deno.test("start: part 0 failing → the answer is the error, not a job", async () => {
  const f = fake({ state: () => Promise.resolve({ status: "failed", partsReady: 0, partsTotal: 2 }) }, () => ({ ok: false, status: 401, providerCode: "unauthorized" }));
  const res = await handleStart(f.deps, U, M);
  eq(res.body.code, "TTS_FAILED");
  await f.settle();
});

Deno.test("start: part 0 slow → answers without it after the wait, the phone asks", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const f = fake({
    firstPartWaitMs: 5,
    state: () => Promise.resolve({ status: "generating", partsReady: 0, partsTotal: 2 }),
    speak: async () => (await gate, { ok: true, status: 200, audio: elMp3(), historyItemId: "h" }),
  });
  const res = noTiming(await handleStart(f.deps, U, M));
  eq(res.body, { job: J, parts: 2, partsReady: 0, partsTotal: 2, urls: [] });
  release();
  await f.settle();
});

Deno.test("start: every gate code maps to its HTTP status", async () => {
  const cases: [BeginResult, number, string][] = [
    [{ ok: false, code: "NOT_FOUND" }, 404, "NOT_FOUND"],
    [{ ok: false, code: "TOO_LONG", maxChars: 6000 }, 413, "TOO_LONG"],
    [{ ok: false, code: "RATE_LIMITED", retryAfterSeconds: 60 }, 429, "RATE_LIMITED"],
    [{ ok: false, code: "DAILY_LIMIT" }, 429, "DAILY_LIMIT"],
    [{ ok: false, code: "NOT_AVAILABLE" }, 403, "NOT_AVAILABLE"],
    [{ ok: false, code: "AI_PAUSED" }, 403, "AI_PAUSED"],
  ];
  for (const [gate, status, code] of cases) {
    const res = await handleStart(fake({ begin: () => Promise.resolve(gate) }).deps, U, M);
    strictEqual(res.status, status);
    strictEqual(res.body.code, code);
  }
  const limited = await handleStart(fake({ begin: () => Promise.resolve({ ok: false, code: "RATE_LIMITED", retryAfterSeconds: 60 }) }).deps, U, M);
  eq(limited.body, { code: "RATE_LIMITED", retryable: true, retryAfterSeconds: 60 });
  // With credits: not enough left, with the numbers for the app (0 is a number too).
  const broke = await handleStart(fake({ begin: () => Promise.resolve({ ok: false, code: "NO_CREDITS", available: 0, needed: 40 }) }).deps, U, M);
  eq([broke.status, broke.body], [402, { code: "NO_CREDITS", retryable: false, available: 0, needed: 40 }]);
});

Deno.test("start: bad id, database error", async () => {
  eq((await handleStart(fake().deps, U, "abc")).status, 400);
  eq((await handleStart(fake().deps, U, undefined)).status, 400);
  eq((await handleStart(fake({ begin: () => Promise.reject(new Error("db")) }).deps, U, M)).body.code, "TTS_FAILED");
});

Deno.test("start: a saved file comes back as a signed link, nothing is spoken", async () => {
  const f = fake({ begin: () => Promise.resolve({ ok: true, saved: `${U}/x.mp3` }) });
  eq(noTiming(await handleStart(f.deps, U, M)), { status: 200, body: { saved: `https://signed/${U}/x.mp3` } });
  await f.settle();
  strictEqual(f.spoken.length, 0);
});

Deno.test("start: a running job is joined, not started again, with the parts ready so far", async () => {
  const f = fake({
    begin: () => Promise.resolve({ ok: true, job: J, isNew: false, parts: 3 }),
    state: () => Promise.resolve({ status: "generating", partsReady: 1, partsTotal: 3 }),
  });
  f.uploads.set(partPath(U, J, 0), new Uint8Array([1]));
  eq(await handleStart(f.deps, U, M), { status: 200, body: {
    job: J, parts: 3, status: "generating", partsReady: 1, partsTotal: 3, urls: [`https://signed/${partPath(U, J, 0)}`],
  } });
  await f.settle();
  strictEqual(f.spoken.length, 0);
});

Deno.test("start: whole mode is one part", async () => {
  const f = fake({ begin: () => Promise.resolve(newJob({ mode: "whole" })) });
  eq((await handleStart(f.deps, U, M)).body.parts, 1);
  await f.settle();
  strictEqual(f.spoken.length, 1);
  strictEqual(f.spoken[0].text, LONG);
});

Deno.test("start: text that is empty after cleaning fails the job, nothing spoken", async () => {
  const f = fake({ begin: () => Promise.resolve(newJob({ text: "🌙 **" })) });
  eq((await handleStart(f.deps, U, M)).body.code, "NOT_FOUND");
  eq(f.finished, [{ ok: false, path: undefined, bytes: undefined }]);
  strictEqual(f.spoken.length, 0);
});

// Making the parts ---------------------------------------------------------------------------------

Deno.test("parts: context between parts, marked files, joined copy, history deleted, cost logged", async () => {
  const f = fake();
  await handleStart(f.deps, U, M);
  await f.settle();
  // Part 0 knows what follows, part 1 what came before.
  ok(typeof f.spoken[0].next_text === "string" && !("previous_text" in f.spoken[0]));
  ok(typeof f.spoken[1].previous_text === "string" && !("next_text" in f.spoken[1]));
  // Every saved file carries the AI tag.
  const p0 = f.uploads.get(partPath(U, J, 0))!, p1 = f.uploads.get(partPath(U, J, 1))!;
  const joined = f.uploads.get(savedPath(U, J))!;
  ok(hasAiMark(p0) && hasAiMark(p1) && hasAiMark(joined));
  // The joined file: one tag, then the audio frames of both parts (no ID3 or Info frame of theirs).
  strictEqual(joined.length, aiTag("eleven_multilingual_v2").length + 4 * 208);
  strictEqual(audioFrames(joined).length, 4 * 208);
  eq(f.finished, [{ ok: true, path: savedPath(U, J), bytes: joined.length }]);
  eq(f.deleted, ["h1", "h2"]);
  strictEqual(f.calls.length, 1);
  ok(f.calls[0].ok && f.calls[0].costEur > 0);
});

Deno.test("parts: ElevenLabs busy once → one retry, then it goes on", async () => {
  const f = fake({}, (n) => n === 1 ? { ok: false, status: 429, providerCode: "too_many_concurrent_requests" } : { ok: true, status: 200, audio: elMp3(n), historyItemId: `h${n}` });
  await handleStart(f.deps, U, M);
  await f.settle();
  strictEqual(f.spoken.length, 3);
  ok(f.finished[0].ok);
});

Deno.test("parts: a failure in part 1 fails the job (characters given back), no joined file", async () => {
  const f = fake({}, (n) => n === 1 ? { ok: true, status: 200, audio: elMp3(1), historyItemId: "h1" } : { ok: false, status: 500 });
  await handleStart(f.deps, U, M);
  await f.settle();
  strictEqual(f.spoken.length, 3, "part 0, then part 1 and its one retry");
  eq(f.done, [0]);
  ok(!f.uploads.has(savedPath(U, J)));
  eq(f.finished, [{ ok: false, path: undefined, bytes: undefined }]);
  eq(f.calls[0].errorCode, "http_500");
});

Deno.test("parts: 401 / 422 are not retried; quota code is logged", async () => {
  const f = fake({}, () => ({ ok: false, status: 401, providerCode: "quota_exceeded" }));
  await handleStart(f.deps, U, M);
  await f.settle();
  strictEqual(f.spoken.length, 1);
  eq(f.calls[0].errorCode, "el_quota_exceeded");
  ok(!f.finished[0].ok);
});

Deno.test("parts: something that is not an mp3 is never saved", async () => {
  const f = fake({}, () => ({ ok: true, status: 200, audio: new TextEncoder().encode("{\"detail\":1}"), historyItemId: "h1" }));
  await handleStart(f.deps, U, M);
  await f.settle();
  strictEqual(f.uploads.size, 0);
  eq(f.calls[0].errorCode, "not_mp3");
});

Deno.test("parts: a failed history delete is queued for the cleanup", async () => {
  const f = fake({ deleteHistory: () => Promise.resolve(false) });
  await handleStart(f.deps, U, M);
  await f.settle();
  eq(f.queuedHistory, ["h1", "h2"]);
});

Deno.test("parts: an upload error fails the job", async () => {
  const f = fake({ upload: () => Promise.reject(new Error("storage")) });
  await makeParts(f.deps, U, M, J, newJob() as never, ["Jedna věta.", "Druhá věta."]);
  eq(f.finished, [{ ok: false, path: undefined, bytes: undefined }]);
  eq(f.calls[0].errorCode, "server_error");
});

// Status and parts --------------------------------------------------------------------------------------

const state = (s: Partial<JobState>) => () => Promise.resolve({ status: "generating", partsReady: 1, partsTotal: 2, ...s } as JobState);

Deno.test("status: progress with links to the ready parts (old fields kept), failure, not theirs", async () => {
  const f = fake({ state: state({}) });
  f.uploads.set(partPath(U, J, 0), new Uint8Array([1]));
  eq(await handleStatus(f.deps, U, J), { status: 200, body: {
    status: "generating", partsReady: 1, partsTotal: 2, urls: [`https://signed/${partPath(U, J, 0)}`],
  } });
  eq((await handleStatus(fake({ state: state({ status: "failed" }) }).deps, U, J)).body.code, "TTS_FAILED");
  eq((await handleStatus(fake().deps, U, J)).status, 404);
  eq((await handleStatus(fake().deps, U, "x")).status, 400);
});

Deno.test("part: only ready parts of the caller's own job", async () => {
  const f = fake({ state: state({}) });
  f.uploads.set(partPath(U, J, 0), markAudio(elMp3(), "m"));
  const ok0 = await handlePart(f.deps, U, J, "0");
  strictEqual(ok0.status, 200);
  ok("audio" in ok0 && hasAiMark(ok0.audio));
  eq((await handlePart(f.deps, U, J, "1")) as unknown, { status: 409, body: { code: "PART_NOT_READY", retryable: true } });
  eq((await handlePart(f.deps, U, J, "2")).status, 400);
  eq((await handlePart(f.deps, U, J, "-1")).status, 400);
  eq((await handlePart(fake().deps, U, J, "0")).status, 404);
  eq((await handlePart(fake({ state: state({ partsTotal: null, partsReady: 0 }) }).deps, U, J, "0")).status, 409);
  eq((await handlePart(fake({ state: state({ status: "ready", partsReady: 2 }) }).deps, U, J, "1")).status, 502, "file gone");
});

// Cleanup -----------------------------------------------------------------------------------------------

Deno.test("cleanup: removes files and history items, reports only what is gone", async () => {
  let doneWith: [string[], string[]] | null = null;
  const res = await runCleanup({
    take: () => Promise.resolve({ paths: ["a.mp3", "b.mp3"], history: ["h1", "h2"] }),
    removeFiles: (p) => Promise.resolve(p.slice(0, 1)),
    deleteHistory: (id) => Promise.resolve(id === "h2"),
    done: (p, h) => (doneWith = [p, h], Promise.resolve()),
  });
  eq(res, { files: 1, history: 1 });
  eq(doneWith, [["a.mp3"], ["h2"]]);
});
