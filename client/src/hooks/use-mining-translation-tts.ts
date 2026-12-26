import { useEffect, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";

/**
 * Whether cards should carry translation-language TTS — the spoken gloss and
 * the spoken sentence meaning.
 *
 * This is one decision, made once, in the extension popup's "SRS - Vocabulary
 * Mining" settings and stored as `user_preferences.mining_translation_tts` (per
 * user and language, like the rest of that table). Every surface that builds a
 * card reads it here rather than asking again: the saved-sentence export and
 * the pre-learn export used to carry a pair of checkboxes each, which meant
 * four separate answers to the same question and no way for a mined card —
 * which has no dialog at all — to have an answer.
 *
 * A user who has never opened Settings has no row, and the 404 that produces
 * means "the defaults". The default is off: the audio costs a round-trip per
 * card and only earns its place if the user reviews without the screen.
 */
export function useMiningTranslationTts(
  enabled: boolean,
  language: string,
  userIdOverride?: number,
): boolean {
  const { user } = useAuth();
  const userId = userIdOverride ?? user?.id;
  const [translationTts, setTranslationTts] = useState(false);

  useEffect(() => {
    if (!enabled || !userId) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/user-preferences/${userId}/${language}`);
        if (!res.ok) {
          if (!cancelled) setTranslationTts(false);
          return;
        }
        const prefs = await res.json();
        if (!cancelled) setTranslationTts(prefs?.mining_translation_tts === "YES");
      } catch {
        if (!cancelled) setTranslationTts(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, userId, language]);

  return translationTts;
}
