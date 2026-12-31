/* Which of the account's documents are pasted text rather than books, for the
 * Library's two sections.
 *
 * The server stores a document's content and title but not what it was made
 * from, so this is worked out here: the ids of what was pasted on this device,
 * the title an untitled paste is given, and `ai_generated`, which is Create
 * Material's output. A paste titled by hand on another device therefore lists
 * under Books there; it opens and reads the same either way. */

export const PASTED_TEXT_FILENAME = "pasted-text.txt";
/* What the server makes of that filename when no title is given. */
const UNTITLED_PASTE = "Pasted Text";
const KEY = "kazura_pasted_documents";

function pastedIds(): number[] {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

export function rememberPastedText(id: unknown): void {
  if (typeof id !== "number") return;
  const ids = pastedIds();
  if (ids.includes(id)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([...ids, id]));
  } catch {
    /* It lists under Books instead. */
  }
}

export function isPastedText(doc: { id: number; title: string; ai_generated?: boolean }): boolean {
  return doc.ai_generated === true || doc.title === UNTITLED_PASTE || pastedIds().includes(doc.id);
}
