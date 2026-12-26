/* Dictionaries section of the Settings dialog.
 *
 * Dictionary content is never served from our API — the catalog carries the
 * public URL of a prebuilt SQLite bundle, which this downloads into the
 * browser's OPFS so word lookups cost no round-trip. See
 * client/src/lib/dictionary-store.ts.
 *
 * Storage is per-origin, so this is a *separate* copy from the one the browser
 * extension keeps. A user who wants offline lookups in both installs twice.
 * That is browser origin isolation and cannot be shared away.
 *
 * The rows on the account are draggable, and that order IS
 * `user_dictionaries.priority` — 1 is the dictionary a word pop-up opens on, 2
 * the next one its dropdown offers, and so on. Dropping persists it through
 * PUT …/dictionaries/order and mirrors it locally, because the pop-up reads
 * the order on the click path and must not pay a round-trip for it. The
 * extension's popup has the same list for the same rows; whichever one the user
 * drags, both read the same column back.
 *
 * A row's name is also editable here, and this is the only place it is: the
 * rename is a label on this browser's copy (`dictionaries.title` is a shared
 * catalog string), and the word pop-up's dictionary heading only displays it.
 *
 * This is also where a user uploads their OWN dictionary — a file in the JSON
 * dictionary format (docs/json-dictionary-format.md). The server validates and
 * builds it, keeps it privately, and attaches it to the account; the catalog
 * listing then offers it under `uploaded` on every device the user signs in
 * on. "Remove" detaches it from the account like any other row; "Delete" is
 * the one that destroys it, and only the owner's rows offer it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { GripVertical } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  dictionariesInstalling,
  getDictionarySource,
  installDictionary,
  listInstalledDictionaries,
  onDictionariesInstalling,
  onDictionaryProgress,
  rememberDictionaryOrder,
  rememberInstalledIds,
  removeDictionary,
  rememberDictionaryNames,
  dictionaryDisplayName,
  renameDictionary,
} from "@/lib/dictionary-store";
import { DICTIONARY_FORMAT_GUIDE } from "@/lib/dictionary-format-guide";

interface CatalogDictionary {
  dictionaryId: number;
  title: string;
  bundleUrl: string | null;
  bundleSchemaVersion: number | null;
  onServer?: boolean;
  /** The user's own upload rather than a catalog dictionary. */
  uploaded?: boolean;
}

export function DictionarySettings({
  userId,
  language,
}: {
  userId?: number;
  language: string;
}) {
  const [rows, setRows] = useState<CatalogDictionary[]>([]);
  const [localIds, setLocalIds] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<Set<number>>(new Set());
  // Downloads this panel did not start: the header installs the recommended
  // dictionaries by itself, and those rows must read as installing here too.
  const [installing, setInstalling] = useState<number[]>(dictionariesInstalling);
  const [progress, setProgress] = useState<Record<number, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // 'extension' means the browser extension is holding the dictionaries and
  // this page is borrowing them, so the panel is read-only here — offering Add
  // would install a second copy the lookups would then ignore.
  const [source, setSource] = useState<"extension" | "local">("local");
  // Which row is mid-drag. Held in state rather than a ref so the row it names
  // can dim while it moves.
  const [dragging, setDragging] = useState<number | null>(null);
  // The dictionary whose name is being typed, and the text so far. Held as a
  // string so an emptied field is distinguishable from "not editing" —
  // emptying it is how the catalog's own title is restored.
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameText, setRenameText] = useState("");
  // Renames applied over what the listing answered with, so the row updates
  // without another round-trip. `dictionaryDisplayName` reads the same mirror,
  // but this component is not remounted by a rename.
  const [renamed, setRenamed] = useState<Record<number, string>>({});
  // An upload in flight, and the file-format problems the server reported for
  // the last one — listed under the panel rather than collapsed into a single
  // line, because fixing the file means knowing every path that is wrong.
  const [uploading, setUploading] = useState(false);
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  // The format guide under the Upload button, and whether its Copy just ran.
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideCopied, setGuideCopied] = useState(false);
  // Guards setState after the dialog unmounts mid-download.
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    try {
      const lang = encodeURIComponent(language);
      const [catalogRes, mineRes] = await Promise.all([
        fetch(`/api/dictionaries/catalog?language=${lang}`),
        fetch(`/api/users/${userId}/dictionaries?language=${lang}`),
      ]);
      if (!catalogRes.ok) throw new Error("Could not load the dictionary catalog.");
      const catalog = await catalogRes.json();
      const mine = mineRes.ok ? await mineRes.json() : { dictionaries: [] };

      // Merge on id so a recommended dictionary the user already has shows once,
      // with the install state layered over the catalog metadata.
      const byId = new Map<number, CatalogDictionary>();
      for (const d of catalog.dictionaries ?? []) byId.set(d.dictionaryId, { ...d, onServer: false });
      // The user's own uploads, attached or not — removing one from the
      // account leaves it on offer here, since removing is not deleting.
      for (const d of catalog.uploaded ?? []) byId.set(d.dictionaryId, { ...d, onServer: false });
      for (const d of mine.dictionaries ?? []) {
        byId.set(d.dictionaryId, { ...(byId.get(d.dictionaryId) ?? {}), ...d, onServer: true });
      }

      // The account's dictionaries lead, in the priority order the server
      // returned them in, and the rest of the catalog trails behind. That is
      // also what makes the drag list contiguous: everything reorderable is at
      // the top, so a drop index never has to skip over a row that has no rank.
      const mineIds: number[] = (mine.dictionaries ?? []).map((d: any) => d.dictionaryId);
      const ordered = [
        ...mineIds.map((id) => byId.get(id)!).filter(Boolean),
        // Array.from rather than spread — tsconfig has no `target`, so it
        // defaults to ES5 and spreading a Map iterator trips TS2802.
        ...Array.from(byId.values()).filter((d) => !d.onServer),
      ];
      // The pop-up reads this mirror on the click path, and the dialog is one
      // of the two places that learns the order first-hand.
      rememberDictionaryOrder(language, mineIds);
      // Both listings carry `title`, so the same is true of the names: this is
      // the one server-side read the pop-up's header lives off, and it is
      // already on the wire. A word click never fetches a name.
      rememberDictionaryNames(Array.from(byId.values()));

      const installed = await listInstalledDictionaries().catch(() => [] as number[]);
      const activeSource = await getDictionarySource().catch(() => "local" as const);
      // Refresh the hint the word popup checks before booting SQLite. Rewritten
      // on every load, so any drift from OPFS self-corrects here.
      rememberInstalledIds(installed);
      if (!alive.current) return;
      setSource(activeSource);
      setRows(ordered);
      setLocalIds(new Set(installed));
      setError(null);
    } catch (e: any) {
      if (alive.current) setError(e?.message ?? "Could not load dictionaries.");
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [userId, language]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () =>
      onDictionaryProgress(({ dictionaryId, loaded, total }) => {
        if (!alive.current || !total) return;
        setProgress((p) => ({ ...p, [dictionaryId]: Math.min(100, Math.round((loaded / total) * 100)) }));
      }),
    [],
  );

  useEffect(
    () =>
      onDictionariesInstalling((ids) => {
        setInstalling(ids);
        setProgress((p) =>
          Object.fromEntries(Object.entries(p).filter(([id]) => ids.includes(Number(id)))),
        );
        void load();
      }),
    [load],
  );

  const mark = (id: number, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  async function add(dict: CatalogDictionary) {
    if (!userId) return;
    mark(dict.dictionaryId, true);
    setError(null);
    setNote(null);
    try {
      // Attach to the account first, so the download link authorizes and the
      // user's other devices see it even if this download fails.
      if (!dict.onServer) {
        const res = await fetch(`/api/users/${userId}/dictionaries/${dict.dictionaryId}/install`, {
          method: "POST",
        });
        if (!res.ok) throw new Error("Could not add the dictionary to your account.");
      }
      if (!dict.bundleUrl) throw new Error("This dictionary has no bundle yet.");

      // No note for the download itself, and none when it lands: the row's own
      // progress bar says it is running (its button is dropped for the
      // duration), and the row growing a "Remove" button says it finished. A
      // line under the list repeating both was the third place to look for one
      // fact.
      await installDictionary({
        dictionaryId: dict.dictionaryId,
        url: dict.bundleUrl,
        schemaVersion: dict.bundleSchemaVersion ?? undefined,
      });
    } catch (e: any) {
      if (alive.current) setError(e?.message ?? "Install failed.");
    } finally {
      mark(dict.dictionaryId, false);
      setProgress((p) => {
        const next = { ...p };
        delete next[dict.dictionaryId];
        return next;
      });
      void load();
    }
  }

  async function drop(dict: CatalogDictionary) {
    if (!userId) return;
    mark(dict.dictionaryId, true);
    setError(null);
    try {
      // Local first: if the API call then fails the row simply reappears as
      // "not on this device", which is recoverable. The reverse order strands a
      // 75 MB file with nothing in the UI pointing at it.
      await removeDictionary(dict.dictionaryId);
      await fetch(`/api/users/${userId}/dictionaries/${dict.dictionaryId}`, { method: "DELETE" });
      if (alive.current) setNote(`${dict.title} removed.`);
    } catch (e: any) {
      if (alive.current) setError(e?.message ?? "Could not remove the dictionary.");
    } finally {
      mark(dict.dictionaryId, false);
      void load();
    }
  }

  async function upload(file: File) {
    if (!userId) return;
    setUploading(true);
    setError(null);
    setNote(null);
    setUploadErrors([]);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/users/${userId}/dictionaries/upload`, {
        method: "POST",
        body: form,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (alive.current) {
          setError(body?.message ?? "Upload failed.");
          setUploadErrors(Array.isArray(body?.errors) ? body.errors : []);
        }
        return;
      }
      const dict = body as CatalogDictionary & {
        entryCount?: number;
        warningCount?: number;
        wordLanguage?: string;
      };
      if (dict.wordLanguage && dict.wordLanguage !== language) {
        // Built and on the account, but filed under the language the file
        // names — so it lists, and installs, when that language is studied.
        if (alive.current)
          setNote(`${dict.title} added for ${dict.wordLanguage}. Switch to ${dict.wordLanguage} to use it.`);
        return;
      }
      if (source === "local" && dict.bundleUrl) {
        mark(dict.dictionaryId, true);
        try {
          await installDictionary({
            dictionaryId: dict.dictionaryId,
            url: dict.bundleUrl,
            schemaVersion: dict.bundleSchemaVersion ?? undefined,
          });
        } finally {
          mark(dict.dictionaryId, false);
        }
      }
      if (alive.current) {
        const warnings = dict.warningCount
          ? ` ${dict.warningCount} warning(s), listed in the browser console.`
          : "";
        if (dict.warningCount) console.warn("Dictionary upload warnings", body.warnings);
        setNote(
          `${dict.title}: ${dict.entryCount ?? 0} entries added.` +
            (source === "extension" ? " Open the extension's popup to download it there." : "") +
            warnings,
        );
      }
    } catch (e: any) {
      if (alive.current) setError(e?.message ?? "Upload failed.");
    } finally {
      if (alive.current) setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
      void load();
    }
  }

  async function destroy(dict: CatalogDictionary) {
    if (!userId) return;
    if (!window.confirm(`Delete ${dict.title} from your account and every device? This cannot be undone.`)) return;
    mark(dict.dictionaryId, true);
    setError(null);
    try {
      if (localIds.has(dict.dictionaryId) && source === "local") await removeDictionary(dict.dictionaryId);
      const res = await fetch(`/api/users/${userId}/dictionaries/${dict.dictionaryId}/upload`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Could not delete the dictionary.");
      if (alive.current) setNote(`${dict.title} deleted.`);
    } catch (e: any) {
      if (alive.current) setError(e?.message ?? "Could not delete the dictionary.");
    } finally {
      mark(dict.dictionaryId, false);
      void load();
    }
  }

  /* Drag to reorder — HTML5 drag events rather than a library.
   *
   * The list is a handful of rows inside a dialog, and the two settings panes
   * (here and the extension's popup) have to behave the same; a dependency here
   * that the extension cannot have is how they drift apart.
   *
   * Only rows on the account move, and they are the leading block of the list,
   * so a drop index is always a valid rank. The reorder is applied optimistically
   * and mirrored locally before the PUT: the pop-up reads that mirror on the
   * click path, so waiting for the round-trip would leave the next word click
   * still leading with the old dictionary.
   */
  async function moveRow(from: number, to: number) {
    if (!userId || from === to) return;
    const mine = rows.filter((d) => d.onServer);
    if (from >= mine.length || to >= mine.length) return;

    const next = mine.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    const ids = next.map((d) => d.dictionaryId);

    setRows([...next, ...rows.filter((d) => !d.onServer)]);
    rememberDictionaryOrder(language, ids);
    setError(null);
    try {
      const res = await fetch(`/api/users/${userId}/dictionaries/order`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dictionaryIds: ids }),
      });
      if (!res.ok) throw new Error("Could not save the new order.");
      if (alive.current) setNote("Order saved.");
    } catch (e: any) {
      if (!alive.current) return;
      setError(e?.message ?? "Could not save the new order.");
      // Put the server's answer back, mirror included, rather than leaving the
      // list showing an order that was never persisted.
      void load();
    }
  }

  /* Rename a dictionary, for this browser only.
   *
   * `dictionaries.title` is a shared catalog string and nobody's nickname for a
   * dictionary belongs on it, so the rename lives client-side (or in the
   * extension, when the extension is the store answering our lookups). Clearing
   * the field restores the catalog's title, which is what makes it undoable
   * without reinstalling anything.
   *
   * This is the only place it is typed: the word pop-up shows the name as a
   * section heading and nothing else.
   */
  const nameOf = (dict: CatalogDictionary) =>
    renamed[dict.dictionaryId] ?? dictionaryDisplayName(dict.dictionaryId, dict.title);

  async function commitRename(dict: CatalogDictionary) {
    const typed = renameText.trim();
    setRenamingId(null);
    if (typed === (nameOf(dict) || "")) return;
    try {
      const res = await renameDictionary(dict.dictionaryId, typed);
      if (!alive.current) return;
      setRenamed((before) => ({ ...before, [dict.dictionaryId]: res.title || dict.title }));
    } catch {
      if (alive.current) setError("Could not save that name.");
    }
  }

  if (!userId) return null;

  return (
    <section className="space-y-1">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        Dictionaries
      </h3>
      <div className="rounded-lg border bg-card/50">
        {loading && rows.length === 0 ? (
          <div className="px-3 py-2.5 text-sm text-muted-foreground">Loading…</div>
        ) : rows.length === 0 ? (
          <div className="px-3 py-2.5 text-sm text-muted-foreground">
            No dictionaries available for {language} yet.
          </div>
        ) : (
          rows.map((dict, index) => {
            const isLocal = localIds.has(dict.dictionaryId);
            const isBusy = busy.has(dict.dictionaryId) || installing.includes(dict.dictionaryId);
            const pct = progress[dict.dictionaryId];
            // Reorderable rows are the leading block, so the row's own index is
            // its rank — and 1 is the top, the same number stored in
            // user_dictionaries.priority.
            const rank = dict.onServer ? index + 1 : null;
            const canDrag = !!rank && source !== "extension" && rows.filter((d) => d.onServer).length > 1;
            const meta = [
              // The interesting state: on the account but absent here.
              // Dictionaries sync as a list, not as data.
              dict.onServer && !isLocal ? "not on this device" : null,
            ].filter(Boolean);

            return (
              <div
                key={dict.dictionaryId}
                draggable={canDrag}
                onDragStart={() => setDragging(index)}
                onDragEnd={() => setDragging(null)}
                onDragOver={(e) => {
                  // Without preventDefault the drop event never fires at all —
                  // the default is "this is not a drop target".
                  if (canDrag && dragging !== null) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragging === null || !canDrag) return;
                  void moveRow(dragging, index);
                  setDragging(null);
                }}
                className={
                  "flex items-center justify-between gap-3 px-3 py-2.5" +
                  (index > 0 ? " border-t border-border/60" : "") +
                  (dragging === index ? " opacity-50" : "")
                }
              >
                {canDrag && (
                  <div
                    className="flex shrink-0 cursor-grab items-center gap-1.5 text-muted-foreground/50"
                    aria-hidden
                  >
                    <GripVertical className="h-3.5 w-3.5" />
                    <span className="w-3 text-2xs tabular-nums">{rank}</span>
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  {/* The name, and where it is changed. A rename is local to
                      this browser, so the catalog's own title stays on the
                      tooltip and an emptied field restores it. The same name
                      is what the word pop-up's dictionary heading reads. */}
                  {renamingId === dict.dictionaryId ? (
                    <input
                      autoFocus
                      value={renameText}
                      spellCheck={false}
                      aria-label={`Rename ${dict.title}`}
                      placeholder={dict.title}
                      maxLength={80}
                      onChange={(e) => setRenameText(e.target.value)}
                      onFocus={(e) => e.currentTarget.select()}
                      // Blur commits rather than cancels, so clicking away
                      // keeps the edit.
                      onBlur={() => void commitRename(dict)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") void commitRename(dict);
                        else if (e.key === "Escape") setRenamingId(null);
                      }}
                      className="w-full min-w-0 border-0 border-b border-border bg-transparent p-0 text-sm outline-none placeholder:text-muted-foreground/60"
                    />
                  ) : (
                    <button
                      type="button"
                      className="block w-full truncate rounded text-left text-sm hover:text-foreground/70"
                      title={`${dict.title} — click to rename`}
                      onClick={() => {
                        setRenameText(nameOf(dict) || "");
                        setRenamingId(dict.dictionaryId);
                      }}
                    >
                      {nameOf(dict)}
                    </button>
                  )}
                  {meta.length > 0 && (
                    <div className="text-xs text-muted-foreground">{meta.join(" · ")}</div>
                  )}
                  {typeof pct === "number" && (
                    <div className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-border">
                      <div
                        className="h-full rounded-full bg-primary transition-[width] duration-200"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                </div>
                {source === "extension" ? (
                  <span className="shrink-0 text-2xs text-muted-foreground">
                    {isLocal ? "In extension" : ""}
                  </span>
                ) : null}
                {dict.uploaded && !isBusy && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8 shrink-0 px-2 text-muted-foreground"
                    title="Delete this dictionary from your account and every device"
                    onClick={() => destroy(dict)}
                  >
                    Delete
                  </Button>
                )}
                {source === "extension" ? null : isBusy ? null : (
                  /* No button at all while the row is busy.
                   *
                   * A disabled "Working…" button sat in the row for the length
                   * of a 75 MB download — a control that looks pressable, is
                   * not, and repeats in words what the progress bar above it
                   * is already showing. The bar is the whole report while the
                   * install runs, and "Remove" appearing is what says it
                   * landed. The extension's list (popup.js, buildDictRow)
                   * follows the same rule; do not put a busy label back on
                   * either. */
                  <Button
                    size="sm"
                    variant={isLocal ? "outline" : "default"}
                    className="h-8 shrink-0"
                    onClick={() => (isLocal ? drop(dict) : add(dict))}
                  >
                    {/* "Add" whether or not the account already carries the
                        row — "Download" was a distinction only the
                        implementation cared about. */}
                    {isLocal ? "Remove" : "Add"}
                  </Button>
                )}
              </div>
            );
          })
        )}
      </div>
      <div className="flex items-center gap-2 px-1 pt-1.5">
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void upload(file);
          }}
        />
        <Button
          size="sm"
          variant="outline"
          className="h-8"
          disabled={uploading}
          onClick={() => fileInput.current?.click()}
        >
          {uploading ? "Uploading…" : "Upload a dictionary (.json)"}
        </Button>
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-2 hover:underline"
          aria-expanded={guideOpen}
          onClick={() => setGuideOpen((open) => !open)}
        >
          {guideOpen ? "Hide file format" : "File format"}
        </button>
      </div>
      {guideOpen && (
        /* The format, in words an LLM can follow: someone with a spreadsheet
           or another app's export pastes this plus their data and asks for the
           file. Hence plain text in one block and a Copy button, rather than a
           formatted help page. */
        <div className="mx-1 mt-1.5 rounded-md border bg-muted/40">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1.5">
            <span className="text-2xs text-muted-foreground">
              Copy this and give it to an AI assistant with your word list to get a file in this format.
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-7 shrink-0 px-2 text-xs"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(DICTIONARY_FORMAT_GUIDE);
                  setGuideCopied(true);
                  setTimeout(() => alive.current && setGuideCopied(false), 2000);
                } catch {
                  setError("Could not copy — select the text and copy it instead.");
                }
              }}
            >
              {guideCopied ? "Copied" : "Copy"}
            </Button>
          </div>
          <pre className="max-h-64 select-text overflow-auto whitespace-pre-wrap px-2.5 py-2 font-mono text-2xs leading-snug text-foreground/80">
            {DICTIONARY_FORMAT_GUIDE}
          </pre>
        </div>
      )}
      {error && <p className="px-1 pt-1 text-xs text-destructive">{error}</p>}
      {uploadErrors.length > 0 && (
        <ul className="max-h-32 overflow-y-auto px-1 pt-1 font-mono text-2xs leading-snug text-destructive">
          {uploadErrors.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      {!error && note && <p className="px-1 pt-1 text-xs text-muted-foreground">{note}</p>}
      <p className="px-1 pt-1 text-2xs leading-snug text-muted-foreground/70">
        {source === "extension"
          ? "Using the Kazura extension's dictionaries, so there is nothing to download again here. Add, remove and reorder them from the extension's popup."
          : "Drag to reorder — a word opens on the first dictionary in this list that has it, and the pop-up's dropdown offers the rest. Click a name to rename it in this browser; clear the field to put the original back. Stored in this browser for offline lookups. Install the Kazura extension and this page will share its copy instead of keeping a second one."}
      </p>
    </section>
  );
}
