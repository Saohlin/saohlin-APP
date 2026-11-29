/**
 * Recording a voice message in the chat, then turning it into text
 * (docs/voice/VOICE_INPUT_PLAN.md, BUILD_SPEC G4.6).
 *
 *   idle → recording → transcribing → idle (text handed to onText)
 *
 * Nothing recorded is lost: if the app goes to the background (lock, a call,
 * switching apps) the recording stops and is kept, and a failed upload or
 * transcription keeps it too. Both offer another try (`pending`). The text is
 * never sent by itself; the user checks it in the message box and sends it.
 *
 * expo-audio is loaded behind a guard (./audio.ts). In a build without it,
 * `dictationInstalled` is false and `useDictation` is an inert stand-in, so the
 * chat screen never crashes and the mic keeps showing "Připravujeme".
 */
import type { RecordingOptions } from 'expo-audio';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { transcribe, type SttErrorCode } from '../api/stt';
import { audio } from './audio';

/** limits.stt_max_seconds on the server. */
export const MAX_SECONDS = 600;
/** A gentle warning this long before the limit. */
export const WARN_BEFORE_SECONDS = 30;
/** Shorter than this is a mis-tap, not a message. */
const MIN_SECONDS = 1;
/** Bars in the live waveform, newest last. */
export const LEVEL_BARS = 36;
/** Quieter than this (dBFS) draws as silence; 0 dBFS is the loudest. */
const LEVEL_FLOOR_DB = -50;
const SILENT: number[] = Array(LEVEL_BARS).fill(0);

/** dBFS from the recorder to 0..1, eased so normal speech fills most of the bar. */
function toLevel(db: number | undefined): number {
  if (db === undefined || !Number.isFinite(db)) return 0;
  const linear = Math.min(Math.max((db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB, 0), 1);
  return Math.pow(linear, 1.6);
}

/** This app build can record (the native module is present). */
export const dictationInstalled = audio !== null;

/**
 * Speech, not music: mono AAC in an m4a at 48 kbps, about 3.6 MB for ten
 * minutes, well under the bucket's 10 MB.
 */
const SPEECH: RecordingOptions | null = audio
  ? {
      extension: '.m4a',
      // Input level for the live waveform in the recording panel.
      isMeteringEnabled: true,
      sampleRate: 22050,
      numberOfChannels: 1,
      bitRate: 48000,
      android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
      ios: { outputFormat: audio.IOSOutputFormat.MPEG4AAC, audioQuality: audio.AudioQuality.MEDIUM },
      web: { mimeType: 'audio/mp4', bitsPerSecond: 48000 },
    }
  : null;

export type DictationPhase = 'idle' | 'recording' | 'transcribing';
/** Why nothing came back. `interrupted` and the retryable codes keep the recording for another try. */
export type DictationProblem = SttErrorCode | 'denied' | 'interrupted' | 'tooShort' | 'micFailed';

export type Dictation = {
  phase: DictationPhase;
  seconds: number;
  problem: DictationProblem | null;
  /** A recording kept for another try. */
  hasPending: boolean;
  /** Recent input levels, 0..1, newest last: the live waveform. */
  levels: number[];
  start: () => Promise<void>;
  stop: () => Promise<void>;
  cancel: () => Promise<void>;
  retry: () => void;
  dismissProblem: () => void;
};

function useDictationNative(onText: (text: string) => void): Dictation {
  const a = audio!;
  const recorder = a.useAudioRecorder(SPEECH!);
  const status = a.useAudioRecorderState(recorder, 100);
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [problem, setProblem] = useState<DictationProblem | null>(null);
  /** A finished recording that has not become text yet. */
  const [pending, setPending] = useState<{ uri: string; seconds: number } | null>(null);
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const seconds = Math.floor((status.durationMillis ?? 0) / 1000);

  const [levels, setLevels] = useState<number[]>(SILENT);
  useEffect(() => {
    if (phase !== 'recording') return;
    const level = toLevel(status.metering);
    setLevels((prev) => [...prev.slice(1), level]);
  }, [phase, status.metering, status.durationMillis]);

  const run = useCallback(async (rec: { uri: string; seconds: number }) => {
    setPhase('transcribing');
    setProblem(null);
    const res = await transcribe(rec.uri, rec.seconds);
    setPhase('idle');
    if (res.kind === 'ok') {
      setPending(null);
      onTextRef.current(res.text);
    } else {
      setPending(res.retryable ? rec : null);
      setProblem(res.code);
    }
  }, []);

  /** Stop recording. `transcribeNow: false` keeps it for later (the app went to the background). */
  const finish = useCallback(async (transcribeNow = true) => {
    if (phaseRef.current !== 'recording') return;
    const secs = (recorder.getStatus().durationMillis ?? 0) / 1000;
    try {
      await recorder.stop();
    } catch {
      /* already stopped by the system */
    }
    await a.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
    const uri = recorder.uri;
    setPhase('idle');
    if (!uri) {
      setProblem('micFailed');
      return;
    }
    if (secs < MIN_SECONDS) {
      setProblem('tooShort');
      return;
    }
    const rec = { uri, seconds: Math.min(Math.ceil(secs), MAX_SECONDS) };
    if (transcribeNow) await run(rec);
    else {
      setPending(rec);
      setProblem('interrupted');
    }
  }, [a, recorder, run]);

  const start = useCallback(async () => {
    if (phaseRef.current !== 'idle') return;
    setProblem(null);
    const perm = await a.requestRecordingPermissionsAsync();
    if (!perm.granted) {
      setProblem('denied');
      return;
    }
    try {
      await a.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      setLevels(SILENT);
      setPending(null);
      setPhase('recording');
    } catch {
      await a.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
      setProblem('micFailed');
    }
  }, [a, recorder]);

  /** Throw the recording away. */
  const cancel = useCallback(async () => {
    if (phaseRef.current === 'recording') {
      try {
        await recorder.stop();
      } catch {
        /* nothing to stop */
      }
      await a.setAudioModeAsync({ allowsRecording: false }).catch(() => {});
      setPhase('idle');
    }
    setPending(null);
    setProblem(null);
  }, [a, recorder]);

  const retry = useCallback(() => {
    if (pending && phaseRef.current === 'idle') void run(pending);
  }, [pending, run]);

  const dismissProblem = useCallback(() => setProblem(null), []);
  const stop = useCallback(() => finish(true), [finish]);

  // The limit: stop by itself at ten minutes and transcribe what was recorded.
  useEffect(() => {
    if (phase === 'recording' && seconds >= MAX_SECONDS) void finish(true);
  }, [phase, seconds, finish]);

  // Lock, a call or another app: stop and keep the recording, never lose it.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background' && phaseRef.current === 'recording') void finish(false);
    });
    return () => sub.remove();
  }, [finish]);

  // The system ended the recording on its own (an interruption).
  useEffect(() => {
    if (phase === 'recording' && !status.isRecording && status.durationMillis > 0 && status.mediaServicesDidReset) {
      void finish(false);
    }
  }, [phase, status.isRecording, status.durationMillis, status.mediaServicesDidReset, finish]);

  return { phase, seconds, problem, hasPending: !!pending, levels, start, stop, cancel, retry, dismissProblem };
}

const noop = () => {};
const noopAsync = () => Promise.resolve();
const INERT: Dictation = {
  phase: 'idle', seconds: 0, problem: null, hasPending: false, levels: SILENT,
  start: noopAsync, stop: noopAsync, cancel: noopAsync, retry: noop, dismissProblem: noop,
};

/** A build without the native recorder: nothing to record, nothing to break. */
function useDictationMissing(_onText: (text: string) => void): Dictation {
  return INERT;
}

/** Fixed for the life of the app (the build either has the module or not), so the hook order never changes. */
export const useDictation: (onText: (text: string) => void) => Dictation = dictationInstalled
  ? useDictationNative
  : useDictationMissing;
