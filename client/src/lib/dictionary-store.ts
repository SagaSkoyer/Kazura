/* Main-thread handle on the dictionary worker.
 *
 * One worker per tab, created lazily: spinning it up costs ~900 KB of WASM, so
 * a user who never opens Settings and has no dictionaries never pays for it.
 */

export interface DictionarySense {
  gloss: string[];
  pos?: string[];
  /** Usage notes, from a dictionary built from the JSON format
   *  (docs/json-dictionary-format.md). Shown under the gloss, unnumbered. */
  notes?: string[];
}

/** One merged Yomitan entry: every headword of a sequence, its readings, and
 *  the senses filed under it. `readings` is empty for a dictionary that has no
 *  separate reading — every Latin-script one. */
export interface DictionaryEntry {
  terms: string[];
  readings: string[];
  senses: DictionarySense[];
}

export interface DictionaryResult {
  dictionaryId: number;
  /** What the pop-up's header says: the user's local rename if they typed one,
   *  otherwise `dictionaries.title` from the catalog, otherwise the bundle's own
   *  `meta.title` (which is all the worker itself knows). See the names mirror
   *  below. */
  title: string;
  /** The catalog's title, under any rename — what clearing the field restores. */
  serverTitle?: string;
  /** The rename, if there is one. Empty string when the title is the catalog's. */
  customName?: string;
  entries: DictionaryEntry[];
}

type ProgressListener = (p: {
  dictionaryId: number;
  phase: string;
  loaded: number;
  total: number;
}) => void;

/* Vite's `?worker` import rather than `new Worker(new URL(…))`.
 *
 * The URL form is only transformed into a worker chunk when the `new URL(…,
 * import.meta.url)` expression sits INLINE inside the constructor call. Hoisted
 * into a variable it stops being recognised as a worker entry, and Vite emits
 * the TypeScript source as a plain asset: the dev server serves TS on the fly
 * and cannot tell the difference, while production ships a `.ts` file that every
 * browser refuses with "Failed to fetch a worker script" — and the store then
 * hangs on the first call rather than failing. This query import cannot be
 * broken by how the URL is spelled.
 */
// @ts-ignore -- Vite worker import, typed by vite/client
import DictionaryWorker from './dictionary-worker?worker';

/* One dedicated Worker per tab — and a SharedWorker is NOT an option here.
 *
 * The SAH pool VFS takes exclusive OPFS sync access handles for the whole
 * ORIGIN, so two contexts cannot hold it: the second gets
 * NoModificationAllowedError ("Access Handles cannot be created if there is
 * another open Access Handle") and has no dictionaries at all, while Settings —
 * reading the same failed listing — still shows them as installed. A second
 * kazura.io tab is therefore dictionary-less while the first is open. The
 * extension avoids this by construction: its worker lives in the single
 * offscreen document.
 *
 * The obvious fix is a SharedWorker, one instance per origin. It does not work,
 * and it fails in the most expensive way: the script loads and answers
 * messages, so everything looks healthy, but
 * `FileSystemFileHandle.prototype.createSyncAccessHandle` is UNDEFINED in a
 * SharedWorker — Chrome exposes OPFS sync access handles in dedicated workers
 * only. The pool then fails to open with "Missing required OPFS APIs", in every
 * tab, which is worse than the problem it was meant to solve. Verified against
 * Chrome 141; do not re-attempt this without re-testing that one API.
 *
 * What survives from that attempt is the retry in `ensurePool` (the worker
 * file): contention clears when the other tab goes away, so it is no longer
 * latched for the life of the page. The real multi-tab fix is the pool's own
 * `pauseVfs()`/`unpauseVfs()`, which release the handles between operations —
 * not yet wired up.
 */
let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, (m: any) => void>();
const progressListeners = new Set<ProgressListener>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new DictionaryWorker();
  worker.addEventListener('message', (event: MessageEvent) => {
    const message = event.data ?? {};
    // Progress carries no id — it is a stream, not a reply.
    if (message.type === 'progress') {
      // forEach rather than for..of: tsconfig sets no `target`, so it defaults
      // to ES5 and iterating a Set trips TS2802.
      progressListeners.forEach((listener) => listener(message));
      return;
    }
    const resolve = pending.get(message.id);
    if (!resolve) return;
    pending.delete(message.id);
    resolve(message);
  });
  worker.addEventListener('error', (event) => {
    // A worker-level failure never resolves in-flight calls, so fail them all
    // rather than leaving the UI spinning forever.
    const failure = { ok: false, error: `Dictionary worker crashed: ${event.message}` };
    pending.forEach((resolve) => resolve(failure));
    pending.clear();
  });
  return worker;
}

function call<T = any>(type: string, payload?: any): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (message) => {
      if (message.ok) resolve(message.result as T);
      else reject(new Error(message.error || 'Dictionary call failed'));
    });
    getWorker().postMessage({ id, type, payload });
  });
}

/* A cheap hint so the common case costs nothing.
 *
 * Starting the worker pulls ~900 KB of WASM and initialises the OPFS pool. A
 * user with no dictionaries would pay that on their first word click just to
 * learn there is nothing to look up. This mirror of the installed ids lets the
 * lookup path bail before the worker is ever constructed. It is a hint, not the
 * source of truth — OPFS still is — and the Settings panel rewrites it on every
 * load, so drift self-corrects.
 */
const INSTALLED_HINT_KEY = 'kazura_installed_dictionaries';

let verifiedEmpty = false;

export function rememberInstalledIds(ids: number[]): void {
  if (ids.length > 0) verifiedEmpty = false;
  // Installing or removing a dictionary changes what every lemma resolves to,
  // so the memo below it has to go with it.
  const before = getRememberedInstalledIds();
  if (before.length !== ids.length || before.some((id, i) => id !== ids[i])) {
    clearLemmaMemo();
  }
  try {
    localStorage.setItem(INSTALLED_HINT_KEY, JSON.stringify(ids));
  } catch {
    /* private mode / quota — the hint is optional */
  }
}

/* Is there anything to look up?
 *
 * An empty hint is ambiguous: it means "nothing installed" *or* "nothing has
 * written the hint yet" — a dictionary installed before this hint existed, or a
 * browser where Settings was never opened. Treating empty as authoritative
 * would make lookups fail silently forever, which is exactly the bug the hint
 * was supposed to be a cheap optimisation for. So an empty hint costs one real
 * check against OPFS, and the answer is cached for the session either way.
 *
 * Three answers rather than two, because a FAILED listing is not an empty one
 * and must not be cached as one. `verifiedEmpty` short-circuits every later
 * check in the session, so treating a transient failure — the worker still
 * starting, OPFS briefly refusing, a pool handle held by another tab — as "no
 * dictionaries here" would silently disable the Dictionary block until the page
 * is reloaded, on a browser that has the bundles sitting in OPFS. Retry on the
 * next word instead; the cost of being wrong the other way is one worker call.
 *
 * Logged as well, because the two states are otherwise indistinguishable from
 * the outside: both render as no Dictionary block at all.
 */
export async function dictionaryPresence(): Promise<boolean | null> {
  if (getRememberedInstalledIds().length > 0) return true;
  if (verifiedEmpty) return false;
  let installed: number[];
  try {
    installed = await listInstalledDictionaries();
  } catch (err) {
    console.warn('[kazura] could not list installed dictionaries', err);
    return null;
  }
  rememberInstalledIds(installed);
  if (installed.length === 0) {
    verifiedEmpty = true;
    return false;
  }
  return true;
}

/* The lookup path's reading of the above: it has a word on screen and has to
 * answer now, so "could not tell" is not a usable third state and folds into
 * "nothing to look up". The settings nudge reads the null instead — telling
 * someone their dictionaries are missing because OPFS was briefly busy is worse
 * than not telling them at all, and it can afford to wait for the next page.
 */
export async function hasAnyDictionary(): Promise<boolean> {
  return (await dictionaryPresence()) === true;
}

export function getRememberedInstalledIds(): number[] {
  try {
    const raw = localStorage.getItem(INSTALLED_HINT_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number') : [];
  } catch {
    return [];
  }
}

/* ---------- "No dictionaries installed" pop-up ----------
 *
 * `layout/header.tsx` installs missing recommended dictionaries by itself, and
 * raises this pop-up only when that leaves the browser with none at all.
 * These two flags stop it becoming a nag; neither one stops the install.
 *
 * Two of them, because a toast cannot tell "closed it deliberately" from "timed
 * out unread". The session flag covers both, one pop-up per tab rather than one
 * per reload; the localStorage flag is set by going to Settings from it, which
 * is an explicit answer and retires it for good.
 *
 * Keyed by user and not by language: what is being reported is an empty OPFS,
 * and OPFS holds every language's bundles at once.
 */
const NUDGE_DISMISSED_KEY = 'kazura_dictionary_nudge_dismissed';
const NUDGE_SHOWN_KEY = 'kazura_dictionary_nudge_shown';

function readNudgeFlag(store: 'local' | 'session', key: string, userId: number): boolean {
  try {
    const raw = (store === 'local' ? localStorage : sessionStorage).getItem(key);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.includes(userId);
  } catch {
    return false;
  }
}

function writeNudgeFlag(store: 'local' | 'session', key: string, userId: number): void {
  try {
    const target = store === 'local' ? localStorage : sessionStorage;
    const raw = target.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    const ids: number[] = Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number') : [];
    if (!ids.includes(userId)) ids.push(userId);
    target.setItem(key, JSON.stringify(ids));
  } catch {
    /* private mode / quota — a nudge shown twice is a smaller failure than a
       header that throws while deciding whether to show one. */
  }
}

/** Has the nudge already had its say for this user, in this tab or for good? */
export function dictionaryNudgeSuppressed(userId: number): boolean {
  return (
    readNudgeFlag('local', NUDGE_DISMISSED_KEY, userId) ||
    readNudgeFlag('session', NUDGE_SHOWN_KEY, userId)
  );
}

/** Shown once in this tab. A reload does not re-ask; a new session may. */
export function markDictionaryNudgeShown(userId: number): void {
  writeNudgeFlag('session', NUDGE_SHOWN_KEY, userId);
}

/** The user answered it and went to the list. Retire it for this browser. */
export function dismissDictionaryNudge(userId: number): void {
  writeNudgeFlag('local', NUDGE_DISMISSED_KEY, userId);
}

/* ---------- Dictionary priority ----------
 *
 * `user_dictionaries.priority` is the server's order and it is what decides
 * which dictionary the word pop-up opens on. A word click must not cost a
 * round-trip — that is the whole point of keeping the bundles in OPFS — so the
 * order is mirrored into localStorage and read from there on the click path.
 * The extension keeps the same mirror in chrome.storage.local for the same
 * reason; see `dictionaryPriorityOrder` in extension/background.js.
 *
 * Keyed by language because priority is per (user, language), while OPFS holds
 * every language's bundles at once. That second half is why this mirror is also
 * the only thing standing between a lookup and ANOTHER language's dictionaries:
 * a lemma is looked up as a bare string, so a Chinese bundle answers 生 for a
 * Japanese reader just as confidently as a Japanese one would. An earlier
 * revision let the other languages' lists trail behind the studied one instead
 * of dropping them, which is exactly that bug — CC-CEDICT hitting on Japanese
 * words in the reader. The studied language's list is now the whole answer, and
 * `getDictionaryLanguage` below is sent with every lookup so the worker can
 * enforce the same rule against each bundle's own `meta.word_language` — which
 * is what holds when this mirror is empty or stale and the worker falls back to
 * everything OPFS holds.
 */
const ORDER_KEY = 'kazura_dictionary_order';
// Which language the account is studying, mirrored so the very first click of
// a session is scoped before `syncDictionaryOrder` has run. Without it a reload
// straight into the reader looks up a word with no language known at all.
const ORDER_LANGUAGE_KEY = 'kazura_dictionary_order_language';

// Which language's list leads — set by syncDictionaryOrder, which is the only
// caller that knows what the account is studying.
let orderLanguage: string | null = null;

function studiedLanguage(): string | null {
  if (orderLanguage) return orderLanguage;
  try {
    return localStorage.getItem(ORDER_LANGUAGE_KEY) || null;
  } catch {
    return null;
  }
}

function setStudiedLanguage(language: string): void {
  // The memo is keyed by lemma alone, and which dictionaries answer a lemma now
  // depends on this — so switching language has to drop it, exactly as
  // reordering and installing do.
  if (studiedLanguage() !== language) clearLemmaMemo();
  orderLanguage = language;
  try {
    localStorage.setItem(ORDER_LANGUAGE_KEY, language);
  } catch {
    /* private mode / quota — the in-memory value still serves this session */
  }
}

function readOrders(): Record<string, number[]> {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function rememberDictionaryOrder(language: string, ids: number[]): void {
  if (!language) return;
  const orders = readOrders();
  const before = orders[language] ?? [];
  const next = ids.filter((n) => typeof n === 'number');
  setStudiedLanguage(language);
  if (before.length === next.length && before.every((id, i) => id === next[i])) return;
  // Reordering changes which dictionary leads every pop-up, so the memo of
  // already-resolved lemmas has to go with it — same reasoning as
  // rememberInstalledIds above.
  clearLemmaMemo();
  orders[language] = next;
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(orders));
  } catch {
    /* private mode / quota — the mirror is an optimisation, not the truth */
  }
}

/** The studied language's dictionaries, in priority order. Empty when nothing
 *  has synced yet, which the worker reads as "answer in OPFS order".
 *
 *  Other languages' dictionaries are NOT appended: a lemma is a bare string and
 *  a Chinese bundle will answer a Japanese one, so trailing them behind the
 *  studied list does not degrade the ordering, it changes the answer. */
export function getDictionaryPriorityOrder(): number[] {
  const language = studiedLanguage();
  return language ? readOrders()[language] ?? [] : [];
}

/** The language whose dictionaries may answer a lookup, or null before anything
 *  has told us. Sent with every lookup and enforced against each bundle's own
 *  `meta.word_language` in the worker — the list above scopes what is asked for,
 *  this is what holds when that list is empty or stale and the worker falls back
 *  to everything OPFS holds. */
export function getDictionaryLanguage(): string | null {
  return studiedLanguage();
}

/* Pull the account's dictionary order down, once per (user, language).
 *
 * Called from the header, which is the one component on every page that knows
 * both the user and the language they are studying. The reader never asks for
 * this itself: by the time a word is clicked the answer has to already be here,
 * and the mirror above is what survives between sessions so the very first
 * click of a session is ordered too.
 */
const orderSynced = new Set<string>();

export async function syncDictionaryOrder(userId?: number, language?: string): Promise<void> {
  if (!userId || !language) return;
  // BEFORE the once-per-pair guard below, not after it. The fetch is what runs
  // once; which language is being studied has to be recorded on every call, or
  // switching away and back (A -> B -> A) returns early on the pair it already
  // synced and leaves the language pinned to B — which used to cost only a
  // stale lead dictionary and now filters every lookup to the wrong language's
  // bundles, i.e. to nothing at all. Set eagerly for the same reason it is set
  // here at all: the mirror we already hold has to be scoped correctly even if
  // the fetch below never lands.
  setStudiedLanguage(language);
  const key = `${userId}:${language}`;
  if (orderSynced.has(key)) return;
  orderSynced.add(key);
  try {
    const res = await fetch(`/api/users/${userId}/dictionaries?language=${encodeURIComponent(language)}`);
    if (!res.ok) throw new Error(String(res.status));
    const body = await res.json();
    // The listing comes back ordered by ud.priority, so this IS the order.
    rememberDictionaryOrder(language, (body.dictionaries ?? []).map((d: any) => d.dictionaryId));
    // And it carries `title`, so this is also the one server-side read the
    // pop-up header lives off. A word click never fetches a name.
    rememberDictionaryNames(body.dictionaries ?? []);
  } catch {
    // Offline, or signed out mid-session. The stored mirror stands; retry on
    // the next mount rather than leaving the pair marked as synced.
    orderSynced.delete(key);
  }
}

/* ---------- Dictionary names ----------
 *
 * The header of the word pop-up's dictionary block, and the one place a
 * dictionary is named on this site.
 *
 * Two strings per dictionary and neither comes off the bundle:
 *
 * - `server` is `dictionaries.title` — the catalog's own text, learned from the
 *   listings this file and the settings pane already fetch, and recorded when
 *   the dictionary is picked up rather than on the click path. Curating the
 *   name server-side is what makes fixing a title an UPDATE rather than a
 *   rebuild-and-reupload of a 75 MB bundle, so it wins over the bundle's
 *   `meta.title` — which the worker still returns and which stays the fallback
 *   for a dictionary picked up before this mirror existed.
 * - `custom` is the user's own rename, typed over the name in the pop-up.
 *   Local to this browser by design: it is a label on someone's own copy, and
 *   `dictionaries` is a shared catalog row that nobody's nickname belongs in.
 *   Clearing it restores `server`.
 *
 * Keyed by dictionary id alone — ids are global, unlike priority, which is per
 * (user, language). The extension keeps the identical mirror in
 * chrome.storage.local; see the names section of extension/background.js. When
 * the extension is the store answering lookups, ITS names are the ones that
 * come back and this mirror stands aside — otherwise the same dictionary would
 * be called two things on two surfaces of the same account.
 */
const NAME_KEY = 'kazura_dictionary_names';

type DictionaryName = { server?: string; custom?: string };

function readNames(): Record<string, DictionaryName> {
  try {
    const raw = localStorage.getItem(NAME_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // A missing mirror degrades to the bundle's title, never to a blank header.
    return {};
  }
}

function writeNames(names: Record<string, DictionaryName>): void {
  try {
    localStorage.setItem(NAME_KEY, JSON.stringify(names));
  } catch {
    /* private mode / quota — the mirror is an optimisation, not the truth */
  }
}

/** Record catalog titles for dictionaries we have just been told about. Any
 *  `[{ dictionaryId, title }]` will do — the account listing or the catalog. A
 *  rename on the row survives: only the `server` half is written. */
export function rememberDictionaryNames(
  list: { dictionaryId: number; title?: string }[],
): void {
  if (!list?.length) return;
  const names = readNames();
  let changed = false;
  list.forEach((dict) => {
    const id = Number(dict?.dictionaryId);
    const title = typeof dict?.title === 'string' ? dict.title.trim() : '';
    if (!Number.isFinite(id) || !title) return;
    const row = names[id] ?? {};
    if (row.server === title) return;
    names[id] = { ...row, server: title };
    changed = true;
  });
  if (!changed) return;
  writeNames(names);
  // The name is part of what a lookup answered with, so the memo of already
  // resolved lemmas goes with it — same reasoning as rememberInstalledIds.
  clearLemmaMemo();
}

/** The rename the user typed, or '' — id keyed, so a caller with a catalog row
 *  can show what it will be called. */
export function getDictionaryCustomName(dictionaryId: number): string {
  return readNames()[dictionaryId]?.custom ?? '';
}

/** What a dictionary is called here: the rename, else the catalog's title, else
 *  whatever the caller already had. */
export function dictionaryDisplayName(dictionaryId: number, fallback = ''): string {
  const row = readNames()[dictionaryId] ?? {};
  return row.custom || row.server || fallback;
}

/* Rename a dictionary for this browser. Empty restores the catalog's title.
 *
 * Routed to the extension when the extension is the store answering lookups,
 * so the rename lands where the names it returns are kept. */
export async function renameDictionary(
  dictionaryId: number,
  name: string,
): Promise<{ title: string; customName: string }> {
  const custom = (name ?? '').trim().slice(0, 80);
  if ((await getDictionarySource()) === 'extension') {
    const res = await askKazuraExtension<{ title: string; customName: string }>(
      'DICT_RENAME',
      { dictionaryId, name: custom },
    );
    if (res) {
      clearLemmaMemo();
      return { title: res.title ?? custom, customName: res.customName ?? custom };
    }
    // The extension went away mid-session; fall through and keep it locally.
    cachedSource = 'local';
  }
  const names = readNames();
  const row = { ...(names[dictionaryId] ?? {}) };
  if (custom) row.custom = custom;
  else delete row.custom;
  names[dictionaryId] = row;
  writeNames(names);
  clearLemmaMemo();
  return { title: custom || row.server || '', customName: custom };
}

/** Overlay the mirror onto results the LOCAL worker returned. Extension results
 *  arrive named already and must not be renamed a second time. */
function applyLocalNames(results: DictionaryResult[]): DictionaryResult[] {
  const names = readNames();
  return (results ?? []).map((result) => {
    const row = names[result.dictionaryId] ?? {};
    const serverTitle = row.server || result.title || '';
    return {
      ...result,
      title: row.custom || serverTitle,
      serverTitle,
      customName: row.custom ?? '',
    };
  });
}

export function onDictionaryProgress(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

/* ---------- Borrowing the extension's store ----------
 *
 * OPFS is origin-scoped, so chrome-extension://… and https://kazura.io hold
 * genuinely separate copies and no browser API can merge them. (An iframe does
 * not help — Chrome partitions third-party storage by top-level site, so the
 * frame gets its own bucket rather than the real one.)
 *
 * What we can do is ask. The extension declares kazura.io in
 * externally_connectable, so when it is installed we route reads to it and the
 * user downloads the bundle once instead of twice. The local worker below stays
 * as the fallback for people without the extension.
 *
 * If the extension is later uninstalled, this falls back to the local store,
 * which will be empty and prompt for a download — the bytes did leave with it.
 */

// Must match the built extension's id — the same value in python-server/app.py's
// CORS list.
export const KAZURA_EXTENSION_ID = 'ilfgiliccoipajbkejmmjifbcgkbdhhf';

type Source = 'extension' | 'local';
let cachedSource: Source | null = null;

export function askKazuraExtension<T = any>(type: string, payload?: any): Promise<T | null> {
  return new Promise((resolve) => {
    const runtime = (globalThis as any).chrome?.runtime;
    // Chrome only exposes runtime.sendMessage on pages an extension has listed
    // in externally_connectable, so its absence already means "no extension".
    if (!runtime?.sendMessage) {
      resolve(null);
      return;
    }
    try {
      runtime.sendMessage(KAZURA_EXTENSION_ID, { type, payload }, (res: any) => {
        // lastError must be read, or Chrome logs "Unchecked runtime.lastError".
        if (runtime.lastError || !res?.ok) {
          resolve(null);
          return;
        }
        resolve(res as T);
      });
    } catch {
      resolve(null);
    }
  });
}

/** Which store is answering — resolved once per page load. */
export async function getDictionarySource(): Promise<Source> {
  if (cachedSource) return cachedSource;
  const res = await askKazuraExtension<{ installed: number[] }>('DICT_LIST');
  // Only prefer the extension if it actually holds something. An installed
  // extension with no dictionaries should not shadow a website-side copy.
  cachedSource = res && res.installed?.length > 0 ? 'extension' : 'local';
  return cachedSource;
}

export const listInstalledDictionaries = async (): Promise<number[]> => {
  const res = await askKazuraExtension<{ installed: number[] }>('DICT_LIST');
  if (res && res.installed?.length > 0) {
    cachedSource = 'extension';
    return res.installed;
  }
  cachedSource = 'local';
  return call<{ installed: number[] }>('list').then((r) => r.installed);
};

type InstallPayload = { dictionaryId: number; url: string; schemaVersion?: number };
type InstallResult = { dictionaryId: number; bytes: number; entryCount: number };

const installing = new Map<number, Promise<InstallResult>>();
const installListeners = new Set<(ids: number[]) => void>();

/** The dictionaries downloading right now, whoever started them. */
export const dictionariesInstalling = (): number[] => Array.from(installing.keys());

export function onDictionariesInstalling(listener: (ids: number[]) => void): () => void {
  installListeners.add(listener);
  return () => {
    installListeners.delete(listener);
  };
}

/** One in-flight install per id: the background install and a press on Add in
 *  Settings would otherwise both unlink and re-import the same OPFS file. */
export function installDictionary(payload: InstallPayload): Promise<InstallResult> {
  const id = payload.dictionaryId;
  const running = installing.get(id);
  if (running) return running;
  const announce = () => installListeners.forEach((listener) => listener(dictionariesInstalling()));
  const run = call<InstallResult>('install', payload).finally(() => {
    installing.delete(id);
    announce();
  });
  installing.set(id, run);
  announce();
  return run;
}

/* ---------- Recommended dictionaries ----------
 *
 * The website's counterpart of `warmRecommendedDictionaries` in the extension's
 * background.js, run by the header on load and by the pop-up's "Install
 * recommended". The same two halves: a dictionary on the account but not in this
 * browser is downloaded every time, while adding the recommended ones to the
 * account happens once per (user, language) in a browser. Removing one deletes
 * its row, so without that flag every load would undo the removal.
 */
const SEEDED_KEY = 'kazura_dictionary_seeded';

function readSeeded(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(SEEDED_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function markSeeded(key: string): void {
  try {
    const seeded = readSeeded();
    if (!seeded.includes(key)) localStorage.setItem(SEEDED_KEY, JSON.stringify([...seeded, key]));
  } catch {
    /* private mode / quota: the next load checks again */
  }
}

/** `none`: this language has nothing to install. `busy`: another tab is on it. */
export type RecommendedOutcome = 'installed' | 'none' | 'failed' | 'busy';

const AUTO_INSTALL_LOCK = 'kazura-dictionary-recommended';
const automaticInstalls = new Map<string, Promise<RecommendedOutcome>>();

async function runRecommendedInstall(
  userId: number,
  language: string,
  pressed: boolean,
): Promise<RecommendedOutcome> {
  try {
    const lang = encodeURIComponent(language);
    const [catalogRes, mineRes] = await Promise.all([
      fetch(`/api/dictionaries/catalog?language=${lang}`),
      fetch(`/api/users/${userId}/dictionaries?language=${lang}`),
    ]);
    if (!catalogRes.ok || !mineRes.ok) return 'failed';
    const catalog: any[] = (await catalogRes.json()).dictionaries ?? [];
    const mine: any[] = (await mineRes.json()).dictionaries ?? [];
    rememberDictionaryNames([...catalog, ...mine]);

    const installedHere = await listInstalledDictionaries();
    rememberInstalledIds(installedHere);

    const queue = mine.filter((d) => d.bundleUrl && !installedHere.includes(d.dictionaryId));
    const order: number[] = mine.map((d) => d.dictionaryId);
    let attachFailed = false;
    const seedKey = `${userId}:${language}`;
    // A browser left with nothing at all is filled again, seeded or not.
    const nothingToUse = installedHere.length === 0 && queue.length === 0;
    if (pressed || nothingToUse || !readSeeded().includes(seedKey)) {
      const wanted = catalog.filter(
        (d) => d.recommendedRank != null && d.bundleUrl && !order.includes(d.dictionaryId),
      );
      // In turn, not together: the server appends each at the end of the
      // priority order, and the catalog is already in rank order.
      for (const dict of wanted) {
        const res = await fetch(`/api/users/${userId}/dictionaries/${dict.dictionaryId}/install`, {
          method: 'POST',
        });
        if (!res.ok) {
          attachFailed = true;
          continue;
        }
        order.push(dict.dictionaryId);
        if (!installedHere.includes(dict.dictionaryId)) queue.push(dict);
      }
      // Not marked for a language with nothing recommended yet, so it still
      // gets its first one.
      if (!attachFailed && catalog.some((d) => d.recommendedRank != null)) markSeeded(seedKey);
    }
    // Remembering an order also makes its language the studied one, which would
    // be wrong if the reader has switched since. Let the switch back re-sync.
    if (studiedLanguage() === language) rememberDictionaryOrder(language, order);
    else orderSynced.delete(`${userId}:${language}`);

    if (queue.length === 0) return attachFailed ? 'failed' : 'none';

    let installed = 0;
    for (const dict of queue) {
      try {
        await installDictionary({
          dictionaryId: dict.dictionaryId,
          url: dict.bundleUrl,
          schemaVersion: dict.bundleSchemaVersion ?? undefined,
        });
        installed += 1;
        // Per dictionary, so lookups can use the first while the rest download.
        rememberInstalledIds(await listInstalledDictionaries());
      } catch (err) {
        console.warn('[kazura] could not install dictionary', dict.title, err);
      }
    }
    return installed > 0 ? 'installed' : 'failed';
  } catch (err) {
    console.warn('[kazura] could not install the recommended dictionaries', err);
    return 'failed';
  }
}

/** Install the recommended dictionaries for a language. Automatic runs happen
 *  once per page load; `pressed` always tries again. One tab at a time. */
export function installRecommendedDictionaries(
  userId: number,
  language: string,
  { pressed = false }: { pressed?: boolean } = {},
): Promise<RecommendedOutcome> {
  const key = `${userId}:${language}`;
  const earlier = automaticInstalls.get(key);
  if (earlier && !pressed) return earlier;
  const attempt = async (): Promise<RecommendedOutcome> => {
    const work = () => runRecommendedInstall(userId, language, pressed);
    if (!navigator.locks) return work();
    return navigator.locks.request(AUTO_INSTALL_LOCK, { ifAvailable: true }, async (lock) =>
      lock ? work() : 'busy',
    );
  };
  const run = attempt();
  if (!pressed) automaticInstalls.set(key, run);
  return run;
}

export const removeDictionary = (dictionaryId: number) =>
  call<{ dictionaryId: number }>('remove', { dictionaryId });

export const lookupLemma = async (
  lemma: string,
  dictionaryIds?: number[],
): Promise<{ lemma: string; results: DictionaryResult[] }> => {
  // Priority order, unless a caller named the dictionaries itself. The worker
  // drops what it does not hold and falls back to everything installed when the
  // list comes out empty, so a stale mirror degrades to "unordered" rather than
  // to "no results" — and `language` is what keeps that fallback out of another
  // language's bundles. Both ride to the extension too: a page borrowing that
  // store should get the same dictionaries, in the same order, as the
  // extension's own surfaces.
  const ids = dictionaryIds?.length ? dictionaryIds : getDictionaryPriorityOrder();
  const language = getDictionaryLanguage() ?? undefined;
  // Routed by whichever store answered getDictionarySource(). Going to the
  // extension costs one message hop and saves the user a second 75 MB download.
  if ((await getDictionarySource()) === 'extension') {
    const res = await askKazuraExtension<{ lemma: string; results: DictionaryResult[] }>(
      'DICT_LOOKUP',
      { lemma, dictionaryIds: ids, language },
    );
    if (res) return { lemma: res.lemma, results: res.results ?? [] };
    // The extension went away mid-session; fall through to the local store.
    cachedSource = 'local';
  }
  const local = await call<{ lemma: string; results: DictionaryResult[] }>('lookup', {
    lemma,
    dictionaryIds: ids,
    language,
  });
  return { ...local, results: applyLocalNames(local.results) };
};

/* Per-session memo of the default (all installed dictionaries) lookup.
 *
 * The reader presses a word and then waits out the double-press window before
 * opening the pop-up, and it spends that wait warming this — so the panel that
 * appears already has its Dictionary block rather than booting SQLite after it
 * mounts. A lemma's answer only changes when the installed set does, which is
 * why `rememberInstalledIds` is where the memo is dropped.
 *
 * Lookups keyed by an explicit `dictionaryIds` list are not memoized: nothing
 * repeats those, and they would need the list in the key.
 */
const lemmaMemo = new Map<string, Promise<{ lemma: string; results: DictionaryResult[] }>>();
const lemmaSettled = new Map<string, DictionaryResult[]>();
// A long reading session touches a lot of words; drop the lot rather than
// carrying an LRU for something this cheap to rebuild.
const LEMMA_MEMO_MAX = 500;

export function clearLemmaMemo(): void {
  lemmaMemo.clear();
  lemmaSettled.clear();
}

/** `lookupLemma`, answered from the session memo when it can be. */
export function memoLookupLemma(
  lemma: string,
): Promise<{ lemma: string; results: DictionaryResult[] }> {
  const hit = lemmaMemo.get(lemma);
  if (hit) return hit;
  const pending = hasAnyDictionary()
    .then((any) => (any ? lookupLemma(lemma) : { lemma, results: [] as DictionaryResult[] }))
    .then((res) => {
      lemmaSettled.set(lemma, res.results);
      return res;
    })
    .catch((err) => {
      // A crashed worker or a corrupt bundle must not be remembered as "this
      // word has no entries" for the rest of the session.
      lemmaMemo.delete(lemma);
      throw err;
    });
  if (lemmaMemo.size >= LEMMA_MEMO_MAX) clearLemmaMemo();
  lemmaMemo.set(lemma, pending);
  return pending;
}

/** What `memoLookupLemma` already knows, synchronously, or undefined. */
export function peekLemma(lemma: string): DictionaryResult[] | undefined {
  return lemmaSettled.get(lemma);
}
