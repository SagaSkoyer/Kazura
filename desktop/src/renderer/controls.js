'use strict';

/* The title bar's behaviour.
 *
 * Three jobs beyond wiring buttons to `window.kazura`:
 *
 *  1. Report the height this view needs. It is the bar's, except while a notice
 *     too long for one line hangs below the bar: the view then grows over the
 *     page for as long as the notice is up. The page itself never moves. The
 *     main process cannot measure this document, so a ResizeObserver tells it.
 *
 *  2. Move the window. The bar is the handle — a press anywhere on it that is
 *     not one of the icons — and the main process follows the cursor while the
 *     pointer is down.
 *
 *  3. Decide how long a message stays. Every message fades by itself — there
 *     is no close button — so the time is what has to be right: long enough to
 *     read, by length, and longer for a failure than for a receipt. A capture
 *     in progress is the one exception; it stays until its result replaces it.
 */

const api = window.kazura;

const chrome = document.getElementById('chrome');
const notice = document.getElementById('notice');
const noticeText = document.getElementById('notice-text');
const pinButton = document.getElementById('pin');
const maximizeButton = document.getElementById('maximize');

/* How long a message lives, by kind: a floor, plus reading time per
 * character, up to a ceiling. `null` means until it is replaced. */
const LIFETIME = {
  ok: { min: 2500, max: 5000 },
  busy: null,
  warn: { min: 4000, max: 9000 },
  error: { min: 4000, max: 9000 },
};
const MS_PER_CHAR = 55;

/* Matches the fade-out duration in controls.css; the notice leaves the layout
 * (and the view shrinks) only once it has finished fading. */
const FADE_OUT_MS = 450;

/* `.chrome`'s inset from the right edge (controls.css), and the room the
 * notice's shadow needs beyond the pill itself. */
const MARGIN = 6;
const SHADOW_ROOM = 8;

let dismissTimer = null;
let fadeTimer = null;

/* With no notice the bar is the whole view. The main process holds the bar's
 * height as the floor, so 0 is "just the bar". */
function reportHeight() {
  api.reportHeight(notice.hidden ? 0 : chrome.getBoundingClientRect().bottom + SHADOW_ROOM);
}

new ResizeObserver(reportHeight).observe(chrome);

/* ---- Status ---- */

function lifetimeFor(kind, text) {
  const range = LIFETIME[kind] === undefined ? LIFETIME.ok : LIFETIME[kind];
  if (!range) return null;
  return Math.min(range.max, Math.max(range.min, text.length * MS_PER_CHAR));
}

function showStatus({ kind = 'ok', text = '' } = {}) {
  clearTimeout(dismissTimer);
  clearTimeout(fadeTimer);
  dismissTimer = null;
  fadeTimer = null;

  if (!text) {
    hideStatus();
    return;
  }

  notice.dataset.kind = kind;
  noticeText.textContent = text;
  /* Announced rather than only drawn: the window has no other affordance that
     would tell a screen-reader user that a capture failed. */
  notice.setAttribute('role', kind === 'error' ? 'alert' : 'status');

  if (notice.hidden) {
    notice.hidden = false;
    /* Laid out once at opacity 0 first, so the pop in transitions rather than
       appearing at full strength. */
    void notice.offsetWidth;
  }
  notice.dataset.shown = 'true';

  const life = lifetimeFor(kind, text);
  if (life) dismissTimer = setTimeout(hideStatus, life);
}

function hideStatus() {
  clearTimeout(dismissTimer);
  dismissTimer = null;
  if (notice.hidden) return;
  notice.dataset.shown = 'false';
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => {
    fadeTimer = null;
    notice.hidden = true;
    noticeText.textContent = '';
  }, FADE_OUT_MS);
}

/* The notice's widest, and the least it may be squeezed to by a narrow
 * window before it wraps instead. */
const NOTICE_MAX = 320;
const NOTICE_MIN = 120;
/* The notice's own margin-right in controls.css. */
const NOTICE_GAP = 4;

/* The notice grows the row leftwards along the bar, so it is narrowed to the
 * room the icons leave in the window rather than being allowed to run off the
 * left edge. `pinButton` is the leftmost icon, so the row's right edge back to
 * it is what the icons occupy. The two margins are `.chrome`'s own inset on the
 * right and the same again as breathing room on the left, where the bar is
 * flush with the window rather than inset. */
function fitNotice(windowWidth) {
  const row = document.getElementById('row');
  const icons = row.getBoundingClientRect().right - pinButton.getBoundingClientRect().left;
  const room = windowWidth - icons - NOTICE_GAP - MARGIN * 2 - SHADOW_ROOM;
  notice.style.maxWidth = `${Math.max(NOTICE_MIN, Math.min(NOTICE_MAX, Math.floor(room)))}px`;
}

/* ---- State ---- */

function applyState(state) {
  if (!state) return;
  document.documentElement.dataset.scheme = state.scheme === 'contrast' ? 'contrast' : 'mono';

  const bar = document.getElementById('bar');
  bar.style.setProperty('--sidebar-width', `${state.sidebarWidth || 0}px`);
  bar.dataset.sidebar = String(state.sidebarWidth > 0);

  if (state.windowWidth > 0) fitNotice(state.windowWidth);

  pinButton.setAttribute('aria-pressed', String(Boolean(state.alwaysOnTop)));
  pinButton.title = state.alwaysOnTop ? 'Keep on top (on)' : 'Keep on top (off)';

  maximizeButton.dataset.maximized = String(Boolean(state.maximized));
  maximizeButton.title = state.maximized ? 'Restore' : 'Maximize';
}

/* ---- Wiring ---- */

document.getElementById('minimize').addEventListener('click', () => api.minimize());
maximizeButton.addEventListener('click', () => api.toggleMaximize());
document.getElementById('close').addEventListener('click', () => api.close());

pinButton.addEventListener('click', () => {
  const next = pinButton.getAttribute('aria-pressed') !== 'true';
  api.setAlwaysOnTop(next);
});

/* ---- Moving the window ----
 *
 * The whole bar is the handle. `body` fills the view, so the listener goes
 * there and the icons are excluded by their own element rather than by
 * geometry — a button that moves or is added later needs no second list.
 * `closest` rather than `event.target === button` because the press lands on
 * the <svg> inside it.
 */
const dragSurface = document.body;

dragSurface.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  if (event.target.closest('button')) return;
  event.preventDefault();
  /* Captured, so the pointerup still lands here however far the cursor got
     ahead of the window while it was being moved. */
  dragSurface.setPointerCapture(event.pointerId);
  dragSurface.dataset.dragging = 'true';
  api.dragStart();
});

function endDrag() {
  if (dragSurface.dataset.dragging !== 'true') return;
  delete dragSurface.dataset.dragging;
  api.dragEnd();
}

dragSurface.addEventListener('pointerup', endDrag);
dragSurface.addEventListener('pointercancel', endDrag);
dragSurface.addEventListener('lostpointercapture', endDrag);

/* A frameless window has no View menu, and a reader stuck on a failed load
   needs some way back. F5 is the one every user already knows. */
window.addEventListener('keydown', (event) => {
  if (event.key === 'F5') {
    event.preventDefault();
    api.reloadSite();
  }
});

api.onStatus(showStatus);
api.onState(applyState);
api.getState().then(applyState);
reportHeight();
