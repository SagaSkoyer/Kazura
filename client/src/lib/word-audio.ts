// One source of truth for "what do I play when the user asks to hear a word".
//
// The pop-up's primary speaker and the navigator both use the same lemma +
// language key and the same persistent first-choice clip (Forvo, otherwise
// Kore TTS). Alternate recordings in the pop-up remain explicit selections.
import type { QueryClient } from "@tanstack/react-query";
import { getCachedAudioBlob } from "@/lib/audio-cache";

/** What this module needs to resolve a word: the lemma and its language. */
export type WordLookup = { word: string; language: string };

export interface ForvoPronunciation {
  id: number;
  username: string;
  country: string;
  audioUrl: string;
  rate: number;
}

export interface ForvoResponse {
  pronunciations: ForvoPronunciation[];
}

// The voice /api/word-tts synthesizes with. Mirrors python-server/
// tts_voice_defaults.json, where every language currently maps to "Kore" —
// these two move together, and the label is only cosmetic if they drift.
export const WORD_TTS_VOICE = "Kore";

// Shared by useForvoPronunciations and by resolveWordAudioUrl, so a lookup done
// by one is a cache hit for the other. Changing this shape in one place only
// would silently un-share the cache.
export const forvoQueryKey = (word: string, language: string) =>
  ["forvo", word, language] as const;

export async function fetchForvoPronunciations(
  word: string,
  language: string,
): Promise<ForvoResponse> {
  const params = new URLSearchParams({ word, language });
  const res = await fetch(`/api/forvo/pronunciations?${params}`);
  if (!res.ok) throw new Error("Failed to fetch pronunciations");
  return res.json();
}

// Object URLs are the page-lifetime view over bytes held in Cache Storage.
const resolvedUrls = new Map<string, string>();

// Audio elements whose bytes have been fetched. Warming these is what removes
// the *second* round trip — an <audio> does not request anything until play()
// unless it is told to preload.
//
// The URL is stored alongside rather than read back off `audio.src`: the DOM
// resolves that to an absolute URL, so comparing it against the relative
// "/api/word-audio/123" we were given never matches, and every play would
// quietly build a fresh element and throw the warm one away.
const warmedAudio = new Map<string, { url: string; audio: HTMLAudioElement }>();

const normalized = (value: string) => value.normalize("NFKC").trim();
const cacheKey = (word: string, language: string) =>
  `${normalized(language).toLocaleLowerCase()}|${normalized(word)}`;
const persistentKey = (word: string, language: string) =>
  `word:first:${cacheKey(word, language)}`;

async function forvoFirstUrl(
  queryClient: QueryClient,
  word: string,
  language: string,
): Promise<string | null> {
  try {
    const data = await queryClient.ensureQueryData({
      queryKey: forvoQueryKey(word, language),
      queryFn: () => fetchForvoPronunciations(word, language),
      staleTime: 5 * 60 * 1000,
    });
    return data?.pronunciations?.[0]?.audioUrl ?? null;
  } catch {
    return null;
  }
}

/** The URL to play for a word, or null if neither Forvo nor TTS could supply one. */
export async function resolveWordAudioUrl(
  queryClient: QueryClient,
  word: string,
  language: string,
): Promise<string | null> {
  const key = cacheKey(word, language);
  const cached = resolvedUrls.get(key);
  if (cached) return cached;

  try {
    const blob = await getCachedAudioBlob(persistentKey(word, language), async () => {
      const forvoUrl = await forvoFirstUrl(queryClient, word, language);
      if (forvoUrl) {
        const response = await fetch(forvoUrl);
        if (!response.ok) throw new Error("Failed to download word audio");
        return response.blob();
      }

      const params = new URLSearchParams({ word, language });
      const response = await fetch(`/api/word-tts?${params}`);
      if (!response.ok) throw new Error("Failed to generate word audio");
      return response.blob();
    });
    const url = URL.createObjectURL(blob);
    resolvedUrls.set(key, url);
    return url;
  } catch {
    return null;
  }
}

/**
 * Get the word's audio ready to play without playing it — called when the
 * navigator moves onto a word, so pressing play afterwards costs nothing.
 *
 * It uses the full first-choice resolver, including Kore when Forvo has no
 * result, and persists the bytes before resolving.
 */
export async function prefetchWordAudio(
  queryClient: QueryClient,
  word: string,
  language: string,
): Promise<void> {
  const key = cacheKey(word, language);
  if (warmedAudio.has(key)) return;
  const url = resolvedUrls.get(key) ?? (await resolveWordAudioUrl(queryClient, word, language));
  if (!url) return;
  resolvedUrls.set(key, url);
  const audio = new Audio();
  audio.preload = "auto";
  audio.src = url;
  audio.load();
  warmedAudio.set(key, { url, audio });
}

// --- Sentence-level prefetch/prune, for instant clicks on the sentence being
// read (see prefetchSentenceAudio / pruneWordAudio below) ---

// requestIdleCallback when available; a bare setTimeout still yields to
// whatever caused the schedule (a page turn, a pop-up opening) rather than
// running inline, which is the point on browsers that lack it (Safari).
function scheduleIdle(fn: () => void): void {
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
  if (typeof ric === "function") {
    ric(fn, { timeout: 2000 });
  } else {
    setTimeout(fn, 0);
  }
}

/**
 * Fully resolves and warms a word's first-choice audio.
 */
async function prefetchWordAudioFull(
  queryClient: QueryClient,
  word: string,
  language: string,
): Promise<void> {
  const key = cacheKey(word, language);
  if (warmedAudio.has(key)) return;
  const url = await resolveWordAudioUrl(queryClient, word, language);
  if (!url || warmedAudio.has(key)) return;
  const audio = new Audio();
  audio.preload = "auto";
  audio.src = url;
  audio.load();
  warmedAudio.set(key, { url, audio });
}

/**
 * Resolves after every unique word is fully local and ready to play. The main
 * reader awaits this promise as the foreground barrier before it schedules
 * any following-sentence work.
 */
export async function prefetchSentenceAudio(
  queryClient: QueryClient,
  lookups: (WordLookup | null | undefined)[],
): Promise<void> {
  const unique = new Map<string, WordLookup>();
  for (const lookup of lookups) {
    if (lookup) unique.set(cacheKey(lookup.word, lookup.language), lookup);
  }
  await Promise.all(
    Array.from(unique.values()).map((lookup) =>
      prefetchWordAudioFull(queryClient, lookup.word, lookup.language),
    ),
  );
}

/**
 * Drops warmed audio (and revokes any TTS blob URLs) for words outside the
 * given keep list, so the client-side cache tracks "current sentence + next"
 * instead of growing for the whole document as the user reads. Scheduled on
 * idle, same as the prefetch above, so eviction never lands on the critical
 * path of a page turn.
 */
export function pruneWordAudio(keep: (WordLookup | null | undefined)[]): void {
  const keepKeys = new Set(
    keep.filter((l): l is WordLookup => !!l).map((l) => cacheKey(l.word, l.language)),
  );
  scheduleIdle(() => {
    resolvedUrls.forEach((url, key) => {
      if (keepKeys.has(key)) return;
      resolvedUrls.delete(key);
      warmedAudio.delete(key);
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    });
  });
}

/**
 * Play a word, reusing the preloaded element when there is one. Returns the
 * element so callers can stop it, or null if the word has no audio at all.
 *
 * `onEnded` is assigned rather than added as a listener: these elements are
 * cached and replayed, so addEventListener would stack one handler per play on
 * every word the user hears twice.
 */
export async function playWordAudio(
  queryClient: QueryClient,
  word: string,
  language: string,
  onEnded?: () => void,
): Promise<HTMLAudioElement | null> {
  const key = cacheKey(word, language);
  const url = await resolveWordAudioUrl(queryClient, word, language);
  if (!url) return null;

  // A warmed element can be replayed, but only after being rewound — it holds
  // the previous play's position.
  const warmed = warmedAudio.get(key);
  const audio = warmed?.url === url ? warmed.audio : new Audio(url);
  if (warmed?.url !== url) warmedAudio.set(key, { url, audio });
  audio.onended = onEnded ?? null;
  try { audio.currentTime = 0; } catch { /* not seekable until metadata lands */ }
  audio.play().catch(() => {});
  return audio;
}
