/* The dictionary's search box, one line with a magnifier and submitted with
 * Enter: in the signed-out word page's header and beside the Dictionary page's
 * title. What a submit does is the caller's. */

import type { FormEvent } from "react";
import { Loader2, Search } from "lucide-react";
import { Input } from "@/components/ui/input";

export function WordSearchField({
  language,
  value,
  onChange,
  onSubmit,
  busy = false,
  maxLength,
}: {
  language: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  /** Swaps the magnifier for a spinner. */
  busy?: boolean;
  maxLength?: number;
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
        className="pl-9 text-foreground"
      />
    </form>
  );
}
