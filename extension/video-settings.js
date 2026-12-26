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
 *   Translated subtitle  Show / Blur / Hide, twice -> `opts.translationMode`
 *                                                    `opts.translationModeNoUnknown`
 *   Video behavior       the two pause switches   -> `user_preferences`
 *   Subtitle display     sizes, plate, position   -> per-surface local options
 *   Subtitle timing      manual sync offset (ms)  -> local player only,
 *                                                     `opts.subOffsetMs`
 *
 * In that order: the three that decide what appears on screen at all (and,
 * for timing, when) come before the one that decides how big it is — except
 * timing itself, which trails Subtitle display because it is the one section
 * that does not exist on every host (see below).
 *
 * The host supplies accessors rather than values, because the same setting is
 * stored differently on each surface: the card keys its subtitle sizes by site
 * (`youtubeSubScale`, `netflixSubScale`…) while the player uses the bare names.
 * The two translation modes are the exception — both surfaces already share the
 * one `kazura_player_opts` key for them, so the control writes them once and
 * the other surface picks them up from storage.onChanged.
 *
 * Subtitle timing is the one section that is NOT shared by both hosts: a
 * manual sync correction only makes sense for a subtitle file the user
 * dropped in themselves, so only the local player's config carries a `timing`
 * accessor, and `build()` renders the section only when one is present. The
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

  // One Show/Blur/Hide segmented control, labelled with the case it applies to.
  function translationModeRow(label, accessor) {
    const group = h("div", { class: "svs__seg" });
    const paint = (mode) => {
      for (const btn of group.children) btn.classList.toggle("-on", btn.getAttribute("data-mode") === mode);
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
    return h("div", { class: "svs__seg-row" }, [h("div", { class: "svs__seg-label" }, label), group]);
  }

  // Two settings, not one: a line whose words the reader already knows is a
  // different reading situation from a line full of new ones, and wanting the
  // translation blurred on the second while it sits plainly on the first is the
  // whole point. Which of the two a cue gets is decided per line by the host,
  // from the word-state store (see KazuraWordStates.hasUnknownWords).
  function buildTranslationSection(config) {
    return section("Translated subtitle", [
      translationModeRow("Default", config.translation.default),
      translationModeRow("Lines without unknown words:", config.translation.noUnknown),
      h("div", { class: "svs__hint" },
        "Blur keeps it hidden until you hover it, so you try the target language first."),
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
    return h("label", { class: "svs__slider-row" }, [h("span", {}, label), input, output]);
  }

  // A labelled -/[number]/+ stepper, for a value edited by nudging as often as
  // by typing. Unlike `slider`, every change (button or typed) commits
  // immediately — there's no drag to wait out — and the accessor itself
  // clamps and rounds, so this never has to duplicate those bounds.
  function stepperRow(label, accessor, step, format, hint) {
    const fmt = format || ((v) => String(v));
    const input = h("input", { class: "svs__number", type: "number", step: String(step) });
    input.value = String(accessor.get());
    const commit = (value) => {
      const applied = accessor.set(value);
      input.value = String(applied != null ? applied : accessor.get());
    };
    input.addEventListener("change", () => {
      const parsed = parseInt(input.value, 10);
      commit(Number.isFinite(parsed) ? parsed : accessor.get());
    });
    const dec = h("button", {
      class: "svs__stepbtn", type: "button", "aria-label": `Decrease ${label}`,
    }, "−");
    dec.addEventListener("click", () => commit((parseInt(input.value, 10) || 0) - step));
    const inc = h("button", {
      class: "svs__stepbtn", type: "button", "aria-label": `Increase ${label}`,
    }, "+");
    inc.addEventListener("click", () => commit((parseInt(input.value, 10) || 0) + step));
    const row = h("label", { class: "svs__stepper-row" }, [
      h("span", {}, label),
      h("div", { class: "svs__stepper" }, [dec, input, inc]),
    ]);
    return hint ? h("div", { class: "svs__stepper-group" }, [row, h("div", { class: "svs__hint" }, hint)]) : row;
  }

  // Local player only — see the header comment above. `config.timing` is the
  // one accessor the streaming card never supplies, which is what keeps this
  // section off its cog.
  function buildTimingSection(config) {
    return section("Subtitle timing", [
      stepperRow("Sync offset (ms)", config.timing, config.timing.step || 100, (v) => `${v > 0 ? "+" : ""}${v}`,
        "Alt+← / Alt+→ nudge this during playback. Positive delays the "
        + "subtitles; negative brings them forward."),
    ]);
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
      h("div", { class: "svs__hint" }, "Drag the subtitle box up or down to move it. It stays centred."),
      h("button", { class: "svs__button", type: "button", onclick: () => d.resetPosition() }, "Reset position"),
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
    return h("label", { class: "svs__switch-row" }, [h("span", {}, label), input]);
  }

  function buildBehaviorSection(config) {
    return section("Video behavior", [
      switchRow(config, "Pause after each subtitle line plays", "videoPauseAfterLine"),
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
    // scrolling area beneath them: the panel is taller than the video on a
    // small player, and a close that scrolls away with the first section is a
    // close you have to scroll back up to find. Keeping the header outside
    // `.svs__scroll` also starts that element's scrollbar below the close
    // button rather than running the track up behind it.
    const panel = h("div", { class: "svs" }, [
      h("button", {
        class: "svs__close", type: "button", title: "Close", "aria-label": "Close",
        html: CLOSE_SVG, onclick: close,
      }),
      h("div", { class: "svs__head" }, [h("div", { class: "svs__title" }, "Settings")]),
      h("div", { class: "svs__scroll" }, [
        buildTranslationSection(config),
        buildBehaviorSection(config),
        buildDisplaySection(config),
        config.timing ? buildTimingSection(config) : null,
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
