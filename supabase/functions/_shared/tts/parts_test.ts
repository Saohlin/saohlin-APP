// deno test supabase/functions/_shared/tts/parts_test.ts
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert";
import { audioFrames, frameAt, joinMp3, nextText, previousText, sentences, splitParts } from "./parts.ts";

const SAMPLE =
  "Claudi, tři roky žít v manželské krizi, dva roky bez intimity a zároveň se snažit udržet rodinu pohromadě kvůli dětem je obrovská emocionální zátěž. Vnímám, že stojíš mezi dvěma silnými potřebami. Chceš chránit svou rodinu, ale zároveň toužíš po lásce, blízkosti a naplněném partnerství. A právě tady je důležité uvědomění: chránit svou rodinu neznamená obětovat samu sebe. Skutečná změna začíná ve chvíli, kdy se přestaneš rozhodovat pouze ze strachu a začneš si upřímně přiznávat, co potřebuješ. To neznamená, že máš odejít. Ani že musíš zůstat. Znamená to převzít odpovědnost za vlastní štěstí, aniž bys přebírala odpovědnost za rozhodnutí svého partnera. Nemůžeš sama zachránit vztah, na kterém musí pracovat dva lidé. Než uděláš zásadní rozhodnutí, ujasni si, co se ve vašem manželství musí změnit, aby ses v něm znovu cítila milovaná a spokojená. A teď se tě zeptám na jednu důležitou věc: Cítíš, že tvůj manžel chce na vašem vztahu skutečně pracovat, nebo se o jeho záchranu snažíš především ty?";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

Deno.test("sentences: punctuation, ellipsis, quotes and line breaks end a sentence", () => {
  deepStrictEqual(sentences("Ahoj. Jak se máš? Dobře… „Opravdu.“ Konec\nDalší řádek"), [
    "Ahoj.", "Jak se máš?", "Dobře…", "„Opravdu.“", "Konec", "Další řádek",
  ]);
});

Deno.test("splitParts: short text is one part", () => {
  deepStrictEqual(splitParts("Krátká odpověď. Jen dvě věty."), ["Krátká odpověď. Jen dvě věty."]);
  deepStrictEqual(splitParts("   "), []);
});

Deno.test("splitParts: the 1,002-character test answer", () => {
  const parts = splitParts(SAMPLE);
  strictEqual(parts.length, 2);
  // Part 0 is the first sentence (149 chars): above the minimum, ends a sentence.
  ok(parts[0].length >= 80 && parts[0].length <= 250, `part 0 is ${parts[0].length}`);
  ok(/[.!?…]$/.test(parts[0]));
  ok(parts[1].length <= 1200);
  strictEqual(squash(parts.join(" ")), squash(SAMPLE));
});

Deno.test("splitParts: a very short first sentence takes the next one too", () => {
  const text = "Ano. " + "Tohle je delší věta, která má dost znaků na to, aby splnila minimum první části. ".repeat(6);
  const parts = splitParts(text);
  ok(parts[0].startsWith("Ano. Tohle je"));
  ok(parts[0].length >= 80 && parts[0].length <= 250);
});

Deno.test("splitParts: a first sentence over 250 characters is cut at a comma", () => {
  const long = "Slovo, ".repeat(60) + "konec.";
  const parts = splitParts(long + " Druhá věta.");
  ok(parts[0].length <= 250);
  ok(parts[0].endsWith(","));
  strictEqual(squash(parts.join(" ")), squash(long + " Druhá věta."));
});

Deno.test("splitParts: long answers keep every part within its limit and lose nothing", () => {
  const text = Array.from({ length: 60 }, (_, i) => `Věta číslo ${i + 1} má v sobě několik slov navíc, aby byla delší.`).join(" ");
  const parts = splitParts(text);
  ok(parts.length >= 3);
  ok(parts[0].length <= 250);
  ok(parts[1].length <= 1200);
  for (const p of parts.slice(2)) ok(p.length <= 1500);
  strictEqual(squash(parts.join(" ")), squash(text));
  // Same text, same parts.
  deepStrictEqual(splitParts(text), parts);
});

Deno.test("previousText / nextText: context around a part, capped", () => {
  const parts = ["A.", "B.", "C."];
  strictEqual(previousText(parts, 0), undefined);
  strictEqual(previousText(parts, 2), "A. B.");
  strictEqual(nextText(parts, 0), "B. C.");
  strictEqual(nextText(parts, 2), undefined);
  strictEqual(previousText(["x".repeat(900), "y"], 1)!.length, 500);
  strictEqual(nextText(["y", "x".repeat(900)], 0)!.length, 500);
});

// mp3: synthetic files built from real header bytes ----------------------------------
// MPEG1 Layer III, 64 kbps, 44.1 kHz, mono, no padding: 0xFF 0xFB 0x50 0xC4, 208 bytes.

const FRAME_LEN = 208;

function frame(fill: number, tag?: string): Uint8Array {
  const f = new Uint8Array(FRAME_LEN).fill(fill);
  f.set([0xff, 0xfb, 0x50, 0xc4], 0);
  if (tag) f.set(new TextEncoder().encode(tag), 4 + 17);
  return f;
}

function id3(payload = 24): Uint8Array {
  const t = new Uint8Array(10 + payload);
  t.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, payload], 0);
  return t;
}

function cat(...xs: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of xs) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

Deno.test("frameAt: reads ElevenLabs' mp3_44100_64 header", () => {
  const f = frameAt(frame(1), 0)!;
  strictEqual(f.length, FRAME_LEN);
  strictEqual(f.tagOffset, 21);
  strictEqual(frameAt(new Uint8Array([0x49, 0x44, 0x33, 0]), 0), null);
});

Deno.test("audioFrames: drops the ID3 tag and the Info frame, keeps the audio", () => {
  const file = cat(id3(), frame(0, "Info"), frame(1), frame(2));
  const audio = audioFrames(file);
  strictEqual(audio.length, 2 * FRAME_LEN);
  strictEqual(audio[10], 1);
  strictEqual(audio[FRAME_LEN + 10], 2);
});

Deno.test("audioFrames: a file without Info keeps its first frame; ID3v1 at the end goes", () => {
  const v1 = new Uint8Array(128);
  v1.set(new TextEncoder().encode("TAG"), 0);
  const audio = audioFrames(cat(frame(1), frame(2), v1));
  strictEqual(audio.length, 2 * FRAME_LEN);
});

Deno.test("audioFrames: not an mp3", () => {
  throws(() => audioFrames(new TextEncoder().encode("{\"detail\":\"error\"}")));
});

Deno.test("joinMp3: one tag in front, every part's own tag and Info frame removed", () => {
  const a = cat(id3(), frame(0, "Info"), frame(1));
  const b = cat(id3(30), frame(0, "Xing"), frame(2), frame(3));
  const tag = id3(5);
  const joined = joinMp3([a, b], tag);
  strictEqual(joined.length, tag.length + 3 * FRAME_LEN);
  strictEqual(joined[tag.length + 10], 1);
  strictEqual(joined[tag.length + FRAME_LEN + 10], 2);
  strictEqual(joined[tag.length + 2 * FRAME_LEN + 10], 3);
});
