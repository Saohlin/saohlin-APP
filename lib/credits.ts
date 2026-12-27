/**
 * Credit arithmetic for display. Pure, tested in lib/credits.test.ts. The server
 * computes the same prices again and those are the ones that count.
 */
import type { DictationRules } from './api/credits';

/** What a recording of this length costs: private.stt_price on the server. */
export function dictationPrice(rules: DictationRules | null, seconds: number): number {
  if (!rules?.on) return 0;
  const free = Math.min(seconds, rules.freeSeconds);
  // The free part counts only when all of it still fits into today's.
  const charged = seconds - (free <= rules.freeSecondsLeftToday ? free : 0);
  return rules.credits * Math.ceil(charged / Math.max(rules.blockSeconds, 1));
}

/**
 * May the message that waits for credits be answered now? Only once more credits
 * have arrived than there were when the server refused it, or it would be sent
 * again and again on a balance that is out of date.
 */
export function canAnswerHeld(held: { available: number; needed: number }, available: number): boolean {
  return available >= held.needed && available > held.available;
}
