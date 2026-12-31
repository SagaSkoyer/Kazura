/* The video settings modal, shared by the streaming card (YouTube / Bilibili /
 * Netflix) and the local player.
 *
 * Same reasoning as word-popup.js: the two surfaces are doing the identical
 * job — "how should subtitles look, and what should the video do around them" —
 * and when each owned its own cog panel they drifted (the player grew a
 * Translation line control the card never got; the card's toggles stayed
 * checkboxes while the extension popup's became switches). There is one panel
 * now, and both surfaces hand it the same three sections:
 *
 *   Translation line   Show / Blur / Hide, twice -> `opts.translationMode`
 *                                                  `opts.translationModeNoUnknown`
 *   Playback           the two pause switches    -> `user_preferences`
 *   Subtitle display   sizes, plate, position    -> per-surface local options
 *                      timing (sync offset)      -> local player only,
 *                                                   `opts.subOffsetMs`
 *
 * In that order: what appears on screen at all comes before how big it is. They
 * are the site's Settings page's grouped rows — label left, control right.
 *
 * The panel sits in the top right corner under the bar and nothing behind it is
 * dimmed or blurred, because most of what it changes is the subtitle, and a size
 * slider you cannot see the subtitle past is set blind.
 *
 * The host supplies accessors rather than values, because the same setting is
 * stored differently on each surface: the card keys its subtitle sizes by site
 * (`youtubeSubScale`, `netflixSubScale`…) while the player uses the bare names.
 * The two translation modes are the exception — both surfaces already share the
 * one `kazura_player_opts` key for them, so the control writes them once and
 * the other surface picks them up from storage.onChanged.
 *
 * Timing is the one row that is NOT shared by both hosts: a
 * manual sync correction only makes sense for a subtitle file the user
 * dropped in themselves, so only the local player's config carries a `timing`
 * accessor, and `build()` renders the row only when one is present. The
 * streaming card (YouTube/Bilibili/Netflix) never gets it — those subtitles
 * come from the platform already in sync with its own video.
 *
 * The pause switches are NOT local: they are account preferences shared with
 * the extension popup's Settings, so `prefs.set` is async and the host is
 * expected to round-trip it through background.js (SET_USER_PREFS). The switch
 * paints back whatever comes out of that call, so a failed write snaps back
 * rather than lying about what got saved.
 *
 * The two hosts mount it differently. The card re-renders its overlay
 * wholesale, so it calls build() and appends the result inside its own render;
 * the player mounts once and calls open()/close(). Same DOM either way.
 */
"use strict";

(function () {
  if (window.KazuraVideoSettings) return;

  // The word pop-up's X (ICON.x in word-popup.js), because this is the same
  // gesture on the same two surfaces — a boxed button here and a bare glyph
  // there read as two different controls.
  const CLOSE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" '
    + 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  function h(tag, props, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null) continue;
      if (k === "class") node.className = v;
      else if (k === "html") node.innerHTML = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, v);
    }
    for (const c of [].concat(children || [])) {
      if (c == null) continue;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    }
    return node;
  }

  const TRANSLATION_MODES = [
    { value: "on", label: "Show" },
    { value: "blur", label: "Blur" },
    { value: "off", label: "Hide" },
  ];

  // Label left, control right. `<label>` only where a click on the words should
  // reach the control; a segmented control has three of them.
  function row(label, control, { tag = "div", title } = {}) {
    return h(tag, { class: "svs__row", title }, [h("span", { class: "svs__label" }, label), ...[].concat(control)]);
  }

  // One Show/Blur/Hide segmented control, labelled with the case it applies to.
  function translationModeRow(label, accessor) {
    const group = h("div", { class: "svs__seg", role: "group", "aria-label": label });
    const paint = (mode) => {
      for (const btn of group.children) {
        const on = btn.getAttribute("data-mode") === mode;
        btn.classList.toggle("-on", on);
        btn.setAttribute("aria-pressed", String(on));
      }
    };
    for (const mode of TRANSLATION_MODES) {
      const btn = h("button", { class: "svs__segbtn", type: "button", "data-mode": mode.value }, mode.label);
      btn.addEventListener("click", () => {
        accessor.set(mode.value);
        paint(mode.value);
      });
      group.appendChild(btn);
    }
    paint(accessor.get());
    return row(label, group);
  }

  // Two settings, not one: a line whose words the reader already knows is a
  // different reading situation from a line full of new ones, and wanting the
  // translation blurred on the second while it sits plainly on the first is the
  // whole point. Which of the two a cue gets is decided per line by the host,
  // from the word-state store (see KazuraWordStates.hasUnknownWords).
  function buildTranslationSection(config) {
    return section("Translation line", [
      translationModeRow("Lines with new words", config.translation.default),
      translationModeRow("Lines you fully know", config.translation.noUnknown),
    ]);
  }

  function slider(label, accessor, min, max, step, format, commit) {
    const output = h("output", { class: "svs__value" }, format(accessor.get()));
    const input = h("input", {
      class: "svs__slider", type: "range",
      min: String(min), max: String(max), step: String(step), value: String(accessor.get()),
    });
    input.addEventListener("input", () => {
      const value = parseFloat(input.value);
      output.textContent = format(value);
      accessor.set(value);
    });
    // Persist on release rather than on every pixel of the drag.
    input.addEventListener("change", () => commit && commit());
    return row(label, [input, output], { tag: "label" });
  }

  // The sync offset: a "- 0.3 seconds +" stepper over an accessor in milliseconds,
  // for a value edited by nudging as often as by typing. Unlike `slider`, every
  // change commits immediately — there's no drag to wait out — and the accessor
  // clamps and rounds, so this never has to duplicate those bounds.
  function timingRow(timing) {
    const step = timing.step || 100;
    const show = (ms) => (ms % 100 ? String(ms / 1000) : (ms / 1000).toFixed(1));
    const input = h("input", {
      class: "svs__number", type: "number", step: String(step / 1000), "aria-label": "Shift subtitles, in seconds",
    });
    input.value = show(timing.get());
    const commit = (ms) => {
      const applied = timing.set(ms);
      input.value = show(applied != null ? applied : timing.get());
    };
    input.addEventListener("change", () => {
      const seconds = parseFloat(input.value);
      commit(Number.isFinite(seconds) ? Math.round(seconds * 1000) : timing.get());
    });
    const nudge = (label, text, by) => h("button", {
      class: "svs__stepbtn", type: "button", "aria-label": label, onclick: () => commit(timing.get() + by),
    }, text);
    return row("Shift subtitles", h("div", { class: "svs__stepper" }, [
      nudge("Show subtitles earlier", "−", -step),
      h("label", { class: "svs__amount" }, [input, h("span", {}, "seconds")]),
      nudge("Show subtitles later", "+", step),
    ]), { title: "More shows the subtitles later, less shows them earlier. Alt+← and Alt+→ do the same while you watch." });
  }

  function buildDisplaySection(config) {
    const d = config.display;
    const pct = (v) => `${Math.round(v * 100)}%`;
    const rows = [
      slider("Primary size", d.primary, 0.6, 2, 0.05, pct, d.commit),
      slider("Secondary size", d.secondary, 0.6, 2, 0.05, pct, d.commit),
      // Deliberately one control for both lines: two plates at different
      // opacities reads as a mistake rather than as a choice.
      slider("Background", d.background, 0, 1, 0.05, pct, d.commit),
      // Local player only — see the header comment.
      config.timing ? timingRow(config.timing) : null,
      row("Position", h("button", { class: "svs__button", type: "button", onclick: () => d.resetPosition() }, "Reset"),
        { title: "Drag the subtitle up or down to move it." }),
    ];
    return section("Subtitle display", rows);
  }

  // The account switches. `checked` is read back through the host on every
  // paint rather than cached here, so a flip made on another surface (the
  // extension popup, the other video surface) that lands while this panel is
  // open still shows up on the next repaint.
  function switchRow(config, label, key) {
    const input = h("input", { class: "svs__switch", type: "checkbox" });
    input.checked = !!config.prefs.get(key);
    input.addEventListener("change", async () => {
      input.disabled = true;
      try {
        const applied = await config.prefs.set(key, input.checked);
        input.checked = !!applied;
      } finally {
        input.disabled = false;
      }
    });
    return row(label, input, { tag: "label" });
  }

  function buildBehaviorSection(config) {
    return section("Playback", [
      switchRow(config, "Pause after each line", "videoPauseAfterLine"),
      switchRow(config, "Pause on subtitle hover", "videoPauseOnHover"),
    ]);
  }

  function section(title, children) {
    return h("div", { class: "svs__section" }, [
      h("div", { class: "svs__section-title" }, title),
      h("div", { class: "svs__section-body" }, children),
    ]);
  }

  function build(config) {
    const close = () => config.onClose && config.onClose();
    const backdrop = h("div", { class: "svs-backdrop" + (config.fixed ? " -fixed" : "") });
    // The title and the close button are children of the panel, not of the
    // scrolling area beneath them: the panel can be taller than the video on a
    // small player, and a close that scrolls away with the first section is a
    // close you have to scroll back up to find. Keeping the header outside
    // `.svs__scroll` also starts that element's scrollbar below the close
    // button rather than running the track up behind it.
    const panel = h("div", { class: "svs", role: "dialog", "aria-label": "Settings" }, [
      h("button", {
        class: "svs__close", type: "button", title: "Close", "aria-label": "Close",
        html: CLOSE_SVG, onclick: close,
      }),
      h("div", { class: "svs__head" }, [h("div", { class: "svs__title" }, "Settings")]),
      h("div", { class: "svs__scroll" }, [
        buildTranslationSection(config),
        buildBehaviorSection(config),
        buildDisplaySection(config),
      ]),
    ]);
    // Dismiss on `click`, not `mousedown`. The backdrop covers the cog that
    // opened it, so a mousedown handler would tear the panel down before the
    // click landed and hand that click to the cog underneath — which reads as
    // the panel refusing to close.
    panel.addEventListener("click", (e) => e.stopPropagation());
    // Nothing that happens on this panel is the host page's business — on
    // YouTube the backdrop sits inside #movie_player, where a stray click
    // toggles playback.
    backdrop.addEventListener("mousedown", (e) => e.stopPropagation());
    backdrop.addEventListener("click", (e) => {
      e.stopPropagation();
      if (e.target === backdrop) close();
    });
    backdrop.appendChild(panel);
    return backdrop;
  }

  // Singleton mount, for the host that keeps its DOM between renders.
  let mounted = null;

  window.KazuraVideoSettings = {
    build,
    isOpen: () => !!mounted && mounted.isConnected,
    open(config) {
      this.close();
      const onClose = config.onClose;
      mounted = build({ ...config, onClose: () => { window.KazuraVideoSettings.close(); onClose && onClose(); } });
      (config.mount || document.body).appendChild(mounted);
      return mounted;
    },
    close() {
      if (mounted) mounted.remove();
      mounted = null;
    },
  };
})();
