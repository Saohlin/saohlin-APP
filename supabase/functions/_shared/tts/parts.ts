// Voice replies: splitting an answer into parts and joining the parts' mp3 files.
// Plan: docs/voice/VOICE_REPLIES.md, sections 2.4 and 4.2.
//
// Part 0 is short (one or two sentences), so it is made in about a second and the
// phone can start playing; the rest is made while it plays. Every cut is at the end
// of a sentence where possible, because the voice pauses there anyway.
//
// ElevenLabs mp3s start with their own small ID3 tag and an "Info" (Xing) frame that
// holds the frame count of that one file. A joined file must not carry them: a player
// that trusts the Info frame would think the file ends after part 0.

export interface SplitOptions {
  /** Part 0: at least this many characters, if the sentences allow it. */
  firstMin: number;
  /** Part 0: at most this many characters. */
  firstMax: number;
  /** Part 1: at most this many characters (made while part 0 plays). */
  second: number;
  /** Parts 2..: at most this many characters each. */
  rest: number;
}

export const SPLIT_DEFAULTS: SplitOptions = { firstMin: 80, firstMax: 250, second: 1200, rest: 1500 };

/** Sentences with their ending punctuation; line breaks end a sentence too. */
export function sentences(text: string): string[] {
  const out: string[] = [];
  const re = /[^.!?…\n]*(?:[.!?…]+["“”„»)\]]*|\n+|$)/g;
  for (const m of text.matchAll(re)) {
    const s = m[0].trim();
    if (s) out.push(s);
  }
  return out;
}

/** Cut a too-long sentence at the last comma (else space) at or before max. */
function cutLong(s: string, max: number): [string, string] {
  if (s.length <= max) return [s, ""];
  const head = s.slice(0, max + 1);
  let at = head.lastIndexOf(", ");
  if (at < max / 3) at = head.lastIndexOf(" ");
  if (at <= 0) at = max;
  const cut = s[at] === "," ? at + 1 : at;
  return [s.slice(0, cut).trim(), s.slice(cut).trim()];
}

/**
 * The parts to speak, in order. Joining them with single spaces gives the text back
 * (whitespace aside). A text of at most firstMax characters is one part.
 */
export function splitParts(text: string, o: SplitOptions = SPLIT_DEFAULTS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= o.firstMax) return [clean];

  const queue = sentences(clean);
  const parts: string[] = [];

  const take = (max: number, min = 0): string => {
    let part = "";
    while (queue.length) {
      const next = queue[0];
      const joined = part ? `${part} ${next}` : next;
      if (joined.length <= max) {
        part = joined;
        queue.shift();
        if (part.length >= min && min > 0) break;
        continue;
      }
      if (!part) {
        // One sentence longer than the whole part: cut it.
        const [head, tail] = cutLong(next, max);
        part = head;
        queue[0] = tail;
        if (!tail) queue.shift();
      }
      break;
    }
    return part;
  };

  parts.push(take(o.firstMax, o.firstMin));
  if (queue.length) parts.push(take(o.second));
  while (queue.length) parts.push(take(o.rest));
  return parts.filter((p) => p.length > 0);
}

/** Up to `max` characters of the text before part i (ElevenLabs previous_text). */
export function previousText(parts: string[], i: number, max = 500): string | undefined {
  if (i <= 0) return undefined;
  const t = parts.slice(0, i).join(" ");
  return t.length > max ? t.slice(t.length - max) : t;
}

/** Up to `max` characters of the text after part i (ElevenLabs next_text). */
export function nextText(parts: string[], i: number, max = 500): string | undefined {
  if (i >= parts.length - 1) return undefined;
  const t = parts.slice(i + 1).join(" ");
  return t.length > max ? t.slice(0, max) : t;
}

// mp3 -------------------------------------------------------------------------------

const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export interface FrameInfo {
  length: number;
  /** Offset of a Xing / Info / VBRI tag inside the frame, as the spec places it. */
  tagOffset: number;
}

/** A Layer III frame header at `at`, or null. */
export function frameAt(b: Uint8Array, at: number): FrameInfo | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return null;
  const version = (b[at + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  const layer = (b[at + 1] >> 1) & 3; // 1 = Layer III
  if (version === 1 || layer !== 1) return null;
  const kbps = (version === 3 ? BITRATES_V1_L3 : BITRATES_V2_L3)[(b[at + 2] >> 4) & 15];
  const rateIndex = (b[at + 2] >> 2) & 3;
  if (!kbps || rateIndex === 3) return null;
  const rate = RATES[version][rateIndex];
  const pad = (b[at + 2] >> 1) & 1;
  const mono = ((b[at + 3] >> 6) & 3) === 3;
  const length = Math.floor(((version === 3 ? 144000 : 72000) * kbps) / rate) + pad;
  const side = version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
  return { length, tagOffset: at + 4 + side };
}

function id3v2Size(b: Uint8Array, at: number): number {
  if (b.length < at + 10 || b[at] !== 0x49 || b[at + 1] !== 0x44 || b[at + 2] !== 0x33) return 0;
  const size = (b[at + 6] << 21) | (b[at + 7] << 14) | (b[at + 8] << 7) | b[at + 9];
  const footer = (b[at + 5] & 0x10) ? 10 : 0;
  return 10 + size + footer;
}

function ascii(b: Uint8Array, at: number, n: number): string {
  return String.fromCharCode(...b.subarray(at, at + n));
}

/**
 * Only the audio frames: no ID3v2 tag(s) in front, no ID3v1 tag at the end, and no
 * Xing / Info / VBRI frame. Throws if no mp3 frame is found.
 */
export function audioFrames(file: Uint8Array): Uint8Array {
  let start = 0;
  for (let s = id3v2Size(file, start); s > 0; s = id3v2Size(file, start)) start += s;

  // Skip any junk up to the first frame that is followed by another frame.
  let first = -1;
  for (let i = start; i + 4 <= file.length; i++) {
    const f = frameAt(file, i);
    if (f && (i + f.length === file.length || frameAt(file, i + f.length))) {
      first = i;
      break;
    }
  }
  if (first < 0) throw new Error("no mp3 frames");

  let end = file.length;
  if (end - 128 >= first && ascii(file, end - 128, 3) === "TAG") end -= 128;

  const f = frameAt(file, first)!;
  const tag = ascii(file, f.tagOffset, 4);
  const vbri = ascii(file, first + 36, 4);
  if (tag === "Xing" || tag === "Info" || vbri === "VBRI") first += f.length;

  return file.subarray(first, end);
}

/** The file without its ID3v2 tag(s) in front (for putting our own tag there instead). */
export function withoutId3(file: Uint8Array): Uint8Array {
  let start = 0;
  for (let s = id3v2Size(file, start); s > 0; s = id3v2Size(file, start)) start += s;
  return file.subarray(start);
}

/** One mp3 from several parts of the same format, with one tag in front (or none). */
export function joinMp3(parts: Uint8Array[], tag?: Uint8Array): Uint8Array {
  const pieces = parts.map(audioFrames);
  const out = new Uint8Array((tag?.length ?? 0) + pieces.reduce((n, p) => n + p.length, 0));
  let o = 0;
  if (tag) {
    out.set(tag, 0);
    o = tag.length;
  }
  for (const p of pieces) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
