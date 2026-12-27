/**
 * AI credits: balance, history and prices. Read only; the server holds and charges
 * credits with the work itself (supabase/migrations/20261226100000_credits_ledger.sql).
 */
import { supabase } from '../supabase';

export type Credits = {
  on: boolean;
  /** Everything on the account, also what is held for work in progress. */
  balance: number;
  /** Free to spend now. */
  available: number;
};

export type CreditKind = 'welcome' | 'purchase' | 'refund_reversed' | 'charge' | 'refund' | 'correction';
export type CreditFeature = 'reply' | 'voice' | 'dictation';
export type CreditEntry = {
  id: number;
  kind: CreditKind;
  feature: CreditFeature | null;
  /** Added (positive) or used (negative). */
  amount: number;
  createdAt: string;
};

export const HISTORY_PAGE = 30;

export async function getCredits(): Promise<Credits> {
  const { data, error } = await supabase.rpc('my_credits');
  if (error) throw error;
  return data as Credits;
}

/** Newest first. Pass the last entry's id for the next page. */
export async function getCreditHistory(before: number | null = null): Promise<CreditEntry[]> {
  const { data, error } = await supabase.rpc('my_credit_history', { p_before: before, p_limit: HISTORY_PAGE });
  if (error) throw error;
  return (data ?? []) as CreditEntry[];
}

export type CreditProduct = { productId: string; credits: number };

/** The packs on sale and what each is worth, in the order to show them. */
export async function getCreditProducts(): Promise<CreditProduct[]> {
  const { data, error } = await supabase.from('credit_products').select('product_id, credits').order('position');
  if (error) throw error;
  return (data ?? []).map((r) => ({ productId: r.product_id as string, credits: r.credits as number }));
}

/** What listening to each answer costs now; 0 = already paid, or free. Empty while credits are off. */
export async function getVoicePrices(messageIds: string[]): Promise<Record<string, number>> {
  if (!messageIds.length) return {};
  const { data, error } = await supabase.rpc('voice_prices', { p_message_ids: messageIds.slice(-100) });
  if (error) throw error;
  return (data ?? {}) as Record<string, number>;
}

export type DictationRules =
  | { on: false }
  | {
      on: true;
      credits: number;
      blockSeconds: number;
      /** Free at the start of every recording. */
      freeSeconds: number;
      /** How much of that is left today. */
      freeSecondsLeftToday: number;
      maxSeconds: number;
    };

export async function getDictationRules(): Promise<DictationRules> {
  const { data, error } = await supabase.rpc('dictation_rules');
  if (error) throw error;
  return data as DictationRules;
}
