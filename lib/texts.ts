/**
 * Text changes made in the admin panel (public.app_texts), on top of the texts
 * shipped in the app. Kept on the phone, so a change shows from the cache at
 * once and the app never waits for the network to draw a screen; refreshed in
 * the background when the app starts and when it comes back to the front.
 *
 * Keys: i18n paths ("membership.gateTitle", plural forms "x.y.one") and the
 * legal documents ("legal:terms", ...). Anything missing falls back to the
 * shipped text, so a failed load changes nothing.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { supabase } from './supabase';

export type TextOverrides = { cs: Record<string, string>; en: Record<string, string> };

const CACHE_KEY = 'saohlin.texts.v1';
/** Not more often than this when the app keeps coming to the front. */
const REFRESH_MS = 5 * 60_000;

let current: TextOverrides = { cs: {}, en: {} };
const listeners = new Set<() => void>();
let started = false;
let lastFetch = 0;

function set(next: TextOverrides) {
  current = next;
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const snapshot = () => current;

/** The current changes; components re-render when they arrive. */
export function useTextOverrides(): TextOverrides {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

function fromRows(rows: { key: string; locale: string; value: string }[]): TextOverrides {
  const next: TextOverrides = { cs: {}, en: {} };
  for (const r of rows) {
    if ((r.locale === 'cs' || r.locale === 'en') && typeof r.value === 'string' && r.value) next[r.locale][r.key] = r.value;
  }
  return next;
}

async function refresh() {
  lastFetch = Date.now();
  const { data, error } = await supabase.from('app_texts').select('key, locale, value').limit(5000);
  if (error || !data) return;
  const next = fromRows(data);
  set(next);
  await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(next)).catch(() => {});
}

/** Once, at app start: the cached changes, then a fresh copy in the background. */
export function startTexts() {
  if (started) return;
  started = true;
  void (async () => {
    try {
      const raw = await AsyncStorage.getItem(CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw) as TextOverrides;
        if (cached && typeof cached === 'object' && cached.cs && cached.en) set(cached);
      }
    } catch {
      /* a broken cache is ignored; the fetch below replaces it */
    }
    await refresh().catch(() => {});
  })();
  AppState.addEventListener('change', (s) => {
    if (s === 'active' && Date.now() - lastFetch > REFRESH_MS) void refresh().catch(() => {});
  });
}
