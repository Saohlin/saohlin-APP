/**
 * Reads the cards and the card of the day. Cards are read straight from
 * `public.cards` (row rules show published cards only); the daily draw goes
 * through `card_today` / `draw_card`, which keep it to one card per Prague day.
 *
 * Failures are thrown as `CardsError`, with a kind a screen can act on.
 */
import { supabase } from '../../lib/supabase';
import type { Card, CardDraw, CardHistoryItem, CardHistoryPage, CardReading, CardRow } from './types';

const CARD_COLUMNS = 'id, position, name, keywords, quote, message, step, mantra, art_path, updated_at';

/**
 *   offline   no answer from the server (no connection, or the 10 s timeout)
 *   session   signed out or the token expired
 *   notFound  the card is not published (any more)
 *   membership  a new card needs an active membership
 *   unknown   anything else
 */
export type CardsErrorKind = 'offline' | 'session' | 'notFound' | 'membership' | 'unknown';

export class CardsError extends Error {
  constructor(readonly kind: CardsErrorKind) {
    super(kind);
    this.name = 'CardsError';
  }
}

type SupabaseError = { code?: string | null; message?: string | null; name?: string } | null;

export function classify(error: SupabaseError | unknown): CardsErrorKind {
  const e = (error ?? {}) as { code?: string | null; message?: string | null; name?: string };
  const code = e.code ?? '';
  const message = e.message ?? '';
  if (code === 'P0002') return 'notFound';
  if (message.includes('MEMBERSHIP_REQUIRED')) return 'membership';
  if (code === '42501' || code === 'PGRST301' || code === '401') return 'session';
  // supabase-js reports a failed or aborted fetch with no SQLSTATE.
  if (!code || e.name === 'AbortError' || /network|fetch|abort|timed? ?out/i.test(message)) return 'offline';
  return 'unknown';
}

/** Public URL of an artwork path. Every upload has a new file name, so a URL never changes content. */
export function artUrl(path: string | null): string | null {
  if (!path) return null;
  return supabase.storage.from('card-art').getPublicUrl(path).data.publicUrl;
}

function toCard(row: CardRow): Card {
  return {
    id: row.id,
    position: row.position,
    name: row.name,
    keywords: row.keywords ?? [],
    quote: row.quote,
    message: row.message,
    step: row.step,
    mantra: row.mantra,
    artUrl: artUrl(row.art_path),
    updatedAt: row.updated_at,
  };
}

async function run<T>(request: () => PromiseLike<{ data: unknown; error: SupabaseError }>): Promise<T> {
  let res: { data: unknown; error: SupabaseError };
  try {
    res = await request();
  } catch (e) {
    throw new CardsError(classify(e));
  }
  if (res.error) throw new CardsError(classify(res.error));
  return res.data as T;
}

/** The whole published deck, in deck order. */
export async function listPublishedCards(): Promise<Card[]> {
  const rows = await run<CardRow[] | null>(() =>
    supabase.from('cards').select(CARD_COLUMNS).eq('status', 'published').order('position'),
  );
  return (rows ?? []).map(toCard);
}

/** One published card. Throws `notFound` when it is a draft, deleted or unknown. */
export async function getCard(id: string): Promise<Card> {
  const row = await run<CardRow | null>(() =>
    supabase.from('cards').select(CARD_COLUMNS).eq('id', id).eq('status', 'published').maybeSingle(),
  );
  if (!row) throw new CardsError('notFound');
  return toCard(row);
}

/** Today's draw, or null when the user has not drawn yet today. */
export async function getTodayDraw(): Promise<CardDraw | null> {
  return (await run<CardDraw | null>(() => supabase.rpc('card_today'))) ?? null;
}

/**
 * Draws a card for today. If the user already drew today, that draw comes back
 * (`isNew: false`) whichever card was tapped.
 */
export function drawCard(cardId: string): Promise<CardDraw> {
  return run<CardDraw>(() => supabase.rpc('draw_card', { p_card_id: cardId }));
}

/**
 * "Chci svůj výklad od CLAUDIA AI": opens (or reopens) the conversation about
 * a draw. The card's meaning stays on the server; the app sends no card text.
 * A refused reading (AI paused, no replies left) changes nothing.
 */
export async function startReading(drawId: string): Promise<CardReading> {
  const res = await run<{ kind: 'ok'; conversationId: string } | { kind: 'limit'; code: string }>(() =>
    supabase.rpc('card_reading', { p_draw_id: drawId }),
  );
  if (res.kind === 'ok') return res;
  return { kind: 'limit', code: res.code === 'PAYWALL' ? 'PAYWALL' : 'AI_PAUSED' };
}

export const HISTORY_PAGE = 30;

type DrawRow = {
  id: string;
  card_id: string | null;
  card_name: string;
  draw_day: string;
  drawn_at: string;
  conversation_id: string | null;
  // Row rules show published cards only: null for a card unpublished since.
  cards: { art_path: string | null } | null;
};

/**
 * The user's own draws, newest first, a page at a time. Pass the previous
 * page's `nextCursor` (a `drawn_at`) to continue. Row rules return only the
 * signed-in user's draws.
 */
export async function listDraws(before: string | null = null): Promise<CardHistoryPage> {
  const rows = await run<DrawRow[] | null>(() => {
    let q = supabase
      .from('card_draws')
      .select('id, card_id, card_name, draw_day, drawn_at, conversation_id, cards(art_path)')
      .order('drawn_at', { ascending: false })
      .limit(HISTORY_PAGE);
    if (before) q = q.lt('drawn_at', before);
    return q;
  });
  const items: CardHistoryItem[] = (rows ?? []).map((r) => ({
    id: r.id,
    cardId: r.card_id,
    cardName: r.card_name,
    drawDay: r.draw_day,
    drawnAt: r.drawn_at,
    conversationId: r.conversation_id,
    artUrl: artUrl(r.cards?.art_path ?? null),
  }));
  const last = items[items.length - 1];
  return { items, nextCursor: items.length === HISTORY_PAGE && last ? last.drawnAt : null };
}
