/* The page side of the Android app's bridge.
 *
 * `Android/` wraps this site in a WebView (the app's Read tab). The app talks
 * to the page through one object, `window.KazuraAndroid` — a
 * WebMessageListener registered by `Android/app/.../AppBridge.kt`, which has
 * `postMessage(string)` and delivers the app's answers as `message` events on
 * itself. Nothing else is exposed, deliberately: this is remote content.
 *
 * THIS FILE HAS A TWIN in AppBridge.kt, the same way `desktop-companion.ts`
 * has `desktop/src/shared/messages.js`: change the message types together.
 */

type AndroidBridge = {
  postMessage(message: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
};

function bridge(): AndroidBridge | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { KazuraAndroid?: AndroidBridge }).KazuraAndroid;
  return candidate && typeof candidate.postMessage === "function" ? candidate : null;
}

/* The app marks itself in the user agent (`KazuraAndroid/<version>`), the
 * way the desktop companion appends `KazuraDesktop/`. */
export function isAndroidApp(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent.includes("KazuraAndroid/");
}

/** Whether the app's message channel is here to answer. */
export function androidBridgeAvailable(): boolean {
  return isAndroidApp() && bridge() !== null;
}

let counter = 0;

/* One request over the app's channel, answered by a message of `resultType`
 * carrying the same id. An app build that does not know the request never
 * answers, which reads as "no-relay" after `timeoutMs`. */
export function androidRequest(
  type: string,
  payload: Record<string, unknown>,
  resultType: string,
  timeoutMs: number,
): Promise<Record<string, any>> {
  const channel = bridge();
  if (!channel) return Promise.reject(new Error("no-relay"));
  const id = `${type}-${Date.now().toString(36)}-${(counter++).toString(36)}`;
  return new Promise((resolve, reject) => {
    const onMessage = (event: { data: unknown }) => {
      let data: Record<string, any>;
      try {
        data = typeof event.data === "string" ? JSON.parse(event.data) : {};
      } catch {
        return;
      }
      if (data.type !== resultType || data.id !== id) return;
      clearTimeout(timer);
      channel.removeEventListener("message", onMessage);
      if (data.ok) resolve(data);
      else reject(new Error(data.error || "failed"));
    };
    const timer = setTimeout(() => {
      channel.removeEventListener("message", onMessage);
      reject(new Error("no-relay"));
    }, timeoutMs);
    channel.addEventListener("message", onMessage);
    channel.postMessage(JSON.stringify({ type, id, ...payload }));
  });
}

/* Fire and forget: a message the app acts on and does not answer. */
export function androidPost(type: string, payload: Record<string, unknown> = {}): void {
  bridge()?.postMessage(JSON.stringify({ type, ...payload }));
}

/* Listen for a message the app sends unprompted — the OCR Reader's crops and
 * its browse-view state, which arrive when the reader drags a box or navigates
 * rather than in answer to anything here.
 * `pick` returns null for a message this listener does not want.
 *
 * @returns an unsubscribe function
 */
export function subscribeAndroidMessage<T>(
  type: string,
  pick: (data: Record<string, any>) => T | null,
  handler: (payload: T) => void,
): () => void {
  const channel = bridge();
  if (!channel) return () => {};
  const onMessage = (event: { data: unknown }) => {
    let data: Record<string, any>;
    try {
      data = typeof event.data === "string" ? JSON.parse(event.data) : {};
    } catch {
      return;
    }
    if (data.type !== type) return;
    const payload = pick(data);
    if (payload) handler(payload);
  };
  channel.addEventListener("message", onMessage);
  return () => channel.removeEventListener("message", onMessage);
}

/** Recognise `body` (base64 JPEG) with the app's own engine — ML Kit, through
 *  `OcrEngine.kt`. The Local half of the OCR setting. */
export async function androidOcrRequest(
  body: string,
  language: string,
  timeoutMs = 30000,
): Promise<Record<string, any>> {
  return androidRequest("ocr-request", { body, language }, "ocr-result", timeoutMs);
}

/** Post one serialized Lens request (base64); resolve with the response (base64).
 *  The app's half is `LensRelay.kt`, transport only. */
export async function androidLensRequest(body: string, timeoutMs = 90000): Promise<string> {
  const result = await androidRequest("lens-request", { body }, "lens-result", timeoutMs);
  if (typeof result.body !== "string") throw new Error("failed");
  return result.body;
}

/** The sidebar's "Watch Video" inside the Android app: open the Watch tab,
 *  which is `extension/player.html` served from the APK.
 *
 *  The twin of `openDesktopPlayer` in `@/lib/desktop-companion`, down to
 *  carrying nothing but its own type — the app draws no tab bar of its own, so
 *  this message is the only way to the player. `AppBridge.kt` accepts it from
 *  the Read tab's top frame alone. */
export function openAndroidPlayer(): void {
  androidPost("open-player");
}

/** A Comics file request — see `@/lib/comic-files`. A forget is not answered. */
export function androidComicRequest(
  type: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, any>> {
  if (type === "comic-forget") {
    bridge()?.postMessage(JSON.stringify({ type, ...payload }));
    return Promise.resolve({});
  }
  return androidRequest(type, payload, "comic-result", timeoutMs);
}
