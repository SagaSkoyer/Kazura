import { softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Camera, ChevronDown, ChevronUp, Search } from "lucide-react";

import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  startDesktopCapture,
  subscribeDesktopState,
  subscribeDesktopStatus,
  writeDesktopSettings,
  type DesktopSettings,
  type DesktopState,
} from "@/lib/desktop-companion";

/* The Desktop Companion's own controls, drawn by the site. Rendered only when
 * `isDesktopCompanion()` — every press here is a message to the app
 * (lib/desktop-companion.ts), which does the work and re-checks anything that
 * comes with it. */

/** The app's settings and engines, kept current by the host. Null until it answers. */
export function useDesktopState(): DesktopState | null {
  const [state, setState] = useState<DesktopState | null>(null);
  useEffect(() => subscribeDesktopState(setState), []);
  return state;
}

/* ---- The sidebar's capture buttons ---- */

/* Whether the two rows are showing, remembered on this device. Absent means
 * collapsed, the default. */
const CAPTURE_OPEN_KEY = "kazura_desktop_capture_open";

function readCaptureOpen(): boolean {
  try {
    return localStorage.getItem(CAPTURE_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Parse Text and Word Lookup, at the foot of the sidebar. Same pipeline, two
 * destinations: Parse Text reads in the Quick Reader, Word Lookup goes to
 * /word-lookup. A magnifier rather than a second camera, because on the 64px
 * rail the two are icons alone and must be told apart without their labels.
 * They are drawn as ordinary sidebar rows — the header passes its own row
 * class in, so they cannot drift from Stats, Vocabulary or Pre-Learn. The
 * hotkey rides on the tooltip.
 *
 * Folded behind a chevron, collapsed until opened, and it stays as it was left.
 * The chevron is set into the footer's divider, which this draws in place of the
 * header's own border. The rows open above the line, so it does not move under
 * the pointer. The hotkeys are the app's and work either way.
 */
export function DesktopCaptureButtons({ itemClassName }: { itemClassName: string }) {
  const state = useDesktopState();
  const [busy, setBusy] = useState(false);
  useEffect(() => subscribeDesktopStatus(({ kind }) => setBusy(kind === "busy")), []);

  const [open, setOpen] = useState(readCaptureOpen);
  const chevronRef = useRef<HTMLButtonElement>(null);
  // Where the chevron stood when it was pressed; null until the first press,
  // which is also what keeps the fade from replaying on every page load.
  const pressedAt = useRef<number | null>(null);
  const toggle = () => {
    pressedAt.current = chevronRef.current?.getBoundingClientRect().top ?? null;
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(CAPTURE_OPEN_KEY, next ? "1" : "0");
    } catch {
      /* Storage refused: it still toggles, it just is not remembered. */
    }
  };
  /* In a window too short for the whole sidebar the rows push the chevron down
   * and leave Word Lookup under the pointer, so a second press would start a
   * capture. Scroll the sidebar by what the chevron moved. */
  useLayoutEffect(() => {
    const chevron = chevronRef.current;
    if (pressedAt.current === null || !chevron) return;
    const sidebar = chevron.closest("aside");
    if (sidebar) sidebar.scrollTop += chevron.getBoundingClientRect().top - pressedAt.current;
  }, [open]);
  const Chevron = open ? ChevronDown : ChevronUp;
  const toggleLabel = `${open ? "Hide" : "Show"} Parse Text and Word Lookup`;

  const buttons = [
    { mode: "read" as const, label: "Parse Text", Icon: Camera, hotkey: state?.settings.captureHotkey },
    { mode: "lookup" as const, label: "Word Lookup", Icon: Search, hotkey: state?.settings.lookupHotkey },
  ];

  return (
    <div className="flex flex-col gap-0.5">
      {open && (
        <div
          id="sidebar-capture"
          className={cn(
            "flex flex-col gap-0.5 pt-3",
            pressedAt.current !== null && "duration-150 animate-in fade-in slide-in-from-bottom-2",
          )}
        >
          {buttons.map(({ mode, label, Icon, hotkey }) => (
            <button
              key={mode}
              type="button"
              disabled={busy}
              onClick={() => startDesktopCapture(mode)}
              title={hotkey ? `${label} (${hotkey})` : label}
              className={cn(itemClassName, "disabled:cursor-default disabled:opacity-55")}
            >
              <Icon className="h-[18px] w-[18px] shrink-0" />
              <span className="hidden md:inline">{label}</span>
            </button>
          ))}
        </div>
      )}
      <button
        ref={chevronRef}
        type="button"
        onClick={toggle}
        title={toggleLabel}
        aria-label={toggleLabel}
        aria-expanded={open}
        aria-controls="sidebar-capture"
        className="flex h-7 w-full items-center gap-2 text-sidebar-foreground transition-colors hover:text-[var(--sidebar-hover-foreground)]"
      >
        <span className="flex-1 border-t border-sidebar-border" />
        <Chevron className="h-[18px] w-[18px] shrink-0" />
        <span className="flex-1 border-t border-sidebar-border" />
      </button>
    </div>
  );
}

/* ---- The Settings page's "Desktop app" group ---- */

/* Electron's accelerator names for the modifiers, in the order it prints them,
 * so the same chord always produces the same string. The host's
 * `isValidAccelerator` is what decides; this only shapes the key press. */
function acceleratorFrom(event: React.KeyboardEvent): string | null {
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Control");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  if (event.metaKey) parts.push("Super");

  const key = event.key;
  /* A modifier on its own is the user still reaching for the chord. */
  if (["Control", "Alt", "Shift", "Meta", "OS"].includes(key)) return null;
  if (key === " ") parts.push("Space");
  else if (key.length === 1) parts.push(key.toUpperCase());
  else if (/^F\d{1,2}$/.test(key)) parts.push(key);
  else parts.push(key.charAt(0).toUpperCase() + key.slice(1));
  return parts.join("+");
}

/* A global hotkey needs a modifier: `globalShortcut` is a system-wide grab, and
 * binding a bare key would take it from every other program. */
const hasModifier = (accelerator: string) => /^(Control|Alt|Shift|Super)\+/.test(accelerator);

type HotkeyField = "captureHotkey" | "lookupHotkey" | "toggleWindowHotkey";

function HotkeyButton({ field, value }: { field: HotkeyField; value: string }) {
  const [listening, setListening] = useState(false);
  const [refused, setRefused] = useState(false);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!listening) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      setListening(false);
      setRefused(false);
      return;
    }
    /* Backspace and Delete clear the binding — there has to be a way to say
       "none", and a global hotkey nobody can unbind is a trap. */
    if (event.key === "Backspace" || event.key === "Delete") {
      writeDesktopSettings({ [field]: "" });
      setListening(false);
      return;
    }
    const accelerator = acceleratorFrom(event);
    if (!accelerator) return;
    if (!hasModifier(accelerator)) {
      setRefused(true);
      return;
    }
    writeDesktopSettings({ [field]: accelerator });
    setListening(false);
    setRefused(false);
  };

  return (
    <button
      type="button"
      onClick={() => {
        setListening((on) => !on);
        setRefused(false);
      }}
      onKeyDown={onKeyDown}
      onBlur={() => setListening(false)}
      className={cn(
        "h-8 w-[172px] shrink-0 rounded-xl border border-transparent bg-ui-button-soft px-2 text-xs font-semibold tabular-nums transition-colors hover:bg-ui-button-soft-hover",
        listening && "border-primary",
      )}
    >
      {listening ? (refused ? "Needs a modifier — Alt+Shift+…" : "Press a combination…") : value || "Not set"}
    </button>
  );
}

/* One settings row. Exported because the Comics and OCR Reader group
 * (`comic-settings.tsx`) is the same grouped-rows shape and must not drift from
 * it — it is on the same page, directly above or below. */
export function Row({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-ui-border-soft px-3 py-2.5 first:border-t-0">
      <div className="flex min-w-0 flex-col">
        <span className="text-sm">{label}</span>
        {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

/**
 * The app's own settings — the machine's, not the account's. Every control
 * writes at once and repaints from the host's answer rather than from what was
 * typed, so a refused hotkey or a clamped opacity shows up as what is actually
 * stored.
 */
export function DesktopAppSettings() {
  const state = useDesktopState();
  const [language, setLanguage] = useState("");
  useEffect(() => {
    if (state) setLanguage(state.settings.ocrLanguage);
  }, [state?.settings.ocrLanguage]);

  if (!state) {
    return <p className="text-sm text-muted-foreground">Connecting to the desktop app…</p>;
  }

  const { settings, engines } = state;
  const write = (patch: Partial<DesktopSettings>) => writeDesktopSettings(patch);
  const engine = engines.find((candidate) => candidate.id === settings.ocrEngine);
  const toggle = (field: keyof DesktopSettings, label: string, hint: string) => (
    <Row label={label} hint={hint}>
      <Switch checked={Boolean(settings[field])} onCheckedChange={(checked) => write({ [field]: checked })} />
    </Row>
  );

  return (
    <div className="space-y-5">
      <section className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Capture</h3>
        <div className="soft-panel">
          <Row label="Parse text" hint="Grab a region and read it in the Quick Reader">
            <HotkeyButton field="captureHotkey" value={settings.captureHotkey} />
          </Row>
          <Row label="Word lookup" hint="Grab a region and look it up in your dictionaries">
            <HotkeyButton field="lookupHotkey" value={settings.lookupHotkey} />
          </Row>
          <Row label="Show / hide window" hint="Get the reader out of the way mid-game">
            <HotkeyButton field="toggleWindowHotkey" value={settings.toggleWindowHotkey} />
          </Row>
          {toggle("hideWindowDuringCapture", "Hide this window while capturing", "Keeps the reader out of its own screenshot")}
        </div>
      </section>

      <section className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Text recognition</h3>
        <div className="soft-panel">
          <Row label="Engine" hint={engine?.description}>
            <Select value={settings.ocrEngine} onValueChange={(ocrEngine) => write({ ocrEngine })}>
              <SelectTrigger className={cn("h-8 w-[172px] shrink-0", softSelectTrigger)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className={softSelectContent}>
                {engines.map((option) => (
                  <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Row>
          {/* An engine that is not available on this machine is not offered,
              so a one-engine system has no fallback to choose. */}
          {engines.length > 1 && (
            <Row label="If that fails, try" hint="Not used when the selection simply had no text in it">
              <Select
                value={settings.fallbackEngine ?? "none"}
                onValueChange={(value) => write({ fallbackEngine: value === "none" ? null : value })}
              >
                <SelectTrigger className={cn("h-8 w-[172px] shrink-0", softSelectTrigger)}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className={softSelectContent}>
                  <SelectItem value="none">Nothing</SelectItem>
                  {engines.map((option) => (
                    <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Row>
          )}
          <Row label="Language hint" hint={<>e.g. <code>ja</code>, <code>zh-Hans</code>. Google Lens detects it itself.</>}>
            {/* Committed on blur and Enter, not per keystroke. */}
            <input
              value={language}
              placeholder="auto"
              spellCheck={false}
              onChange={(event) => setLanguage(event.target.value)}
              onBlur={() => write({ ocrLanguage: language })}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              className="h-8 w-[92px] shrink-0 rounded-xl border border-ui-border-soft bg-transparent px-2 text-xs"
            />
          </Row>
          {toggle("autoParse", "Parse as soon as text arrives", "Off means the text is dropped in and waits for Parse")}
          {toggle("copyToClipboard", "Also copy to the clipboard", "Word Lookup always copies")}
        </div>
      </section>

      <section className="space-y-1">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Window</h3>
        <div className="soft-panel">
          <Row label="Opacity" hint="See a little of what is behind the reader">
            <div className="flex shrink-0 items-center gap-2">
              <input
                type="range"
                min={0.2}
                max={1}
                step={0.05}
                value={settings.opacity}
                onChange={(event) => write({ opacity: Number(event.target.value) })}
                className="w-[120px] accent-primary"
                aria-label="Window opacity"
              />
              <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">
                {Math.round(settings.opacity * 100)}%
              </span>
            </div>
          </Row>
        </div>
      </section>
    </div>
  );
}
