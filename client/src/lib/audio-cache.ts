// Persistent, origin-local storage for reader audio. Cache Storage is used
// instead of localStorage because audio is binary and quickly exceeds the
// latter's small, string-only quota. The memory fallback keeps playback
// working where Cache Storage is unavailable.
const CACHE_NAME = "kazura-reader-audio-v1";
const CACHE_PATH = "/__kazura_reader_audio_cache__/";

const memoryCache = new Map<string, Blob>();
const inFlight = new Map<string, Promise<Blob>>();

function requestFor(key: string): Request {
  return new Request(`${window.location.origin}${CACHE_PATH}${encodeURIComponent(key)}`);
}

async function readPersistent(key: string): Promise<Blob | null> {
  if (!("caches" in window)) return memoryCache.get(key) ?? null;
  try {
    const response = await (await caches.open(CACHE_NAME)).match(requestFor(key));
    return response ? await response.blob() : null;
  } catch {
    return memoryCache.get(key) ?? null;
  }
}

async function writePersistent(key: string, blob: Blob): Promise<void> {
  memoryCache.set(key, blob);
  if (!("caches" in window)) return;
  try {
    await (await caches.open(CACHE_NAME)).put(
      requestFor(key),
      new Response(blob, { headers: { "Content-Type": blob.type || "audio/mpeg" } }),
    );
  } catch {
    // The fully downloaded blob remains available for this page lifetime.
  }
}

/** Return fully downloaded local bytes, fetching and persisting them on a miss. */
export async function getCachedAudioBlob(
  key: string,
  fetcher: () => Promise<Blob>,
): Promise<Blob> {
  const existing = await readPersistent(key);
  if (existing) return existing;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = (async () => {
    const blob = await fetcher();
    await writePersistent(key, blob);
    return blob;
  })();
  inFlight.set(key, request);
  try {
    return await request;
  } finally {
    inFlight.delete(key);
  }
}

export function sentenceAudioCacheKey(
  documentId: number,
  sentenceIndex: number,
  contentHash?: string,
  language?: string,
): string {
  return contentHash
    ? `sentence:${(language || "unknown").normalize("NFKC").toLocaleLowerCase()}:${contentHash}`
    : `sentence:document-${documentId}:${sentenceIndex}`;
}

export async function fetchSentenceAudioBlob(
  userId: number,
  documentId: number,
  sentenceIndex: number,
  contentHash?: string,
  language?: string,
): Promise<Blob> {
  const key = sentenceAudioCacheKey(documentId, sentenceIndex, contentHash, language);
  return getCachedAudioBlob(key, async () => {
    const params = new URLSearchParams({
      userId: String(userId),
      documentId: String(documentId),
      sentenceIndex: String(sentenceIndex),
    });
    const response = await fetch(`/api/assisted-reader/sentence-tts?${params}`);
    if (!response.ok) throw new Error("Failed to load sentence audio");
    return response.blob();
  });
}

/* The hash a sentence is stored and cached under.
 *
 * `storage._generate_content_hash` is sha256 over the string's UTF-8 bytes, so
 * this is the same number the server would compute for the same text. The
 * Quick Reader needs it before anything has been parsed: under the cheap route
 * a sentence has no `sentences` row until it is glossed, so there is nothing to
 * read a hash off, and both the audio cache key and the TTS request are keyed
 * by it.
 *
 * Hash the exact string that is sent to the server as `sentence` — the trimmed
 * raw line, not the NFKC display form — or the two sides key one sentence two
 * ways and a glossed line stops finding the audio it already synthesized.
 */
export async function contentHashFor(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Quick Reader's sentence TTS. Same cache key as the reader's (language +
 * content hash), so a line already heard in either page is a local hit.
 *
 * `text` is what lets an unglossed sentence be heard at all: with no
 * `sentences` row to look the line up in, the server takes the text from here
 * and checks it against the hash. Harmless to send when the row does exist —
 * the row wins. */
export async function fetchQuickReaderSentenceAudioBlob(
  contentHash: string,
  language: string,
  text?: string,
): Promise<Blob> {
  const key = sentenceAudioCacheKey(0, 0, contentHash, language);
  return getCachedAudioBlob(key, async () => {
    const params = new URLSearchParams({ contentHash, language });
    if (text) params.set("text", text);
    const response = await fetch(`/api/quick-reader/sentence-tts?${params}`);
    if (!response.ok) throw new Error("Failed to load sentence audio");
    return response.blob();
  });
}
