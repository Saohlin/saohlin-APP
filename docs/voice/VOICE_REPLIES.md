# Voice replies: CLAUDIA AI's answers read aloud in Claudia's voice

**Design doc for the backend and the app.** Version 3.1, 14 Dec 2026 (v3 of 8 Dec + the phone spike results, section 10.1): **the answer is made in parts; the phone downloads each part and plays them in order; the server joins them into one saved file** (decision D9, after the iPhone playback research in section 14).
Status: **phone spike done on iPhone and Android (14 Dec): the design works.** One change from it: the phone asks whether a part is ready before downloading it (4.3), because Android's download gives up after ~10 s without an answer. Next: the real backend build.

What changed from version 2: no direct streaming into the player (fails on iPhone), no stream tickets, no `tts-stream` function. New: parts, `tts-part` function, local files on the phone, `tts.mode` switch, ElevenLabs request fixes (4.2).

---

## 1. What we are building

Under every finished CLAUDIA AI answer there is a speaker button („Poslechnout"). Tapping it plays that answer aloud, in Czech, in Claudia's cloned voice.

| Rule | Where it comes from |
|---|---|
| Voice plays **only when the user taps**. Never automatically. | Master Doc v1.5: "optional, not automatic"; Final Proposal §6 |
| Sound starts quickly (target: under 2 s on a normal connection) | Measured 8 Dec (section 10) |
| A replay is free and instant | Final Proposal §6 ("audio cached so replaying costs nothing") |
| **Daily listening allowance** per member | Final Proposal §6, §10 |
| Every audio file is **marked as AI-generated**; users see the voice is AI | Final Proposal §13; EU AI Act Art. 50 (in force since 2 Aug 2026) |
| Paying members only (plus test accounts) | No free trial at launch (Claudia, 24 Nov) |
| **Claudia's account first**, then everyone | Same rollout as voice input |

**Not in this version:** automatic playback; word highlighting; a live voice conversation (2027); playing offline; lock-screen playback; the pre-recorded welcome / 49 card intros / daily opening (later, section 12).

---

## 2. How it works

### 2.1 The idea in one paragraph
A whole answer takes ElevenLabs about 4 s to make (1,000 characters, Multilingual v2). Waiting for it is too slow; streaming it straight into the player does not work on iPhone (section 14). So the server makes the **first one or two sentences first** (≈ 1 s), the phone **downloads that small file and starts playing**, and while it plays (10-15 s) the server makes the rest. Each part is a normal, complete MP3 file on the phone, which every player handles. When all parts are made, the server **joins them into one saved file** for replays.

### 2.2 First time an answer is played

```
App                                Supabase                                         ElevenLabs
───                                ────────                                         ──────────
tap „Poslechnout"
 ├─ POST /tts {messageId} ───────► tts function
 │                                  1. who is calling (token)
 │                                  2. tts_begin: own finished answer? member? allowance?
 │                                     not too long? already saved? already being made?
 │                                     → new: row "generating", N parts, characters counted
 │ ◄── {job, parts: N} (~0.2 s) ──  3. answers at once; in the background (waitUntil):
 │                                     for each part i = 0..N-1, in order:
 │                                     ─── part text + previous_text/next_text ──────► makes part i
 │                                     ◄────────────────────────── complete MP3 ────────
 │                                     add the AI marker, save part i, mark it ready,
 │                                     delete the ElevenLabs history item
 ├─ part 0 ready? ───────────────► tts-status (POST {job}) → {partsReady, …}  (every 400 ms)
 ├─ download part 0 ─────────────► tts-part function (GET ?job&i=0, user's token)
 │   (≈ 1-1.5 s after the tap)      returns the MP3 with its length
 ├─ play the local file
 ├─ download part 1 while part 0 plays, add it to the queue, … part N-1
 │                                  4. after the last part: join all parts into one file
 │                                     (one AI marker), save it, row "ready", log
```

### 2.3 Any later play (replay, also on another phone)

```
tap → POST /tts → saved already → {saved: signed link, 1 hour}
→ the phone downloads the one file and plays it. No ElevenLabs call, no cost, no allowance used.
```

### 2.4 How the text is split into parts
- **Part 0:** whole sentences from the start, at least 80 and at most 250 characters (ends at `.` `!` `?` `…` or a line break). If the first sentence alone is longer than 250, cut at the last comma or space before 250.
- **Part 1:** the next whole sentences, up to ≈ 1,200 characters (made in ≈ 5 s, while part 0 plays for 10-15 s).
- **Further parts:** up to ≈ 1,500 characters each. Each plays for ≈ 100 s and is made in ≈ 6 s, so the server is always ahead.
- An answer of 250 characters or less is **one part**.
- The split is a pure function of the text (`splitParts`), with Deno tests. The same text always gives the same parts.
- **Joins sound natural:** every ElevenLabs file has ≈ 0.15 s of silence at the start and ≈ 0.27 s at the end; Claudia's clone pauses 0.17-0.63 s between sentences (median 0.30 s). A join at a sentence end is ≈ 0.4 s plus the player's own gap (to be measured; must be under 0.2 s).

### 2.5 Key decisions

1. **Parts, downloaded, then played** (D9). Works the same on iPhone and Android, needs no new native module and no new App Store build. First sound ≈ 1.3-1.8 s instead of 4-7 s.
2. **`tts.mode` switch** (`parts` / `whole`). `whole` = one part only = the safe fallback (waits for the whole file), switchable without a new app build.
3. **A saved copy on our server** (private Supabase Storage bucket, EU / Frankfurt). Replays are instant and free on any phone. Deleted with the conversation or account, and after `tts.cache_days` (90) at the latest.
4. **The phone never sends text to speak.** Only the answer's id. Nobody can make Claudia's voice say anything else.
5. **The phone downloads with the user's normal login** (`Authorization` header) into its own cache folder and plays the local file. No headers inside the player (Android's playlist ignores them, section 14).
6. **The ElevenLabs history item is deleted right after each part** (Claudia's plan keeps texts otherwise).
7. **Voice, model, voice settings, pronunciations and the mode are settings**, changeable without a deploy or a new app build. Changing any of them except the mode makes new audio.

---

## 3. Backend: database (one migration)

### 3.1 Settings (`app_config`)

| Key | Start value | Meaning |
|---|---|---|
| `tts.access` | `"testers"` | Who can listen: `off`, `testers`, `all` |
| `tts.mode` | `"parts"` | `parts` (fast start) or `whole` (one file, fallback) |
| `tts.voice_id` | `"0v8zEuojABvcIjPuLSbn"` | ElevenLabs voice. Now "CLAUDIA AI test" (quick clone); later the professional clone |
| `model.tts` | `"eleven_multilingual_v2"` | or `eleven_flash_v2_5`, `eleven_v4`. Final choice by ear (D1) |
| `tts.voice_settings` | `null` | Optional ElevenLabs voice settings |
| `tts.settings_version` | `1` | Raise by 1 whenever voice settings or pronunciations change, so new audio is made |
| `tts.replacements` | `{}` | Pronunciation fixes, e.g. `{"CLAUDIA AI": "Klaudia Ej Aj"}` |
| `limits.tts_max_chars` | `6000` | Longest answer that can be read aloud |
| `limits.tts_daily_chars` | `8000` | Characters per user per day (Prague), ≈ 9-10 minutes. Test accounts exempt |
| `limits.tts_per_minute` | `6` | New answers read aloud per minute per user (replays don't count) |
| `tts.cache_days` | `90` | Saved copies older than this are deleted |

### 3.2 Table `public.tts_audio` (one row per answer per voice)

| Column | Meaning |
|---|---|
| `id` (= the job id), `user_id`, `message_id` (→ messages, **on delete cascade**) | whose answer |
| `voice_id`, `model`, `settings_version` | what made it. **Unique together with `message_id`** = the cache key |
| `status` | `generating` / `ready` / `failed` |
| `parts_total`, `parts_ready` | progress of the parts (0..N) |
| `chars`, `bytes`, `storage_path`, `ai_marked` | the joined, saved file |
| `created_at`, `updated_at`, `ready_at` | `updated_at` moves with every part (stuck detection) |

RLS on, **no access for users at all** (everything goes through the functions).

### 3.3 Storage
- Bucket `tts-audio`: **private**, `audio/mpeg`, 10 MB per file. **No policies for users.**
- Saved file: `{user_id}/{job_id}.mp3` (the job id is unique per answer + voice + model + settings version). Handed out as a signed link (1 hour).
- Part files: `{user_id}/parts/{job_id}/{i}.mp3`. Only read by `tts-part`. Deleted by the sweep 10 minutes after the job is `ready` or `failed` (a second phone may still be downloading).
- **Deleting:** a trigger on `tts_audio` deletes (conversation purge, account deletion, cache expiry all cascade into it) puts the storage paths into `ops.tts_storage_trash`. Every 10 minutes `ops.tts_tick()` (pg_cron) runs the sweep and, if anything waits, calls the `jobs` function with `{"task":"tts_cleanup"}`, which removes the files through the Storage API and retries ElevenLabs history deletes (`ops.tts_history_pending`; only ids our function created, never Claudia's own items).

### 3.4 Functions

| Function | Called by | What it does |
|---|---|---|
| `private.tts_allowed(user)` | internal | `tts.access` allows the user **and** they are a paying member, a test account or a tester |
| `public.tts_available()` | **app** | Should the speaker play for me? (else „Připravujeme") |
| `public.tts_begin(user, message_id)` | `tts` | Checks in order: allowed → AI not paused → own **assistant** answer, `complete`, conversation not cleared → **saved copy `ready`? → `{saved, path}` (no limits)** → row `generating` with progress in the last 3 min? → **`{job, parts}` of that row (no new charge; the second tap / phone joins it)** → too long → per-minute → daily → create/refresh the row (`generating`, `parts_ready = 0`), count the characters → `{job, isNew: true}` + the decrypted text, mode, voice, model, settings |
| `public.tts_set_parts(job, n)` | `tts` | Number of parts, right after the split |
| `public.tts_part_done(job, i)` | `tts` (background) | `parts_ready = i + 1`, `updated_at = now()` |
| `public.tts_state(user, job)` | `tts` (status), `tts-part` | The caller's own job only → `{status, partsReady, partsTotal}`; null otherwise |
| `public.tts_finish(job, ok, path, bytes, ai_marked)` | `tts` (background), sweep | `ok`: `ready`. Not ok: `failed` **and the characters are given back** |
| `public.tts_history_failed(id)`, `tts_cleanup_take(n)`, `tts_cleanup_done(paths, ids)` | `tts`, `jobs` | The delete queues for files and ElevenLabs history ids |
| `public.log_ai_calls(...)` | `tts` | Takes a `provider` per call (`elevenlabs`) |
| `ops.tts_sweep()` | `ops.tts_tick()` (pg_cron, every 10 min) | `generating` with no progress for 3 min → `failed` + refund; part files of finished jobs older than 10 min → trash; rows older than `tts.cache_days` → delete (trash queue) |

### 3.5 Tests (pgTAP `25_voice_replies`)
Settings; `tts_available` for tester / ordinary user / member / non-member / access off-testers-all; `tts_begin`: own answer → job, someone else's / user message / cleared conversation → `NOT_FOUND`, saved copy → path without counting, already generating → same job without counting, stuck → new charge, too long, per-minute, daily limit, test account exempt, AI paused; `tts_part_state` only own job; `tts_finish` refund on failure; delete cascade → trash queue; users cannot read the table or the bucket; `01_schema_security` list updated.

---

## 4. Backend: the two Edge Functions

### 4.1 `POST /functions/v1/tts` (`verify_jwt = true`)
Body `{ "messageId": "<uuid>" }`. Answers JSON:

| HTTP | Body | Meaning |
|---|---|---|
| 200 | `{ "saved": "<signed link>" }` | Saved copy; download it and play |
| 200 | `{ "job": "<uuid>", "parts": N }` | Download parts 0..N-1 from `tts-part` |
| 4xx/5xx | `{ "code": …, "retryable": … }` | See 4.4 |

On a new job it answers at once and makes the parts in the background (`EdgeRuntime.waitUntil`), in order, one ElevenLabs request at a time. After the last part: join (4.2 step 5), upload, `tts_finish(ok)`, `log_ai_calls`.

### 4.2 Making one part (inside `tts`)
1. Clean the text once (no markdown, links, bullets, emoji; `tts.replacements`, longest first), then `splitParts`.
2. ElevenLabs `POST /v1/text-to-speech/{voice}?output_format=mp3_44100_64`, body `{ text, model_id, voice_settings?, previous_text?, next_text? }`:
   - `previous_text` = up to 500 characters before the part, `next_text` = up to 500 after (ElevenLabs' advice for split text; keeps the tone across joins; needs no history).
   - **No `enable_logging=false`** (Enterprise only, and it switches off stitching).
   - **`language_code: "cs"` only for Flash / v4**; Multilingual v2 ignores it.
   - 429 (`too_many_concurrent_requests`, `system_busy`) or 5xx: **one retry after 300-800 ms (random)**, then fail. 401 / 422: no retry. Timeout 30 s per part.
3. Put the ID3 AI marker in front, upload `parts/{job}/{i}.mp3`, `tts_part_done(job, i)`.
4. Delete the ElevenLabs history item (`history-item-id` header).
5. **Join:** for each part, drop its own ID3 tag and its first frame if that frame is a `Xing`/`Info` header (ElevenLabs adds one; it holds the frame count of that part only, and iPhone could then think the joined file ends after part 0), concatenate the frames, put one AI marker in front. Same format for all parts (mp3, 44.1 kHz, 64 kbps, mono) → safe to join. Deno tests with real ElevenLabs files.
6. A part fails after the retry → `tts_finish(not ok)` (characters given back); `tts` {job} answers `TTS_FAILED` (one code for every background failure in v1; the detail, e.g. `el_quota_exceeded`, is in `ops.ai_calls`); the phone stops after the parts it already has and shows the error.
7. Logs: codes, sizes, timings per part. **Never the text.**

### 4.3 `POST /functions/v1/tts-status` and `GET /functions/v1/tts-part?job=<uuid>&i=<n>` (both `verify_jwt = true`)
**Why two:** the phone downloads with `File.downloadFileAsync`, and on Android that download **gives up after about 10 s** if the server has not started answering (`SocketTimeoutException`, spike 14 Dec). So the server never holds a download open while a part is being made. The phone asks first, with a normal `fetch`, and downloads only a part that is ready.

`tts-status` (one function with `tts` is fine: `POST /tts {job}` → status):
1. Token user must own the job (`tts_part_state`).
2. Answers JSON at once: `{ status, partsReady, partsTotal }` or an error code (4.4). The phone asks every 400 ms while it waits for the next part, and stops asking once all parts are downloaded.

`tts-part`:
1. Token user must own the job; part `i` must be ready (else `409 PART_NOT_READY`, answered at once).
2. Answer `200`, `Content-Type: audio/mpeg`, **`Content-Length`**, `Cache-Control: private, no-store`, the part's bytes (read from Storage with the service key).
3. **A non-200 answer makes `downloadFileAsync` throw** ("response has status 403", both platforms; nothing is saved). So the phone gets error **codes** only from `tts` / `tts-status` JSON; a failed download is treated as `TTS_FAILED` (retry once, then the error text).

### 4.4 Error codes

| HTTP | Code | When | Retry |
|---|---|---|---|
| 400 | `INVALID_INPUT` | bad id / part number | no |
| 401 | `UNAUTHENTICATED` | no valid login | no |
| 403 | `NOT_AVAILABLE` | not allowed, not a member, no key configured | no |
| 403 | `AI_PAUSED` | AI processing paused / consent withdrawn | no |
| 404 | `NOT_FOUND` | not their answer / job, not finished, cleared, empty | no |
| 413 | `TOO_LONG` | over `tts_max_chars` | no |
| 429 | `RATE_LIMITED` | too many per minute | yes |
| 429 | `DAILY_LIMIT` | allowance used up | tomorrow |
| 503 | `TTS_BUSY` | ElevenLabs concurrency limit still full after the retry | yes |
| 503 | `TTS_QUOTA` | credits / the key's credit limit used up | no |
| 502 | `TTS_FAILED` | ElevenLabs error, timeout, database or storage error | yes |
| 409 | `PART_NOT_READY` | `tts-part` asked for a part that is not made yet (should not happen; the phone asks `tts-status` first) | yes |

### 4.5 Secrets and config
- `ELEVENLABS_API_KEY` in Supabase secrets only: Text to Speech **Access**, History **Write**, everything else **No Access**, with a credit limit. **The test key pasted in chat on 8 Dec must be deleted before production.**
- `[functions.tts]` (POST: begin + status) and `[functions.tts-part]`, both `verify_jwt = true`.
- Edge Function wall clock: 150 s on the Free plan, 400 s on Pro. The longest answer (6,000 characters) takes ≈ 25 s to make in total.

---

## 5. App (frontend)

### 5.1 Files

| File | Purpose |
|---|---|
| `lib/api/tts.ts` | `ttsAvailable()`; `requestReplyAudio(messageId)` → `{saved}` / `{job, parts}` / error code; `partStatus(job)` → `{status, partsReady, partsTotal}` (plain `fetch` with a timeout); `downloadPart(job, i)` and `downloadSaved(url)` → a local file (`File.downloadFileAsync` with the `Authorization` + `apikey` headers, into `Paths.cache/tts/`) |
| `lib/chat/useReplyAudio.ts` | One queue for the whole chat; state per answer; play, pause, stop; downloads the next part while the current one plays |
| `components/ui/Chat.tsx` | Button states |
| `components/ui/Icon.tsx` | `pause` icon (Phosphor `Pause`) |
| `app/(app)/(drawer)/chat.tsx` | `onListen` per answer; toasts |
| `i18n/cs.ts`, `en.ts` | Texts (DRAFT, editable in admin "Texty aplikace") |

No new native module (`expo-audio` and `expo-file-system` are already in the app). **No new App Store build is required** for v1.

### 5.2 Playing
- **Queue:** an expo-audio playlist (`createAudioPlaylist`), local files only. Part 0 starts it; each next part is `add()`-ed as soon as it is downloaded. **Confirmed on iPhone (iOS 26.2.1) and Android 16 (emulator), 14 Dec:** it moves to the next part by itself. Fallback if a later Expo version breaks it: one player + `replace()`.
- **Late part** (the current part ended before the next one arrived; the playlist reports `didJustFinish` with one track): show the spinner; when it arrives, `add()` + `skipTo(i)` + `play()`. **Confirmed on both.**
- **Waiting for a part:** ask `tts-status` every 400 ms, download as soon as `partsReady > i`. Never a download that waits on the server (Android gives up after ~10 s).
- **One answer at a time.** Tapping another answer stops the first and clears the queue. Loaded behind the existing guard `lib/chat/audio.ts`.
- Audio mode: plays with the iPhone silent switch on; other apps' audio pauses (`interruptionMode: 'doNotMix'`).
- Total length: shown once the saved file is played; for the first play, elapsed time only.
- Stops when: leaving the chat, opening another conversation, starting dictation, signing out, clearing the conversation. Phone call / alarm / headphones out → pauses.
- **No lock-screen controls on the playlist** (open Android crash, Expo #52192).
- **Local files** live in `Paths.cache/tts/` and are deleted when the chat screen closes, on sign-out and on app start. The phone never keeps audio longer than the session.

### 5.3 The button (top right of the answer, next to Copy)

| State | Looks like | Tap does |
|---|---|---|
| idle | speaker | start |
| loading (first part, or a late part) | small spinner | cancel |
| playing | pause | pause |
| paused | speaker (accent colour) | continue |

Only on finished answers (`status === 'done'`); never while writing or on events. `tts_available()` false → „Připravujeme" (as now). A small **„Hlas vytvořený AI"** label while loading / playing. Screen-reader labels; haptic on play / pause.

### 5.4 Texts (Czech, DRAFT)

| Key | Czech | When |
|---|---|---|
| `chat.listen` | Poslechnout | exists |
| `chat.listenPause` | Pozastavit | playing |
| `chat.listenLoading` | Načítám hlas… | loading |
| `chat.aiVoiceLabel` | Hlas vytvořený AI | loading / playing |
| `chat.listenDailyLimit` | Dnešní poslech je vyčerpaný. Zítra si můžeš odpovědi zase poslechnout. | `DAILY_LIMIT` |
| `chat.listenBusy` | Chvilku počkej, pak to zkus znovu. | `TTS_BUSY`, `RATE_LIMITED`, `PART_NOT_READY` |
| `chat.listenFailed` | Hlas se teď nepodařilo načíst. Zkus to prosím znovu. | `TTS_FAILED`, download or player error |
| `chat.listenOffline` | Pro poslech je potřeba připojení k internetu. | offline |
| `chat.listenUnavailable` | Poslech teď není k dispozici. | `NOT_AVAILABLE`, `TTS_QUOTA` |
| `chat.listenTooLong` | Tahle odpověď je na poslech příliš dlouhá. | `TOO_LONG` |

### 5.5 Later
Lock-screen playback (`enableBackgroundPlayback` + lock-screen controls on a single player, not the playlist; Android stops after ~3 min without them; new native build). „Poslechnout" in the long-press menu. Offline replay. Settings switch + "minutes left today". Pre-recorded welcome / card intros / daily opening. Real-time conversation (2027, `@elevenlabs/react-native`).

---

## 6. Edge cases

| # | Situation | What happens |
|---|---|---|
| 1 | Double tap | Second tap pauses / cancels; one request |
| 2 | Two devices, same answer, same moment | Both get the same job; both download the same parts; charged once |
| 3 | Another answer tapped while one plays | First stops, queue cleared, second starts |
| 4 | Answer still being written | No button |
| 5 | Answer over 6,000 characters | `TOO_LONG`; text stays readable |
| 6 | Allowance would run out | Refused before ElevenLabs (`DAILY_LIMIT`); replays of saved answers still work |
| 7 | ElevenLabs busy (5 at once on v2, 10 on Flash) | One retry per part, then `TTS_BUSY`; characters given back. One request per answer at a time keeps us far below the limit |
| 8 | ElevenLabs fails in a later part | The phone plays the parts it has, then shows `chat.listenFailed`; characters given back; next tap starts again |
| 9 | Credits or key limit used up | `TTS_QUOTA`; we see `el_quota_exceeded` in `ai_calls` |
| 10 | Connection drops while downloading | That download fails → error; the server keeps making the parts; the next tap joins the job or plays the saved copy |
| 11 | App killed mid-answer | Server finishes and saves; next tap plays the saved copy |
| 12 | Late part (slow network) | Spinner, then continues at the next part (tested on both phones) |
| 25 | A download fails (timeout, 4xx/5xx: `downloadFileAsync` throws) | Retry that part once; then stop with `chat.listenFailed`. Error codes come from `tts` / `tts-status`, never from a download |
| 13 | Membership ended | New answers and saved copies refused (`NOT_AVAILABLE`, checked before the cache) |
| 14 | Conversation cleared | Refused (`NOT_FOUND`); on purge the saved files are deleted |
| 15 | Account deleted | Rows cascade → files deleted by the worker |
| 16 | Voice / model / settings changed | New audio on the next tap; old copies expire |
| 17 | Crisis answer | Read like any answer (D4) |
| 18 | Markdown / emoji / links | Removed before speaking |
| 19 | Silent switch on / phone call / headphones out | Plays / pauses / pauses |
| 20 | Dictation started | Playback stops first |
| 21 | History delete fails | Logged; nightly sweep deletes it |
| 22 | Background work dies (worker limit, crash) | No progress for 3 min → sweep marks `failed`, gives the characters back |
| 23 | Test account (Claudia) | No daily limit; still logged |
| 24 | iOS media services reset while playing (Expo #54478) | The playlist may stop advancing → listen for the reset and restart from the current part |

---

## 7. Security and privacy

**Security**
- ElevenLabs key only in Edge Function secrets; restricted; credit limit.
- Only the caller's **own finished answers**; no free text, no voice choice.
- User id only from the verified token; `tts-part` checks the job belongs to the caller.
- Bucket private, no user policies; signed links (saved copy only) for 1 hour, per user folder.
- Per-minute limit + daily allowance + tester/all switch.

**Privacy (GDPR)**
- Tapping „Poslechnout" sends **that answer's text to ElevenLabs**; only then.
- On Claudia's plan ElevenLabs processes it **outside the EU** and keeps it in her history unless deleted → we delete each item right away + a **nightly sweep** of anything older than 1 hour.
- **Audio is stored on our server** (Supabase, Frankfurt, EU), private, per user, deleted with the conversation or account and after 90 days at the latest. On the phone only for the session.
- Usage rows contain only character counts. Logs never contain text.
- **For the lawyer / privacy policy:** ElevenLabs as a processor; transfer outside the EU (DPA + SCCs); retention (ElevenLabs ≤ 1 hour; our copy ≤ 90 days); answers can contain sensitive data (GDPR Art. 9). ElevenLabs' DPA accepted in Claudia's account.

---

## 8. AI disclosure (EU AI Act Art. 50)
1. **ID3 marker** at the start of every part and every saved file (`AI_GENERATED=true`, generator, `C2PA_ASSERTION=c2pa.ai_generated`, Czech comment). Tested 8 Dec: players play the file normally, tags readable.
2. **Visible label** „Hlas vytvořený AI".
3. **„O CLAUDIA AI" page:** one line (Claudia to approve).
4. Optional later: ElevenLabs Watermark (Beta).

---

## 9. Costs
- Claudia's ElevenLabs account, Creator plan (363,000 credits on 8 Dec).
- Measured: 210 characters = 87 credits (Multilingual v2, v4) or 43 (Flash). ≈ 0.4 / 0.2 credits per character.
- Typical answer (1,000-1,500 characters) ≈ 400-600 credits (v2) or 200-300 (Flash). 363,000 credits ≈ 600-900 answers (v2) or 1,200-1,800 (Flash).
- `previous_text` / `next_text` are context; the spike confirms from the `character-cost` header that they are not charged.
- Replays from the saved copy: free.
- Storage: ~0.5 MB per minute of speech; small.
- Before everyone: a bigger ElevenLabs plan (more credits **and** more concurrency: Pro = 10 on v2 / 20 on Flash).

---

## 10. Measured (8 Dec, Claudia's account, test voice)

| Test | Multilingual v2 | Flash v2.5 |
|---|---|---|
| 210 characters, full file | 1.5 s | 0.9 s |
| **1,002 characters (≈ 70 s of speech), full file** | **4.1 s** | 2.3 s |
| 1,002 characters, streaming, first sound | 1.3 s | 0.6 s |
| Concurrency limit (Creator) | 5 | 10 |
| `history-item-id` header / history delete | yes / HTTP 200 | yes / HTTP 200 |
| Silence at start / end of a file | 0.15 s / 0.27 s | 0.05 s / 0.26 s |
| Pauses inside a 70 s answer | 0.17-0.63 s, median 0.30 s | |
| File start | 44-byte ID3 (`Lavf`) + `Info` frame | same |

### 10.1 Phone spike (9-14 Dec; `tts-spike`, Claudia's Test 01 answer, 1,002 characters → part 0 ≈ 150 + part 1 ≈ 850)

| Check | iPhone (iOS 26.2.1, Expo Go) | Android 16 (emulator, Expo Go) |
|---|---|---|
| Tap → first sound, parts, Multilingual v2 | **1.1-2.2 s** (one run 3.2 s on a slow connection) | **0.95-1.16 s** (one run 2.6 s) |
| Tap → first sound, parts, Flash | 0.7 s | not run |
| Tap → first sound, whole file (D) | 3.6-3.7 s | 3.3 s |
| Part 1 ready | 1.4-2.6 s after part 0 started (part 0 plays 11-13 s) | 2.5-2.8 s after |
| Playlist moves to part 1 by itself | yes | yes |
| Late part (part 0 ended first) → continues by itself after `skipTo` + `play` | yes | yes |
| Joined file: full length read; seek to 5 s before the end | 74.9 s / not run | 73.0 s / yes, finished cleanly |
| Pause / resume during playback | yes | not run |
| Server answers 403 → `downloadFileAsync` | throws `status 403`, nothing saved | same |
| Server holds the download 20 s before answering | (not seen) | **throws `SocketTimeoutException` after ~10 s** → design change 4.3 |
| Join sounds natural (by ear) | **yes** (Asma, 14 Dec) | first run: not natural; re-test the same evening: **all good** (Asma, 14 Dec; emulator glitch likely). Re-check on a real Android phone before release |

Spike code removed 15 Dec; `parts.ts` stayed for the real build.

---

## 11. Code in the repo (uncommitted, branch `cards`)

| File | Status (14 Dec) |
|---|---|
| `supabase/migrations/20261208100000_voice_replies.sql` | **Done (v3.1).** pgTAP `25_voice_replies` (52 checks) + `01_schema_security`: the whole suite passes locally (Postgres 16) |
| `supabase/functions/_shared/tts/parts.ts` + `parts_test.ts` | **Done.** 12 tests |
| `supabase/functions/_shared/tts/tts.ts` + `tts_test.ts` | **Done.** `handleStart`, `makeParts`, `handleStatus`, `handlePart`, `runCleanup`; 20 tests with fakes |
| `supabase/functions/_shared/tts/deps.ts` | **Done.** Supabase + ElevenLabs wiring |
| `supabase/functions/tts/index.ts`, `tts-part/index.ts`, `jobs/index.ts` (task `tts_cleanup`), `config.toml` | **Done.** `deno check` + `deno lint` clean |
| App (section 5): `lib/api/tts.ts`, `lib/chat/useReplyAudio.ts`, `Chat.tsx` button states, `pause` icon, `chat.tsx` wiring, texts | **Done 15 Dec**, deployed for testers; type check + app checks pass. Open: slow start on the first test (timing log in dev builds) |
| Spike files | **Removed 15 Dec** (screen, settings row, `tts-spike` function, its config block) |

## 12. Build order

1. **Spike (half a day to a day): the parts on real phones.** A test function `tts-spike` (fixed sample text, no user data) + a hidden test screen (both removed 15 Dec, after the results). Must show, on an iPhone and an Android phone:
   1. part 1 added while part 0 plays → the join sounds natural (player gap under 0.2 s)
   2. late part: part 0 ends first → part 1 still starts
   3. `File.downloadFileAsync` with the login headers against an Edge Function
   4. the joined file (ID3 + Info removed) plays with its full length; seeking near the end works
   5. pause / resume across a join
   6. the `replace()` fallback
   7. real timing from tap to first sound (parts vs whole)

   Result decides: playlist or `replace()`, and the `tts.mode` start value. The spike files are removed before the real build.

   **Done 14 Dec (10.1):** playlist on both phones; `tts.mode = "parts"`; download only ready parts (4.3).
2. **Backend:** migration + pgTAP 25 + both functions + Deno tests → all tests green. **Done 14 Dec.**
3. **App:** icon, `lib/api/tts.ts`, `useReplyAudio`, button states, chat wiring, texts → type check + app checks.
4. **Deploy to dev:** `db push`, secret, deploy `tts`, `tts-part`, `jobs` (the `jobs` function needs `ELEVENLABS_API_KEY` too; secrets are per project, so setting it once covers all).
5. **Phone tests:** every row of section 6 that can be tested.
6. **TestFlight to Claudia** (her account is a tester → only she gets the button).
7. **Professional clone** (Claudia, on a call, her laptop) → change `tts.voice_id` → she listens, picks the model (D1).
8. **Before everyone:** new production key, sweeps on, privacy policy + lawyer, bigger plan, `tts.access = "all"`.

---

## 13. Open decisions

| # | Question | Proposal | Who |
|---|---|---|---|
| D1 | Model | Multilingual v2 to start; compare with Flash and v4 on her real clone | Claudia, by ear |
| D2 | Daily allowance | 8,000 characters ≈ 9-10 minutes | Claudia |
| D3 | Pronunciation of „CLAUDIA AI" | Ask Claudia | Claudia |
| D4 | Crisis answers | Keep the button, or hide it on crisis answers | Asma + Claudia |
| D5 | Lock-screen playback | Not in v1 | Claudia |
| D6 | Cache key | Message + voice + model + settings version | **decided** |
| D7 | Texts (5.4), „O CLAUDIA AI" line | Drafts above | Claudia |
| D8 | Sweeps (ElevenLabs history, stuck jobs, part files, old copies, storage trash) | In the existing `jobs` worker | **decided** |
| D9 | How the first play reaches the phone | **Parts, downloaded, played in order; joined copy saved** (research 8 Dec, spike 14 Dec). Fallback `tts.mode = whole` | **decided** |
| D10 | How long saved copies are kept | 90 days | Asma + lawyer |

---

## 14. Research behind this design (8 Dec 2026)
Full notes: project doc `SAOHLIN_voice_replies_research.md`, section 5.
- **Direct streaming fails on iPhone:** ElevenLabs' stream has no length and no range support; iPhone's player (AVPlayer) first asks for bytes 0-1 and needs a 206 or a length, else "byte range and no content length" (Apple Developer Forums; Apple support said chunked without a length is not supported). expo-audio uses AVPlayer on iPhone.
- **Installed expo-audio 57.0.5, read in `node_modules`:** iPhone playlist = AVQueuePlayer, `add()` appends while playing, headers per file work. **Android playlist ignores `headers`** (one shared data source; open Expo issue #51434) → we download first and play local files. Other open playlist bugs: Android lock-screen crash (#52192), iPhone stops after a media reset (#54478).
- **expo-file-system 57.0.7:** `File.downloadFileAsync(url, dest, { headers })`.
- **ElevenLabs:** "split long text into segments; use previous_text / next_text"; `language_code` ignored by Multilingual v2; `enable_logging=false` is Enterprise-only and disables stitching; request ids must be under 2 hours old (not needed with previous/next text).
- **Our files:** ID3 + `Info` frame at the start (strip both when joining); 0.15 s / 0.27 s silence at the ends; natural pauses 0.17-0.63 s.
- **Supabase Edge Functions:** 256 MB memory, 2 s CPU (waiting does not count), wall clock 150 s Free / 400 s Pro; background work with `EdgeRuntime.waitUntil` (the official ElevenLabs + Supabase guide uses it).
- **Server proxy holds the key** (ElevenLabs: never ship a key in a mobile app). **`@elevenlabs/react-native`** is the live-call SDK, not for reading a finished answer.
- **Options compared:** A direct stream (fails on iPhone) · **B parts (chosen)** · C react-native-audio-api (works, but a new native module and build; reserve) · D whole file (fallback, 4.1 s / 2.3 s Flash).
