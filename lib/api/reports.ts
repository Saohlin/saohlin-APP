/**
 * "Nahlásit odpověď": reports one CLAUDIA AI answer. The server copies the stored
 * answer itself; the app sends only its id, the reason and the note, and none of the
 * user's own messages go along.
 */
import { APP_VERSION, PLATFORM } from '../config';
import { supabase } from '../supabase';

export const REPORT_REASONS = ['harmful', 'offensive', 'wrong', 'other'] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** The server's ceiling for the note. */
export const MAX_REPORT_NOTE_CHARS = 1000;

export type ReportOutcome = 'sent' | 'limit' | 'failed';

export async function reportAnswer(messageId: string, reason: ReportReason, note: string): Promise<ReportOutcome> {
  try {
    const { data, error } = await supabase.rpc('report_answer', {
      p_message_id: messageId,
      p_reason: reason,
      p_note: note.trim() || null,
      p_app_version: APP_VERSION,
      p_platform: PLATFORM,
    });
    if (error) return 'failed';
    return (data as { kind?: string } | null)?.kind === 'ok' ? 'sent' : 'limit';
  } catch {
    return 'failed';
  }
}
