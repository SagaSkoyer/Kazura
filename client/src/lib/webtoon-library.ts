/* The Library's webtoons: sites the reader opens in the OCR Reader's browse
 * pane, and the page each was left on.
 *
 * A webtoon is somebody's website, so there is no file and nothing to upload:
 * an entry is an address. It is kept on this device, like the comics
 * (`@/lib/comic-library`), because the surface that opens it only exists inside
 * the two apps, and because a list of pages somebody visited is not something
 * the server needs to hold.
 *
 * The entry follows the reader along ITS OWN SITE only (`sameSite`): the next
 * episode moves the bookmark, and a search or a link elsewhere does not.
 */

export type Webtoon = {
  id: string;
  title: string;
  /** Where to open: the address given, then the last page read on that site. */
  url: string;
  /** The host the entry was added with. What `sameSite` compares against, so a
   *  walk through subdomains cannot drift the entry onto another site. */
  site: string;
  addedAt: number;
  lastReadAt: number | null;
};

const KEY = "kazura_webtoon_library";
/* The hosts refuse a longer address (`asBrowsableUrl`, `OcrReaderHost.load`). */
const MAX_URL = 2048;

function read(): Webtoon[] {
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(stored) ? stored.filter((w) => w && typeof w.id === "string" && typeof w.url === "string") : [];
  } catch {
    return [];
  }
}

function write(list: Webtoon[]): void {
  localStorage.setItem(KEY, JSON.stringify(list));
}

/** Every webtoon, most recently read (or added) first. */
export function listWebtoons(): Webtoon[] {
  return read().sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
}

export function getWebtoon(id: string): Webtoon | null {
  return read().find((w) => w.id === id) ?? null;
}

/** A typed address as an http(s) URL, or null. Unlike the OCR Reader's own
 *  address bar, a bare phrase is not a search here: an entry has to be a place. */
export function webtoonAddress(input: string): URL | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    if (!url.hostname.includes(".") || url.href.length > MAX_URL) return null;
    return url;
  } catch {
    return null;
  }
}

/* `www.` and the mobile hosts are the same site as the bare one. */
const bareHost = (host: string) => host.toLowerCase().replace(/^(?:(?:www|m|mobile)\.)+/, "");

export function sameSite(site: string, host: string): boolean {
  const a = bareHost(site);
  const b = bareHost(host);
  return a === b || b.endsWith(`.${a}`);
}

/** Throws when the browser will not store it. */
export function addWebtoon(address: URL, title: string): Webtoon {
  const webtoon: Webtoon = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    title: title.trim() || bareHost(address.hostname),
    url: address.href,
    site: address.hostname,
    addedAt: Date.now(),
    lastReadAt: null,
  };
  write([...read(), webtoon]);
  return webtoon;
}

/** The reader is at `url` with this entry open. Ignored off the entry's site. */
export function saveWebtoonPlace(id: string, url: string): void {
  let place: URL;
  try {
    place = new URL(url);
  } catch {
    return;
  }
  if (!/^https?:$/.test(place.protocol) || url.length > MAX_URL) return;
  const list = read();
  const webtoon = list.find((w) => w.id === id);
  if (!webtoon || !sameSite(webtoon.site, place.hostname)) return;
  webtoon.url = url;
  webtoon.lastReadAt = Date.now();
  try {
    write(list);
  } catch {
    /* The place is lost, not the entry. */
  }
}

export function removeWebtoon(id: string): void {
  write(read().filter((w) => w.id !== id));
}
