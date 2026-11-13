import assert from "node:assert/strict";
import { CEILING_WORDS, chunkText, FLOOR_WORDS, wordCount } from "./chunk.ts";

const sentences = (n: number, tag: string) =>
  Array.from({ length: n }, (_, i) => `Věta ${tag}${i} má přesně sedm slov.`).join(" ");

Deno.test("short text is one passage, empty text none", () => {
  assert.deepEqual(chunkText("  Jedna krátká myšlenka.  \n\n"), ["Jedna krátká myšlenka."]);
  assert.deepEqual(chunkText(" \n \n"), []);
});

Deno.test("long text is split near 600 words, within the floor and ceiling, never inside a sentence", () => {
  const text = Array.from({ length: 30 }, (_, i) => sentences(10, `p${i}x`)).join("\n"); // 30 paragraphs × 70 words
  const out = chunkText(text);
  assert.ok(out.length >= 3);
  for (const p of out) {
    assert.ok(wordCount(p) <= CEILING_WORDS, `≤ ${CEILING_WORDS}`);
    assert.ok(wordCount(p) >= FLOOR_WORDS, `≥ ${FLOOR_WORDS}`);
    assert.ok(/[.!?…]$/.test(p.trim()), "ends on a sentence");
  }
});

Deno.test("each passage after the first opens with the end of the one before", () => {
  const text = Array.from({ length: 20 }, (_, i) => sentences(10, `q${i}x`)).join("\n");
  const out = chunkText(text);
  const lastSentence = out[0].split(/(?<=[.!?…])\s+/).pop()!;
  assert.ok(out[1].split("\n\n")[0].endsWith(lastSentence));
});

Deno.test("a heading stays with the text under it", () => {
  const text = [sentences(80, "a"), "# Hojnost a peníze", sentences(80, "b")].join("\n");
  const out = chunkText(text);
  const at = out.findIndex((p) => p.includes("Hojnost a peníze"));
  assert.ok(at >= 0);
  assert.ok(!out[at].trimEnd().endsWith("Hojnost a peníze"), "never stranded at the end of a passage");
});

Deno.test("a transcript with no line breaks is cut at sentences", () => {
  const out = chunkText(sentences(300, "t"));
  assert.ok(out.length >= 2);
  for (const p of out) assert.ok(wordCount(p) <= CEILING_WORDS);
});
