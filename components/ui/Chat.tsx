import { haptic } from '../../lib/haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';

import { radius, space, type as typeScale, useTheme } from '../../theme';
import { IconButton } from './Button';
import { Icon } from './Icon';
import { Text } from './Text';
import { cx } from './cx';
import { GLASS_EDGE, SHEEN, SHEEN_STOPS } from './glass';
import { useI18n, useT } from '../../i18n';

const SEND_SIZE = 38;
/** How long the copy glyph stays a double tick after copying. */
const COPIED_MS = 2000;

/**
 * Composer geometry: a rounded pane with the message on its own full-width row
 * and the controls beneath, growing a line at a time. COMPOSER_LINE is read from
 * `type.chat`, so changing the chat leading updates everything here.
 */
const COMPOSER_LINE = typeScale.chat.lineHeight ?? 21;
/** Field's vertical padding (in the style object, not a class). */
const COMPOSER_PAD = space.xs;
/** Max lines before the field stops growing and scrolls. */
const COMPOSER_MAX_LINES = 7;
/** Lines before the expand control appears. */
const COMPOSER_REVEAL_LINES = 3;
/** Max share of the window the expanded field may take. */
const COMPOSER_OPEN_SHARE = 0.7;
/**
 * Space the expanded field must leave for the other rows, padding and safe
 * areas (~195 pt on a 393 × 852 phone, rounded up).
 */
const COMPOSER_OPEN_RESERVE = 200;
/** Tallest reading still accepted as one padded line (a line and a half). */
const ONE_LINE_MAX = Math.round(COMPOSER_LINE * 1.5) + COMPOSER_PAD * 2;

/** How much of the window the keyboard is covering, live. */
function useKeyboardHeight() {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const ios = Platform.OS === 'ios';
    const show = Keyboard.addListener(ios ? 'keyboardWillChangeFrame' : 'keyboardDidShow', (e) =>
      setHeight(e.endCoordinates?.height ?? 0),
    );
    const hide = Keyboard.addListener(ios ? 'keyboardWillHide' : 'keyboardDidHide', () =>
      setHeight(0),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}

export type Sender = 'user' | 'ai';

/**
 * A chat message. Reply length varies a lot by design and the first reply is
 * often a question, so don't lay out around long replies.
 * Same gradient for both senders; the user's bubble is capped at 78% width.
 */
export function ChatBubble({
  sender,
  text,
  label,
  onListen,
  listen = 'idle',
  listenPrice = 0,
  onReport,
  reported,
  onCopy,
  onLongPress,
  showActions,
  footer,
  className,
}: {
  sender: Sender;
  text: string;
  /** Sender label override; the chat passes the user's display name. */
  label?: string;
  onListen?: () => void;
  /** Voice reply state of this answer (docs/voice/VOICE_REPLIES.md 5.3). */
  listen?: 'idle' | 'loading' | 'playing' | 'paused';
  /** Credits the first listen costs; 0 = free or already paid. Shown before the tap. */
  listenPrice?: number;
  /** Reports this answer as harmful, wrong or offensive. */
  onReport?: () => void;
  /** Already reported: the flag stays filled. */
  reported?: boolean;
  onCopy?: () => void;
  /** Long press on the bubble opens the message's own menu (copy, save to the journal). */
  onLongPress?: () => void;
  showActions?: boolean;
  /** Shown under the bubble, inside its column: the testing marks on a tester account. */
  footer?: ReactNode;
  className?: string;
}) {
  const { t, tp } = useI18n();
  const { colors, gradients, shadow } = useTheme();
  const mine = sender === 'user';

  // Copy confirms in place: the glyph becomes a double tick for a moment, with a
  // haptic, instead of a message appearing elsewhere on the screen.
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
  }, []);
  const copy = () => {
    onCopy?.();
    haptic.success();
    setCopied(true);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };

  const who = mine ? (label?.trim() || t('chat.you')) : t('brand.ai');
  return (
    <View className={cx('w-full', mine ? 'items-end' : 'items-start', className)}>
      {/* Wrapper shrink-wraps the bubble so the label aligns to the bubble's leading
         edge, and carries the 78% max width. */}
      <View className={cx('items-start', mine ? 'max-w-[78%]' : 'w-full')}>
        <Text variant="label" tone="purple" className="mb-xs px-xxs">
          {who}
        </Text>
        <Pressable
          accessibilityRole="text"
          accessibilityLabel={`${who}: ${text}`}
          accessibilityActions={onLongPress ? [{ name: 'longpress', label: t('a11y.more') }] : undefined}
          onAccessibilityAction={onLongPress ? () => onLongPress() : undefined}
          onLongPress={onLongPress}
          delayLongPress={350}
          style={[shadow.sm, GLASS_EDGE]}
          className={cx(
            'overflow-hidden rounded-card',
            // Solid background under the gradient: Android needs it for `elevation` to cast a shadow.
            mine ? 'bg-bubble-user' : 'w-full bg-bubble-ai',
          )}>
          <LinearGradient
            colors={gradients.bubble as [string, string, ...string[]]}
            locations={gradients.bubbleStops as [number, number, ...number[]]}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 1 }}
            style={StyleSheet.absoluteFill}
          />
          <LinearGradient
            colors={SHEEN as unknown as [string, string, ...string[]]}
            locations={SHEEN_STOPS as unknown as [number, number, ...number[]]}
            start={{ x: 0, y: 0 }}
            end={{ x: 0, y: 1 }}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
          {/* Actions sit on the first line of the reply, top right. */}
          <View className="flex-row items-start gap-sm p-md">
            {/* `flex-1` in the AI bubble (fixed width), `shrink` in the user bubble:
               flex-basis 0 inside a shrink-wrapped bubble would collapse it to nothing. */}
            <Text variant="chat" className={mine ? 'shrink' : 'flex-1'}>
              {text}
            </Text>
            {!mine && showActions ? (
              // The flag sits under the other two, where a longer answer leaves the column empty.
              <View className="-mr-xxs -mt-xxs items-end gap-xs">
                <View className="flex-row gap-xs">
                  {listen === 'loading' ? (
                    // Tapping the spinner cancels.
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('chat.listenLoading')}
                      onPress={onListen}
                      hitSlop={6}
                      className="h-[28px] w-[28px] items-center justify-center">
                      <ActivityIndicator size="small" color={colors.accent} />
                    </Pressable>
                  ) : (
                    <IconButton
                      variant="plain"
                      size={28}
                      iconSize={17}
                      iconColor={listen === 'idle' ? colors.textSecondary : colors.accent}
                      name={listen === 'playing' ? 'pause' : 'speaker'}
                      label={
                        listen === 'playing'
                          ? t('chat.listenPause')
                          : listen === 'paused'
                            ? t('chat.listenResume')
                            : listenPrice > 0
                              ? tp('chat.listenPrice', listenPrice)
                              : t('chat.listen')
                      }
                      onPress={() => {
                        if (listen !== 'idle') haptic.tap();
                        onListen?.();
                      }}
                    />
                  )}
                  <IconButton
                    variant="plain"
                    size={28}
                    iconSize={17}
                    iconColor={copied ? colors.accent : colors.textSecondary}
                    name={copied ? 'checks' : 'copy'}
                    label={t(copied ? 'chat.copied' : 'chat.copy')}
                    onPress={copy}
                  />
                </View>
                {onReport ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t(reported ? 'report.done' : 'report.title')}
                    accessibilityState={{ disabled: !!reported }}
                    disabled={reported}
                    onPress={onReport}
                    hitSlop={8}
                    className="h-[28px] w-[28px] items-center justify-center active:opacity-60">
                    <Icon name="flag" size={16} filled={reported} color={reported ? colors.accent : colors.textSecondary} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
          {/* EU AI Act Art. 50: the voice is visibly marked as AI while it is in use. */}
          {!mine && listen !== 'idle' ? (
            <Text variant="caption" className="-mt-xs px-md pb-sm">
              {t('chat.aiVoiceLabel')}
            </Text>
          ) : !mine && showActions && listenPrice > 0 ? (
            <Text variant="micro" tone="tertiary" className="-mt-xs px-md pb-sm">
              {tp('chat.listenPrice', listenPrice)}
            </Text>
          ) : null}
        </Pressable>
        {footer}
      </View>
    </View>
  );
}

/** "CLAUDIA AI přemýšlí…" typing indicator. `label` replaces the copy (it changes after 4 s). */
export function TypingIndicator({ label, className }: { label?: string; className?: string }) {
  const t = useT();
  const { shadow } = useTheme();
  const dots = [useRef(new Animated.Value(0.3)).current, useRef(new Animated.Value(0.3)).current, useRef(new Animated.Value(0.3)).current];

  useEffect(() => {
    const loops = dots.map((d, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(i * 160),
          Animated.timing(d, { toValue: 1, duration: 380, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
          Animated.timing(d, { toValue: 0.3, duration: 380, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
          Animated.delay(480 - i * 160),
        ]),
      ),
    );
    loops.forEach((l) => l.start());
    return () => loops.forEach((l) => l.stop());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label ?? t('chat.thinking')}
      style={[shadow.sm, GLASS_EDGE]}
      className={cx('flex-row items-center gap-xs self-start rounded-card bg-bubble-ai px-sm py-xs', className)}>
      <View className="flex-row gap-[3px]">
        {dots.map((d, i) => (
          <Animated.View key={i} style={{ opacity: d }} className="h-[5px] w-[5px] rounded-pill bg-accent" />
        ))}
      </View>
      <Text variant="micro" tone="tertiary">
        {label ?? t('chat.thinking')}
      </Text>
    </View>
  );
}

/**
 * Message composer, three rows: an expand control (only when the message
 * overflows), the text field at full width, then dictation and send.
 *
 * Height is measured rather than clamped by class; one line is measured too,
 * because iOS and Android disagree on whether contentSize includes padding.
 */
export function ChatComposer({
  value,
  onChangeText,
  onSend,
  onMic,
  recording,
  disabled,
  sendDisabled,
  maxLength,
  placeholder,
  className,
}: {
  value: string;
  onChangeText: (t: string) => void;
  onSend: () => void;
  onMic?: () => void;
  recording?: boolean;
  disabled?: boolean;
  /** Typing stays possible, sending waits (a reply is in flight). */
  sendDisabled?: boolean;
  /** Longest message the server accepts. */
  maxLength?: number;
  placeholder?: string;
  className?: string;
}) {
  const { colors, shadow } = useTheme();
  const t = useT();
  const canSend = value.trim().length > 0 && !disabled && !sendDisabled;

  const { height: windowHeight } = useWindowDimensions();
  const keyboard = useKeyboardHeight();

  /** What the text measures. A line count misses wrapped lines. */
  const [content, setContent] = useState(0);
  /** Measured height of one line on this platform. */
  const oneLine = useRef(0);
  /** True when the platform's content height leaves out the field's padding. */
  const barePadding = useRef(false);
  /** Opened by the expand control. */
  const [open, setOpen] = useState(false);

  /** Reset height on send; onContentSizeChange doesn't reliably fire on a programmatic clear. */
  useEffect(() => {
    if (value.length === 0) {
      setContent(Math.min(oneLine.current, ONE_LINE_MAX));
      setOpen(false);
    }
  }, [value]);

  // One padded line, whatever the platform measured: never shorter, and never
  // taller than a line and a half (a stale reading after a send once stuck the
  // empty field at full height until the app was restarted, Claudia 4 Dec 2026).
  const base = Math.min(
    Math.max(oneLine.current, COMPOSER_LINE + COMPOSER_PAD * 2),
    ONE_LINE_MAX,
  );
  /**
   * Fallback height from hard line breaks, for Android builds where
   * onContentSizeChange stops firing on a multiline field with an explicit height.
   */
  const typed = base + COMPOSER_LINE * Math.min(value.split('\n').length - 1, COMPOSER_MAX_LINES - 1);
  const wanted = Math.max(content, typed);

  const grown = base + COMPOSER_LINE * (COMPOSER_MAX_LINES - 1);
  /** When expanded, the field uses the full tall box regardless of content. */
  const opened = Math.max(
    grown,
    Math.min(
      Math.round(windowHeight * COMPOSER_OPEN_SHARE),
      windowHeight - keyboard - COMPOSER_OPEN_RESERVE,
    ),
  );

  const height = open ? opened : Math.min(wanted, grown);

  /**
   * Grows upwards: the composer's bottom is pinned, and `shrink` lets the
   * conversation above give up space instead of pushing the field off screen.
   */
  const canOpen = open || wanted > base + COMPOSER_LINE * (COMPOSER_REVEAL_LINES - 1);

  return (
    <View
      style={[shadow.sm, GLASS_EDGE]}
      className={cx(
        // Rounded rectangle (radius.card, same as the bubbles) with the same glass
        // treatment: lit top edge, violet shade at the bottom and a shadow.
        'w-full overflow-hidden rounded-card bg-glass/glass px-md pb-xs pt-xs',
        disabled && 'opacity-60',
        className,
      )}>
      <LinearGradient
        colors={SHEEN as unknown as [string, string, ...string[]]}
        locations={SHEEN_STOPS as unknown as [number, number, ...number[]]}
        start={{ x: 0, y: 0 }}
        end={{ x: 0, y: 1 }}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      />

      {canOpen ? (
        <View className="flex-row justify-end">
          <IconButton
            variant="plain"
            size={30}
            iconSize={21}
            iconWeight="regular"
            iconColor={colors.accentStrong}
            name={open ? 'collapse' : 'expand'}
            label={t(open ? 'chat.collapseComposer' : 'chat.expandComposer')}
            onPress={() => setOpen((o) => !o)}
          />
        </View>
      ) : null}

      <TextInput
        multiline
        value={value}
        onChangeText={onChangeText}
        onContentSizeChange={(e) => {
          const raw = Math.ceil(e.nativeEvent.contentSize.height);
          // Some platforms report the text alone, without the field's own padding.
          // A one-line reading shorter than a padded line gives that away; from
          // then on the padding is added back, or the box is too short and the
          // placeholder is cut off.
          if ((value.length === 0 || oneLine.current === 0) && raw < COMPOSER_LINE + COMPOSER_PAD * 2) barePadding.current = true;
          const h = raw + (barePadding.current ? COMPOSER_PAD * 2 : 0);
          // After a send the field is cleared, but iOS can still report the old,
          // tall text a moment later. An empty field is one line: a reading taller
          // than that is stale and is neither learnt as the line height nor applied.
          if (value.length === 0) {
            if (h <= ONE_LINE_MAX) oneLine.current = h;
            setContent(Math.min(h, ONE_LINE_MAX));
            return;
          }
          if (oneLine.current === 0 && h <= ONE_LINE_MAX) oneLine.current = h;
          setContent(h);
        }}
        editable={!disabled}
        maxLength={maxLength}
        placeholder={placeholder ?? t('chat.composerPlaceholder')}
        placeholderTextColor={colors.textDisabled}
        selectionColor={colors.accent}
        accessibilityLabel={t('chat.composerPlaceholder')}
        style={{ height, paddingTop: COMPOSER_PAD, paddingBottom: COMPOSER_PAD }}
        className="w-full font-sans text-chat text-ink"
      />

      <View className="flex-row items-center justify-end gap-xs">
        {/* Bare glyphs inside the pane. */}
        {onMic ? (
          <IconButton
            variant="plain"
            size={40}
            iconSize={27}
            iconColor={recording ? colors.errorFg : colors.textSecondary}
            name="mic"
            label={t(recording ? 'chat.stopRecording' : 'chat.voiceInput')}
            onPress={onMic}
          />
        ) : null}
        {/* Send uses the standard IconButton, without dimming when disabled. */}
        <IconButton
          variant="accent"
          size={SEND_SIZE}
          iconSize={16}
          name="send"
          label={t('chat.send')}
          onPress={onSend}
          disabled={!canSend}
          dimWhenDisabled={false}
        />
      </View>
    </View>
  );
}

/** Height of a full waveform bar. */
const WAVE_HEIGHT = 40;
/** A silent bar still shows as a short tick, so the line never disappears. */
const WAVE_MIN = 3;
const DONE_SIZE = 48;

/**
 * Takes the composer's place while a voice message is recorded or turned into
 * text: timer, a live waveform from the microphone level, discard on the left,
 * Done on the right. Done stops and transcribes; the text then lands in the
 * message box to check before sending (docs/voice/VOICE_INPUT_PLAN.md).
 */
export function VoiceRecorder({
  phase,
  seconds,
  levels,
  maxSeconds,
  warnBeforeSeconds,
  onDone,
  onCancel,
  note,
  className,
}: {
  phase: 'recording' | 'transcribing';
  /** Replaces the hint under the waveform: what this recording costs so far. */
  note?: string;
  seconds: number;
  /** 0..1, newest last. */
  levels: number[];
  maxSeconds: number;
  warnBeforeSeconds: number;
  onDone: () => void;
  onCancel: () => void;
  className?: string;
}) {
  const t = useT();
  const { colors, shadow } = useTheme();
  const pulse = useRef(new Animated.Value(1)).current;
  const recording = phase === 'recording';

  // Recording: the red dot blinks. Transcribing: the whole waveform breathes.
  useEffect(() => {
    pulse.setValue(1);
    const low = recording ? 0.25 : 0.35;
    const ms = recording ? 600 : 900;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: low, duration: ms, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: ms, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [recording, pulse]);

  const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const left = Math.max(maxSeconds - seconds, 0);
  const warn = recording && left <= warnBeforeSeconds;

  return (
    <View
      accessibilityLiveRegion="polite"
      style={[shadow.sm, GLASS_EDGE]}
      className={cx('w-full overflow-hidden rounded-card bg-glass/glass px-md pb-sm pt-sm', className)}>
      <LinearGradient
        colors={SHEEN as unknown as [string, string, ...string[]]}
        locations={SHEEN_STOPS as unknown as [number, number, ...number[]]}
        start={{ x: 0, y: 0 }}
        end={{ x: 0, y: 1 }}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      />

      <View className="flex-row items-center gap-xs">
        {recording ? (
          <Animated.View style={{ opacity: pulse, backgroundColor: colors.errorFg }} className="h-[8px] w-[8px] rounded-pill" />
        ) : null}
        <Text variant="caption" tone="secondary" className="flex-1">
          {recording ? t('chat.voiceListening') : t('chat.voiceTranscribing')}
        </Text>
        {recording ? (
          <Text variant="bodyMedium" tone={warn ? 'strong' : 'default'} style={{ fontVariant: ['tabular-nums'] }}>
            {warn ? t('chat.voiceTimeLeft', { time: clock(left) }) : clock(seconds)}
          </Text>
        ) : null}
      </View>

      <Animated.View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        style={{ height: WAVE_HEIGHT, opacity: recording ? 1 : pulse }}
        className="my-sm flex-row items-center justify-between">
        {levels.map((level, i) => (
          <View
            key={i}
            style={{
              width: 3,
              height: Math.max(WAVE_MIN, Math.round(level * WAVE_HEIGHT)),
              borderRadius: radius.pill,
              backgroundColor: colors.accent,
              // Older samples fade a little towards the left edge.
              opacity: 0.35 + 0.65 * ((i + 1) / levels.length),
            }}
          />
        ))}
      </Animated.View>

      <View className="flex-row items-center justify-between">
        <IconButton
          variant="plain"
          size={40}
          iconSize={24}
          iconColor={colors.textSecondary}
          name="trash"
          label={t('chat.voiceDiscard')}
          onPress={() => {
            haptic.tap();
            onCancel();
          }}
          disabled={!recording}
        />
        <Text variant="micro" tone="tertiary" className="flex-1 px-xs text-center">
          {recording ? (note ?? t('chat.voiceReviewHint')) : ' '}
        </Text>
        <IconButton
          variant="accent"
          size={DONE_SIZE}
          iconSize={22}
          name="check"
          label={t('chat.voiceDone')}
          onPress={() => {
            haptic.tap();
            onDone();
          }}
          disabled={!recording}
        />
      </View>
    </View>
  );
}

/**
 * Above the composer while a voice message is recorded or turned into text,
 * and when a recording is waiting for another try (docs/voice/VOICE_INPUT_PLAN.md).
 */
export function DictationBar({
  phase,
  seconds,
  maxSeconds,
  warnBeforeSeconds,
  hasPending,
  onCancel,
  onRetry,
  className,
}: {
  phase: 'idle' | 'recording' | 'transcribing';
  seconds: number;
  maxSeconds: number;
  warnBeforeSeconds: number;
  /** A recording kept for another try (interrupted, or the upload failed). */
  hasPending: boolean;
  onCancel: () => void;
  onRetry: () => void;
  className?: string;
}) {
  const t = useT();
  const { colors, shadow } = useTheme();
  const pulse = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (phase !== 'recording') return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.25, duration: 600, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 600, easing: Easing.inOut(Easing.quad), useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [phase, pulse]);

  if (phase === 'idle' && !hasPending) return null;

  const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const left = maxSeconds - seconds;
  const label =
    phase === 'recording'
      ? left <= warnBeforeSeconds
        ? t('chat.voiceEndsIn', { time: clock(Math.max(left, 0)) })
        : t('chat.voiceRecording', { time: clock(seconds) })
      : phase === 'transcribing'
        ? t('chat.voiceTranscribing')
        : t('chat.voicePending');

  return (
    <View
      accessibilityLiveRegion="polite"
      style={[shadow.sm, GLASS_EDGE]}
      className={cx('mb-xs flex-row items-center gap-xs rounded-card bg-glass/glass px-sm py-xxs', className)}>
      {phase === 'recording' ? (
        <Animated.View style={{ opacity: pulse, backgroundColor: colors.errorFg }} className="h-[8px] w-[8px] rounded-pill" />
      ) : null}
      <Text variant="caption" tone={phase === 'recording' && left <= warnBeforeSeconds ? 'strong' : 'secondary'} className="flex-1">
        {label}
      </Text>
      {phase === 'idle' && hasPending ? (
        <IconButton
          variant="plain"
          size={32}
          iconSize={20}
          iconColor={colors.accentStrong}
          name="refresh"
          label={t('chat.voiceRetry')}
          onPress={onRetry}
        />
      ) : null}
      {phase !== 'transcribing' ? (
        <IconButton
          variant="plain"
          size={32}
          iconSize={20}
          iconColor={colors.textSecondary}
          name="close"
          label={t('chat.voiceDiscard')}
          onPress={onCancel}
        />
      ) : null}
    </View>
  );
}
