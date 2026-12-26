/* The word pop-up's pronunciation control: the speaker, the chevron beside it,
 * and the list of every Forvo speaker plus synthesized speech it opens.
 *
 * Lifted out of the reader's popover (`WordSegment` in
 * `pages/document-reader.tsx`) so the Word Lookup page plays a word with the
 * same control rather than a copy of it. Both read one
 * `useForvoPronunciations` result, so what plays, in what order, and from
 * which cache is the same on both. The popover lays the two halves out apart
 * — the buttons in its action row, the list under it — which is why they are
 * two components sharing the caller's `expanded` state.
 */

import { ChevronDown, Pause, Play, Volume2 } from "lucide-react";
import { FALLBACK_ID, useForvoPronunciations } from "@/hooks/use-forvo";
import { WORD_TTS_VOICE } from "@/lib/word-audio";

type Forvo = ReturnType<typeof useForvoPronunciations>;

/** The speaker (plays the first-choice clip) and the chevron that opens the list. */
export function PronunciationButtons({
  forvo,
  expanded,
  onToggle,
}: {
  forvo: Forvo;
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center gap-0.5">
      <button
        data-audio-control="true"
        onClick={() => forvo.playingId ? forvo.stop() : forvo.playFirst()}
        className="p-1 hover:bg-ui-surface-hover rounded transition-colors"
        title="Listen to pronunciation"
        disabled={forvo.fallbackLoading}
      >
        <Volume2
          className="w-4 h-4"
          style={{ opacity: forvo.playingId ? 1 : 0.6 }}
        />
      </button>
      {/* Always enabled: even with no Forvo speakers the list still
          carries the TTS entry, which is the only way to tell what
          you are about to hear. */}
      <button
        data-audio-control="true"
        onClick={onToggle}
        className="p-0.5 hover:bg-ui-surface-hover rounded transition-colors"
        title={forvo.pronunciations.length > 0 ? "Other pronunciations" : "Pronunciation options"}
      >
        <ChevronDown
          className="w-3 h-3 transition-transform"
          style={{
            opacity: 0.5,
            transform: expanded ? 'rotate(180deg)' : 'rotate(0deg)'
          }}
        />
      </button>
    </div>
  );
}

/* Expandable pronunciation list: every Forvo speaker, then synthesized speech
 * last. TTS sits at the bottom because it is the fallback — a real speaker is
 * preferred whenever there is one — but it is always offered, so a word whose
 * only Forvo recording is poor still has somewhere to go. `tts={false}` drops it
 * for a signed-out visitor, whom the synthesis route refuses. */
export function PronunciationList({ forvo, tts = true }: { forvo: Forvo; tts?: boolean }) {
  return (
    <div className="mt-2 space-y-1 max-h-32 overflow-y-auto">
      {forvo.pronunciations.map((p) => (
        <div key={p.id} className="flex items-center text-xs gap-1.5">
          <button
            data-audio-control="true"
            onClick={() => forvo.playingId === p.id ? forvo.stop() : forvo.play(p.id)}
            className="p-0.5 hover:bg-ui-surface-hover rounded transition-colors shrink-0"
          >
            {forvo.playingId === p.id ? (
              <Pause className="w-3 h-3" />
            ) : (
              <Play className="w-3 h-3" />
            )}
          </button>
          <span className="flex-1 truncate opacity-70">{p.username}</span>
          {p.rate > 0 && (
            <span className="opacity-40 shrink-0">+{p.rate}</span>
          )}
        </div>
      ))}
      {tts && (
        <div className="flex items-center text-xs gap-1.5">
          <button
            data-audio-control="true"
            onClick={() => forvo.playingId === FALLBACK_ID ? forvo.stop() : forvo.playFallback()}
            className="p-0.5 hover:bg-ui-surface-hover rounded transition-colors shrink-0"
            disabled={forvo.fallbackLoading}
          >
            {forvo.playingId === FALLBACK_ID ? (
              <Pause className="w-3 h-3" />
            ) : (
              <Play className="w-3 h-3" />
            )}
          </button>
          <span className="flex-1 truncate opacity-70">
            {forvo.fallbackLoading ? "Generating…" : `TTS (${WORD_TTS_VOICE})`}
          </span>
        </div>
      )}
    </div>
  );
}
