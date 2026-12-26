/* Talking to a running Anki from the website, over the AnkiConnect add-on
 * (https://ankiweb.net/shared/info/2055492159) on 127.0.0.1:8765.
 *
 * The extension has its own copy of this transport in extension/mine-anki.js —
 * the mining workflow — and this is the website's. They are NOT one file and
 * cannot be: mine-anki.js reads chrome.runtime.id for the origin it tells the
 * user to whitelist, falls back through the service worker when a content
 * script's CORS context blocks the localhost request, and carries the note
 * type's own templates. None of that applies here.
 *
 * Two things this deliberately does not do, and both are the point:
 *
 * 1. It does NOT route through the extension. background.js's EXTERNAL_OPS is
 *    an explicit allowlist ("arbitrary Anki, auth, storage, and install
 *    operations stay unreachable from website code") and widening it so a web
 *    page could drive the user's collection would undo that on purpose. A page
 *    that wants Anki asks Anki, and the user authorizes it the same way every
 *    other web client of AnkiConnect is authorized: by putting this origin in
 *    webCorsOriginList. The upshot is that this works with the extension
 *    uninstalled, which is what a pre-learn export off a document needs.
 *
 * 2. It does NOT carry the card layout. The note type name, field order, CSS
 *    and both template sides arrive from the server with the notes
 *    (pre_learn_export.note_type_spec, over /api/pre-learn/anki-notes), so
 *    there is no third copy of a design that already lives in two places and
 *    is version-checked by tools/anki_note_types.py. Everything below treats
 *    the model as opaque data to hand to AnkiConnect.
 *
 * Anki being closed is a completely normal state, not an error — every caller
 * reports it and offers the .apkg download instead.
 */

const ANKI_URL = "http://127.0.0.1:8765";
const ANKI_VERSION = 6;

export type AnkiErrorKind =
  | "unreachable"
  | "timeout"
  | "cors"
  | "http"
  | "protocol"
  | "anki"
  | "unknown";

export class AnkiError extends Error {
  kind: AnkiErrorKind;
  constructor(message: string, kind: AnkiErrorKind) {
    super(message);
    this.name = "AnkiError";
    this.kind = kind;
  }
}

/** The origin the user has to add to AnkiConnect's webCorsOriginList. Read off
 *  the live location rather than hard-coded, so the instructions are right on
 *  a dev server too — AnkiConnect matches the Origin header exactly, and
 *  http://localhost:5173 is not https://kazura.io. */
export function ankiWebOrigin(): string {
  return typeof window !== "undefined" ? window.location.origin : "";
}

export async function ankiInvoke<T = any>(
  action: string,
  params: Record<string, any> = {},
  timeoutMs = 20000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(ANKI_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, version: ANKI_VERSION, params }),
      signal: controller.signal,
    });
  } catch (e: any) {
    // A refused connection is the ordinary "Anki isn't open" case. It is also
    // what a blocked cross-origin request looks like from here: the browser
    // rejects the fetch without a readable status, so "unreachable" covers
    // both and the setup checklist names both fixes.
    if (e?.name === "AbortError") throw new AnkiError("Anki didn't respond in time", "timeout");
    throw new AnkiError("Anki isn't running (or AnkiConnect isn't installed)", "unreachable");
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 403) {
    throw new AnkiError(
      "AnkiConnect blocked this site — add it to webCorsOriginList",
      "cors",
    );
  }
  if (!res.ok) throw new AnkiError(`AnkiConnect returned HTTP ${res.status}`, "http");

  const body = await res.json().catch(() => null);
  if (!body || typeof body !== "object") {
    throw new AnkiError("AnkiConnect sent an unreadable reply", "protocol");
  }
  if (body.error) throw new AnkiError(String(body.error), "anki");
  return body.result as T;
}

export type AnkiConnectionResult =
  | { ok: true; version: number; decks: string[] }
  | { ok: false; error: string; kind: AnkiErrorKind; origin: string };

/** Is Anki reachable, does it let this origin talk to it, and what decks does
 *  it have? One probe rather than two, because the deck picker is useless
 *  without the connection and the connection is only ever checked in order to
 *  fill it. */
export async function checkAnkiConnection(): Promise<AnkiConnectionResult> {
  try {
    const version = await ankiInvoke<number>("version", {}, 4000);
    let decks: string[] = [];
    try {
      const names = await ankiInvoke<string[]>("deckNames", {}, 7000);
      decks = Array.isArray(names) ? names.slice().sort() : [];
    } catch {
      // Connected but the deck list failed: the send still works (the deck is
      // created on demand), so this is not worth failing the whole probe over.
    }
    return { ok: true, version, decks };
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message || String(e),
      kind: e instanceof AnkiError ? e.kind : "unknown",
      origin: ankiWebOrigin(),
    };
  }
}

/** The checklist shown when the probe fails. Mirrors ankiSetupTipSteps in
 *  extension/mine-anki.js, with this origin in place of the extension's. */
export function ankiSetupSteps(): string[] {
  return [
    "Open Anki on this computer and leave it running.",
    "Install the AnkiConnect add-on: Tools → Add-ons → Get Add-ons → 2055492159, then restart Anki.",
    `Add "${ankiWebOrigin()}" to webCorsOriginList in Tools → Add-ons → AnkiConnect → Config, then restart Anki.`,
    "Press refresh to look again.",
  ];
}

/** The note type as the server describes it — AnkiConnect's own createModel
 *  shape, passed through untouched. See pre_learn_export.note_type_spec. */
export interface AnkiModelSpec {
  modelName: string;
  modelId: number;
  modelVersion: string;
  inOrderFields: string[];
  css: string;
  isCloze: boolean;
  cardTemplates: Array<{ Name: string; Front: string; Back: string }>;
}

export interface AnkiNotePayload {
  deckName: string;
  model: AnkiModelSpec;
  notes: Array<{ fields: Record<string, string>; tags: string[] }>;
  media: Array<{ filename: string; data: string }>;
}

/** Make sure the deck and note type exist and can hold these notes.
 *
 * Same posture as ensureAnkiCollection in extension/mine-anki.js, and for the
 * same reason: this note type is SHARED with .apkg imports and with mined
 * cards, so the user may already have it — possibly with their own styling on
 * top. Create it when missing; when it exists, change as little as possible.
 * Fields the user's copy lacks are appended (appending is safe; reordering or
 * removing would rewrite the contents of notes they already have), and the
 * templates are left alone entirely — a pre-learn card renders from fields the
 * v1.0 template already has, so there is nothing here worth editing someone's
 * layout for.
 *
 * Returns a note for the caller to surface when it changed the collection.
 */
export async function ensureAnkiCollection(
  deckName: string,
  model: AnkiModelSpec,
): Promise<string> {
  const decks = await ankiInvoke<string[]>("deckNames");
  if (!Array.isArray(decks) || !decks.includes(deckName)) {
    await ankiInvoke("createDeck", { deck: deckName });
  }

  const models = await ankiInvoke<string[]>("modelNames");
  if (!Array.isArray(models) || !models.includes(model.modelName)) {
    await ankiInvoke("createModel", {
      modelName: model.modelName,
      inOrderFields: model.inOrderFields,
      css: model.css,
      isCloze: model.isCloze,
      cardTemplates: model.cardTemplates,
    });
    return "";
  }

  const existing = await ankiInvoke<string[]>("modelFieldNames", {
    modelName: model.modelName,
  }).catch(() => null);
  if (!Array.isArray(existing)) return "";

  const added: string[] = [];
  for (const field of model.inOrderFields) {
    if (existing.includes(field)) continue;
    try {
      await ankiInvoke("modelFieldAdd", {
        modelName: model.modelName,
        fieldName: field,
        index: model.inOrderFields.indexOf(field),
      });
      added.push(field);
    } catch (e) {
      console.warn("[Kazura] could not add Anki field", field, e);
    }
  }
  return added.length
    ? `Added ${added.join(", ")} to your ${model.modelName} note type.`
    : "";
}

export interface AnkiSendResult {
  added: number;
  duplicates: number;
  failed: number;
  /** Non-empty when the collection had to be altered to hold these notes. */
  notice: string;
  /** Media the collection refused; the notes still land, minus that clip. */
  mediaFailed: number;
}

/** Push a whole pre-learn export into a running Anki.
 *
 * Media first, in full, before any note references it — a note added ahead of
 * its clip shows a broken [sound:] tag rather than playing it. Then the notes
 * themselves through `addNotes`, which answers with one entry per note: a note
 * id, or null where Anki refused it. Refusals are overwhelmingly duplicates
 * (the same word exported twice, or a re-export of a range), which is not a
 * failure worth stopping for — the card is already in the deck. So a null is
 * only distinguished from a real error by asking `canAddNotes` about the same
 * batch, which reports exactly the "already in the collection" verdict.
 *
 * `onProgress(done, total)` counts media stores and notes together, since from
 * the user's side it is one upload.
 */
export async function sendNotesToAnki(
  payload: AnkiNotePayload,
  deckName: string,
  onProgress?: (done: number, total: number) => void,
): Promise<AnkiSendResult> {
  const deck = deckName || payload.deckName;
  const notice = await ensureAnkiCollection(deck, payload.model);

  const total = payload.media.length + payload.notes.length;
  let done = 0;
  const tick = () => onProgress?.(++done, total);

  let mediaFailed = 0;
  for (const item of payload.media) {
    try {
      await ankiInvoke("storeMediaFile", {
        filename: item.filename,
        data: item.data,
      });
    } catch (e) {
      // One missing clip must not cost the user the whole export.
      console.warn("[Kazura] Anki media store failed", item.filename, e);
      mediaFailed++;
    }
    tick();
  }

  const notes = payload.notes.map((note) => ({
    deckName: deck,
    modelName: payload.model.modelName,
    fields: note.fields,
    tags: note.tags,
    options: { allowDuplicate: false, duplicateScope: "deck" },
  }));

  // Batched rather than one call per note: a thousand-word export is a
  // thousand HTTP round-trips otherwise, and Anki's collection lock makes
  // those strictly serial. Chunked so a very large export still reports
  // progress and does not sit on one multi-megabyte request.
  const CHUNK = 50;
  let added = 0;
  let duplicates = 0;
  let failed = 0;
  for (let i = 0; i < notes.length; i += CHUNK) {
    const chunk = notes.slice(i, i + CHUNK);
    const ids = await ankiInvoke<Array<number | null>>("addNotes", { notes: chunk });
    const rejected = chunk.filter((_, n) => !ids?.[n]);
    added += chunk.length - rejected.length;
    if (rejected.length) {
      // `canAddNotes` answers false for a duplicate and for a genuinely
      // malformed note alike, so ask it about the rejected ones only: anything
      // it also refuses is a duplicate we chose not to add, and anything it
      // would accept failed for another reason and is worth reporting.
      const addable = await ankiInvoke<boolean[]>("canAddNotes", { notes: rejected })
        .catch(() => null);
      if (Array.isArray(addable)) {
        for (const ok of addable) ok ? failed++ : duplicates++;
      } else {
        duplicates += rejected.length;
      }
    }
    for (let n = 0; n < chunk.length; n++) tick();
  }

  return { added, duplicates, failed, notice, mediaFailed };
}
