/* The Library's webtoons: sites the reader opens in the OCR Reader's browse
 * pane, and the page each was left on.
 *
 * A webtoon is somebody's website, so there is no file and nothing to upload:
 * an entry is an address, kept on the account (`/api/webtoons`) with the last
 * page read, so it resumes on the user's other devices.
 *
 * The entry follows the reader along ITS OWN SITE only (`sameSite`): the next
 * episode moves the bookmark, and a search or a link elsewhere is neither saved
 * nor sent.
 */

export type Webtoon = {
  id: number;
  title: string;
  /** Where to open: the address given, then the last page read on that site. */
  url: string;
  /** The host the entry was added with. What `sameSite` compares against, so a
   *  walk through subdomains cannot drift the entry onto another site. */
  site: string;
  /** null until the webtoon has been opened once ("New!"). */
  lastReadAt: string | null;
};

/* The server refuses a longer address (`library_content.py`), as the hosts do. */
const MAX_URL = 2048;

function parseUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && url.href.length <= MAX_URL
      ? url
      : null;
  } catch {
    return null;
  }
}

/** A typed address as an http(s) URL, or null. Unlike the OCR Reader's own
 *  address bar, a bare phrase is not a search here: an entry has to be a place. */
export function webtoonAddress(input: string): URL | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  const url = parseUrl(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  return url?.hostname.includes(".") ? url : null;
}

/* `www.` and the mobile hosts are the same site as the bare one. */
const bareHost = (host: string) => host.toLowerCase().replace(/^(?:(?:www|m|mobile)\.)+/, "");

export function sameSite(site: string, host: string): boolean {
  const a = bareHost(site);
  const b = bareHost(host);
  return a === b || b.endsWith(`.${a}`);
}

/** The page to save for this entry now that the pane is at `url`, or null when
 *  it has left the entry's site. */
export function webtoonPlace(webtoon: Webtoon, url: string): string | null {
  const place = parseUrl(url);
  return place && sameSite(webtoon.site, place.hostname) ? place.href : null;
}

async function send(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(`/api/webtoons${path}`, { credentials: "include", ...init });
  if (!response.ok) throw new Error(`webtoons: ${response.status}`);
  return response.json();
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

/** A user's webtoons in one language, most recently read (or added) first. */
export async function listWebtoons(language: string): Promise<Webtoon[]> {
  return (await send(`?language=${encodeURIComponent(language)}`)).webtoons;
}

export async function getWebtoon(id: string): Promise<Webtoon> {
  return (await send(`/${encodeURIComponent(id)}`)).webtoon;
}

export async function addWebtoon(address: URL, title: string, language: string): Promise<Webtoon> {
  const body = { url: address.href, title: title.trim() || bareHost(address.hostname), language };
  return (await send("", json("POST", body))).webtoon;
}

/** `keepalive`, because the last save happens as the page is being left. */
export async function saveWebtoonPlace(id: number, url: string): Promise<void> {
  await send(`/${id}`, { ...json("PATCH", { url }), keepalive: true });
}

export async function removeWebtoon(id: number): Promise<void> {
  await send(`/${id}`, { method: "DELETE" });
}
