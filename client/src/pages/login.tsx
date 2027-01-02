import { useAuth } from '@/contexts/AuthContext';
import { Link, useLocation } from 'wouter';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { InfoHover } from '@/components/info-hover';
import { isDesktopCompanion } from '@/lib/desktop-companion';
import { authenticate, type AuthAction } from '@/lib/auth';
import { DISCORD_URL } from '@/lib/links';
import { BookOpen, Sparkles, Video, ArrowRight, Loader2, X } from 'lucide-react';
import { SiDiscord } from 'react-icons/si';
import { useEffect, useState, type ReactNode } from 'react';
import shotReader from '@assets/screenshot-reader.png';
import shotVideo from '@assets/screenshot-video.webp';
import shotAnkiMining from '@assets/screenshot-anki-mining.webp';
// "See it in action" demo pop-up is disabled for now — see the note in
// docs/project-overview.md under "Known issues before launch".
// import demoReader from '@assets/demo-reader.svg';
// import demoWordPopup from '@assets/demo-word-popup.svg';

// The gradient itself lives in index.css (`--hero-gradient`) so the
// monochrome scheme can flatten it.
const HERO_GRADIENT = 'var(--hero-gradient)';

/** A screenshot a feature card can open in the lightbox. `callout` is a label
 *  with a line to the point (`x`, `y`) of the image, in percent of its size. */
type Shot = { src: string; alt: string; callout?: { text: string; x: number; y: number } };

/** A bullet on a feature card. A plain string is just text; the object form
 *  turns `link` — which must appear verbatim in `text` — into the control that
 *  opens `shot`. */
type FeaturePoint = string | { text: string; link: string; shot: Shot };

const SHOT_READER: Shot = {
  src: shotReader,
  alt: 'The sentence reader with a Japanese line broken into words and a word pop-up open, showing the reading, dictionary entry and frequency.',
};
const SHOT_VIDEO: Shot = {
  src: shotVideo,
  alt: 'A video with dual subtitles — the target-language line above its English translation — and a word pop-up open over the target-language line.',
  // The right end of the translation line's plate.
  callout: {
    text: 'Dual-language subtitles can be disabled or blurred until mouse hover',
    x: 65,
    y: 79.6,
  },
};
const SHOT_ANKI: Shot = {
  src: shotAnkiMining,
  alt: 'The Anki mining panel, with trimmable sentence audio, the word and its translation, the sentence and its translation, and a screenshot of the frame.',
};

export default function LoginPage() {
  const { login } = useAuth();
  const [, setLocation] = useLocation();
  // "See it in action" demo pop-up is disabled for now — see the note in
  // docs/project-overview.md under "Known issues before launch".
  // const [demoOpen, setDemoOpen] = useState(false);

  const [localForm, setLocalForm] = useState({ username: '', password: '' });
  const [localError, setLocalError] = useState<string | null>(null);
  const [localBusy, setLocalBusy] = useState<AuthAction | null>(null);
  // Create account was pressed with a field still blank: the labels then ask
  // for a new username and password, until Sign in is pressed.
  const [creating, setCreating] = useState(false);

  // "See it in action" demo pop-up is disabled for now — see the note in
  // docs/project-overview.md under "Known issues before launch".
  // // Close the demo pop-up on Escape
  // useEffect(() => {
  //   const onKey = (e: KeyboardEvent) => {
  //     if (e.key === 'Escape') setDemoOpen(false);
  //   };
  //   window.addEventListener('keydown', onKey);
  //   return () => window.removeEventListener('keydown', onKey);
  // }, []);
  //
  // useEffect(() => {
  //   document.body.style.overflow = demoOpen ? 'hidden' : '';
  //   return () => {
  //     document.body.style.overflow = '';
  //   };
  // }, [demoOpen]);

  // The screenshot the feature cards' example links open, or null when the
  // lightbox is closed.
  const [shot, setShot] = useState<Shot | null>(null);

  useEffect(() => {
    if (!shot) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShot(null);
    };
    window.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [shot]);

  const setField = (field: keyof typeof localForm) => (value: string) =>
    setLocalForm((prev) => ({ ...prev, [field]: value }));

  // One pair of fields, two buttons: Sign in is the form's submit, so Enter
  // never creates an account.
  const submitCredentials = async (action: AuthAction) => {
    if (localBusy) return;
    setLocalError(null);

    setLocalBusy(action);
    try {
      login(await authenticate(action, localForm));
      setLocation('/');
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Sign-in failed.');
    } finally {
      setLocalBusy(null);
    }
  };

  // The desktop app's only; on the web the Get Started page asks for these.
  const signInPanel = (
    <div className="rounded-2xl bg-white/[0.07] p-4 text-left shadow-2xl">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitCredentials('signin');
        }}
        className="space-y-3"
      >
        <LocalField
          id="local-username"
          label={creating ? 'Create Username' : 'Username'}
          value={localForm.username}
          onChange={setField('username')}
          autoComplete="username"
        />

        <LocalField
          id="local-password"
          label={creating ? 'Create Password' : 'Password'}
          type="password"
          value={localForm.password}
          onChange={setField('password')}
          autoComplete="current-password"
        />

        {localError && (
          <p role="alert" className="rounded-lg bg-red-500/15 px-3 py-2 text-support leading-snug text-red-100">
            {localError}
          </p>
        )}

        <div className="grid grid-cols-2 gap-2 pt-1">
          <Button
            type="button"
            disabled={localBusy !== null}
            onClick={(e) => {
              if (e.currentTarget.form?.reportValidity()) submitCredentials('signup');
              else setCreating(true);
            }}
            className="rounded-xl bg-white/[0.07] px-2 text-white hover:bg-white/[0.14]"
          >
            {localBusy === 'signup' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Create account
          </Button>
          <Button
            type="submit"
            disabled={localBusy !== null}
            onClick={() => setCreating(false)}
            className="rounded-xl bg-white/[0.07] px-2 text-white hover:bg-white/[0.14]"
          >
            {localBusy === 'signin' && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Sign in
          </Button>
        </div>
      </form>
    </div>
  );

  // Someone in the desktop app has already chosen Kazura, so it opens on the
  // sign-in panel alone. The panel's type is white in both schemes, hence the
  // hero's dark ground behind it.
  if (isDesktopCompanion()) {
    return (
      <main
        className="flex min-h-screen items-center justify-center p-4 text-white"
        style={{ background: HERO_GRADIENT }}
      >
        <div className="w-[320px] max-w-full">{signInPanel}</div>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      {/* Page-scoped styles for the demo bubbles */}
      <style>{`
        .sp-bubble{position:absolute;background:#fff;border:1px solid var(--border);border-radius:14px;box-shadow:0 22px 50px -20px rgba(0,0,0,.45);padding:12px 14px;font-size:13px;line-height:1.5;color:var(--foreground);width:200px;z-index:2}
        .sp-bubble b{color:var(--primary)}
        .sp-bubble:after{content:"";position:absolute;width:14px;height:14px;background:#fff;border:1px solid var(--border);transform:rotate(45deg)}
        .sp-bl{left:-96px;top:96px}
        .sp-bl:after{right:-8px;top:26px;border-left:none;border-bottom:none}
        .sp-br{right:-90px;top:30px;width:220px;padding:11px}
        .sp-br:after{left:-8px;top:120px;border-right:none;border-top:none}
        .sp-bb{left:50%;transform:translateX(-50%);bottom:-62px;width:300px;text-align:center}
        .sp-bb:after{top:-8px;left:50%;margin-left:-7px;border-right:none;border-bottom:none}
        @media(max-width:860px){
          .sp-stage{margin:44px 6px !important}
          .sp-bubble{position:static;transform:none;width:auto;margin:10px 0}
          .sp-bubble:after{display:none}
        }
      `}</style>

      {/* ===== Hero with transparent nav ===== */}
      <header className="relative overflow-hidden text-white">
        {/* The hero's ground and its soft top glow, faded out so it runs into
            the page with no edge. The eReader scheme's page is paper white
            under the hero's white type, so there the ground stays solid. */}
        <div
          className="pointer-events-none absolute inset-0 [mask-image:linear-gradient(to_bottom,black,transparent)] [.color-scheme-contrast_&]:[mask-image:none]"
          style={{ background: HERO_GRADIENT }}
        >
          <div
            className="absolute inset-0"
            style={{ background: 'radial-gradient(60% 70% at 50% -10%, rgba(255,255,255,.08), transparent 70%)' }}
          />
        </div>

        {/* Nav */}
        <nav className="relative z-10">
          <div className="mx-auto flex max-w-6xl items-center justify-end px-4 py-4 sm:px-6 lg:px-8">
            <div className="flex items-center gap-3 sm:gap-5">
              <a
                href={DISCORD_URL}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Join our Discord"
                className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.07] text-sm font-semibold text-white transition hover:bg-white/[0.14] sm:w-auto sm:gap-2 sm:px-4"
              >
                <SiDiscord className="h-4 w-4" />
                <span className="hidden sm:inline">Discord</span>
              </a>
              <Link
                href="/start"
                className="flex h-9 items-center justify-center rounded-xl bg-white/[0.07] px-4 text-sm font-semibold text-white transition hover:bg-white/[0.14]"
              >
                Get started
              </Link>
            </div>
          </div>
        </nav>

        {/* Hero content */}
        <div className="relative z-10 mx-auto max-w-6xl px-4 pb-24 pt-12 text-center sm:px-6 lg:px-8 lg:pt-20">
          <h1 className="mx-auto max-w-3xl font-serif text-4xl font-semibold leading-[1.18] tracking-tight text-white sm:text-5xl sm:leading-[1.18] lg:text-[3.6rem]">
            Learn Languages Through Real Content
          </h1>
          <p className="mx-auto mt-5 max-w-2xl text-xl leading-relaxed text-white/80">
            A free all-in-one toolkit to make immersion in native content accessible to learners at
            every{" "}
            <span className="whitespace-nowrap">
              level
              <InfoHover
                dim
                label="Why we build Kazura"
                className="-mr-1.5 text-white/60 hover:text-white"
              >
                This site's goal is not to make money. I made this tool to help learners because I
                believe it's socially valuable to help people understand new cultures, connect with
                others, and have fun along the way (
                <Link
                  href="/about-me"
                  className="underline underline-offset-4 transition hover:opacity-80"
                >
                  read more
                </Link>
                )
              </InfoHover>
            </span>
          </p>
        </div>
      </header>

      {/* ===== Feature cards (overlapping into cream) ===== */}
      <section id="features" className="relative z-20 -mt-12">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
            <FeatureCard
              icon={<BookOpen className="h-6 w-6 text-primary" />}
              title="Read"
              points={[
                'Sentence by sentence breakdowns, or full page mode',
                'Listen to native audio pronunciation',
                'Listen to sentence-level audio',
                'Bilingual optional sentence translations',
                'Look words up in built-in dictionaries, or upload your own',
                'Sync current page & progress across devices',
              ]}
              shot={SHOT_READER}
              onOpenShot={setShot}
            />
            <FeatureCard
              icon={<Video className="h-6 w-6 text-primary" />}
              title="Watch Videos"
              points={[
                'Supported sites: Netflix, YouTube, Bilibili — or bring your own local files!',
                'With provided subtitles, bulk assign & align subtitle timings to each video file',
                'Click each word within the subtitle for pop-up contextual definition',
                'If missing subtitles, generate from audio',
                {
                  text: 'One-click support for Anki mining with audio, dictionary, and screenshot (example)',
                  link: 'example',
                  shot: SHOT_ANKI,
                },
                {
                  text: 'Dual-subtitle generation support to see your native and target languages side by side (example)',
                  link: 'example',
                  shot: SHOT_VIDEO,
                },
              ]}
              onOpenShot={setShot}
            />
            <FeatureCard
              icon={<Sparkles className="h-6 w-6 text-primary" />}
              title="And More"
              points={[
                'Read comics and webtoons',
                'Play games with added OCR',
                'Pre-learn books & shows before watching',
                'Translate native language articles for second language practice',
              ]}
            />
          </div>
        </div>
      </section>

      {/* ===== Why immersion works ===== */}
      <section className="py-16 sm:py-20">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
          <div className="mx-auto mb-12 max-w-2xl text-center">
            <h2 className="font-serif text-3xl font-semibold sm:text-4xl">
              Why <span className="text-primary">Immersion Learning</span> Works
            </h2>
            <p className="mt-3.5 text-base leading-relaxed text-muted-foreground">
              The most effective way to learn a language is through breadth of exposure to real content.
              Our platform makes immersion learning accessible, organized, and approachable.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-4">
            <Step n={1} title="Find content">
              Find books, articles, or videos that interest you from the target language.
            </Step>
            <Step n={2} title="Read at your pace">
              Depending on your level, progress sentence by sentence, or a full page at a time. For videos,
              dual subtitles can be generated to keep up with the story.
            </Step>
            <Step n={3} title="Audio Support">
              Hear how words are pronounced by native speakers, alongside best-in-class text-to-speech
              engines hand selected for natural pronunciation.
            </Step>
            <Step n={4} title="Keeping Consistent">
              Even as a complete beginner, reading and watching videos in your target language can be
              enjoyable. Stick with it &amp; you'll learn words &amp; grammar all the way to fluent
              understanding.
            </Step>
          </div>
        </div>
      </section>

      {/* ===== Closing CTA ===== */}
      <section className="px-4 pb-20 sm:px-6 lg:px-8">
        <div
          className="mx-auto max-w-4xl rounded-[22px] px-4 py-14 sm:px-7 text-center text-white"
          style={{ background: HERO_GRADIENT }}
        >
          <h2 className="font-serif text-3xl font-semibold text-white sm:text-4xl">To Begin:</h2>
          <p className="mx-auto mb-7 mt-3.5 max-w-xl text-base leading-relaxed text-white/80">
            Join a community of learners learning languages through immersion in native material
          </p>

          <div className="mx-auto flex w-[320px] max-w-full flex-col items-stretch gap-2.5">
            <Link
              href="/start"
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-white px-4 py-3 text-sm font-semibold text-black transition hover:bg-white/90"
            >
              Get started
              <ArrowRight className="h-4 w-4" />
            </Link>

            <a
              href={DISCORD_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-white/[0.07] px-4 py-3 text-sm font-semibold text-white transition hover:bg-white/[0.14]"
            >
              <SiDiscord className="h-5 w-5" />
              Join our Discord
            </a>
          </div>
        </div>
      </section>

      {/* ===== Feature demo pop-up =====
          Disabled for now — see the note in docs/project-overview.md under
          "Known issues before launch". When this comes back, only the
          FeatureCard's "See it in action" link should open it, not a click
          anywhere on the card.
      {demoOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-6"
          style={{ background: 'rgba(0,0,0,.6)', backdropFilter: 'blur(4px)' }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setDemoOpen(false);
          }}
        >
          <div className="relative w-[min(940px,100%)]">
            <button
              onClick={() => setDemoOpen(false)}
              aria-label="Close"
              className="absolute right-0 top-0 z-[6] grid h-9 w-9 place-items-center rounded-full bg-white text-foreground shadow-lg"
            >
              <X className="h-5 w-5" />
            </button>
            <div className="sp-stage relative" style={{ margin: '52px 96px' }}>
              <img src={demoReader} alt="Kazura sentence reader" className="block w-full rounded-2xl shadow-lg" />
              <div className="sp-bubble sp-bl">
                <b>Tap any word</b> for an instant reading &amp; definition — no leaving the page.
              </div>
              <div className="sp-bubble sp-br">
                <img src={demoWordPopup} alt="Word definition pop-up" className="mb-2.5 block w-full rounded-lg border border-border" />
                <b>Word pop-ups</b> show the reading, meaning, and a one-tap save.
              </div>
              <div className="sp-bubble sp-bb">
                <b>The full sentence translation</b> sits right under each line, with native audio.
              </div>
            </div>
          </div>
        </div>
      )}
      ===== */}

      {/* ===== Screenshot lightbox (the feature cards' example links) ===== */}
      {shot && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Example screenshot"
          onClick={() => setShot(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 sm:p-8"
        >
          <div className="relative max-h-full w-full max-w-5xl" onClick={(e) => e.stopPropagation()}>
            {/* Shrunk to the image, so a callout's percentages are the image's. */}
            <div className="mx-auto w-fit">
              <div className="relative">
                <img
                  src={shot.src}
                  alt={shot.alt}
                  className="mx-auto block max-h-[85vh] w-auto max-w-full rounded-xl border border-border/60 shadow-2xl"
                />
                {shot.callout && <CalloutPointer x={shot.callout.x} y={shot.callout.y} />}
                {shot.callout && (
                  <p
                    className="absolute left-[72%] hidden w-max max-w-[min(225px,25%)] [text-wrap:balance] -translate-y-1/2 rounded-md border border-white/20 bg-neutral-900 px-2 py-1 text-2xs font-medium leading-snug text-white/90 shadow-lg md:block"
                    style={{ top: `${shot.callout.y}%` }}
                  >
                    {shot.callout.text}
                  </p>
                )}
              </div>
              {/* No room beside the subtitle on a phone: the label goes under the image. */}
              {shot.callout && (
                <p className="mx-auto mt-3 w-max max-w-[225px] [text-wrap:balance] rounded-md border border-white/20 bg-neutral-900 px-2 py-1 text-center text-2xs font-medium leading-snug text-white/90 md:hidden">
                  {shot.callout.text}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => setShot(null)}
              aria-label="Close screenshot"
              className="absolute -top-3 -right-3 flex h-9 w-9 items-center justify-center rounded-full border border-white/20 bg-neutral-900 text-white transition hover:bg-neutral-800"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The line from a callout's label to the point it names, with a dot on the
 *  point: sideways to a label beside it, or down to one under the image. */
function CalloutPointer({ x, y }: { x: number; y: number }) {
  return (
    <span aria-hidden="true" className="pointer-events-none">
      <span
        className="absolute right-[28%] hidden h-px -translate-y-1/2 bg-neutral-300 md:block"
        style={{ left: `${x}%`, top: `${y}%` }}
      />
      <span
        className="absolute -bottom-3 w-px -translate-x-1/2 bg-neutral-300 md:hidden"
        style={{ left: `${x}%`, top: `${y}%` }}
      />
      <span
        className="absolute h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-neutral-300"
        style={{ left: `${x}%`, top: `${y}%` }}
      />
    </span>
  );
}

/** One labelled field on the sign-in panel. The panel always sits on the dark
 *  green gradient, in either colour scheme, so the input is pinned light rather
 *  than left to `bg-background`. */
function LocalField({
  id,
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-support font-medium text-white/80">
        {label}
      </Label>
      <Input
        id={id}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        required
        className="h-9 rounded-xl border-[var(--ui-n600)] bg-transparent text-sm text-white focus-visible:ring-white/70 focus-visible:ring-offset-0"
      />
    </div>
  );
}

function FeatureCard({
  icon,
  title,
  points,
  shot,
  onOpenShot,
}: {
  icon: ReactNode;
  title: string;
  points: FeaturePoint[];
  shot?: Shot;
  onOpenShot?: (shot: Shot) => void;
}) {
  // "See it in action" is disabled for now — see the note in
  // docs/project-overview.md under "Known issues before launch". When it
  // comes back, only that link should open the demo, not a click anywhere
  // on the card.
  //
  // No outline: the card's fill is what sets it off the page. The eReader
  // scheme paints both paper white, so there alone the outline stays.
  return (
    <div
      className="flex flex-col rounded-2xl border border-transparent bg-ui-bg-secondary p-6 text-left [.color-scheme-contrast_&]:border-border"
    >
      <div className="flex items-center gap-2.5">
        <span className="shrink-0">{icon}</span>
        <h3 className="font-serif text-xl font-semibold leading-tight">{title}</h3>
      </div>
      <ul className="mt-3.5 space-y-2.5">
        {points.map((p) => {
          const text = typeof p === 'string' ? p : p.text;
          return (
            <li key={text} className="flex items-start gap-2 text-support text-muted-foreground">
              <ArrowRight className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
              <span>
                {typeof p === 'string' ? (
                  p
                ) : (
                  <PointWithShot point={p} onOpenShot={onOpenShot} />
                )}
              </span>
            </li>
          );
        })}
      </ul>
      {shot && onOpenShot && (
        <button
          type="button"
          onClick={() => onOpenShot(shot)}
          className="mt-4 self-start text-support font-medium text-primary underline underline-offset-4 transition hover:opacity-80"
        >
          See example screenshot
        </button>
      )}
    </div>
  );
}

/** A bullet whose `link` substring opens a screenshot. The substring is matched
 *  verbatim; if it is not in the text the bullet renders as plain text rather
 *  than losing the copy. */
function PointWithShot({
  point,
  onOpenShot,
}: {
  point: Extract<FeaturePoint, { text: string }>;
  onOpenShot?: (shot: Shot) => void;
}) {
  const at = point.text.indexOf(point.link);
  if (at < 0 || !onOpenShot) return <>{point.text}</>;
  // A button is a line-break opportunity on both sides, so whatever touches the
  // link (its brackets) is held to it.
  const before = point.text.slice(0, at);
  const after = point.text.slice(at + point.link.length);
  const lead = before.match(/\S*$/)![0];
  const trail = after.match(/^\S*/)![0];
  return (
    <>
      {before.slice(0, before.length - lead.length)}
      <span className="whitespace-nowrap">
        {lead}
        <button
          type="button"
          onClick={() => onOpenShot(point.shot)}
          className="text-left font-medium text-primary underline underline-offset-4 transition hover:opacity-80"
        >
          {point.link}
        </button>
        {trail}
      </span>
      {after.slice(trail.length)}
    </>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="space-y-3 text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-primary/10">
        <span className="font-serif text-xl font-semibold text-primary">{n}</span>
      </div>
      <h3 className="text-lg font-semibold">{title}</h3>
      <p className="text-sm leading-relaxed text-muted-foreground">{children}</p>
    </div>
  );
}
