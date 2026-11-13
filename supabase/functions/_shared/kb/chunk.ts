// Splits new material into passages the way the original knowledge base was
// built (AI APP/scripts/stage5_kb_build.py, chunk_document), so passages added
// from the admin panel look like the ones loaded in September:
//
//   target ~600 words, never under 150 unless the whole text is shorter,
//   never over 900; cut only between blocks, then paragraphs, then sentences,
//   never inside a sentence; a heading travels with the text under it; each
//   passage after the first starts with the last ~50 words of the one before.
//
// Input is plain text, one paragraph per line. A line starting with "#" is a
// heading (the admin web marks Word headings and bold lines that way); other
// headings are recognised by shape, as in the pipeline: short, unpunctuated,
// and upper case or followed by a substantial paragraph.
//
// Pure: tested in chunk_test.ts.

export const TARGET_WORDS = 600;
export const FLOOR_WORDS = 150;
export const CEILING_WORDS = 900;
export const OVERLAP_WORDS = 50;
const CORE_CEILING = CEILING_WORDS - OVERLAP_WORDS;

const SENT_SPLIT = /(?<=[.!?…])\s+/;
const NUMBERED = /^\s*(\d{1,2}[.)]\s|[IVXLC]+\s*[—\-–]\s|\d{1,2}\s*[—\-–]\s)/;
const ENDS_SENTENCE = /[.!?…]\s*$/;

/** Words as Python's str.split() counts them. */
export function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

type Para = { bold: boolean; list: boolean; text: string };
type Block = { heading: string; paras: [boolean, string][]; text: string; words: number; headingOnly: boolean };
type Piece = { text: string; headingOnly: boolean };

function isHeading(bold: boolean, text: string, next?: string): boolean {
  if (!text) return false;
  const n = wordCount(text);
  if (n > 12 || ENDS_SENTENCE.test(text)) return false;
  if (bold) return true;
  const letters = [...text].filter((c) => c.toLowerCase() !== c.toUpperCase());
  if (letters.length && letters.filter((c) => c === c.toUpperCase()).length / letters.length > 0.85) return true;
  return next !== undefined && n <= 10 && wordCount(next) >= 15;
}

/** Plain text to paragraphs. Blank lines separate nothing more than single newlines do. */
export function toParas(input: string): Para[] {
  return input
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^#{1,6}\s+(.*)$/.exec(l);
      const text = m ? m[1].trim() : l;
      return { bold: !!m, list: NUMBERED.test(text) || /^[-•*]\s/.test(text), text };
    })
    .filter((p) => p.text);
}

function toBlocks(paras: Para[]): Block[] {
  const heads = paras.map((p, i) => isHeading(p.bold, p.text, i + 1 < paras.length ? paras[i + 1].text : ""));
  for (let i = 0; i < paras.length - 1; i++) {
    if (heads[i] || !heads[i + 1]) continue;
    const t = paras[i].text;
    if (wordCount(t) <= 10 && !ENDS_SENTENCE.test(t)) heads[i] = true;
  }
  const blocks: Omit<Block, "text" | "words" | "headingOnly">[] = [];
  let cur: (typeof blocks)[number] | null = null;
  paras.forEach((p, i) => {
    if (heads[i]) {
      if (cur) blocks.push(cur);
      cur = { heading: p.text, paras: [] };
    } else {
      if (!cur) cur = { heading: "", paras: [] };
      cur.paras.push([p.list, p.text]);
    }
  });
  if (cur) blocks.push(cur);
  return blocks
    .map((b) => {
      const text = [...(b.heading ? [b.heading] : []), ...b.paras.map(([, t]) => t)].join("\n");
      return { ...b, text, words: wordCount(text), headingOnly: !!b.heading && b.paras.length === 0 };
    })
    .filter((b) => b.text.trim());
}

function splitOversize(b: Block): string[] {
  const units: [boolean, string][] = [...(b.heading ? [[false, b.heading] as [boolean, string]] : []), ...b.paras];
  const out: string[] = [];
  let buf: string[] = [];
  let bw = 0;
  for (const [isItem, unit] of units) {
    const uw = wordCount(unit);
    if (uw > CORE_CEILING) {
      if (buf.length) {
        out.push(buf.join("\n"));
        buf = [];
        bw = 0;
      }
      let sbuf: string[] = [];
      let sw = 0;
      for (const s of unit.split(SENT_SPLIT)) {
        const n = wordCount(s);
        if (sw + n > CORE_CEILING && sbuf.length) {
          out.push(sbuf.join(" "));
          sbuf = [];
          sw = 0;
        }
        sbuf.push(s);
        sw += n;
      }
      if (sbuf.length) out.push(sbuf.join(" "));
      continue;
    }
    if (bw + uw > CORE_CEILING && buf.length && !(isItem && bw < FLOOR_WORDS)) {
      out.push(buf.join("\n"));
      buf = [];
      bw = 0;
    }
    buf.push(unit);
    bw += uw;
  }
  if (buf.length) out.push(buf.join("\n"));
  return out;
}

function forceSplit(text: string, limit = CORE_CEILING): string[] {
  let parts = text.split("\n").filter((p) => p.trim());
  let joiner = "\n";
  if (parts.length === 1) {
    parts = text.split(SENT_SPLIT).filter((s) => s.trim());
    joiner = " ";
  }
  const out: string[] = [];
  let buf: string[] = [];
  let bw = 0;
  for (const p of parts) {
    const n = wordCount(p);
    if (bw + n > limit && buf.length) {
      out.push(buf.join(joiner));
      buf = [];
      bw = 0;
    }
    buf.push(p);
    bw += n;
  }
  if (buf.length) out.push(buf.join(joiner));
  // Fold a sub-floor tail back into the part before it. (The Python original
  // wrote `out[-2] = out[-2] + joiner + out.pop()`, which assigns after the pop:
  // with two parts it raised IndexError, with three or more it overwrote the
  // wrong part and repeated text. This is the behaviour it meant.)
  while (out.length > 1 && wordCount(out[out.length - 1]) < FLOOR_WORDS) {
    const tail = out.pop()!;
    out[out.length - 1] = out[out.length - 1] + joiner + tail;
  }
  return out.length > 1 ? out : [text];
}

function tailOverlap(text: string, n = OVERLAP_WORDS): string {
  const sents = text.replace(/\n/g, " ").split(SENT_SPLIT).filter((s) => s.trim());
  const picked: string[] = [];
  let count = 0;
  for (let i = sents.length - 1; i >= 0; i--) {
    const s = sents[i];
    if (count && count + wordCount(s) > 2 * n) break;
    picked.unshift(s);
    count += wordCount(s);
    if (count >= n) break;
  }
  if (!picked.length || count > 2 * n) return "";
  return picked.join(" ").trim();
}

/** The passages for one document, in order. Empty input gives no passages. */
export function chunkText(input: string): string[] {
  const pieces: Piece[] = [];
  for (const b of toBlocks(toParas(input))) {
    if (b.words > CORE_CEILING) pieces.push(...splitOversize(b).map((text) => ({ text, headingOnly: false })));
    else pieces.push({ text: b.text, headingOnly: b.headingOnly });
  }

  let totalLeft = pieces.reduce((s, p) => s + wordCount(p.text), 0);
  const packed: string[] = [];
  let buf: Piece[] = [];
  let bw = 0;
  const flush = () => {
    const keep = [...buf];
    const carry: Piece[] = [];
    while (keep.length && keep[keep.length - 1].headingOnly) carry.unshift(keep.pop()!);
    if (!keep.length) return;
    packed.push(keep.map((p) => p.text).join("\n\n"));
    buf = carry;
    bw = carry.reduce((s, p) => s + wordCount(p.text), 0);
  };
  for (const p of pieces) {
    const pw = wordCount(p.text);
    if (bw && bw + pw > CORE_CEILING) flush();
    buf.push(p);
    bw += pw;
    totalLeft -= pw;
    if (bw >= TARGET_WORDS && (totalLeft === 0 || totalLeft >= FLOOR_WORDS)) flush();
  }
  if (buf.length) packed.push(buf.map((p) => p.text).join("\n\n"));

  const merged: string[] = [];
  for (const text of packed) {
    if (merged.length && wordCount(text) < FLOOR_WORDS) {
      const combined = merged[merged.length - 1] + "\n\n" + text;
      if (wordCount(combined) <= CORE_CEILING) {
        merged[merged.length - 1] = combined;
      } else {
        const halves = forceSplit(combined, Math.max(Math.floor(wordCount(combined) / 2), FLOOR_WORDS));
        if (halves.length > 1 && halves.every((h) => wordCount(h) >= FLOOR_WORDS)) {
          merged[merged.length - 1] = halves[0];
          merged.push(...halves.slice(1));
        } else {
          merged.push(text);
        }
      }
    } else {
      merged.push(text);
    }
  }

  const bounded = merged.flatMap((t) => (wordCount(t) > CORE_CEILING ? forceSplit(t) : [t]));

  return bounded.map((text, i) => {
    if (i === 0) return text;
    const ov = tailOverlap(bounded[i - 1]);
    return ov && !text.startsWith(ov) && wordCount(text) + wordCount(ov) <= CEILING_WORDS ? `${ov}\n\n${text}` : text;
  });
}
