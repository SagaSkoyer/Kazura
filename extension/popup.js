const $ = (id) => document.getElementById(id);

// Every language this popup can *render* — flag and label — which is not the
// same as the set a user may pick. `languageByName()` falls back to the first
// entry for anything missing here, so a language withheld from the menus must
// still have a row or an account already set to it shows the wrong flag. That
// is why Hindi is listed: it was absent entirely, and a Hindi account's popup
// header read "Japanese" and overwrote the account's language on any use of
// the picker.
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
  { name: "Hindi",      svg: '<svg viewBox="0 0 3 2" xmlns="http://www.w3.org/2000/svg"><rect width="3" height="0.67" fill="#FF9933"/><rect y="0.67" width="3" height="0.67" fill="white"/><rect y="1.33" width="3" height="0.67" fill="#138808"/><circle cx="1.5" cy="1" r="0.2" fill="#000080" fill-opacity="0.8"/></svg>' },
];

// Study languages withheld from the picker without being removed. Mirror of
// WITHHELD_STUDY_LANGUAGES in client/src/lib/languages.tsx — the popup and the
// website offer the same set, and the reasoning lives there in full:
// Russian and Hindi have no lemma table, so the video surfaces cannot match an
// inflected form against the user's vocabulary; English is not a study
// language here at all (no LANGUAGE_TO_ISO entry) and appears below only as a
// NATIVE language, which is a different axis. Keep the two files in step.
const WITHHELD_STUDY_LANGUAGES = new Set(["English", "Russian", "Hindi"]);

// The language being LEARNED (users.last_language) — the header flag's menu.
const STUDY_LANG_DATA = LANG_DATA.filter((l) => !WITHHELD_STUDY_LANGUAGES.has(l.name));

// The language everything is translated INTO (users.native_language) — the
// settings dialog's menu. Unaffected by the above: a language can be unready
// to *study* (no lemma table, no analyzer) and still be a perfectly good
// target to read translations in. English in particular must stay, since it is
// the fallback every account starts on. Hindi is excluded only because it was
// never offered here and adding it is a separate decision.
const NATIVE_LANG_DATA = LANG_DATA.filter((l) => l.name !== "Hindi");

// Colour scheme is not here and has no control in this popup. It is
// device-local now, and per-origin, so a scheme chosen in the extension could
// not reach kazura.io even if it were stored — the website's Settings
// dialog owns that picker. Nothing in the extension reads a scheme: every
// surface here is the one flattened greyscale token block. See the traps
// section of docs/project-overview.md.
const DEFAULT_PREFS = {
  hideUnderline: false,
  miningTranslationTts: false,
  miningPadStart: 0.3,
  miningPadEnd: 0.3,
  miningUnknownTarget: "LEARNING",
  miningPreLearnedTarget: "LEARNING",
  miningLearningTarget: "KNOWN",
  readerWordByWord: false,
  videoPauseAfterLine: false,
  videoPauseOnHover: true,
  readerPauseAudioOnPopup: false,
};
const EXTENSION_ENABLED_KEY = "kazura_extension_enabled";

// Mining recording padding, in seconds. The value only ever moves in notches,
// so the notch size and the range live here rather than in a number field the
// user could type a half-step into. background.js clamps the same way on the
// way in from the API and routes.py validates the same bounds on the way out —
// the three move together.
const MINING_PAD_MIN = 0;
const MINING_PAD_MAX = 3;
const MINING_PAD_STEP = 0.1;

// 0.1 does not exist in binary floating point, so stepping accumulates dust
// (0.3 - 0.1 = 0.19999999999999998). Every value is snapped back to a tenth
// before it is displayed, compared or saved.
function clampPad(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_PREFS.miningPadStart;
  return Math.round(Math.min(MINING_PAD_MAX, Math.max(MINING_PAD_MIN, n)) * 10) / 10;
}

const formatPad = (value) => `+${clampPad(value).toFixed(1)}`;

function setStatus(msg, isError = false) {
  const el = $("status");
  el.textContent = msg || "";
  el.classList.toggle("error", !!isError);
}

// The three faces of the signed-out state: the two-box first screen, and the
// sign-in / create-account panels it leads to. Reset to "choice" every time
// the popup goes signed-out, so a cancelled sign-up does not leave the next
// open sitting on a stale form.
function showAuthView(view) {
  $("auth-choice").classList.toggle("hidden", view !== "choice");
  $("auth-signin").classList.toggle("hidden", view !== "signin");
  $("auth-signup").classList.toggle("hidden", view !== "signup");
}

function showState(user) {
  $("signed-out").classList.toggle("hidden", !!user);
  $("signed-in").classList.toggle("hidden", !user);
  // Not relevant until there is an account: nothing to toggle, and no study
  // language yet to show a flag for.
  $("extension-toggle").classList.toggle("hidden", !user);
  $("lang-control").classList.toggle("hidden", !user);
  $("tiles").classList.toggle("hidden", !user);
  // Nothing to recommend without an account to attach a dictionary to, and the
  // banner sits outside #signed-in so it does not hide with it.
  if (!user) $("dict-recommend").classList.add("hidden");
  if (!user) showAuthView("choice");
  if (user) {
    const label = user.name || user.username || "";
    $("user-name").textContent = label;
    $("user-email").textContent = user.email || "";
    $("user-initial").textContent = label.trim().charAt(0) || "?";
  }
}

function send(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

async function refresh() {
  await loadExtensionEnabled();
  const r = await send({ type: "AUTH_GET_USER" });
  currentUser = r?.user || null;
  currentLanguage = currentUser?.lastLanguage || "Japanese";
  renderLanguageButton();
  renderLanguageMenu();
  showState(currentUser);
  refreshAnalyzerSetup();
  if (currentUser) {
    await loadPrefs();
    loadDictionaries();
    loadMinedQueueCount();
  }
}

async function loadExtensionEnabled() {
  const stored = await chrome.storage.local.get(EXTENSION_ENABLED_KEY);
  renderExtensionToggle(stored[EXTENSION_ENABLED_KEY] !== false);
}

function renderExtensionToggle(enabled) {
  const toggle = $("extension-toggle");
  toggle.setAttribute("aria-checked", String(enabled));
  toggle.setAttribute("aria-label", `Kazura extension is ${enabled ? "on" : "off"}`);
  toggle.title = enabled
    ? "Turn Kazura off on supported pages"
    : "Turn Kazura on on supported pages";
}

$("extension-toggle").addEventListener("click", async () => {
  const enabled = $("extension-toggle").getAttribute("aria-checked") !== "true";
  renderExtensionToggle(enabled);
  await chrome.storage.local.set({ [EXTENSION_ENABLED_KEY]: enabled });
});

async function acknowledgeCapturePermissionReminder() {
  const result = await send({ type: "ACK_CAPTURE_PERMISSION_REMINDER" });
  if (result?.ok && result.reminder) {
    // This toolbar click existed only to grant tab-capture permission. The
    // waiting mine is already being replayed by background.js, so do not open
    // the extension's settings/launcher surface in this one scenario.
    window.close();
    return true;
  }
  document.documentElement.classList.remove("permission-probe");
  return false;
}

// ---------- Dictionaries ----------
//
let currentUser = null;
let currentLanguage = "Japanese";
let currentPrefs = { ...DEFAULT_PREFS };
let apiBase = null;
const installing = new Set();

async function getApiBase() {
  if (apiBase) return apiBase;
  const r = await send({ type: "GET_API_BASE" });
  if (!r?.apiBase) throw new Error("Could not resolve the Kazura URL.");
  apiBase = r.apiBase;
  return apiBase;
}

// The API takes the user from the session token, not from the userId in the
// path, so every call needs the bearer header. The token lives in
// background.js's storage; this asks for it rather than keeping its own copy.
async function api(path, options = {}) {
  const auth = await send({ type: "AUTH_GET_TOKEN" });
  if (!auth?.token) throw new Error("Sign in to Kazura first.");

  const res = await fetch((await getApiBase()) + path, {
    ...options,
    headers: { ...(options.headers || {}), Authorization: `Bearer ${auth.token}` },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    await refresh();
    throw new Error("Your session expired. Sign in again.");
  }
  if (!res.ok) throw new Error(body.message || `${res.status} ${res.statusText}`);
  return body;
}

// The badge counts what the mined-cards window will show, which is both
// sources: the cards saved to the account and the ones that never made it off
// this device. Counting only the server's would under-report the queue the
// window then opens on.
async function localMinedQueueCount() {
  try {
    const queue = (await chrome.storage.local.get("kazura_mine_queue")).kazura_mine_queue;
    if (!Array.isArray(queue)) return 0;
    return queue.filter((c) => !c?.language || c.language === currentLanguage).length;
  } catch (_) {
    return 0;
  }
}

async function loadMinedQueueCount() {
  const badge = $("saved-mines-count");
  badge.classList.add("hidden");
  if (!currentUser?.id) return;
  try {
    const [data, local] = await Promise.all([
      api(`/api/user-sentences/${currentUser.id}/${encodeURIComponent(currentLanguage)}/mined-count`),
      localMinedQueueCount(),
    ]);
    const count = Math.max(0, Number(data.count) || 0) + local;
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.toggle("hidden", count === 0);
    $("saved-mines-btn").title = count
      ? `${count} mined card${count === 1 ? "" : "s"} saved for later`
      : "View mined cards";
  } catch (_) {
    badge.classList.add("hidden");
  }
}

function languageByName(name) {
  return LANG_DATA.find((l) => l.name === name) || LANG_DATA[0];
}

function renderLanguageButton() {
  const lang = languageByName(currentLanguage);
  $("language-flag").innerHTML = lang.svg;
  $("language-name").textContent = lang.name;
  $("language-btn").title = `Language: ${lang.name}`;
}

function renderLanguageMenu() {
  const menu = $("language-menu");
  menu.textContent = "";
  for (const lang of STUDY_LANG_DATA) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lang-option" + (lang.name === currentLanguage ? " -active" : "");
    btn.innerHTML = `<span class="lang-flag" aria-hidden="true">${lang.svg}</span><span>${lang.name}</span>`;
    btn.addEventListener("click", () => updateLanguage(lang.name));
    menu.appendChild(btn);
  }
}

// ---------- New-account language picker ----------
//
// The language a not-yet-created account is going to study, picked before
// there is a userId to attach it to. It becomes the account's
// users.last_language the moment registerLocalUser() succeeds (background.js),
// the same field the header flag reads after sign-in. Defaulting to the same
// placeholder the header flag falls back to signed out, for the same reason:
// nothing has told us otherwise yet.
let signupLanguage = "Japanese";

function renderSignupLanguage() {
  const lang = languageByName(signupLanguage);
  $("signup-language-flag").innerHTML = lang.svg;
  $("signup-language-name").textContent = lang.name;
}

function renderSignupLanguageMenu() {
  const menu = $("signup-language-menu");
  menu.textContent = "";
  for (const lang of LANG_DATA) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "option";
    btn.className = "lang-option" + (lang.name === signupLanguage ? " -active" : "");
    btn.setAttribute("aria-selected", lang.name === signupLanguage ? "true" : "false");
    btn.innerHTML = `<span class="lang-flag" aria-hidden="true">${lang.svg}</span><span>${lang.name}</span>`;
    btn.addEventListener("click", () => selectSignupLanguage(lang.name));
    menu.appendChild(btn);
  }
}

function closeSignupLanguageMenu() {
  $("signup-language-menu").classList.add("hidden");
  $("signup-language-btn").setAttribute("aria-expanded", "false");
}

function selectSignupLanguage(name) {
  signupLanguage = name;
  renderSignupLanguage();
  renderSignupLanguageMenu();
  closeSignupLanguageMenu();
  // Pre-pull this language's analyzer assets now, the same way a signed-in
  // language switch does (updateLanguage below) — so Japanese/Korean are
  // already downloading well before the account exists to attach them to.
  KazuraAnalyzerStatus.warm(name).catch(() => {});
}

// ---------- UI language (users.native_language) ----------
//
// The counterpart to the header flag: that one picks the language being
// LEARNED, this one the language everything is translated INTO. Kept in the
// settings dialog rather than next to the header flag because two flags in the
// same corner would read as one control with a bug.
//
// It writes through background.js, which patches the stored user object — the
// extension's local copy of this value, read by content.js, player.js,
// title-translate.js and the label rendering below.
function renderNativeLanguage() {
  const lang = languageByName(translationLanguageName());
  $("native-language-flag").innerHTML = lang.svg;
  $("native-language-name").textContent = lang.name;

  const menu = $("native-language-menu");
  menu.textContent = "";
  for (const option of NATIVE_LANG_DATA) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "option";
    btn.className = "lang-option" + (option.name === lang.name ? " -active" : "");
    btn.setAttribute("aria-selected", option.name === lang.name ? "true" : "false");
    btn.innerHTML = `<span class="lang-flag" aria-hidden="true">${option.svg}</span><span>${option.name}</span>`;
    btn.addEventListener("click", () => updateNativeLanguage(option.name));
    menu.appendChild(btn);
  }
}

function closeNativeLanguageMenu() {
  $("native-language-menu").classList.add("hidden");
  $("native-language-btn").setAttribute("aria-expanded", "false");
}

async function updateNativeLanguage(language) {
  closeNativeLanguageMenu();
  if (!currentUser?.id || language === translationLanguageName()) return;

  const previous = currentUser.nativeLanguage;
  // Optimistic, then reverted on failure — same shape as updateLanguage below.
  currentUser = { ...currentUser, nativeLanguage: language };
  renderNativeLanguage();
  setControlValues();   // the mining TTS row names this language
  setStatus("Updating UI language...");

  const r = await send({
    type: "UPDATE_USER_NATIVE_LANGUAGE",
    payload: { userId: currentUser.id, language },
  });
  if (!r?.ok) {
    currentUser = { ...currentUser, nativeLanguage: previous };
    renderNativeLanguage();
    setControlValues();
    setStatus(r?.error || "Could not update UI language.", true);
    return;
  }
  if (r.user) currentUser = r.user;
  renderNativeLanguage();
  setControlValues();
  setStatus(`Translations will be written in ${language}.`);
}

async function updateLanguage(language) {
  if (!currentUser?.id || language === currentLanguage) {
    $("language-menu").classList.add("hidden");
    return;
  }
  const previous = currentLanguage;
  currentLanguage = language;
  renderLanguageButton();
  renderLanguageMenu();
  $("language-menu").classList.add("hidden");
  setStatus("Updating language...");
  const r = await send({ type: "UPDATE_USER_LANGUAGE", payload: { userId: currentUser.id, language } });
  if (!r?.ok) {
    currentLanguage = previous;
    renderLanguageButton();
    renderLanguageMenu();
    setStatus(r?.error || "Could not update language.", true);
    return;
  }
  currentUser = r.user || { ...currentUser, lastLanguage: language };
  // background.js starts the download for the new language on this same
  // message; this is what puts a bar in front of it. Japanese and Korean only —
  // for the other nine the banner stays hidden.
  refreshAnalyzerSetup();
  await loadPrefs();
  await loadDictionaries();
  loadMinedQueueCount();
  setStatus("");
}

function setControlValues() {
  $("setting-hide-underline").checked = !!currentPrefs.hideUnderline;
  $("setting-video-pause-after-line").checked = !!currentPrefs.videoPauseAfterLine;
  $("setting-video-pause-on-hover").checked = currentPrefs.videoPauseOnHover !== false;
  $("setting-reader-word-by-word").checked = !!currentPrefs.readerWordByWord;
  $("setting-reader-pause-audio-on-popup").checked = !!currentPrefs.readerPauseAudioOnPopup;

  // Painted from currentUser rather than currentPrefs — it is an account-level
  // value, not a per-language preference — but it belongs to the same repaint,
  // since the mining TTS row below is labelled with it. Signed out, it reads
  // English, which is what the picker defaults to.
  renderNativeLanguage();
  $("setting-mining-tts-label").textContent =
    `Generate ${translationLanguageName()} TTS audio`;
  $("setting-mining-translation-tts").checked = !!currentPrefs.miningTranslationTts;
  paintStepper("setting-mining-pad-start", currentPrefs.miningPadStart);
  paintStepper("setting-mining-pad-end", currentPrefs.miningPadEnd);
  $("setting-mining-unknown-target").value = graduationTarget(currentPrefs.miningUnknownTarget, "LEARNING");
  $("setting-mining-pre-learned-target").value = graduationTarget(currentPrefs.miningPreLearnedTarget, "LEARNING");
  $("setting-mining-learning-target").value = graduationTarget(currentPrefs.miningLearningTarget, "KNOWN");
}

// The stepper is a display, not an input: it is painted from currentPrefs like
// every other control, and the arrows only ask savePref for a new value. That
// keeps a rejected write from leaving a number on screen that was never saved.
function paintStepper(id, value) {
  const el = $(id);
  const padded = clampPad(value);
  el.querySelector("[data-stepper-value]").textContent = formatPad(padded);
  el.setAttribute("aria-valuenow", String(padded));
  el.setAttribute("aria-valuemin", String(MINING_PAD_MIN));
  el.setAttribute("aria-valuemax", String(MINING_PAD_MAX));
  el.setAttribute("aria-valuetext", `${formatPad(padded)} seconds`);
  el.querySelector('[data-step="up"]').disabled = padded >= MINING_PAD_MAX;
  el.querySelector('[data-step="down"]').disabled = padded <= MINING_PAD_MIN;
}

// Both ends of the same interaction: the two arrow buttons and the ↑/↓ keys
// while the stepper has focus.
function wireStepper(id, read, write) {
  const el = $(id);
  const nudge = (direction) => {
    const current = clampPad(read());
    const next = clampPad(current + direction * MINING_PAD_STEP);
    if (next !== current) write(next);
  };
  el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-step]");
    if (btn) nudge(btn.dataset.step === "up" ? 1 : -1);
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "ArrowUp") nudge(1);
    else if (e.key === "ArrowDown") nudge(-1);
    else return;
    e.preventDefault();
  });
}

// The language the glosses and sentence meanings are written in — the same
// fallback chain the player and the YouTube card use for subtitle translation.
// "No graduation" is a destination like any other, so an unrecognised value
// falls back to the per-row default rather than to "off".
function graduationTarget(value, fallback) {
  return ["NONE", "LEARNING", "KNOWN"].includes(value) ? value : fallback;
}

// The account's `native_language` — see the note on subtitleTargetLanguage()
// in content.js.
function translationLanguageName() {
  return currentUser?.nativeLanguage || "English";
}

async function loadPrefs() {
  if (!currentUser?.id) {
    currentPrefs = { ...DEFAULT_PREFS };
    setControlValues();
    return;
  }
  const r = await send({
    type: "GET_USER_PREFS",
    payload: { userId: currentUser.id, language: currentLanguage },
  });
  currentPrefs = { ...DEFAULT_PREFS, ...(r?.prefs || {}) };
  setControlValues();
}

async function savePref(patch) {
  currentPrefs = { ...currentPrefs, ...patch };
  setControlValues();
  const r = await send({
    type: "SET_USER_PREFS",
    payload: {
      userId: currentUser?.id || null,
      language: currentLanguage,
      patch,
    },
  });
  if (!r?.ok) {
    setStatus(r?.error || "Could not save setting.", true);
    await loadPrefs();
    return;
  }
  currentPrefs = { ...DEFAULT_PREFS, ...r.prefs };
  setControlValues();
  setStatus("");
}

function openSettings() {
  document.body.classList.add("-settings");
  $("settings-modal").classList.remove("hidden");
  loadPrefs();
  loadDictionaries();
}

function closeSettings() {
  document.body.classList.remove("-settings");
  $("settings-modal").classList.add("hidden");
}

function dictStatus(msg, isError = false) {
  const el = $("dict-status");
  el.textContent = msg || "";
  el.classList.toggle("error", !!isError);
}

/* Drag to reorder, in the order the word pop-up reads.
 *
 * The list the user drags IS `user_dictionaries.priority`: 1 is the dictionary
 * a word opens on, 2 the next one the pop-up's dropdown offers. Only rows on
 * the account carry a rank, and they are the leading block of the list, so a
 * drop index is always a valid one.
 *
 * HTML5 drag events rather than a library: the website's Settings dialog has
 * the same list and no dependency either, and a library on one side is how the
 * two panes drift apart.
 */
let dictDragFrom = null;

async function reorderDictionaries(from, to) {
  if (!currentUser || from === to) return;
  const ranked = dictRows.filter((d) => d.onServer);
  if (from >= ranked.length || to >= ranked.length) return;

  const next = ranked.slice();
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  const ids = next.map((d) => d.dictionaryId);

  // Optimistic, and mirrored into the service worker before the PUT: the pop-up
  // reads that mirror on the click path, so waiting for the round-trip would
  // leave the next word click still leading with the old dictionary.
  dictRows = next.concat(dictRows.filter((d) => !d.onServer));
  paintDictRows();
  await send({
    type: "DICT_SET_ORDER",
    payload: { language: currentLanguage, dictionaryIds: ids },
  }).catch(() => {});
  try {
    await api(`/api/users/${currentUser.id}/dictionaries/order`, {
      method: "PUT",
      // api() adds only Authorization; Flask's get_json() refuses a body that
      // does not declare itself, so the header has to be here.
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dictionaryIds: ids }),
    });
    dictStatus("Order saved.");
  } catch (e) {
    dictStatus(e?.message || "Could not save the new order.", true);
    // Put the server's answer back rather than leaving the list showing an
    // order that was never persisted.
    await loadDictionaries();
  }
}

/* Type over a dictionary's name, in place of its row's label.
 *
 * Blur commits rather than cancels, so clicking away keeps the edit — including
 * the click that closes the popup. Escape restores the label untouched, and an
 * emptied field is a real write: it is how the catalog's title comes back.
 */
function startDictRename(dict, titleEl, catalogTitle) {
  const input = document.createElement("input");
  input.className = "dictrow__rename";
  input.type = "text";
  input.spellcheck = false;
  input.maxLength = 80;
  input.placeholder = catalogTitle;
  input.value = titleEl.textContent || "";
  input.setAttribute("aria-label", `Rename ${catalogTitle}`);

  // A press-and-drag inside the field would otherwise start the row's own drag
  // — dragstart fires on the draggable ancestor, so the row is what has to
  // stand down, not the input. Put it back when the edit settles.
  const row = titleEl.closest(".dictrow");
  const wasDraggable = !!row?.draggable;
  if (row) row.draggable = false;

  let settled = false;
  const restore = () => {
    if (settled) return;
    settled = true;
    if (row) row.draggable = wasDraggable;
    input.replaceWith(titleEl);
  };
  const commit = async () => {
    if (settled) return;
    const typed = input.value.trim();
    restore();
    if (typed === (titleEl.textContent || "")) return;
    const r = await send({
      type: "DICT_RENAME",
      payload: { dictionaryId: dict.dictionaryId, name: typed },
    });
    if (!r?.ok) {
      dictStatus(r?.error || "Could not save that name.", true);
      return;
    }
    const name = r.title || catalogTitle;
    dictLocalNames.set(dict.dictionaryId, r.customName || "");
    titleEl.textContent = name;
  };
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    else if (e.key === "Escape") { e.preventDefault(); restore(); }
  });
  input.addEventListener("blur", () => { commit(); });

  titleEl.replaceWith(input);
  input.focus();
  input.select();
}

function buildDictRow(dict, isLocal, rank, draggable) {
  const row = document.createElement("div");
  row.className = "dictrow";
  row.dataset.id = String(dict.dictionaryId);

  if (draggable) {
    row.draggable = true;
    const handle = document.createElement("div");
    handle.className = "dictrow__grip";
    // Lucide's `grip-vertical`, the same glyph the website's row uses.
    handle.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" ' +
      'fill="currentColor"><circle cx="9" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/>' +
      '<circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="6" r="1.6"/>' +
      '<circle cx="15" cy="12" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>' +
      `<span class="dictrow__rank">${rank}</span>`;
    row.appendChild(handle);

    const index = rank - 1;
    row.addEventListener("dragstart", () => {
      dictDragFrom = index;
      row.classList.add("-dragging");
    });
    row.addEventListener("dragend", () => {
      dictDragFrom = null;
      row.classList.remove("-dragging");
    });
    row.addEventListener("dragover", (e) => {
      // Without preventDefault the drop event never fires at all — the default
      // is "this is not a drop target".
      if (dictDragFrom !== null) e.preventDefault();
    });
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      if (dictDragFrom === null) return;
      const from = dictDragFrom;
      dictDragFrom = null;
      reorderDictionaries(from, index);
    });
  }

  const text = document.createElement("div");
  text.className = "dictrow__text";

  /* The name, and where it is changed.
   *
   * This is the only place a dictionary is renamed. `dictionaries.title` is a
   * shared catalog string and nobody's nickname for a dictionary belongs on it,
   * so the rename lives in chrome.storage.local (the service worker's
   * DICT_RENAME) and is applied over the catalog's title on the way out of
   * every lookup — which is all the word pop-up's dictionary heading does with
   * it. The catalog's own title stays on the tooltip, and an emptied field
   * restores it, so the rename is undoable without reinstalling anything.
   */
  const title = document.createElement("button");
  title.className = "dictrow__title";
  title.type = "button";
  const catalogTitle = dict.title || "Untitled dictionary";
  const localName = dictLocalNames.get(dict.dictionaryId) || "";
  title.textContent = localName || catalogTitle;
  title.title = `${catalogTitle} — click to rename`;
  title.addEventListener("click", () => startDictRename(dict, title, catalogTitle));
  text.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "dictrow__meta";
  // The interesting state: installed on the account but absent from this
  // machine. Dictionaries sync as a *list*, not as data — a new device has the
  // row and still has to fetch the file.
  meta.textContent = dict.onServer && !isLocal ? "not on this device" : "";
  text.appendChild(meta);
  row.appendChild(text);

  /* The row carries at most one button, and while it is installing it carries
   * none.
   *
   * An install used to leave a disabled "Working…" button sitting in the row
   * for the length of a 75 MB download — a control that looks pressable, is
   * not, and says in words what the progress bar under it is already saying in
   * pixels. Removing the button outright is the clearer answer: the bar is the
   * whole report while it runs, and "Remove" appearing is what says it landed.
   * So do not reintroduce a busy label here; the same rule holds on the
   * website's list (dictionary-settings.tsx).
   */
  if (!installing.has(dict.dictionaryId)) {
    const button = document.createElement("button");
    button.className = "dictbtn";
    if (isLocal) {
      button.classList.add("-ghost");
      button.textContent = "Remove";
      button.addEventListener("click", () => removeDictionary(dict));
    } else {
      // "Add" whether or not the account already carries the row: a dictionary
      // that is not on this device is added to it, and splitting that into
      // "Download" was a distinction only the implementation cared about.
      button.textContent = "Add";
      button.addEventListener("click", () => addDictionary(dict));
    }
    row.appendChild(button);
  }
  return row;
}

// The rendered list, in display order — the account's dictionaries first in
// priority order, the rest of the catalog behind them. Held here because a drag
// reorders it in place and repaints without another round-trip.
let dictRows = [];
let dictLocalIds = new Set();
// Renames the user typed into the word pop-up, id -> name, read back out of the
// service worker's mirror by DICT_LIST. Only installed dictionaries can carry
// one, which is the same set DICT_LIST answers with.
let dictLocalNames = new Map();

function paintDictRows() {
  const list = $("dict-list");
  list.textContent = "";

  if (!dictRows.length) {
    const empty = document.createElement("div");
    empty.className = "dicts__empty";
    empty.textContent = `No dictionaries available for ${currentLanguage} yet.`;
    list.appendChild(empty);
    return;
  }
  const rankable = dictRows.filter((d) => d.onServer).length;
  dictRows.forEach((dict, index) => {
    list.appendChild(buildDictRow(
      dict,
      dictLocalIds.has(dict.dictionaryId),
      dict.onServer ? index + 1 : null,
      dict.onServer && rankable > 1
    ));
  });
}

function renderDictionaries(catalog, mine, localIds, localNames, uploaded) {
  // Merge on id so a recommended dictionary the user already has appears once,
  // carrying the install state from `mine` over the catalog's metadata.
  const byId = new Map();
  for (const d of catalog) byId.set(d.dictionaryId, { ...d, onServer: false });
  // The user's own uploads (the catalog's `uploaded` key), attached or not, so
  // one removed from the account is still on offer. Uploading and deleting
  // happen in the website's Settings; here they list, install and remove like
  // any other row. Kept out of `catalog` because the banner below reads every
  // row of that as a recommendation.
  for (const d of uploaded || []) byId.set(d.dictionaryId, { ...d, onServer: false });
  for (const d of mine) {
    byId.set(d.dictionaryId, { ...(byId.get(d.dictionaryId) || {}), ...d, onServer: true });
  }

  // `mine` came back ordered by ud.priority, so this is the priority order.
  // Putting it first is what makes the draggable rows a contiguous block.
  dictLocalIds = localIds;
  dictLocalNames = localNames || new Map();
  dictRows = mine
    .map((d) => byId.get(d.dictionaryId))
    .filter(Boolean)
    .concat(Array.from(byId.values()).filter((d) => !d.onServer));
  paintDictRows();
  // Every row the catalog returns IS a recommendation — `/api/dictionaries/
  // catalog` filters on `recommended_rank IS NOT NULL` — so the banner's
  // question is answered by the same listing the rows are drawn from, with no
  // second request.
  paintRecommendBanner(catalog);
}

/* ---------- "Install recommended dictionaries?" ----------
 *
 * background.js already attaches this language's recommended dictionaries once
 * per (user, language) and downloads anything on the account that is missing
 * locally (warmRecommendedDictionaries). Both halves fail silently by design —
 * they are speculative work — so a user whose seed ran while signed out, whose
 * download died with the service worker, or who is on a second device can end
 * up with a word pop-up that has no dictionary behind it and nothing saying so.
 * This is that missing signal, on the surface they open anyway.
 *
 * Dismissal is remembered per (user, language). An uninstall is a hard row
 * delete server-side, so "removed it on purpose" and "never had it" look
 * identical from the catalog — without a remembered "not now" this banner would
 * reappear at every launch for someone who deliberately keeps one dictionary.
 * Installing clears the flag: the next genuinely missing dictionary asks again.
 */
const DICT_RECOMMEND_DISMISSED_KEY = "kazura_dictionary_recommend_dismissed";

// The recommended dictionaries that are not both on the account and on this
// device, in catalog (rank) order.
let recommendMissing = [];
// Set while the Install button's run is going. `addDictionary` refreshes the
// whole dictionary list after each one, which lands back here — without this
// the banner would reset its own progress line and re-enable its buttons
// between every download.
let recommendInstalling = false;

function recommendDismissKey() {
  return `${currentUser?.id}:${currentLanguage}`;
}

async function recommendDismissed() {
  const out = await chrome.storage.local.get(DICT_RECOMMEND_DISMISSED_KEY);
  return !!(out[DICT_RECOMMEND_DISMISSED_KEY] || {})[recommendDismissKey()];
}

async function setRecommendDismissed(dismissed) {
  const out = await chrome.storage.local.get(DICT_RECOMMEND_DISMISSED_KEY);
  const flags = out[DICT_RECOMMEND_DISMISSED_KEY] || {};
  if (dismissed) flags[recommendDismissKey()] = true;
  else delete flags[recommendDismissKey()];
  await chrome.storage.local.set({ [DICT_RECOMMEND_DISMISSED_KEY]: flags });
}

async function paintRecommendBanner(catalog) {
  const banner = $("dict-recommend");
  const byId = new Map(dictRows.map((d) => [d.dictionaryId, d]));
  // Missing = not attached to the account, or attached but not downloaded here.
  // Both are cases the Install button can finish; a dictionary with no bundle
  // yet is not, so it is not counted.
  recommendMissing = (catalog || [])
    .filter((d) => d.bundleUrl)
    .map((d) => byId.get(d.dictionaryId) || { ...d, onServer: false })
    .filter((d) => !(d.onServer && dictLocalIds.has(d.dictionaryId)));

  if (recommendInstalling) return;
  if (!currentUser || !recommendMissing.length || await recommendDismissed()) {
    banner.classList.add("hidden");
    return;
  }
  const n = recommendMissing.length;
  $("dict-recommend-detail").textContent =
    `${n} ${currentLanguage} ${n === 1 ? "dictionary is" : "dictionaries are"} not on this device yet.`;
  $("dict-recommend-install").disabled = false;
  $("dict-recommend-dismiss").disabled = false;
  $("dict-recommend-install").textContent = "Install";
  banner.classList.remove("hidden");
}

async function installRecommendedDictionaries() {
  const queue = recommendMissing.slice();
  if (!queue.length) return;
  const install = $("dict-recommend-install");
  const detail = $("dict-recommend-detail");
  recommendInstalling = true;
  install.disabled = true;
  $("dict-recommend-dismiss").disabled = true;
  install.textContent = "Installing…";

  // One at a time: these are tens of megabytes each and the OPFS access-handle
  // pool takes exclusive handles, so nothing is won by overlapping them. Same
  // reasoning as the background warm's queue.
  let failed = 0;
  for (let i = 0; i < queue.length; i++) {
    detail.textContent = `Downloading ${queue[i].title || "dictionary"} (${i + 1} of ${queue.length})…`;
    try {
      await addDictionary(queue[i]);
      if (!dictLocalIds.has(queue[i].dictionaryId)) failed++;
    } catch (_) {
      failed++;
    }
  }
  // A run that finished clears any earlier "not now", so the next dictionary
  // ranked for this language is offered rather than silently suppressed.
  if (!failed) await setRecommendDismissed(false);
  recommendInstalling = false;
  await loadDictionaries();
  if (failed) {
    detail.textContent = `${failed} could not be installed. Try again from Settings → Dictionaries.`;
    install.disabled = false;
    $("dict-recommend-dismiss").disabled = false;
    install.textContent = "Retry";
  }
}

async function loadDictionaries() {
  if (!currentUser) return;
  try {
    const lang = encodeURIComponent(currentLanguage);
    const [catalog, mine, local] = await Promise.all([
      api(`/api/dictionaries/catalog?language=${lang}`),
      api(`/api/users/${currentUser.id}/dictionaries?language=${lang}`),
      send({ type: "DICT_LIST" }),
    ]);
    renderDictionaries(
      catalog.dictionaries || [],
      mine.dictionaries || [],
      new Set(local?.installed || []),
      new Map((local?.dictionaries || [])
        .filter((d) => d.customName)
        .map((d) => [d.dictionaryId, d.customName])),
      catalog.uploaded || []
    );
    // The service worker mirrors this order for the word pop-up, which reads it
    // on the click path. Opening Settings is one of the two moments the popup
    // learns the order first-hand; the background warm is the other.
    await send({
      type: "DICT_SET_ORDER",
      payload: {
        language: currentLanguage,
        dictionaryIds: (mine.dictionaries || []).map((d) => d.dictionaryId),
      },
    }).catch(() => {});
    // And the same for the titles: both listings above carry `title`, so this
    // is the popup's half of the one-time server read the pop-up header lives
    // off. Nothing here re-fetches on a word click.
    await send({
      type: "DICT_SET_NAMES",
      payload: {
        dictionaries: (catalog.dictionaries || [])
          .concat(catalog.uploaded || [], mine.dictionaries || []),
      },
    }).catch(() => {});
  } catch (e) {
    $("dict-list").textContent = "";
    dictStatus(e?.message || "Could not load dictionaries.", true);
  }
}

async function addDictionary(dict) {
  const id = dict.dictionaryId;
  if (installing.has(id)) return;
  installing.add(id);
  try {
    if (!dict.bundleUrl) throw new Error("This dictionary has no bundle yet.");
    // Attach it to the account first, so the user's other devices see it even
    // if this download fails.
    if (!dict.onServer) {
      await api(`/api/users/${currentUser.id}/dictionaries/${id}/install`, { method: "POST" });
    }
    // No status line here: the row itself drops its button and grows a
    // progress bar (see DICT_PROGRESS below), and a second copy of that at the
    // bottom of the pane said the same thing twice.
    await loadDictionaries(); // repaint the row with its button dropped

    const r = await send({
      type: "DICT_INSTALL",
      payload: {
        dictionaryId: id,
        url: dict.bundleUrl,
        schemaVersion: dict.bundleSchemaVersion,
      },
    });
    if (!r?.ok) throw new Error(r?.error || "Install failed.");
    // Nor one when it lands, for the same reason: the row growing its
    // "Remove" button is the completion notice, and the website's list says
    // nothing here either. Failures still get a line — that is the one
    // outcome the row cannot show by itself.
  } catch (e) {
    dictStatus(e?.message || "Install failed.", true);
  } finally {
    installing.delete(id);
    await loadDictionaries();
  }
}

async function removeDictionary(dict) {
  try {
    // Local first: if the API call fails afterwards the row simply reappears as
    // "not on this device", which is recoverable. The reverse order would leave
    // an orphaned 75 MB file with nothing in the UI pointing at it.
    await send({ type: "DICT_REMOVE", payload: { dictionaryId: dict.dictionaryId } });
    await api(`/api/users/${currentUser.id}/dictionaries/${dict.dictionaryId}`, {
      method: "DELETE",
    });
    dictStatus(`${dict.title} removed.`);
  } catch (e) {
    dictStatus(e?.message || "Could not remove dictionary.", true);
  }
  await loadDictionaries();
}

// The worker streams progress while a bundle downloads. The bar is created on
// demand inside the row rather than always rendered, so idle rows stay compact.
//
// A frame with no denominator is IGNORED rather than drawn as 0%, which is the
// same rule the website's list follows (`if (!total) return` in
// dictionary-settings.tsx). Two frames have none, and both arrive when the bar
// is already full: the `store` frame the worker posts once the bytes are down
// and the SQLite import begins, and any frame that precedes the response
// header. Drawing those as zero emptied a bar that had just reached 100% and
// left it there for the whole import of a 75 MB bundle — which is most of the
// visible wait, and reads as a bar that broke rather than one that is working.
// Holding the last width says the truthful thing: the download is done and the
// row is still busy — and while it is, the bar is the only thing saying so,
// since the row's button is dropped for the duration.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "DICT_PROGRESS") return;
  if (!msg.total) return;
  const row = document.querySelector(`.dictrow[data-id="${msg.dictionaryId}"]`);
  if (!row) return;
  const text = row.querySelector(".dictrow__text");
  let bar = row.querySelector(".dictrow__bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "dictrow__bar";
    bar.appendChild(document.createElement("span"));
    text.appendChild(bar);
  }
  const pct = Math.min(100, Math.round((msg.loaded / msg.total) * 100));
  bar.firstChild.style.width = `${pct}%`;
});

// ---------- One-time analyzer download ----------
//
// Japanese and Korean need 17 MB and 41.6 MB of dictionary before a subtitle
// can be segmented at all (analyzer-assets.js). background.js downloads it
// ahead of time — on install, on browser startup, and on the language change
// above — so this banner is the window onto work that is normally already
// finished. The wording and the arithmetic come from analyzer-status.js, which
// the two video surfaces load as well.

function paintAnalyzerSetup(frame) {
  const banner = $("analyzer-setup");
  const view = frame && KazuraAnalyzerStatus.describe(frame, currentLanguage);
  if (!view) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  banner.classList.toggle("-error", view.error);
  $("analyzer-setup-title").textContent = view.title;
  $("analyzer-setup-detail").textContent = view.detail;

  const bar = $("analyzer-setup-bar");
  // No denominator yet (the first frame precedes every response header), or a
  // failure with nothing to measure — a bar pinned at zero reads as stuck, so
  // show the sentence alone instead.
  bar.classList.toggle("hidden", view.percent === null);
  if (view.percent !== null) bar.firstElementChild.style.width = `${view.percent}%`;

  // The only place the download is retryable by hand. Everywhere else it
  // retries on its own — the next browser start, the next language change, or
  // the next video opened in this language — so the two video surfaces report
  // the failure without offering a button they would have to own.
  $("analyzer-setup-retry").classList.toggle("hidden", !view.error);

  // Finished states are a confirmation, not a status — leave the tick up long
  // enough to read and then give the space back to the popup's actual content.
  if (view.done && !view.error) {
    setTimeout(() => {
      if (banner.isConnected) banner.classList.add("hidden");
    }, 2400);
  }
}

async function refreshAnalyzerSetup() {
  // Signed out there is no language yet — currentLanguage is only the "Japanese"
  // placeholder the picker falls back to, and background.js warms nothing for a
  // signed-out install (warmStoredLanguageAnalyzer). Announcing a 41.6 MB
  // download before the user has chosen what they are studying describes work
  // that is not happening, for a language they may never pick.
  if (!currentUser) {
    paintAnalyzerSetup(null);
    return;
  }
  const status = await KazuraAnalyzerStatus.check(currentLanguage);
  // Nothing to say: this language has no analyzer (nine of the eleven), or its
  // files are already stored. Both are the steady state, so the banner is
  // absent from the popup almost always.
  if (!status.needed || status.ready) {
    paintAnalyzerSetup(null);
    return;
  }
  // Paint the last frame background.js saw before subscribing: broadcasts only
  // reach listeners that already exist, so a popup opened mid-download would
  // otherwise sit blank until the next 512 KB lands.
  paintAnalyzerSetup(
    status.progress && status.progress.phase !== "idle"
      ? status.progress
      : { phase: "downloading", language: currentLanguage, loaded: 0, total: 0 },
  );
}

$("analyzer-setup-retry").addEventListener("click", () => {
  paintAnalyzerSetup({ phase: "downloading", language: currentLanguage, loaded: 0, total: 0 });
  // Not awaited: this resolves when the whole download does, and the banner is
  // already following the progress frames it produces on the way.
  KazuraAnalyzerStatus.warm(currentLanguage);
});

KazuraAnalyzerStatus.subscribe((frame) => {
  // Same rule as refreshAnalyzerSetup: nothing is being downloaded for a
  // signed-out popup, so a frame arriving from another surface must not raise
  // the banner here.
  if (!currentUser) return;
  // A stale frame for a language the user has since switched away from would
  // otherwise overwrite the current one.
  if (frame.language && frame.language !== currentLanguage) return;
  paintAnalyzerSetup(frame);
});

$("open-player-btn").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("player.html") });
  window.close();
});

// The reader tile is navigation, not a second implementation: it opens the
// site's own /r route (client/src/App.tsx -> pages/assisted-reader.tsx) in a
// tab, so the UI, the auth session and every API call are the site's. Bundling
// the reader into the extension would mean maintaining two copies of it.
// The base URL lives in config.js, which this classic script can't import —
// background.js hands it over the same way it does for the player.
$("open-reader-btn").addEventListener("click", async () => {
  const r = await send({ type: "GET_API_BASE" });
  if (!r?.apiBase) {
    setStatus("Could not resolve the Kazura URL.", true);
    return;
  }
  chrome.tabs.create({ url: `${r.apiBase}/r` });
  window.close();
});

// The queue is an extension-only concept — part of it lives in chrome.storage
// and IndexedDB, and it leaves over AnkiConnect on localhost — so this opens an
// extension window rather than a page on kazura.io, which is where it used
// to go. A window rather than a tab because it is a modal: wide, on its own,
// and still there while the user starts Anki.
const MINED_WINDOW_URL = chrome.runtime.getURL("mined.html");
const MINED_WINDOW_KEY = "kazura_mined_window_id";

$("saved-mines-btn").addEventListener("click", async () => {
  try {
    // Reuse the window if one is already open; a second copy of the queue would
    // let the same card be sent twice. Tracked by id rather than found with
    // tabs.query({url}), which would cost the "tabs" permission for nothing.
    const known = (await chrome.storage.local.get(MINED_WINDOW_KEY))[MINED_WINDOW_KEY];
    if (known != null) {
      try {
        await chrome.windows.update(known, { focused: true });
        window.close();
        return;
      } catch (_) {
        // The user closed it since; fall through and open a new one.
      }
    }
    // Most of the screen, because the rows are wide: frame, word, sentence and
    // its translation all have to be readable at a glance.
    const width = Math.max(760, Math.round(screen.availWidth * 0.86));
    const height = Math.max(520, Math.round(screen.availHeight * 0.86));
    const created = await chrome.windows.create({
      url: MINED_WINDOW_URL,
      type: "popup",
      width,
      height,
      left: Math.round((screen.availWidth - width) / 2),
      top: Math.round((screen.availHeight - height) / 2),
    });
    await chrome.storage.local.set({ [MINED_WINDOW_KEY]: created.id });
    window.close();
  } catch (error) {
    setStatus(error?.message || "Could not open mined cards.", true);
  }
});

async function afterSignIn(user) {
  currentUser = user;
  currentLanguage = currentUser?.lastLanguage || "Japanese";
  renderLanguageButton();
  renderLanguageMenu();
  showState(user);
  refreshAnalyzerSetup();
  setStatus("Signed in.");
  await loadPrefs();
  loadDictionaries();
  loadMinedQueueCount();
}

$("local-signin-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const username = $("local-username").value.trim();
  const password = $("local-password").value;
  if (!username || !password) {
    setStatus("Enter your username and password.", true);
    return;
  }

  const submit = $("local-signin-btn");
  submit.disabled = true;
  setStatus("Signing in...");
  try {
    const r = await send({ type: "AUTH_SIGN_IN_LOCAL", payload: { username, password } });
    if (r?.ok) {
      $("local-password").value = "";
      await afterSignIn(r.user);
    } else {
      setStatus(r?.error || "Sign-in failed", true);
    }
  } finally {
    submit.disabled = false;
  }
});

$("local-signup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = $("signup-email").value.trim();
  const username = $("signup-username").value.trim();
  const password = $("signup-password").value;
  const confirmPassword = $("signup-confirm-password").value;

  if (!email || !username || !password) {
    setStatus("Fill in your email, username and password.", true);
    return;
  }
  if (password !== confirmPassword) {
    setStatus("The two passwords do not match.", true);
    return;
  }

  const submit = $("local-signup-btn");
  submit.disabled = true;
  setStatus("Creating your account...");
  try {
    const r = await send({
      type: "AUTH_REGISTER_LOCAL",
      payload: { username, email, password, language: signupLanguage },
    });
    if (r?.ok) {
      $("local-signup-form").reset();
      await afterSignIn(r.user);
    } else {
      setStatus(r?.error || "Could not create the account.", true);
    }
  } finally {
    submit.disabled = false;
  }
});

$("auth-choice-signup").addEventListener("click", () => showAuthView("signup"));
$("auth-choice-signin").addEventListener("click", () => showAuthView("signin"));
$("signin-to-signup-link").addEventListener("click", (event) => {
  event.preventDefault();
  showAuthView("signup");
});
$("signup-to-signin-link").addEventListener("click", (event) => {
  event.preventDefault();
  showAuthView("signin");
});

$("signout-btn").addEventListener("click", async () => {
  await send({ type: "AUTH_SIGN_OUT" });
  currentUser = null;
  showState(null);
  // Take the banner down with the session: the files stay on disk, and the
  // next sign-in is what says which language they were for.
  paintAnalyzerSetup(null);
  $("local-signin-form").reset();
  closeSettings();
  currentPrefs = { ...DEFAULT_PREFS };
  setControlValues();
  // The downloaded files stay in OPFS on purpose — signing back in should not
  // mean re-fetching 75 MB. Use Remove to actually delete one.
  dictRows = [];
  dictLocalIds = new Set();
  $("dict-list").textContent = "";
  dictStatus("");
  setStatus("Signed out.");
});

$("language-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  $("language-menu").classList.toggle("hidden");
});

$("native-language-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  const opened = $("native-language-menu").classList.toggle("hidden") === false;
  $("native-language-btn").setAttribute("aria-expanded", opened ? "true" : "false");
});

$("signup-language-btn").addEventListener("click", (e) => {
  e.stopPropagation();
  const opened = $("signup-language-menu").classList.toggle("hidden") === false;
  $("signup-language-btn").setAttribute("aria-expanded", opened ? "true" : "false");
});

document.addEventListener("click", (e) => {
  if (!$("language-menu").contains(e.target) && !$("language-btn").contains(e.target)) {
    $("language-menu").classList.add("hidden");
  }
  if (!$("native-language-menu").contains(e.target) && !$("native-language-btn").contains(e.target)) {
    closeNativeLanguageMenu();
  }
  if (!$("signup-language-menu").contains(e.target) && !$("signup-language-btn").contains(e.target)) {
    closeSignupLanguageMenu();
  }
});

$("dict-recommend-install").addEventListener("click", () => {
  installRecommendedDictionaries().catch((e) =>
    setStatus(e?.message || "Could not install dictionaries.", true));
});
$("dict-recommend-dismiss").addEventListener("click", async () => {
  $("dict-recommend").classList.add("hidden");
  await setRecommendDismissed(true);
});

$("settings-btn").addEventListener("click", openSettings);
// No click-outside-to-close: the settings view now fills the popup surface
// instead of sitting on a scrim, so "outside" is its own background.
$("settings-close").addEventListener("click", closeSettings);

$("setting-hide-underline").addEventListener("change", (e) => savePref({ hideUnderline: e.target.checked }));
$("setting-video-pause-after-line").addEventListener("change", (e) => savePref({ videoPauseAfterLine: e.target.checked }));
$("setting-video-pause-on-hover").addEventListener("change", (e) => savePref({ videoPauseOnHover: e.target.checked }));
$("setting-reader-word-by-word").addEventListener("change", (e) => savePref({ readerWordByWord: e.target.checked }));
$("setting-reader-pause-audio-on-popup").addEventListener("change", (e) => savePref({ readerPauseAudioOnPopup: e.target.checked }));
$("setting-mining-translation-tts").addEventListener("change", (e) => savePref({ miningTranslationTts: e.target.checked }));
wireStepper("setting-mining-pad-start", () => currentPrefs.miningPadStart, (v) => savePref({ miningPadStart: v }));
wireStepper("setting-mining-pad-end", () => currentPrefs.miningPadEnd, (v) => savePref({ miningPadEnd: v }));
$("setting-mining-unknown-target").addEventListener("change", (e) => savePref({ miningUnknownTarget: e.target.value }));
$("setting-mining-pre-learned-target").addEventListener("change", (e) => savePref({ miningPreLearnedTarget: e.target.value }));
$("setting-mining-learning-target").addEventListener("change", (e) => savePref({ miningLearningTarget: e.target.value }));

async function initializePopup() {
  renderSignupLanguage();
  renderSignupLanguageMenu();
  if (await acknowledgeCapturePermissionReminder()) return;
  await refresh();
}

initializePopup().catch((error) => {
  document.documentElement.classList.remove("permission-probe");
  setStatus(error?.message || "Could not open Kazura.", true);
});
