/**
 * expo-audio, loaded only if this app build contains it.
 *
 * `expo-audio` calls `requireNativeModule('ExpoAudio')` when it is imported,
 * which throws in any build made before the module was added (the TestFlight
 * builds up to 16 Nov 2026, Expo Go). A static import would take the whole chat
 * screen down with it. So it is required behind a guard, and without it the
 * mic simply keeps showing "Připravujeme". The same pattern as Kalor's
 * speechRecognition.ts.
 */
import type * as ExpoAudio from 'expo-audio';

export type AudioModule = typeof ExpoAudio;

function load(): AudioModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-audio') as AudioModule;
  } catch {
    return null;
  }
}

/** The module, or null when this build has no native audio recorder. */
export const audio: AudioModule | null = load();
