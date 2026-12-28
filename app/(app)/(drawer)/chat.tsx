import { useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, Linking, ScrollView, View, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';

import { useSession } from '../../../auth';
import { ReportSheet } from '../../../components/chat/ReportSheet';
import { SharedEntryCard } from '../../../components/journal';
import {
  AnswerMarks,
  Banner,
  ChatBubble,
  ChatComposer,
  CreditsPill,
  CrisisCard,
  Dialog,
  DictationBar,
  VoiceRecorder,
  InlineMessage,
  LimitReachedState,
  ListRow,
  MessageFailed,
  Screen,
  SecondaryButton,
  Sheet,
  Text,
  TextArea,
  TextButton,
  Toast,
  TopBar,
  TrialCounter,
  TypingIndicator,
  type CrisisLine,
  type Tone,
} from '../../../components/ui';
import { useI18n, type Dictionary, type Path } from '../../../i18n';
import { crisisResources } from '../../../lib/api/chat';
import { getDictationRules, getVoicePrices, type DictationRules } from '../../../lib/api/credits';
import { sttAvailable } from '../../../lib/api/stt';
import { ttsAvailable, type TtsErrorCode } from '../../../lib/api/tts';
import { JournalError, saveMessage } from '../../../lib/api/journal';
import { copyText } from '../../../lib/clipboard';
import { canAnswerHeld, dictationPrice } from '../../../lib/credits';
import type { Notice, UiMessage } from '../../../lib/chat/reducer';
import { useChat } from '../../../lib/chat/useChat';
import { uuidv4 } from '../../../lib/chat/uuid';
import { limitCopy } from '../../../lib/journal/copy';
import { journalStore } from '../../../lib/journal/store';
import { MAX_NOTE_CHARS } from '../../../lib/api/marks';
import { useAnswerMarks } from '../../../lib/chat/useAnswerMarks';
import { dictationInstalled, MAX_SECONDS, useDictation, WARN_BEFORE_SECONDS, type DictationProblem } from '../../../lib/chat/useDictation';
import { replyAudioInstalled, useReplyAudio, type ListenPhase } from '../../../lib/chat/useReplyAudio';

/** The thinking copy changes after this long without a first sentence. */
const THINKING_LONG_MS = 4000;
/** Auto-scroll follows the reply only while the user is this close to the bottom. */
const FOLLOW_SLACK = 80;
/** The server rejects longer messages (limits.message_max_chars). */
const MAX_MESSAGE_CHARS = 4000;
/** A dictated message may be longer (limits.voice_message_max_chars): ten minutes of speech. */
const MAX_VOICE_MESSAGE_CHARS = 10000;

/** What to tell the user when a voice message did not become text. `denied` has its own dialog. */
/** Voice replies: the message for each problem (docs/voice/VOICE_REPLIES.md 5.4). */
const LISTEN_PROBLEM: Record<Exclude<TtsErrorCode, 'NO_CREDITS'>, Path<Dictionary>> = {
  DAILY_LIMIT: 'chat.listenDailyLimit',
  RATE_LIMITED: 'chat.listenBusy',
  TTS_BUSY: 'chat.listenBusy',
  PART_NOT_READY: 'chat.listenBusy',
  OFFLINE: 'chat.listenOffline',
  NOT_AVAILABLE: 'chat.listenUnavailable',
  TTS_QUOTA: 'chat.listenUnavailable',
  AI_PAUSED: 'chat.listenUnavailable',
  TOO_LONG: 'chat.listenTooLong',
  NOT_FOUND: 'chat.listenFailed',
  TTS_FAILED: 'chat.listenFailed',
  INVALID_INPUT: 'chat.listenFailed',
  UNAUTHENTICATED: 'chat.listenFailed',
};

const VOICE_PROBLEM: Partial<Record<DictationProblem, Path<Dictionary>>> = {
  tooShort: 'chat.voiceTooShort',
  NO_SPEECH: 'chat.voiceNoSpeech',
  STT_FAILED: 'chat.voiceFailed',
  INVALID_INPUT: 'chat.voiceFailed',
  UNAUTHENTICATED: 'chat.errorSession',
  OFFLINE: 'chat.voiceOffline',
  DAILY_LIMIT: 'chat.voiceDailyLimit',
  TOO_LONG: 'chat.voiceTooLong',
  NOT_AVAILABLE: 'chat.voiceUnavailable',
  micFailed: 'chat.voiceMicFailed',
  RATE_LIMITED: 'chat.voiceRateLimited',
  AI_PAUSED: 'chat.voiceAiPaused',
};

/**
 * Chat with CLAUDIA AI (screens 12 to 22). The first reply is often a
 * question, and reply length varies a lot by mode, so the layout must not
 * assume long answers. Opened with `?c=<conversationId>` it reads and
 * continues a past conversation.
 *
 * `?opener=journal` arrives with a conversation that was just opened on a
 * shared journal entry: the first line is sent for the user, so CLAUDIA AI
 * answers the entry without them having to type. The entry itself is never
 * sent from here; the server reads it.
 *
 * `?opener=card&card=<name>` arrives the same way from a drawn card
 * ("Chci svůj výklad od CLAUDIA AI"): the request for the reading is sent
 * for the user, and the server adds the card and its meaning.
 *
 * A long press on a message offers "save to journal": the server copies the
 * stored message, so no text travels back from the phone.
 */
export default function Chat() {
  const { t, tp } = useI18n();
  const router = useRouter();
  const navigation = useNavigation();
  const { c, opener, card: cardName } = useLocalSearchParams<{ c?: string; opener?: string; card?: string }>();
  const { profile, entitlement, credits, refresh, setCreditsLeft, tester, session } = useSession();

  const [draft, setDraft] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [toast, setToast] = useState<{ tone: Tone; message: string } | null>(null);
  const hideToast = useCallback(() => setToast(null), []);
  /** Testing mode (C6): the answer whose note is being written, and the draft. */
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteSaving, setNoteSaving] = useState(false);
  const marksFailed = useCallback(() => setToast({ tone: 'error', message: t('marks.failed') }), [t]);
  /** For controls whose feature is not built yet (voice input, listening to a reply). */
  const [soon, setSoon] = useState(false);
  const inProgress = useCallback(() => setSoon(true), []);
  const closeSoon = useCallback(() => setSoon(false), []);
  /** The message whose menu is open. */
  const [picked, setPicked] = useState<UiMessage | null>(null);
  const [thinkingLong, setThinkingLong] = useState(false);
  const [storedCrisis, setStoredCrisis] = useState<CrisisLine[]>([]);

  const chat = useChat({ conversationId: c ?? null, onPaywall: () => router.push('/paywall'), onCredits: setCreditsLeft });
  const { state } = chat;

  /** The answer whose report is being written, and those already reported. */
  const [reporting, setReporting] = useState<string | null>(null);
  const [reported, setReported] = useState<ReadonlySet<string>>(new Set());

  /** Too few credits to listen or to transcribe: a dialog with the way to more. */
  const [needCredits, setNeedCredits] = useState<'voice' | 'dictation' | null>(null);

  // Voice messages (docs/voice/VOICE_INPUT_PLAN.md): the text lands in the box,
  // the user checks it and sends it. Off ("Připravujeme") until the server says
  // this account may dictate (stt.access: testers first, then everyone).
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  useEffect(() => {
    // An app build without the recorder keeps "Připravujeme", whatever the account may do.
    if (!dictationInstalled) return;
    let live = true;
    void sttAvailable().then((ok) => live && setVoiceAvailable(ok)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  /** The draft came (at least partly) from dictation: sent as `voice`, with the longer limit. */
  const [voiceUsed, setVoiceUsed] = useState(false);
  const dictation = useDictation((text) => {
    setDraft((d) => (d.trim() ? `${d.trimEnd()} ${text}` : text));
    setVoiceUsed(true);
    // Credits: the recording may have cost some, and used up some of today's free time.
    if (credits.on) {
      void refresh().catch(() => {});
      void loadRules();
    }
  });
  const [rules, setRules] = useState<DictationRules | null>(null);
  const loadRules = useCallback(async () => setRules(await getDictationRules().catch(() => null)), []);
  useEffect(() => {
    if (credits.on && voiceAvailable) void loadRules();
  }, [credits.on, voiceAvailable, loadRules]);
  const recordingPrice = dictationPrice(rules, dictation.seconds);
  const recordingNote = !rules?.on
    ? undefined
    : recordingPrice > 0
      ? t('chat.voicePrice', { credits: tp('credits.count', recordingPrice) })
      : t('chat.voiceFree', {
          minutes: Math.round(rules.freeSeconds / 60),
          credits: tp('credits.count', rules.credits),
          block: Math.round(rules.blockSeconds / 60),
        });
  const [micDenied, setMicDenied] = useState(false);
  const { problem: voiceProblem, dismissProblem } = dictation;
  useEffect(() => {
    if (!voiceProblem) return;
    if (voiceProblem === 'denied') setMicDenied(true);
    else if (voiceProblem === 'NO_CREDITS') setNeedCredits('dictation');
    else {
      const key = VOICE_PROBLEM[voiceProblem];
      if (key) setToast({ tone: 'warning', message: t(key) });
    }
    // `interrupted` needs no message: the bar above the composer offers the saved recording.
    if (voiceProblem !== 'interrupted') dismissProblem();
  }, [voiceProblem, dismissProblem, t]);
  // Voice replies (docs/voice/VOICE_REPLIES.md): the speaker under an answer plays it in
  // Claudia's voice. "Připravujeme" until the server says this account may listen
  // (tts.access: testers first, then everyone) and the build has the audio module.
  const [listenAvailable, setListenAvailable] = useState(false);
  useEffect(() => {
    if (!replyAudioInstalled) return;
    let live = true;
    void ttsAvailable().then((ok) => live && setListenAvailable(ok)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const replyAudio = useReplyAudio((code) => {
    if (code === 'NO_CREDITS') setNeedCredits('voice');
    else setToast({ tone: code === 'DAILY_LIMIT' || code === 'OFFLINE' ? 'warning' : 'error', message: t(LISTEN_PROBLEM[code]) });
  });
  const { stop: stopListening } = replyAudio;
  // Another conversation: the answer being read belongs to the old one.
  useEffect(() => {
    stopListening();
  }, [state.conversationId, stopListening]);
  // What the first listen of each answer costs, shown under the answer before the tap.
  const [voicePrices, setVoicePrices] = useState<Record<string, number>>({});
  const pricesAsked = useRef(new Set<string>());
  useEffect(() => {
    if (!credits.on || !listenAvailable) return;
    const ids = state.messages
      .filter((m) => m.role === 'assistant' && m.status === 'done' && m.id && !pricesAsked.current.has(m.id))
      .map((m) => m.id!);
    if (!ids.length) return;
    ids.forEach((id) => pricesAsked.current.add(id));
    void getVoicePrices(ids)
      .then((p) => setVoicePrices((prev) => ({ ...prev, ...p })))
      // Asked again with the next answer; the server never charges more than it shows here.
      .catch(() => ids.forEach((id) => pricesAsked.current.delete(id)));
  }, [credits.on, listenAvailable, state.messages]);
  // Once it plays it is paid for, and stays free.
  const playingId = replyAudio.state.phase === 'playing' ? replyAudio.state.messageId : null;
  useEffect(() => {
    if (!playingId || !voicePrices[playingId]) return;
    setVoicePrices((prev) => ({ ...prev, [playingId]: 0 }));
    void refresh().catch(() => {});
  }, [playingId, voicePrices, refresh]);

  const listenTo = useCallback(
    (m: UiMessage) => {
      if (!listenAvailable) return inProgress();
      if (m.id) replyAudio.toggle(m.id);
    },
    [listenAvailable, inProgress, replyAudio],
  );
  const listenPhase = (m: UiMessage): ListenPhase =>
    m.id && replyAudio.state.messageId === m.id ? replyAudio.state.phase : 'idle';

  const onMic = () => {
    if (!voiceAvailable) return inProgress();
    if (dictation.phase === 'recording') void dictation.stop();
    else if (dictation.phase === 'idle') {
      // Dictation and a reply being read never run together.
      stopListening();
      void dictation.start();
    }
  };

  // Testing mode (C6): finished answers carry the four marks on tester accounts.
  const answerIds = useMemo(
    () => (tester ? state.messages.filter((m) => m.role === 'assistant' && m.status === 'done' && m.id).map((m) => m.id!) : []),
    [tester, state.messages],
  );
  const marks = useAnswerMarks({ enabled: tester, userId: session?.userId, answerIds, onError: marksFailed });
  const marksFor = (m: UiMessage): ReactNode => {
    if (!tester || m.role !== 'assistant' || m.status !== 'done' || !m.id) return undefined;
    const id = m.id;
    const current = marks.get(id);
    return (
      <AnswerMarks
        marks={current.marks}
        note={current.note}
        onToggle={(mark) => marks.toggle(id, mark)}
        onNote={() => {
          setNoteDraft(current.note ?? '');
          setNoteFor(id);
        }}
      />
    );
  };
  const saveNote = async () => {
    if (!noteFor) return;
    setNoteSaving(true);
    const ok = await marks.setNote(noteFor, noteDraft.slice(0, MAX_NOTE_CHARS));
    setNoteSaving(false);
    if (ok) {
      setNoteFor(null);
      setToast({ tone: 'success', message: t('marks.saved') });
    }
  };

  // Capitalise only the first letter; names like `van der Berg` must stay as typed.
  // The greeting uses the name the user typed, never a derived vocative.
  const typed = profile?.displayName?.trim() || '';
  const name = typed ? typed.charAt(0).toUpperCase() + typed.slice(1) : '';

  // The thinking copy changes at 4 s.
  useEffect(() => {
    if (state.phase !== 'thinking' && state.phase !== 'sending') {
      setThinkingLong(false);
      return;
    }
    const timer = setTimeout(() => setThinkingLong(true), THINKING_LONG_MS);
    return () => clearTimeout(timer);
  }, [state.phase]);

  // Nothing interrupts a message in flight: the drawer waits for done.
  useEffect(() => {
    navigation.setOptions({ swipeEnabled: !chat.busy });
  }, [navigation, chat.busy]);

  // A limit the server did not store hands the text back to the composer.
  useEffect(() => {
    if (state.restoreDraft) {
      setDraft((d) => d || state.restoreDraft!);
      chat.draftRestored();
    }
  }, [state.restoreDraft, chat]);

  // Back from the paywall: re-read the membership; if it is active, answer the held message in place.
  const waiting = state.notice?.kind === 'paywall' || state.notice?.kind === 'noCredits' ? state.notice : null;
  const heldId = waiting?.userMessageId || null;
  useFocusEffect(
    useCallback(() => {
      if (heldId || credits.on) void refresh().catch(() => {});
    }, [heldId, credits.on, refresh]),
  );
  useEffect(() => {
    if (!heldId || !waiting) return;
    const ready = waiting.kind === 'paywall' ? entitlement.active : canAnswerHeld(waiting, credits.available);
    if (ready) chat.resume(heldId);
  }, [heldId, waiting, entitlement.active, credits.available, chat]);

  // A reopened conversation that held a crisis card shows the lines again.
  const hasCrisisEvent = state.messages.some((m) => m.eventKind === 'crisis_resources');
  useEffect(() => {
    if (hasCrisisEvent) void crisisResources().then(setStoredCrisis).catch(() => {});
  }, [hasCrisisEvent]);
  // Out of credits: help in a crisis is one tap away and never costs anything.
  const outOfCredits = state.notice?.kind === 'noCredits';
  const [showHelp, setShowHelp] = useState(false);
  useEffect(() => {
    setShowHelp(false);
    if (outOfCredits) void crisisResources().then(setStoredCrisis).catch(() => {});
  }, [outOfCredits]);

  // Screen readers hear a reply once, when it is complete, not sentence by sentence.
  const lastMessage = state.messages[state.messages.length - 1];
  const completedReply = lastMessage?.role === 'assistant' && lastMessage.status === 'done' && state.phase === 'idle' ? lastMessage : null;
  const announced = useRef<string | null>(null);
  useEffect(() => {
    if (completedReply && state.inFlight === null && announced.current !== completedReply.key && completedReply.key.startsWith('reply:')) {
      announced.current = completedReply.key;
      AccessibilityInfo.announceForAccessibility(`${t('brand.ai')}: ${completedReply.text}`);
    }
  }, [completedReply, state.inFlight, t]);

  // Auto-scroll follows the reply unless the user has scrolled up to read.
  const scroll = useRef<ScrollView>(null);
  const atBottom = useRef(true);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
    atBottom.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - FOLLOW_SLACK;
    if (contentOffset.y < 40 && state.hasMore && !state.loading) void chat.loadOlder();
  };

  const onSend = () => {
    if (chat.send(draft, voiceUsed ? 'voice' : 'text')) {
      setDraft('');
      atBottom.current = true;
    }
  };
  // An emptied box starts over as a typed message.
  useEffect(() => {
    if (!draft.trim()) setVoiceUsed(false);
  }, [draft]);

  // From the copy glyph under a reply: the glyph itself confirms, so no toast.
  const copyQuietly = (text: string) => void copyText(text);
  // From the long-press menu, where there is no glyph to change.
  const onCopy = async (text: string) => {
    if (await copyText(text)) setToast({ tone: 'success', message: t('chat.copied') });
  };

  // A conversation just opened on a shared entry: say the first line once.
  const openerSent = useRef<string | null>(null);
  useEffect(() => {
    if ((opener !== 'journal' && opener !== 'card') || !c || openerSent.current === c) return;
    if (state.conversationId !== c || state.loading || chat.busy) return;
    openerSent.current = c;
    router.setParams({ opener: undefined, card: undefined });
    const spoken = state.messages.some((m) => m.role === 'user');
    if (spoken) return;
    const line =
      opener === 'journal'
        ? state.messages.some((m) => m.eventKind === 'journal_shared') && t('journal.shareOpener')
        : state.messages.some((m) => m.eventKind === 'guide_drawn') &&
          (cardName ? t('cards.readingOpener', { name: cardName }) : t('cards.readingOpenerPlain'));
    if (line && chat.send(line)) atBottom.current = true;
  }, [opener, cardName, c, state.conversationId, state.loading, state.messages, chat, router, t]);

  // One id per message, kept across retries: saving the same message twice is one entry.
  const saveIds = useRef(new Map<string, string>());
  const saving = useRef(false);
  const onSaveToJournal = async (m: UiMessage) => {
    if (!m.id || saving.current) return;
    saving.current = true;
    const messageId = m.id;
    if (!saveIds.current.has(messageId)) saveIds.current.set(messageId, uuidv4());
    try {
      const res = await saveMessage(messageId, saveIds.current.get(messageId)!);
      if (res.kind === 'ok') {
        // The Deník screen re-reads on its next visit.
        journalStore.changed();
        setToast({ tone: 'success', message: t('journal.savedFromChat') });
      } else {
        setToast({ tone: 'warning', message: t(limitCopy(res)) });
      }
    } catch (e) {
      const kind = e instanceof JournalError ? e.kind : 'unknown';
      setToast(
        kind === 'consent'
          ? { tone: 'warning', message: t('journal.consentRequired') }
          : kind === 'offline'
            ? { tone: 'warning', message: t('journal.actionOffline') }
            : { tone: 'error', message: t('journal.saveMessageFailed') },
      );
    } finally {
      saving.current = false;
    }
  };

  const trialRemaining = state.trialRemaining ?? entitlement.trialRemaining;
  const empty = state.messages.length === 0 && !state.loading;
  const showTrial = !entitlement.active && trialRemaining > 0;
  const lastUserKey = [...state.messages].reverse().find((m) => m.role === 'user')?.key;

  return (
    <Screen
      padded={false}
      avoidKeyboard
      footer={
        <View className="px-gutter">
          {dictation.phase === 'idle' ? (
            <>
              {/* Only a kept recording waiting for another try shows here now. */}
              <DictationBar
                phase="idle"
                seconds={0}
                maxSeconds={MAX_SECONDS}
                warnBeforeSeconds={WARN_BEFORE_SECONDS}
                hasPending={dictation.hasPending}
                onCancel={() => void dictation.cancel()}
                onRetry={dictation.retry}
              />
              <ChatComposer
                value={draft}
                onChangeText={setDraft}
                onSend={onSend}
                sendDisabled={chat.busy}
                maxLength={voiceUsed ? MAX_VOICE_MESSAGE_CHARS : MAX_MESSAGE_CHARS}
                onMic={onMic}
              />
            </>
          ) : (
            // While recording or transcribing, the recorder takes the composer's place.
            // The draft stays in state and is back when it closes, with the new text added.
            <VoiceRecorder
              phase={dictation.phase}
              seconds={dictation.seconds}
              levels={dictation.levels}
              maxSeconds={MAX_SECONDS}
              warnBeforeSeconds={WARN_BEFORE_SECONDS}
              onDone={() => void dictation.stop()}
              onCancel={() => void dictation.cancel()}
              note={recordingNote}
            />
          )}
        </View>
      }
      // The chat keeps a plain header: no veil, and messages stop below it.
      pinHeader={false}
      header={
        <>
          <TopBar
            menu
            menuDisabled={chat.busy}
            title={t('nav.chat')}
            action="more"
            actionVariant="plain"
            actionLabel={t('a11y.more')}
            onActionPress={() => setMenuOpen(true)}
          />
          {showTrial ? (
            <TrialCounter
              remaining={trialRemaining}
              total={entitlement.trialTotal}
              className="mt-xxs"
              onPress={() => router.push('/paywall')}
            />
          ) : null}
          {credits.on ? (
            <CreditsPill available={credits.available} onPress={() => router.push('/wallet')} className="mt-xxs" />
          ) : null}
        </>
      }>
      <ScrollView
        ref={scroll}
        className="flex-1 px-gutter"
        // Top padding keeps the first item off the header and the free-replies pill.
        contentContainerClassName="gap-lg pt-sm pb-md"
        onScroll={onScroll}
        scrollEventThrottle={100}
        keyboardShouldPersistTaps="handled"
        onContentSizeChange={() => {
          if (atBottom.current) scroll.current?.scrollToEnd({ animated: true });
        }}>
        {empty ? (
          <View className="items-center gap-xxs pb-xl pt-xl">
            <Text variant="greeting" center>
              {name ? t('chat.greeting', { name }) : t('chat.title')}
            </Text>
            <Text variant="caption" tone="default" center>
              {t('chat.prompt')}
            </Text>
          </View>
        ) : null}

        {state.hasMore ? (
          <TextButton title={t('chat.loadOlder')} onPress={() => void chat.loadOlder()} className="self-center" />
        ) : null}

        {state.messages.map((m) => (
          <MessageView
            key={m.key}
            m={m}
            userLabel={profile?.displayName}
            crisisLines={storedCrisis}
            onRetry={
              m.role === 'user' && m.status === 'failed' && m.key === lastUserKey && canRetry(state.notice)
                ? () => chat.retry(m.key)
                : undefined
            }
            failedMessage={t(failureCopy(state.notice, !!m.id))}
            heldMessage={t(credits.on ? 'chat.heldCredits' : 'chat.held')}
            // A conversation opened again: the notice is gone, the message still waits.
            onResume={
              m.status === 'held' && !heldId && !chat.busy && m.id && m.key === lastUserKey && (credits.on || entitlement.active)
                ? () => chat.resume(m.id!)
                : undefined
            }
            onCopy={copyQuietly}
            onListen={() => listenTo(m)}
            listen={listenPhase(m)}
            listenPrice={m.id ? voicePrices[m.id] : undefined}
            onMenu={setPicked}
            onReport={m.id ? () => setReporting(m.id!) : undefined}
            reported={!!m.id && reported.has(m.id)}
            onOpenEntry={(id) => router.push({ pathname: '/journal/[id]', params: { id } })}
            footer={marksFor(m)}
          />
        ))}

        {state.phase === 'sending' || state.phase === 'thinking' ? (
          <TypingIndicator label={thinkingLong ? t('chat.thinkingLong') : undefined} />
        ) : null}

        {state.crisis ? <CrisisCard lines={state.crisis} /> : null}

        <NoticeView
          notice={state.notice}
          onPaywall={() => router.push('/paywall')}
          onBuy={() => router.push('/wallet/buy')}
          onSettings={() => router.push('/settings')}
          onUndo={(id) => void chat.undoClear(id)}
          onDismiss={chat.dismissNotice}
        />
        {outOfCredits && storedCrisis.length ? (
          showHelp ? (
            <CrisisCard lines={storedCrisis} />
          ) : (
            <TextButton title={t('chat.helpNow')} onPress={() => setShowHelp(true)} className="self-center" />
          )
        ) : null}
      </ScrollView>

      <View className="px-gutter">
        <Toast visible={!!toast} tone={toast?.tone} message={toast?.message ?? ''} onHide={hideToast} />
      </View>

      <Dialog
        visible={micDenied}
        onClose={() => setMicDenied(false)}
        title={t('chat.voiceDeniedTitle')}
        message={t('chat.voiceDeniedMessage')}
        confirmLabel={t('chat.voiceOpenSettings')}
        onConfirm={() => {
          setMicDenied(false);
          void Linking.openSettings();
        }}
      />

      <Dialog
        visible={needCredits !== null}
        onClose={() => setNeedCredits(null)}
        title={t('chat.needCreditsTitle')}
        message={t(needCredits === 'dictation' ? 'chat.needCreditsDictation' : 'chat.needCreditsVoice')}
        confirmLabel={t('credits.buy')}
        cancelLabel={t('common.close')}
        onConfirm={() => {
          setNeedCredits(null);
          router.push('/wallet/buy');
        }}
      />

      <Dialog
        single
        visible={soon}
        onClose={closeSoon}
        title={t('common.inProgressTitle')}
        message={t('common.inProgress')}
        confirmLabel={t('common.understood')}
        onConfirm={closeSoon}
      />

      <Sheet visible={!!picked} onClose={() => setPicked(null)} title={t('journal.messageActions')}>
        <ListRow
          icon="copy"
          title={t('chat.copy')}
          showChevron={false}
          onPress={() => {
            const m = picked;
            setPicked(null);
            if (m) void onCopy(m.text);
          }}
        />
        <ListRow
          icon="bookmark"
          title={t('journal.saveToJournal')}
          showChevron={false}
          onPress={() => {
            const m = picked;
            setPicked(null);
            if (m) void onSaveToJournal(m);
          }}
        />
      </Sheet>

      <ReportSheet
        messageId={reporting}
        onClose={() => setReporting(null)}
        onSent={(id) => {
          setReporting(null);
          setReported((prev) => new Set(prev).add(id));
          setToast({ tone: 'success', message: t('report.thanks') });
        }}
      />

      <Sheet visible={menuOpen} onClose={() => setMenuOpen(false)} title={t('nav.chat')}>
        <ListRow
          icon="plus"
          title={t('chat.newConversation')}
          showChevron={false}
          disabled={chat.busy}
          onPress={() => {
            router.setParams({ c: undefined });
            chat.startNew();
            setDraft('');
            setMenuOpen(false);
          }}
        />
        <ListRow
          icon="clock"
          title={t('chat.history')}
          showChevron={false}
          disabled={chat.busy}
          onPress={() => {
            setMenuOpen(false);
            router.push('/conversations');
          }}
        />
        <ListRow
          icon="trash"
          title={t('chat.clear')}
          showChevron={false}
          destructive
          disabled={chat.busy || !state.conversationId}
          onPress={() => {
            setMenuOpen(false);
            setConfirmClear(true);
          }}
        />
      </Sheet>

      <Sheet visible={!!noteFor} onClose={() => setNoteFor(null)} title={t('marks.noteTitle')}>
        <TextArea
          value={noteDraft}
          onChangeText={setNoteDraft}
          placeholder={t('marks.notePlaceholder')}
          maxLength={MAX_NOTE_CHARS}
          minHeight={110}
          autoFocus
        />
        <SecondaryButton title={t('marks.save')} onPress={() => void saveNote()} loading={noteSaving} className="mt-md" />
      </Sheet>

      <Dialog
        visible={confirmClear}
        onClose={() => setConfirmClear(false)}
        title={t('chat.clearTitle')}
        message={t('chat.clearMessage')}
        confirmLabel={t('chat.clear')}
        destructive
        onConfirm={() => {
          setConfirmClear(false);
          router.setParams({ c: undefined });
          void chat.clear();
        }}
      />
    </Screen>
  );
}

function canRetry(n: Notice | null) {
  return !n || n.kind !== 'error' || n.retryable;
}

/** `saved`: the server accepted the message before failing, so saying "your message is saved" is true. */
function failureCopy(n: Notice | null, saved: boolean) {
  if (n?.kind !== 'error') return 'chat.sendFailed' as const;
  switch (n.code) {
    case 'NETWORK':
      return 'states.offlineMessage' as const;
    case 'CREDIT_EXHAUSTED':
      return 'chat.errorUnavailable' as const;
    case 'MAINTENANCE':
      return 'states.maintenanceMessage' as const;
    case 'UNAUTHENTICATED':
      return 'chat.errorSession' as const;
    case 'AI_UNAVAILABLE':
      return saved ? ('chat.errorAi' as const) : ('chat.sendFailed' as const);
    default:
      return 'chat.sendFailed' as const;
  }
}

function MessageView({
  m,
  userLabel,
  crisisLines,
  onRetry,
  failedMessage,
  heldMessage,
  onResume,
  onCopy,
  onListen,
  listen,
  listenPrice,
  onMenu,
  onReport,
  reported,
  onOpenEntry,
  footer,
}: {
  m: UiMessage;
  userLabel?: string;
  crisisLines: CrisisLine[];
  onRetry?: () => void;
  failedMessage: string;
  heldMessage: string;
  onResume?: () => void;
  onCopy: (text: string) => void;
  onListen: () => void;
  listen: ListenPhase;
  listenPrice?: number;
  onMenu: (m: UiMessage) => void;
  onReport?: () => void;
  reported?: boolean;
  onOpenEntry: (id: string) => void;
  /** The testing marks under a finished answer, on tester accounts. */
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  if (m.role === 'event') {
    if (m.eventKind === 'crisis_resources') return <CrisisCard lines={crisisLines} />;
    if (m.eventKind === 'journal_shared') {
      const ref = m.eventRef;
      return <SharedEntryCard onPress={ref ? () => onOpenEntry(ref) : undefined} />;
    }
    return null;
  }
  // Only a message the server has stored in full can be saved to the journal.
  const menu = m.id && (m.status === 'done' || m.status === 'sent') ? () => onMenu(m) : undefined;
  if (m.role === 'assistant') {
    return (
      <ChatBubble
        sender="ai"
        text={m.text}
        showActions={m.status === 'done'}
        onCopy={() => onCopy(m.text)}
        onListen={onListen}
        listen={listen}
        listenPrice={listenPrice}
        onReport={onReport}
        reported={reported}
        onLongPress={menu}
        footer={footer}
      />
    );
  }
  return (
    <View className={m.status === 'sending' ? 'opacity-60' : undefined}>
      <ChatBubble sender="user" label={userLabel} text={m.text} onLongPress={menu} />
      {m.status === 'failed' ? <MessageFailed message={failedMessage} onRetry={onRetry} className="pt-xxs" /> : null}
      {m.status === 'held' ? <InlineMessage tone="info" message={heldMessage} className="self-end pt-xxs" /> : null}
      {onResume ? <TextButton title={t('chat.retry')} icon="refresh" onPress={onResume} className="self-end" /> : null}
    </View>
  );
}

function NoticeView({
  notice,
  onPaywall,
  onSettings,
  onUndo,
  onDismiss,
  onBuy,
}: {
  notice: Notice | null;
  onPaywall: () => void;
  onBuy: () => void;
  onSettings: () => void;
  onUndo: (conversationId: string) => void;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  if (!notice) return null;
  switch (notice.kind) {
    case 'paywall':
      return <Banner tone="info" message={notice.message} actionLabel={t('membership.activate')} onAction={onPaywall} />;
    case 'noCredits':
      return <Banner tone="info" message={notice.message} actionLabel={t('credits.buy')} onAction={onBuy} />;
    case 'dailyCap':
      // Her warm message, no error styling (screen 19).
      return <LimitReachedState message={notice.message} className="flex-none py-lg" />;
    case 'aiPaused':
      return <Banner tone="info" message={notice.message} actionLabel={t('chat.aiPausedAction')} onAction={onSettings} />;
    case 'cleared':
      return (
        <Banner
          tone="info"
          message={t('chat.cleared')}
          actionLabel={t('chat.undo')}
          onAction={() => onUndo(notice.conversationId)}
          onDismiss={onDismiss}
        />
      );
    default:
      return null;
  }
}
