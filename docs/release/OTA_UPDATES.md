# Over-the-air updates (EAS Update)

Set up 15 Dec 2026. JavaScript changes (screens, logic, texts, images) reach phones
without a new App Store / TestFlight build. Native changes still need a build.

## How it is set up
- `expo-updates` (SDK 57) in the app; `app.json` → `updates.url` = this project's EAS Update server.
- `runtimeVersion: { policy: "fingerprint" }`: every build gets an id made from its native
  layer (native modules, SDK, config plugins, native settings in `app.json`). An update only
  goes to builds with the **same** id, so an update can never land on a build that lacks
  the native code it needs. The generated `ios/` and `android/` folders are git-ignored and
  are **not** part of the id (checked 15 Dec), so local leftovers change nothing.
- `eas.json` → production builds listen on channel **`production`**.
- The app checks on every launch (`ON_LOAD`), downloads in the background and uses the new
  code from the **next** launch (`fallbackToCacheTimeout: 0`: it never waits for the network
  to start).

**The first build that can receive updates is the first build made after this setup.**
Older TestFlight builds (up to build 20) never will.

## Publish an update
1. Check the change: `npm run verify` (and try it in the simulator / on a phone).
2. Commit it.
3. Publish:
   ```
   npm run update:prod -- --message "Faster voice start"
   ```
   (`eas update --channel production --environment production`). `--environment production`
   makes the update use the EAS environment variables (Supabase URL, RevenueCat key), exactly
   as the builds do, not `.env.local` (required since SDK 55). Variables of type **secret**
   are not available to updates: the `EXPO_PUBLIC_…` ones must be plain text or sensitive.
4. Read the output: it shows the **runtime version** (fingerprint). On expo.dev → project →
   Updates, the update must show at least one **compatible build**. If it says none, the
   change touched native code: make a new build instead (step below).
5. On the phone: close the app fully, open it (it downloads), close it again, open it (it
   runs the new code). Tell testers the same.

## When a new build is needed instead
Anything native: a new package with native code (`npx expo install …` of an `expo-*` or
`react-native-*` module), an SDK upgrade, a config plugin or a native setting in `app.json`
(permissions, icons, splash, bundle id, background modes), `eas.json` build settings.
The fingerprint changes on its own in all these cases, so a forgotten build only means the
update does not arrive; it can never crash an older build. Then:
```
eas build --platform ios --profile production --auto-submit
```

## Undo a bad update
```
eas update:rollback
```
It asks which kind: publish an earlier update again, or send phones back to the code
inside the build ("embedded"). Phones pick it up on their next two launches, as above.

## Check which code a build runs
- Build fingerprint: expo.dev → Builds → the build → "Runtime version".
- Local fingerprint: `npx expo-updates fingerprint:generate --platform ios` (`hash`).
- Same hash = updates from this machine reach that build.

## Good to know
- TestFlight and (later) App Store builds are both `production` builds, so an update to
  `production` reaches both. If TestFlight-only tests are needed later, add a `preview`
  build profile with its own channel.
- Apple allows updates that fix and improve the app; a change of the app's main purpose
  still goes through review.
- `npx expo start` / Expo Go ignore all of this.
