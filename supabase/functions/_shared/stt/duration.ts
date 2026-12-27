// How long a recording really is, read from the file. With credits a dictation is paid by
// its length, and the length the phone sends could be changed by a modified app.
//
// The app records AAC in an .m4a (mono, 48 kbit/s): lib/chat/useDictation.ts.

/** The app's own bit rate, for a file whose length cannot be read. */
const APP_BITS_PER_SECOND = 48_000;
/** Speech from a phone never comes near this; a length that implies it is not the real one. */
const MAX_BITS_PER_SECOND = 200_000;

/** Seconds from the movie header (moov/mvhd) and the track headers (moov/trak/mdia/mdhd) of an mp4; null when there is none. */
export function mp4Seconds(file: Uint8Array): number | null {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let best: number | null = null;
  const walk = (from: number, to: number, depth: number) => {
    let at = from;
    for (let n = 0; at + 8 <= to && n < 1000; n++) {
      let size = v.getUint32(at);
      const type = String.fromCharCode(file[at + 4], file[at + 5], file[at + 6], file[at + 7]);
      let head = 8;
      if (size === 1) {               // 64-bit size
        if (at + 16 > to) return;
        size = Number(v.getBigUint64(at + 8));
        head = 16;
      } else if (size === 0) size = to - at;   // to the end of the file
      if (size < head || at + size > to) return;
      const body = at + head;
      if (type === "mvhd" || type === "mdhd") {
        const long = file[body] === 1;          // version 1: 64-bit times
        const scaleAt = body + (long ? 20 : 12);
        if (scaleAt + (long ? 12 : 8) <= at + size) {
          const scale = v.getUint32(scaleAt);
          const duration = long ? Number(v.getBigUint64(scaleAt + 4)) : v.getUint32(scaleAt + 4);
          const unknown = !long && duration === 0xffffffff;
          if (scale > 0 && duration > 0 && !unknown) best = Math.max(best ?? 0, duration / scale);
        }
      } else if (depth < 4 && (type === "moov" || type === "trak" || type === "mdia")) walk(body, at + size, depth + 1);
      at += size;
    }
  };
  walk(0, file.length, 0);
  return best;
}

/**
 * Whole seconds to count, rounded down (2:00.4 is 2:00, as the phone showed it), at least 1.
 * From the file; when it cannot be read or cannot be true, the longer of what the phone
 * says and what the size means at the app's bit rate.
 */
export function measuredSeconds(file: Uint8Array, claimed: number): number {
  const read = mp4Seconds(file);
  const bits = file.length * 8;
  const s = read !== null && bits / read <= MAX_BITS_PER_SECOND ? read : Math.max(claimed, bits / APP_BITS_PER_SECOND);
  return Math.max(1, Math.floor(s));
}

/** The recording's fingerprint: the same bytes give the same key, whatever the upload is called. */
export async function recordingKey(file: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", file as BufferSource));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}
