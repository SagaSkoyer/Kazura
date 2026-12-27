/* The dictionary's search box, one line with a magnifier and submitted with
 * Enter: in the signed-out word page's header and beside the Dictionary page's
 * title. What a submit does is the caller's.
 *
 * It carries no outline in Monochrome: its fill sets it apart, so the fill has
 * to differ from the ground it is on (`onPage`). eReader - Contrast is white on
 * white and keeps the outline. */

import type { FormEvent, ReactNode } from "react";
import { Loader2, Search } from "lucide-react";
import { Input } from "@/components/ui/input";

export function WordSearchField({
  language,
  value,
  onChange,
  onSubmit,
  busy = false,
  maxLength,
  onPage = false,
  trailing,
}: {
  language: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Swaps the magnifier for a spinner. */
  busy?: boolean;
  maxLength?: number;
  /** Set on the page itself rather than in a bar: filled with the bar's tone,
   *  since the page's own would disappear into it. */
  onPage?: boolean;
  /** Drawn inside the box, at its far right. */
  trailing?: ReactNode;
}) {
  const Icon = busy ? Loader2 : Search;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    onSubmit();
    // Puts a phone's keyboard away, so the entry is not behind it.
    if (value.trim()) (document.activeElement as HTMLElement | null)?.blur();
  };

  return (
    <form role="search" onSubmit={submit} className="relative w-full">
      <div className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-ui-muted">
        <Icon className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} />
      </div>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={`Look up a word in ${language}…`}
        aria-label={`Look up a word in ${language}`}
        enterKeyHint="search"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={maxLength}
        className={`rounded-xl pl-9 text-foreground border-transparent [.color-scheme-contrast_&]:border-input ${
          onPage ? "bg-ui-bg-secondary" : ""
        } ${trailing ? "pr-11" : ""}`}
      />
      {trailing && <div className="absolute inset-y-0 right-3 flex items-center">{trailing}</div>}
    </form>
  );
}
