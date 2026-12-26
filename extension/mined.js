// Kazura — the mined-cards window.
// ---------------------------------------------------------------------------
// "Mined cards / Saved for later" in the toolbar popup opens this page in a
// window of its own. It used to open /saved-sentences?view=mined on the
// website, which was the wrong home for it twice over: the queue is partly
// local (chrome.storage + IndexedDB, which the site cannot see) and it leaves
// over AnkiConnect on 127.0.0.1, which only the extension is allowed to reach.
// So the queue lives here, and there is no page for it on kazura.io.
//
// Two sources feed one list:
//
//   server — a mine that could not reach Anki falls back to Kazura storage,
//            which is a user_sentences row with mined_media (media in S3).
//   local  — the last-resort fallback when the server save failed too, or a
//            card mined in the local player before signing in.
//
// Delivery is AnkiConnect only. There is deliberately no .apkg path here: this
// window exists to drain the queue into a real deck, and the .apkg builder
// already has homes in the player's pane and the website's export dialog.
//
// This file loads BEFORE mining.js and mine-anki.js and provides the two
// globals they expect from a host page: `bg` and `opts`.
"use strict";

// ---------- host-page globals for mining.js / mine-anki.js ----------

// Shared with the local player and the YouTube card (same storage key), so the
// deck picked here is the deck a quick mine goes to next time.
const MINED_OPTS_KEY = "kazura_player_opts";
const MINED_DEFAULT_OPTS = {
  ankiDeck: "Kazura Mining",
  ankiModel: "",
  ankiEnabled: true,
};
let opts = { ...MINED_DEFAULT_OPTS };

async function loadOpts() {
  try {
    const got = (await chrome.storage.local.get(MINED_OPTS_KEY))[MINED_OPTS_KEY];
    if (got && typeof got === "object") opts = { ...MINED_DEFAULT_OPTS, ...got };
    if (opts.ankiModel === "Kazura Video Mining") opts.ankiModel = "";
  } catch (_) {}
}

// Read-modify-write rather than writing `opts` wholesale: the other surfaces
// keep their own keys (subtitle geometry, translation mode) in this same
// object, and this window has no business resetting them to defaults.
async function saveOpts(patch) {
  Object.assign(opts, patch);
  try {
    const got = (await chrome.storage.local.get(MINED_OPTS_KEY))[MINED_OPTS_KEY];
    const merged = { ...(got && typeof got === "object" ? got : {}), ...patch };
    await chrome.storage.local.set({ [MINED_OPTS_KEY]: merged });
  } catch (_) {}
}

function bg(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (response) => {
        void chrome.runtime.lastError;
        resolve(response);
      });
    } catch (_) {
      resolve({ ok: false, error: "Extension reloaded — reopen this window." });
    }
  });
}

// ---------- state ----------

const $ = (id) => document.getElementById(id);

// Same flag set as popup.js / player.js / content.js — each surface keeps its
// own copy since they are classic scripts with no shared module graph.
const LANG_DATA = [
  { name: "Japanese",   svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="white"/><circle cx="1.5" cy="1" r="0.6" fill="#bc002d"/></svg>' },
  { name: "English",    svg: '<svg viewBox="0 0 60 30" xmlns="http://www.w3.org/2000/svg"><rect width="60" height="30" fill="#012169"/><path d="M0,0 L60,30 M60,0 L0,30" stroke="white" stroke-width="6"/><path d="M0,0 L60,30 M60,0 L0,30" stroke="#C8102E" stroke-width="4"/><path d="M30,0 V30 M0,15 H60" stroke="white" stroke-width="10"/><path d="M30,0 V30 M0,15 H60" stroke="#C8102E" stroke-width="6"/></svg>' },
  { name: "Spanish",    svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.5" fill="#aa151b"/><rect y="0.5" width="3" height="1" fill="#f1bf00"/><rect y="1.5" width="3" height="0.5" fill="#aa151b"/></svg>' },
  { name: "French",     svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="1" height="2" fill="#0055a4"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ef4135"/></svg>' },
  { name: "German",     svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#000"/><rect y="0.67" width="3" height="0.67" fill="#dd0000"/><rect y="1.34" width="3" height="0.66" fill="#ffce00"/></svg>' },
  { name: "Italian",    svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="1" height="2" fill="#009246"/><rect x="1" width="1" height="2" fill="white"/><rect x="2" width="1" height="2" fill="#ce2b37"/></svg>' },
  { name: "Portuguese", svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="#f00"/><rect width="1.2" height="2" fill="#060"/><circle cx="1.2" cy="1" r="0.4" fill="none" stroke="#ffe900" stroke-width="0.1"/><ellipse cx="1.2" cy="1" rx="0.4" ry="0.14" fill="none" stroke="#ffe900" stroke-width="0.07"/><path d="M1.05,0.82h0.3v0.22a0.15,0.15 0 0,1 -0.3,0z" fill="#fff" stroke="#d00" stroke-width="0.07"/><circle cx="1.2" cy="0.99" r="0.05" fill="#039"/></svg>' },
  { name: "Korean",     svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="2" fill="#fff"/><circle cx="1.5" cy="1" r="0.5" fill="#0047a0"/><path d="M1.084,1.2774A0.5,0.5 0 0,1 1.916,0.7226A0.25,0.25 0 0,1 1.5,1A0.25,0.25 0 0,0 1.084,1.2774Z" fill="#cd2e3a"/><g fill="#000"><g transform="translate(0.768,0.512) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,0.512) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.8" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g><g transform="translate(0.768,1.488) rotate(56.31)"><rect x="-0.4" y="-0.24" width="0.8" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.8" height="0.12"/></g><g transform="translate(2.232,1.488) rotate(-56.31)"><rect x="-0.4" y="-0.24" width="0.33" height="0.12"/><rect x="0.07" y="-0.24" width="0.33" height="0.12"/><rect x="-0.4" y="-0.06" width="0.33" height="0.12"/><rect x="0.07" y="-0.06" width="0.33" height="0.12"/><rect x="-0.4" y="0.12" width="0.33" height="0.12"/><rect x="0.07" y="0.12" width="0.33" height="0.12"/></g></g></svg>' },
  { name: "Mandarin",   svg: '<svg viewBox="0 0 30 20" xmlns="http://www.w3.org/2000/svg"><rect width="30" height="20" fill="#de2910"/><polygon points="5,1.6 6.2,5.2 2.3,3.2 7.7,3.2 3.8,5.2" fill="#ffde00"/></svg>' },
  { name: "Russian",    svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#fff"/><rect y="0.67" height="0.67" width="3" fill="#0039A6"/><rect y="1.34" width="3" height="0.66" fill="#D52B1E"/></svg>' },
];

function languageByName(name) {
  return LANG_DATA.find((l) => l.name === name) || LANG_DATA[0];
}

const state = {
  user: null,
  language: "Japanese",
  languages: [],
  cards: [],
  selected: new Set(),
  sending: false,
  primed: false,
  // Per-card delivery errors, keyed by card key. Kept out of the card objects
  // because those are rebuilt from scratch on every reload.
  errors: new Map(),
  apiBase: null,
};

function say(text, kind) {
  const el = $("status");
  el.textContent = text || "";
  el.classList.remove("-error", "-ok");
  if (kind) el.classList.add(kind);
}

// ---------- Kazura API ----------

async function apiBase() {
  if (state.apiBase) return state.apiBase;
  const r = await bg({ type: "GET_API_BASE" });
  if (!r?.apiBase) throw new Error("Could not resolve the Kazura URL.");
  state.apiBase = r.apiBase;
  return state.apiBase;
}

// The API takes the user from the session token, never from a userId in the
// path, so every call carries the bearer header background.js holds.
async function api(path, options = {}) {
  const auth = await bg({ type: "AUTH_GET_TOKEN" });
  if (!auth?.token) throw new Error("Sign in to Kazura first.");
  const res = await fetch((await apiBase()) + path, {
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${auth.token}` },
  });
  if (res.status === 204) return {};
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `${res.status} ${res.statusText}`);
  return body;
}

async function apiBlob(path) {
  const auth = await bg({ type: "AUTH_GET_TOKEN" });
  if (!auth?.token) throw new Error("Sign in to Kazura first.");
  const res = await fetch((await apiBase()) + path, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  if (!res.ok) throw new Error(`Media fetch failed (HTTP ${res.status})`);
  return await res.blob();
}

// ---------- building the list ----------

// The saved copy stores the highlight as <t>…</t> (see saveMinedCardToServer),
// because <b> is the Anki convention and the saved-sentence table is not Anki.
// Anki wants it back as <b>. Everything else in the string was escaped when the
// card was mined, so this is a straight swap of the two tags we put there.
function savedTargetToAnkiHtml(value) {
  return String(value || "").replace(/<t>/g, "<b>").replace(/<\/t>/g, "</b>");
}

function serverRowToCard(row) {
  const media = row.mined_media || {};
  return {
    key: `server:${row.saved_id}`,
    origin: "server",
    savedId: row.saved_id,
    language: row.language,
    // Written when the card was saved (routes.save_user_sentence); blank on
    // rows saved before that, which then go to Anki without a surface tag.
    source: media.surface || "",
    word: row.target_base_word || "",
    wordSurface: row.target_surface_form || "",
    wordTranslation: row.target_translation || "",
    wordReading: row.target_reading || "",
    sentence: row.sentence_display || "",
    sentenceHighlighted: savedTargetToAnkiHtml(row.saved_sentence_target || row.sentence_display || ""),
    sentenceTranslation: row.sentence_translation || "",
    dictionaryDefinition: row.dictionary_definition || "",
    videoName: media.videoName || "",
    cueStart: media.cueStart,
    imageName: media.image?.name || "",
    audioName: media.audio?.name || "",
    wordAudioName: media.wordAudio?.name || "",
    hasImage: !!media.image?.s3Key,
    hasAudio: !!media.audio?.s3Key,
    hasWordAudio: !!media.wordAudio?.s3Key,
    savedAt: row.created_at || "",
  };
}

function localQueueToCard(card) {
  return {
    ...card,
    key: `local:${card.id}`,
    origin: "local",
    hasImage: !!card.imageKey,
    hasAudio: !!card.audioKey,
    hasWordAudio: !!card.wordAudioKey,
  };
}

async function loadCards() {
  const list = [];

  if (state.user?.id && state.language) {
    try {
      const data = await api(
        `/api/user-sentences/${state.user.id}/${encodeURIComponent(state.language)}`,
      );
      for (const row of data.sentences || []) {
        const media = row.mined_media || {};
        if (!media || !Object.keys(media).length) continue;
        list.push(serverRowToCard(row));
      }
    } catch (error) {
      say(error?.message || "Could not load saved cards.", "-error");
    }
  }

  // Local cards carry their own language tag; ones mined before a language was
  // resolved have none, and are shown whatever is selected rather than hidden.
  for (const card of await readMineQueue()) {
    if (card.language && state.language && card.language !== state.language) continue;
    list.push(localQueueToCard(card));
  }

  state.cards = list;
  for (const card of list) {
    const failure = state.errors.get(card.key);
    if (failure) { card.sendState = "failed"; card.lastError = failure; }
  }

  // Nothing stale can stay selected — a key that has gone is a card that left.
  const keys = new Set(list.map((c) => c.key));
  for (const key of Array.from(state.selected)) if (!keys.has(key)) state.selected.delete(key);
  for (const key of Array.from(state.errors.keys())) if (!keys.has(key)) state.errors.delete(key);

  // Everything is selected the first time the window opens: the common case is
  // "send the backlog", not "pick three of forty".
  if (!state.primed) {
    state.primed = true;
    for (const card of list) state.selected.add(card.key);
  }
}

// ---------- media ----------

// Base64 payloads for one card, in the shape deliverCardToAnki wants.
//
// Local cards read from the IndexedDB store mining.js owns. That store belongs
// to whichever origin captured it, so a card mined on YouTube (a content script
// runs in the PAGE's storage origin) has no readable media from here — it
// still sends, just without the clip. Server cards are unaffected, which is
// why the server fallback runs before the local one when a mine is delivered.
async function mediaForCard(card) {
  if (card.origin === "local") return await loadCardMedia(card);

  const out = { image: null, audio: null, wordAudio: null };
  const slots = [["image", card.hasImage], ["audio", card.hasAudio], ["wordAudio", card.hasWordAudio]];
  for (const [slot, present] of slots) {
    if (!present) continue;
    try {
      out[slot] = await blobToBase64(await apiBlob(`/api/user-sentences/${card.savedId}/media/${slot}`));
    } catch (e) {
      console.warn("[Kazura] mined media fetch failed", card.key, slot, e);
    }
  }
  return out;
}

async function thumbnailUrl(card) {
  if (!card.hasImage) return "";
  try {
    const blob = card.origin === "local"
      ? await mediaGet(card.imageKey)
      : await apiBlob(`/api/user-sentences/${card.savedId}/media/image`);
    return blob && blob.size ? URL.createObjectURL(blob) : "";
  } catch (_) {
    return "";
  }
}

// ---------- rendering ----------

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const child of [].concat(children || [])) {
    if (child == null) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

// The sentence and its translation are stored the way every other mined-card
// rich field is (sanitizeRichHtml in mining.js): a plain string where <b>/<i>/
// <u> are the only markup and everything else was HTML-escaped when the card
// was mined. Bolding the mined word is the point of those tags, so they have to
// render as formatting here rather than as literal "<b>" — but the rest of the
// string is subtitle text out of an arbitrary file and must never reach the
// HTML parser. So the markup is rebuilt as real nodes and every other run stays
// a text node; nothing is ever assigned as innerHTML.
const RICH_TAGS = { b: "b", strong: "b", i: "i", em: "i", u: "u" };

// Text runs carry escaped entities (&amp;, and older records escaped quotes
// too — see decodeMiningEntities in mining.js), which a text node would show
// raw. Decode them through a detached textarea, with "<" escaped first so the
// parser sees no markup at all whatever the subtitle contained.
function decodeEntities(value) {
  let out = String(value || "");
  if (!out.includes("&")) return out;
  const box = document.createElement("textarea");
  for (let pass = 0; pass < 3 && /&(?:#\d+|#x[\da-f]+|[a-z]+);/i.test(out); pass++) {
    box.innerHTML = out.replace(/</g, "&lt;");
    const next = box.value;
    if (next === out) break;
    out = next;
  }
  return out;
}

function richText(value) {
  const frag = document.createDocumentFragment();
  const open = [frag];
  for (const part of String(value || "").split(/(<\/?(?:b|strong|i|em|u)>)/gi)) {
    if (!part) continue;
    const tag = /^<(\/?)(b|strong|i|em|u)>$/i.exec(part);
    if (tag) {
      const name = RICH_TAGS[tag[2].toLowerCase()];
      if (tag[1]) {
        // Ignore a stray close: an unbalanced string still renders its text.
        if (open.length > 1 && open[open.length - 1].tagName.toLowerCase() === name) open.pop();
      } else {
        const node = document.createElement(name);
        open[open.length - 1].appendChild(node);
        open.push(node);
      }
      continue;
    }
    open[open.length - 1].appendChild(document.createTextNode(decodeEntities(part)));
  }
  return frag;
}

// Only ever loads the pictures actually on screen: a long queue would otherwise
// pull every screenshot out of S3 the moment the window opens.
const thumbObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const node = entry.target;
    thumbObserver.unobserve(node);
    const card = state.cards.find((c) => c.key === node.dataset.key);
    if (!card) continue;
    thumbnailUrl(card).then((url) => {
      if (!url || !node.isConnected) return;
      const img = el("img", { class: "row__thumb", src: url, alt: "" });
      node.replaceWith(img);
    });
  }
}, { root: null, rootMargin: "200px" });

function cardRow(card) {
  const checkbox = el("input", { type: "checkbox" });
  checkbox.checked = state.selected.has(card.key);
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) state.selected.add(card.key);
    else state.selected.delete(card.key);
    refreshFooter();
  });

  const thumb = card.hasImage
    ? el("div", { class: "row__thumb -empty", "data-key": card.key }, "…")
    : el("div", { class: "row__thumb -empty" }, "no frame");
  if (card.hasImage) thumbObserver.observe(thumb);

  // Only the send outcome is worth a badge here — origin (server vs. local
  // device) is bookkeeping the user doesn't need to see per row.
  const badge = card.sendState === "sent"
    ? el("span", { class: "badge -sent", text: "sent" })
    : card.sendState === "failed"
      ? el("span", { class: "badge -failed", text: "failed" })
      : null;

  const remove = el("button", { class: "row__x", title: "Remove this card from the queue" }, "✕");
  remove.addEventListener("click", () => removeCards([card]));

  return el("div", {
    class: "row" + (card.sendState === "sent" ? " -done" : card.sendState === "failed" ? " -failed" : ""),
  }, [
    checkbox,
    thumb,
    el("div", {}, [
      el("div", { class: "row__word" }, [
        el("span", { text: card.word || card.wordSurface || "(no word)" }),
        badge,
      ]),
      card.wordTranslation ? el("div", { class: "row__gloss", text: card.wordTranslation }) : null,
    ]),
    el("div", {}, [
      // sentenceHighlighted is the same line with the mined word bolded, which
      // is what the card itself shows — richText rebuilds that formatting as
      // nodes rather than as innerHTML (see above).
      el("div", { class: "row__sentence" }, richText(card.sentenceHighlighted || card.sentence || "")),
      card.sentenceTranslation
        ? el("div", { class: "row__translation" }, richText(card.sentenceTranslation))
        : null,
      card.lastError ? el("div", { class: "row__err", text: card.lastError }) : null,
    ]),
    remove,
  ]);
}

function render() {
  const list = $("list");
  list.textContent = "";

  if (!state.user) {
    list.appendChild(el("p", { class: "empty" },
      "Sign in from the Kazura toolbar popup to see the cards saved to your account."));
    refreshFooter();
    return;
  }
  if (!state.cards.length) {
    list.appendChild(el("p", { class: "empty" },
      "No cards waiting. Cards land here when a mine can't reach Anki — start Anki before mining and they go straight into your deck instead."));
    refreshFooter();
    return;
  }

  for (const card of state.cards) list.appendChild(cardRow(card));
  refreshFooter();
}

function refreshFooter() {
  const total = state.cards.length;
  const chosen = state.selected.size;
  $("summary").textContent = total
    ? `${chosen} of ${total} card${total === 1 ? "" : "s"} selected`
    : "No cards yet";
  $("select-all").checked = total > 0 && chosen === total;
  $("select-all").disabled = !total || state.sending;
  $("send-btn").disabled = !chosen || state.sending;
  $("send-btn").textContent = chosen ? `Send ${chosen} to Anki` : "Send to Anki";
  $("modal-sub").textContent = total
    ? `${total} card${total === 1 ? "" : "s"} saved for later — cue them up and send them to Anki.`
    : "Saved for later — cue them up and send them to Anki.";
}

// ---------- Anki connection ----------

let probingAnki = false;

// Connected / not connected is a checkmark and an X rather than a green and a
// red dot: the greyscale move flattened the connected green to grey, so what was
// left was a grey dot beside a red one — two arbitrary inks rather than a signal.
// Shape carries it now. Same pair on the local player's mined-cards pane
// (player.js buildAnkiStatusRow) and in the mining editor (mining.js
// probeAnkiForEditor); change the three together.
const CONN_CHECK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12" /></svg>`;
const CONN_CROSS_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>`;

async function probeAnki() {
  if (probingAnki) return false;
  probingAnki = true;
  const icon = $("conn-icon");
  const text = $("conn-text");
  const help = $("conn-help");
  const recheck = $("recheck-btn");
  const tip = $("conn-tip");
  // While the probe is in flight the box is empty — the text says "Checking
  // Anki…", and a third glyph for "don't know yet" would read as a verdict.
  icon.innerHTML = "";
  text.textContent = "Checking Anki…";
  help.classList.add("hidden");
  recheck.disabled = true;
  recheck.classList.add("-spin");

  let result;
  try {
    result = await checkAnkiConnection();
  } finally {
    probingAnki = false;
    recheck.disabled = false;
    recheck.classList.remove("-spin");
  }
  if (result.ok) {
    icon.innerHTML = CONN_CHECK_SVG;
    tip.classList.add("hidden");
    text.textContent = `Anki connected (AnkiConnect v${result.version})`;
    await loadDecks();
    return true;
  }

  icon.innerHTML = CONN_CROSS_SVG;
  text.textContent = result.error;
  // The (i) bubble carries the whole setup checklist; the block below adds only
  // the part that is specific to how this probe failed.
  tip.classList.remove("hidden");
  help.textContent = "";
  // The origin whitelist is the one failure a user cannot guess their way out
  // of, so spell out the exact fix. Same wording as the player's pane.
  if (result.kind === "cors") {
    help.appendChild(el("p", {}, "In Anki: Tools → Add-ons → AnkiConnect → Config, and add this to \"webCorsOriginList\":"));
    help.appendChild(el("code", {}, result.origin));
    help.appendChild(el("p", {}, "Then restart Anki and press the refresh icon."));
    help.classList.remove("hidden");
  } else if (result.kind === "unreachable") {
    help.appendChild(el("p", {}, "Start Anki with the AnkiConnect add-on installed, then press the refresh icon. Your cards stay here until then."));
    help.classList.remove("hidden");
  }
  renderDeckOptions([opts.ankiDeck], false);
  return false;
}

function renderDeckOptions(decks, enabled) {
  const select = $("deck-select");
  select.textContent = "";
  const names = decks.length ? decks : [opts.ankiDeck];
  // The saved deck may not exist in the collection yet — it is created on the
  // first send — so it always appears in the list.
  if (!names.includes(opts.ankiDeck)) names.unshift(opts.ankiDeck);
  for (const name of names) select.appendChild(el("option", { value: name }, name));
  select.value = opts.ankiDeck;
  select.disabled = !enabled;
}

async function loadDecks() {
  try {
    const decks = await ankiInvoke("deckNames");
    renderDeckOptions(Array.isArray(decks) ? decks.slice().sort() : [], true);
  } catch (_) {
    renderDeckOptions([opts.ankiDeck], false);
  }
}

// ---------- actions ----------

// Drop a card from the queue. Server cards keep the saved sentence — only the
// mining payload goes, so the user does not lose a sentence they saved just by
// clearing the Anki backlog.
async function removeCards(cards, { quiet } = {}) {
  const localIds = cards.filter((c) => c.origin === "local").map((c) => c.id);
  if (localIds.length) await removeMineQueueItems(localIds);
  for (const card of cards.filter((c) => c.origin === "server")) {
    try {
      await api(`/api/user-sentences/${card.savedId}/mined-media`, { method: "DELETE" });
    } catch (error) {
      say(error?.message || "Could not remove that card.", "-error");
    }
  }
  await loadCards();
  render();
  if (!quiet) say(`Removed ${cards.length} card${cards.length === 1 ? "" : "s"} from the queue.`, "-ok");
}

async function sendSelected() {
  const chosen = state.cards.filter((c) => state.selected.has(c.key));
  if (!chosen.length) return;

  state.sending = true;
  refreshFooter();
  say("Checking Anki…");

  if (!(await probeAnki())) {
    state.sending = false;
    refreshFooter();
    say("Anki isn't reachable — nothing was sent.", "-error");
    return;
  }

  const deckName = $("deck-select").value || opts.ankiDeck;
  if (deckName !== opts.ankiDeck) {
    await saveOpts({ ankiDeck: deckName });
    resetAnkiSetupCache();
  }

  const delivered = [];
  for (const card of chosen) state.errors.delete(card.key);
  let failed = 0;
  let lastError = "";
  for (let i = 0; i < chosen.length; i++) {
    const card = chosen[i];
    say(`Sending ${i + 1} of ${chosen.length}…`);
    try {
      const media = await mediaForCard(card);
      // Nothing about the tags depends on which list the card came from: they
      // name the surface it was MINED on, which both lists carry (`source` on a
      // queue entry, `mined_media.surface` on a saved row).
      await deliverCardToAnki(card, media, deckName);
      delivered.push(card);
    } catch (e) {
      // A duplicate is not a failure worth nagging about: Anki has the card, so
      // it has left the queue as surely as a fresh note would have.
      if (/duplicate/i.test(e?.message || "")) {
        delivered.push(card);
        continue;
      }
      failed++;
      lastError = e?.message || String(e);
      card.sendState = "failed";
      card.lastError = lastError;
      state.errors.set(card.key, lastError);
      // Anki closed or blocked means every remaining card fails identically;
      // don't grind through hundreds of the same timeout.
      if (e?.kind === "unreachable" || e?.kind === "cors") break;
    }
  }

  if (delivered.length) await removeCards(delivered, { quiet: true });
  else { await loadCards(); render(); }

  state.sending = false;
  refreshFooter();
  const notice = ankiSetupNotice ? ` — ${ankiSetupNotice}` : "";
  if (failed) say(`Sent ${delivered.length}, ${failed} still queued: ${lastError}`, "-error");
  else say(`Sent ${delivered.length} card${delivered.length === 1 ? "" : "s"} to ${deckName}.${notice}`, "-ok");
}

// ---------- language ----------

async function loadLanguages() {
  const fallback = state.user?.lastLanguage || "Japanese";
  let languages = [];
  if (state.user?.id) {
    try {
      const data = await api(`/api/user/${state.user.id}/preference-languages`);
      languages = Array.isArray(data.languages) ? data.languages : [];
    } catch (_) {}
  }
  if (!languages.includes(fallback)) languages.unshift(fallback);
  state.languages = languages;
  state.language = fallback;
  renderLanguageButton();
  renderLanguageMenu();
}

function renderLanguageButton() {
  const lang = languageByName(state.language);
  $("language-flag").innerHTML = lang.svg;
  $("language-name").textContent = lang.name;
  $("language-btn").title = `Language: ${lang.name}`;
}

function renderLanguageMenu() {
  const menu = $("language-menu");
  menu.textContent = "";
  for (const name of state.languages) {
    const lang = languageByName(name);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lang-option" + (name === state.language ? " -active" : "");
    btn.innerHTML = `<span class="lang-flag" aria-hidden="true">${lang.svg}</span><span>${lang.name}</span>`;
    btn.addEventListener("click", async () => {
      $("language-menu").classList.add("hidden");
      if (name === state.language) return;
      state.language = name;
      state.selected.clear();
      say("");
      renderLanguageButton();
      renderLanguageMenu();
      await loadCards();
      render();
    });
    menu.appendChild(btn);
  }
}

// ---------- wiring ----------

$("recheck-btn").addEventListener("click", () => probeAnki());

$("language-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  $("language-menu").classList.toggle("hidden");
});

document.addEventListener("click", (e) => {
  if (!$("language-menu").contains(e.target) && !$("language-btn").contains(e.target)) {
    $("language-menu").classList.add("hidden");
  }
});

$("select-all").addEventListener("change", (e) => {
  state.selected.clear();
  if (e.target.checked) for (const card of state.cards) state.selected.add(card.key);
  render();
});

$("send-btn").addEventListener("click", sendSelected);

$("deck-select").addEventListener("change", async (e) => {
  await saveOpts({ ankiDeck: e.target.value });
  // Deck and note type may not exist under the new name yet.
  resetAnkiSetupCache();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !state.sending) window.close();
});

async function start() {
  await loadOpts();
  fillAnkiSetupTip($("conn-tip-body"));
  renderDeckOptions([opts.ankiDeck], false);
  renderLanguageButton();

  const auth = await bg({ type: "AUTH_GET_USER" });
  state.user = auth?.user || null;
  if (state.user) await loadLanguages();
  $("language-btn").disabled = !state.user;

  await loadCards();
  render();
  probeAnki();
}

// Deferred to DOMContentLoaded rather than called from an inline <script>: the
// manifest's extension_pages CSP is script-src 'self', so an inline start()
// would simply not run. By then mining.js and mine-anki.js have both loaded.
document.addEventListener("DOMContentLoaded", start);
