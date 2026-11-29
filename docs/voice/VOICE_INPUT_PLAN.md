# Voice input (dictation) for the CLAUDIA AI chat: plan

Written 20 Nov 2026. **Status 20 Nov: built and tested locally, not deployed, not committed.**

## Build status (20 Nov 2026)
- **Database** `supabase/migrations/20261120100000_voice_input.sql`: settings (D1–D7), private bucket `stt-temp` with
  an own-folder upload rule, `stt_available()` for the app, `stt_begin` / `stt_log` for the function,
  `start_turn` with the 10,000-character limit for dictated messages. pgTAP `19_voice_input` (18 checks);
  `01_schema_security` allow-list updated; local stub gained `storage.objects`. All 19 files pass locally.
  No pg_cron sweep: the function deletes the recording in `finally` and tidies the caller's leftovers older than 10 min.
- **Function** `supabase/functions/stt/index.ts` + `_shared/stt/stt.ts` (9 Deno tests). `config.toml` `[functions.stt]`.
  Chat contract: `inputMethod: "voice"` allows 10,000 characters (test added).
- **App**: `lib/api/stt.ts` (upload + transcribe with long timeouts), `lib/chat/useDictation.ts` (expo-audio,
  mono AAC 48 kbps, 10-min auto-stop, stop-and-keep on background, retry), `DictationBar` in
  `components/ui/Chat.tsx`, chat screen wiring, retry keeps `voice`, i18n (DRAFT), `app.json` expo-audio plugin
  (background recording and playback off). `tsc` 0 app errors; i18n, classes, colours, tokens checks pass.
  Not run on a device yet.
- **CLAUDIA AI knows a message was spoken** (22 Nov): `VOICE_MESSAGE_NOTE` in the tail of A and C for a dictated
  turn (understand the meaning, ignore transcription slips, ask if something important is unclear). DRAFT wording.
  No length cut anywhere between the app and the model for a 10,000-character dictated message (checked).
- **Spot check script**: `supabase/tests/export/stt_check.ts` (Czech memos → text, before the build).

## Decision (21 Nov 2026): record + OpenAI on the server, phone recognition only as fallback
Read: Final Proposal 10 Aug (§4, §6), first proposal 3 Aug, Claudia's MVP Specification, Application Flow,
signed Agreement §1, Screens and Schedule, all Claudia emails in the project; compared with Kalor
(phone recognition, `expo-speech-recognition`).
- Everyone agreed: "type or dictate ... using speech-to-text" (her spec), voice-to-text in chat (her flow),
  voice functionality on iOS + Android (Agreement), dictation in Czech, "a fraction of a cent per message",
  tested on her recordings first with Apple on-device recognition as the alternative (Proposal §6).
  Real-time voice conversations: 2027, not MVP.
- Why server: Claudia wants **longer** voice messages (20 Nov); Apple's server recognition stops at about
  1 minute and Czech is most likely not on-device. One model gives the same quality on iOS and Android.
  OpenAI is already a listed sub-processor (Apple/Google speech services are not). WER ≤ 15 % is testable
  on her recordings. Cost as priced.
- Fallback: phone recognition (`cs-CZ`) for short messages only, if the Czech spot check fails.
- Open for Claudia after her test: keep check-before-send (spec §13.1, now built) or send straight away
  like a WhatsApp voice note (small app change).
- Crash guard added 21 Nov (from Kalor): `lib/chat/audio.ts` loads expo-audio behind a try/require;
  `useDictation` is an inert stand-in without it and the chat screen keeps "Připravujeme". Checked: tsc clean,
  guard returns null when the module cannot load.
- Not part of this: playback in her cloned voice (ElevenLabs), which still needs her 30-minute recording and consent.

## To ship
1. `npx expo install expo-audio` (adds it to package.json and the lock file).
2. `supabase db push`, then `supabase functions deploy stt chat`.
3. Spot check: `deno run --allow-read --allow-env --allow-net --config supabase/functions/deno.json supabase/tests/export/stt_check.ts <memo.m4a>`.
4. New EAS build → TestFlight. Claudia's account is a tester, so the mic works for her; everyone else still sees "Připravujeme".
5. Device checklist (section 5), then `stt.access` → `"all"` when she is happy.

## Why now
Claudia, 20 Nov 2026: *"would it be possible to enable voice message recording in the
CLAUDIA AI chat for my account? ... I'd love to try sending longer voice messages and see
how well CLAUDIA AI processes and responds to them."*

Voice input is also a promised MVP feature that is not built yet (scope check 13 Nov, item 2).
So this is not extra work: we build the real feature and switch it on for her first.

## What the specs already say
Sources: `BUILD_SPEC.md` (G4.6 / G6b.3, A7, screen 15, Czech label "Hlasová zpráva") and
`SUPABASE_IMPLEMENTATION.md` §13.1, §5.7, storage table, §10.1. The 10 Aug Final Proposal
itself (§4.6, §6) is not in this repo or in the connected Documents/Desktop folders; the two
specs above were written from it.

- **Acceptance (G4.6 / G6b.3):** Czech dictation, **WER ≤ 15 %**, on iOS *and* Android;
  interruption, lock, backgrounding and permission denial handled **without data loss**.
- **A7:** measure WER on real Czech recordings (her vocabulary) before relying on it.
- **Flow (§13.1):** record m4a → upload to private bucket `stt-temp/{user_id}/{uuid}.m4a`
  → `stt` function → text **into the input box**. *"The user edits and sends; dictation
  never sends on its own."*
- **Privacy (§5.7):** dictation audio is **not stored**. Deleted in the same request; a
  sweep removes anything older than 10 min. Only the seconds reach `usage_ledger`.
- **Already in the database:** `usage_kind 'stt'`, cost kind `'stt'`, `input_method
  'text' | 'voice'` on messages, `inputMethod` in the chat request.
- **Not built:** the bucket, the `stt` function, any recording in the app (no audio
  library, no microphone permission). The mic button exists and shows "Připravujeme".

## Decisions (defaults; change before building if needed)
| # | Decision | Default |
|---|---|---|
| D1 | Provider and model | OpenAI **`gpt-transcribe`** (recommended now). `gpt-4o-transcribe` named in the spec is deprecated and shuts down **26 Feb 2027**. Model in `app_config model.stt`, so it can change without a deploy |
| D2 | Languages | `languages: ["cs"]` (`stt.languages`). Add `"sk"` only if the WER test shows Slovak users suffer |
| D3 | Send or review | **Review first**: text goes into the box, she can correct it, then sends (spec §13.1) |
| D4 | Longest recording | **10 minutes** (`limits.stt_max_seconds = 600`). At 48 kbps mono AAC that is about 3.6 MB, far under the 25 MB API limit |
| D5 | Message length | 10 min of Czech speech is about 8,000–9,000 characters; today's limit is 4,000. New `limits.voice_message_max_chars = 10000`, used when `inputMethod = 'voice'`. Typed messages keep 4,000 |
| D6 | Who gets it | `stt.access`: `'off' | 'testers' | 'all'`. Start with **`'testers'`** (Claudia's account is a tester). Switch to `'all'` after her test |
| D7 | Daily allowance | `limits.stt_daily_seconds = 3600` (1 h) per user; unlimited (test) accounts are exempt, like the reply caps |
| D8 | Vocabulary hints | `keywords`: the 49 card names + SAOHLIN, CLAUDIA AI, Stvořitel, Posvátná pauza, Kabala; `prompt`: one Czech sentence on the context |

## Work items

### 1. Database (one migration)
- [ ] Private bucket `stt-temp`, 10 MB per file, `audio/m4a`, `audio/mp4`, `audio/aac`, `audio/x-m4a`.
      Policy: authenticated users may **insert into their own folder only**; no read, no
      delete, no list for users (the function uses the service role).
- [ ] `app_config` rows: `stt.access`, `model.stt`, `stt.languages`,
      `limits.stt_max_seconds`, `limits.stt_daily_seconds`, `limits.voice_message_max_chars`.
- [ ] `start_turn`: when `p_input_method = 'voice'`, use `limits.voice_message_max_chars`.
- [ ] RPC `public.stt_available()` → boolean (access setting + `private.is_tester` for the
      caller). The app asks it to decide what the mic button does.
- [ ] Private helper for the function: check access, daily seconds used (from `usage_ledger`), unlimited flag.
- [ ] Sweep: delete `stt-temp` objects older than 10 minutes (pg_cron, every 10 min).
- [ ] pgTAP: bucket policy (own folder only), `stt_available` for tester / non-tester /
      off / all, voice length limit in `start_turn`.

### 2. Edge function `stt` (new, `verify_jwt = true`)
`POST /functions/v1/stt  { "path": "<uid>/<uuid>.m4a", "seconds": 23 }  →  { "text": "…" }`
- [ ] Path must be inside the caller's folder; `seconds` ≤ `limits.stt_max_seconds`.
- [ ] Access + daily allowance check; per-minute rate limit (same idea as chat).
- [ ] Download the file (service role), send to `/v1/audio/transcriptions` as multipart:
      `model`, `file`, `languages` (gpt-transcribe) **or** `language` (older models: never both),
      `keywords` (D8), `prompt`.
- [ ] **Always delete the object** (`finally`), success or failure.
- [ ] Write one `usage_ledger` row (`kind 'stt'`, seconds), and the cost row once
      `model.prices` has an `stt` price.
- [ ] Empty or silent recording → a clear Czech message, not an error page.
- [ ] Errors in Czech (DRAFT): too long, not available, daily limit, provider down (retryable).
- [ ] `config.toml` section; deploy with `supabase functions deploy stt`; `OPENAI_API_KEY` already set.
- [ ] Deno tests: path check, limits, request body shape per model, delete on failure.

### 3. App (needs a new native build: new module + microphone permission)
- [ ] `npx expo install expo-audio`; `app.json` plugin with the Czech microphone text
      (iOS `NSMicrophoneUsageDescription`, Android `RECORD_AUDIO`). DRAFT:
      „SAOHLIN potřebuje mikrofon, abys mohla CLAUDIA AI poslat hlasovou zprávu.“
- [ ] `useDictation` hook: permission → record (AAC m4a, mono, 22.05 kHz, 48 kbps) → stop
      → upload to `stt-temp/{uid}/{uuid}.m4a` → `functions.invoke('stt')` → text.
- [ ] Chat screen: mic button only works when `stt_available()` is true; otherwise the
      current "Připravujeme" dialog stays.
- [ ] Recording state: red mic + running timer (mm:ss), tap again to stop, a cancel
      control; warning at 9:30, auto-stop at 10:00 (keeps what was recorded).
- [ ] Transcribing state: „Přepisuji…“, input disabled meanwhile.
- [ ] Result: text inserted into the box (appended if she already typed something),
      `inputMethod: 'voice'` sent with the message; `maxLength` 10,000 for a voice message.
- [ ] No data loss (G4.6): phone call, lock or app to background → stop and keep the file,
      offer to transcribe it; upload or transcription failure → keep the file locally and
      offer „Zkusit znovu“; the local file is deleted after success or cancel.
- [ ] Permission denied → dialog with a button to open Settings.
- [ ] i18n strings (cs + en), all marked DRAFT for Claudia.
- [ ] Check against screen 15 of her design, if it exists in the design files.

### 4. Release
- [ ] `supabase db push`, `supabase functions deploy stt chat`.
- [ ] EAS production build → TestFlight (iOS). Android build when Android is done.
- [ ] Tell Claudia: what to test, review-before-send, 10-minute limit.

### 5. Testing
- [ ] **WER test (A7, G4.6):** 10–20 Czech recordings, ideally Claudia's own voice and
      vocabulary (cards, Stvořitel, Posvátná pauza), short and long, quiet and noisy.
      Target WER ≤ 15 %. Script compares transcript to a typed reference.
- [ ] Device checklist: 5 s, 1 min, 9 min, 10 min (auto-stop); lock screen while
      recording; incoming call; app to background; airplane mode during upload; permission
      denied then granted; cancel; edit text then send; reply quality on a long message.
- [ ] Usage rows appear; the audio object is gone from `stt-temp` after each test.

### 6. Privacy and legal (for the lawyer list, not blocking her test)
- [ ] Privacy policy: voice recordings are sent to OpenAI for transcription and not stored.
- [ ] DPIA / record of processing: add dictation (OpenAI as processor, EU data residency
      still to confirm, scope item §12).

## Order and estimate
1. Migration + `stt` function + tests (about half a day).
2. WER spot check with 3–5 Czech recordings through the function (an hour), before the app work.
3. App recording, upload, states, failure handling (about a day).
4. Build + TestFlight + device checklist (half a day, plus Apple processing).

**About 2 working days** to TestFlight for Claudia.

## Open questions
- Q1 (Claudia): can she record 10–20 short reference phrases for the WER test, with the text she read?
- Q2: Slovak too (D2)? Decide after the test.
- Q3: Price per minute of `gpt-transcribe` for `model.prices` (not on the docs page; check the pricing page).
