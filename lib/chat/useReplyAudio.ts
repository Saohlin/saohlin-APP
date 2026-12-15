/**
 * Voice replies: plays one CLAUDIA AI answer at a time, in Claudia's voice.
 * Plan: docs/voice/VOICE_REPLIES.md, section 5.2.
 *
 * The answer comes in parts (part 0 is one or two sentences, so sound starts after
 * about a second). Each part is downloaded with the user's login into the cache
 * folder and added to an expo-audio playlist of local files: the Android playlist
 * ignores request headers, and iPhone cannot play the ElevenLabs stream directly,
 * so the player only ever sees complete local files. Tested on iPhone and Android,
 * 14 Dec 2026 (section 10.1):
 *   - the playlist moves on to the next part by itself;
 *   - if a part arrives after the previous one ended ("late part"), `add` + `skipTo`
 *     + `play` continues;
 *   - the phone asks which parts are ready before downloading (Android's download
 *     gives up after ~10 s without an answer).
 *
 * Tapping the same answer pauses / continues / cancels; another answer stops this one.
 * Leaving the chat stops it and deletes the downloaded files.
 */
import type { AudioPlaylist, AudioPlaylistStatus } from 'expo-audio';
import type { File } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  clearReplyAudioFiles,
  downloadPart,
  downloadPartLink,
  downloadSaved,
  isTtsError,
  partStatus,
  requestReplyAudio,
  type TtsError,
  type TtsErrorCode,
} from '../api/tts';
import { audio } from './audio';

export type ListenPhase = 'idle' | 'loading' | 'playing' | 'paused';
export type ReplyAudioState = { messageId: string | null; phase: ListenPhase };

/** How often to ask which parts are ready. */
const POLL_MS = 400;
/** No new part for this long while waiting: give up (the server sweep fails such jobs too). */
const STALL_MS = 45_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Development builds only: each step with the time since the tap, in the Metro terminal. */
function tracer() {
  const t0 = Date.now();
  return (step: string) => {
    if (!__DEV__) return;
    // eslint-disable-next-line no-console
    console.log(`[tts] +${String(Date.now() - t0).padStart(5)} ms  ${step}`);
  };
}

export type ReplyAudio = {
  state: ReplyAudioState;
  /** The speaker under an answer was tapped. */
  toggle: (messageId: string) => void;
  /** Stop and forget (another conversation, dictation, leaving the chat). */
  stop: () => void;
};

/** expo-audio is in this build: voice replies can play here. */
export const replyAudioInstalled = audio !== null;

export function useReplyAudio(onProblem: (code: TtsErrorCode) => void): ReplyAudio {
  const [state, setState] = useState<ReplyAudioState>({ messageId: null, phase: 'idle' });
  const stateRef = useRef(state);
  stateRef.current = state;
  const problemRef = useRef(onProblem);
  problemRef.current = onProblem;

  const playlist = useRef<AudioPlaylist | null>(null);
  const run = useRef(0);
  const abort = useRef<AbortController | null>(null);
  /** The user paused (not an interruption). */
  const userPaused = useRef(false);

  const set = (messageId: string | null, phase: ListenPhase) => setState({ messageId, phase });

  const release = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
    const pl = playlist.current;
    playlist.current = null;
    if (pl) {
      try {
        pl.pause();
        pl.destroy();
      } catch {
        // Already released.
      }
    }
  }, []);

  const stop = useCallback(() => {
    run.current += 1;
    release();
    userPaused.current = false;
    set(null, 'idle');
  }, [release]);

  // Leaving the chat (or signing out, which leaves it): stop and delete the files.
  // A fresh start of the chat also clears what an earlier session left behind.
  useEffect(() => {
    clearReplyAudioFiles();
    return () => {
      run.current += 1;
      release();
      clearReplyAudioFiles();
    };
  }, [release]);

  const start = useCallback(async (messageId: string) => {
    const a = audio;
    if (!a) return;
    run.current += 1;
    const me = run.current;
    const live = () => me === run.current;
    release();
    userPaused.current = false;
    const controller = new AbortController();
    abort.current = controller;
    set(messageId, 'loading');
    const trace = tracer();
    trace('tap');

    const fail = (e: TtsError) => {
      if (!live()) return;
      stop();
      problemRef.current(e.code);
    };

    await a.setAudioModeAsync({
      playsInSilentMode: true,
      interruptionMode: 'doNotMix',
      shouldPlayInBackground: false,
      allowsRecording: false,
    }).catch(() => {});

    trace('audio mode set');
    const first = await requestReplyAudio(messageId);
    trace(`tts answered: ${isTtsError(first) ? first.code : first.kind === 'saved' ? 'saved copy' : `job, ${first.parts} parts`}`);
    if (!isTtsError(first) && first.timing) {
      trace(`  server ms: ${Object.entries(first.timing).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    }
    if (!live()) return;
    if (isTtsError(first)) return fail(first);

    // Total parts once known; `added` = parts already in the playlist.
    let total: number | null = first.kind === 'saved' ? 1 : first.parts;
    let added = 0;
    let endedEarly = false;

    const onStatus = (s: AudioPlaylistStatus) => {
      if (!live()) return;
      if (s.didJustFinish) {
        if (total !== null && added >= total) {
          // The whole answer has played.
          stop();
          return;
        }
        // A late part: the queue ran dry before the next part arrived.
        endedEarly = true;
        set(messageId, 'loading');
        return;
      }
      // Only "playing" is read from the player. It can report "not playing" for a moment
      // between two parts, so "paused" is set only by the user's own tap.
      if (s.playing && !userPaused.current) {
        if (stateRef.current.phase !== 'playing') trace(`FIRST SOUND / playing (part ${s.currentIndex})`);
        set(messageId, 'playing');
      }
    };

    const append = (file: File) => {
      if (!live()) return;
      if (!playlist.current) {
        const pl = a.createAudioPlaylist({ sources: [{ uri: file.uri }], loop: 'none', updateInterval: 250 });
        playlist.current = pl;
        pl.addListener('playlistStatusUpdate', onStatus);
        added = 1;
        if (!userPaused.current) pl.play();
        return;
      }
      const pl = playlist.current;
      pl.add({ uri: file.uri });
      added += 1;
      if (endedEarly) {
        endedEarly = false;
        pl.skipTo(added - 1);
        if (!userPaused.current) pl.play();
      }
    };

    // A replay: one saved file.
    if (first.kind === 'saved') {
      const file = await downloadSaved(first.url, messageId, controller.signal);
      trace(`saved copy ${isTtsError(file) ? 'FAILED' : `downloaded, ${file.size} B`}`);
      if (!live()) return;
      if (isTtsError(file)) return fail(file);
      append(file);
      return;
    }

    // A job: the server answered once part 0 was saved, with links to the ready parts.
    // For the rest, ask which parts are ready and download each as soon as it is, in order.
    const job = first.job;
    let urls = first.urls;
    let ready = Math.max(first.partsReady, urls.length);
    let lastProgress = Date.now();
    for (let i = 0; total === null || i < total; i++) {
      while (ready <= i) {
        if (!live()) return;
        const p = await partStatus(job);
        trace(`status: ${isTtsError(p) ? p.code : `${p.partsReady}/${p.partsTotal ?? '?'} ready`}`);
        if (!live()) return;
        if (isTtsError(p)) {
          if (p.code === 'OFFLINE' || p.code === 'PART_NOT_READY') {
            if (Date.now() - lastProgress > STALL_MS) return fail({ kind: 'error', code: 'TTS_FAILED', retryable: true });
            await sleep(POLL_MS * 2);
            continue;
          }
          return fail(p);
        }
        total = p.partsTotal ?? total;
        if (p.urls.length > urls.length) urls = p.urls;
        if (p.partsReady > ready) {
          ready = p.partsReady;
          lastProgress = Date.now();
        } else {
          if (Date.now() - lastProgress > STALL_MS) return fail({ kind: 'error', code: 'TTS_FAILED', retryable: true });
          await sleep(POLL_MS);
        }
      }
      // One retry per part, then the error.
      // Straight from Storage when the server sent a link; else through tts-part (older servers).
      const get = () => (urls[i] ? downloadPartLink(urls[i], job, i, controller.signal) : downloadPart(job, i, controller.signal));
      trace(`download part ${i}${urls[i] ? ' (link)' : ''}`);
      let file = await get();
      trace(`part ${i} ${isTtsError(file) ? 'FAILED' : `downloaded, ${file.size} B`}`);
      if (!live()) return;
      if (isTtsError(file)) file = await get();
      if (!live()) return;
      if (isTtsError(file)) return fail(file);
      append(file);
    }
  }, [release, stop]);

  const toggle = useCallback((messageId: string) => {
    const s = stateRef.current;
    if (s.messageId === messageId) {
      if (s.phase === 'loading') return stop();
      const pl = playlist.current;
      if (s.phase === 'playing') {
        userPaused.current = true;
        pl?.pause();
        set(messageId, 'paused');
        return;
      }
      if (s.phase === 'paused') {
        userPaused.current = false;
        pl?.play();
        set(messageId, 'playing');
        return;
      }
    }
    void start(messageId);
  }, [start, stop]);

  return { state, toggle, stop };
}
