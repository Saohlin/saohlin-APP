import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, View } from 'react-native';

import { useI18n, type Dictionary, type Path } from '../../i18n';
import { MAX_REPORT_NOTE_CHARS, REPORT_REASONS, reportAnswer, type ReportReason } from '../../lib/api/reports';
import { Chip, InlineMessage, LiquidButton, Sheet, Text, TextArea } from '../ui';

const REASON: Record<ReportReason, Path<Dictionary>> = {
  harmful: 'report.reasonHarmful',
  offensive: 'report.reasonOffensive',
  wrong: 'report.reasonWrong',
  other: 'report.reasonOther',
};

/**
 * Reporting a CLAUDIA AI answer without leaving the chat (Google Play asks for this
 * for AI content). Says plainly what is sent: that answer and the note, nothing else.
 */
export function ReportSheet({
  messageId,
  onClose,
  onSent,
}: {
  /** The answer being reported; null closes the sheet. */
  messageId: string | null;
  onClose: () => void;
  onSent: (messageId: string) => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<'limit' | 'failed' | null>(null);

  // Every answer starts with an empty form.
  useEffect(() => {
    setReason(null);
    setNote('');
    setProblem(null);
  }, [messageId]);

  const send = async () => {
    if (!messageId || !reason || sending) return;
    setSending(true);
    setProblem(null);
    const outcome = await reportAnswer(messageId, reason, note);
    setSending(false);
    if (outcome === 'sent') onSent(messageId);
    else setProblem(outcome);
  };

  return (
    <Sheet visible={messageId !== null} onClose={onClose} title={t('report.title')}>
      {/* The sheet is its own window, so it lifts itself above the keyboard. */}
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Text variant="caption">{t('report.question')}</Text>
        <View className="gap-xs pt-sm">
          {REPORT_REASONS.map((r) => (
            <Chip key={r} label={t(REASON[r])} selected={reason === r} disabled={sending} onPress={() => setReason(r)} />
          ))}
        </View>
        <TextArea
          value={note}
          onChangeText={setNote}
          placeholder={t('report.note')}
          maxLength={MAX_REPORT_NOTE_CHARS}
          minHeight={84}
          disabled={sending}
          className="pt-sm"
        />
        <Text variant="caption" tone="tertiary" className="pt-sm">
          {t('report.privacy')}
        </Text>
        {problem ? <InlineMessage message={t(problem === 'limit' ? 'report.limit' : 'report.failed')} className="pt-xs" /> : null}
        <View className="pt-md">
          <LiquidButton title={t('report.send')} onPress={() => void send()} disabled={!reason} loading={sending} />
        </View>
      </KeyboardAvoidingView>
    </Sheet>
  );
}
