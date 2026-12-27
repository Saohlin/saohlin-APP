/**
 *   deno test --unstable-sloppy-imports --no-check --config supabase/functions/deno.json lib/credits.test.ts
 */
import { deepStrictEqual as eq } from 'node:assert';

import { canAnswerHeld, dictationPrice } from './credits';

const rules = { on: true as const, credits: 10, blockSeconds: 300, freeSeconds: 120, freeSecondsLeftToday: 3600, maxSeconds: 600 };

Deno.test('dictation: the same prices as the server (29_credits_dictation.test.sql)', () => {
  eq([0, 120, 121, 420, 421, 600].map((s) => dictationPrice(rules, s)), [0, 0, 10, 10, 20, 20]);
});

Deno.test("dictation: today's free time is used up, so the whole recording counts", () => {
  const used = { ...rules, freeSecondsLeftToday: 60 };
  eq([0, 30, 60, 61, 300, 301].map((s) => dictationPrice(used, s)), [0, 0, 0, 10, 10, 20]);
});

Deno.test('dictation: free while credits are off or the rules are not loaded', () => {
  eq([dictationPrice({ on: false }, 600), dictationPrice(null, 600)], [0, 0]);
});

Deno.test('a held message is answered only when credits have arrived', () => {
  const held = { available: 5, needed: 10 };
  eq([5, 9, 10, 405].map((a) => canAnswerHeld(held, a)), [false, false, true, true]);
  // The server refused although the phone thinks there is enough: never in a loop.
  eq(canAnswerHeld({ available: 20, needed: 10 }, 20), false);
});
