import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, useRef, useCallback } from "react";
import {
  fetchForvoPronunciations,
  forvoQueryKey,
  playWordAudio,
  type ForvoResponse,
} from "@/lib/word-audio";

// The id the TTS entry uses in the same namespace as Forvo's numeric ids, so
// one `playingId` covers both. Negative because Forvo's are positive.
export const FALLBACK_ID = -1;

export function useForvoPronunciations(
  word: string | undefined,
  language: string | undefined,
  enabled = true,
) {
  const queryClient = useQueryClient();
  const [playingId, setPlayingId] = useState<number | null>(null);
  const [fallbackLoading, setFallbackLoading] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // The key and the fetcher both come from lib/word-audio so the word-by-word
  // navigator reads this exact cache entry instead of refetching. See the
  // comment at the top of that file.
  const { data, isLoading } = useQuery<ForvoResponse>({
    queryKey: forvoQueryKey(word!, language!),
    queryFn: () => fetchForvoPronunciations(word!, language!),
    enabled: enabled && !!word && !!language,
    staleTime: 5 * 60 * 1000,
  });

  const pronunciations = data?.pronunciations ?? [];
  const isFallback = !isLoading && data !== undefined && pronunciations.length === 0;

  const stop = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    setPlayingId(null);
  }, []);

  const play = useCallback((id: number) => {
    stop();
    const p = pronunciations.find((item) => item.id === id);
    if (!p) return;

    const audio = new Audio(p.audioUrl);
    audioRef.current = audio;
    setPlayingId(id);
    audio.onended = () => {
      setPlayingId(null);
      audioRef.current = null;
    };
    audio.onerror = () => {
      setPlayingId(null);
      audioRef.current = null;
    };
    audio.play();
  }, [pronunciations, stop]);

  const playFallback = useCallback(async () => {
    if (!word || !language) return;
    stop();
    setFallbackLoading(true);
    try {
      const params = new URLSearchParams({ word, language });
      const res = await fetch(`/api/word-tts?${params}`);
      if (!res.ok) throw new Error("Failed to generate word audio");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioRef.current = audio;
      setPlayingId(FALLBACK_ID);
      audio.onended = () => {
        setPlayingId(null);
        audioRef.current = null;
        URL.revokeObjectURL(url);
      };
      audio.onerror = () => {
        setPlayingId(null);
        audioRef.current = null;
        URL.revokeObjectURL(url);
      };
      audio.play();
    } catch (e) {
      console.error("Word TTS fallback error:", e);
    } finally {
      setFallbackLoading(false);
    }
  }, [word, language, stop]);

  // The modal's primary speaker and the word navigator share this exact path:
  // lemma + language -> persistent local first-choice clip -> cached element.
  const playFirst = useCallback(async () => {
    if (!word || !language) return;
    stop();
    setFallbackLoading(true);
    try {
      const audio = await playWordAudio(queryClient, word, language, () => {
        setPlayingId(null);
        audioRef.current = null;
      });
      if (!audio) return;
      audioRef.current = audio;
      setPlayingId(pronunciations[0]?.id ?? FALLBACK_ID);
      audio.onerror = () => {
        setPlayingId(null);
        audioRef.current = null;
      };
    } finally {
      setFallbackLoading(false);
    }
  }, [word, language, queryClient, pronunciations, stop]);

  return {
    pronunciations, isLoading, playingId, play, playFirst, stop,
    isFallback, fallbackLoading,
    // Exposed so the pronunciation list can offer TTS explicitly, rather than
    // it only being reachable when Forvo happens to return nothing.
    playFallback,
  };
}
