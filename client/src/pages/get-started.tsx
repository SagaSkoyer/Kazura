import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useState } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/contexts/AuthContext";
import { isAndroidApp } from "@/lib/android-app";
import { authenticate, type AuthAction } from "@/lib/auth";
import { SELECTABLE_LANGUAGES } from "@/lib/languages";
import { ArrowLeft, Loader2 } from "lucide-react";

async function saveLanguage(userId: number, language: string): Promise<boolean> {
  try {
    const response = await fetch(`/api/user/${userId}/language`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ language }),
    });
    return response.ok;
  } catch (error) {
    console.error("Saving the language failed:", error);
    return false;
  }
}

const TIP =
  "This program works best with content that interests you. Prioritize interesting books and shows over easy ones.";

/** The first thing a new user sees: a page of its own, in the look of the
 *  desktop app's sign-in panel. Signed out (`/start`, `/sign-in`) it asks for the
 *  language, then creates the account, or signs in; an account that has no
 *  language yet is asked for the language alone. */
export default function GetStartedPage({ initialAction = "signup" }: { initialAction?: AuthAction }) {
  const { user, login, updateUser } = useAuth();
  const [, navigate] = useLocation();
  const [step, setStep] = useState<"language" | AuthAction>(
    initialAction === "signin" ? "signin" : "language",
  );
  const [language, setLanguage] = useState<string | null>(null);
  const [credentials, setCredentials] = useState({ username: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // An account without a language has only that question left.
  const view = user ? "language" : step;
  const signingIn = view === "signin";
  // The Android app's wording, matching the desktop app's sign-in panel.
  const labelPrefix = view === "signup" && isAndroidApp() ? "Create " : "";

  const goTo = (next: typeof step) => {
    setError(null);
    setStep(next);
  };

  const goBack = () => {
    if (view === "language" || (signingIn && initialAction === "signin")) navigate("/");
    else goTo("language");
  };

  const submit = async () => {
    if (busy || (!signingIn && !language)) return;
    if (view === "language" && !user) {
      goTo("signup");
      return;
    }
    setError(null);
    setBusy(true);
    try {
      const account = user ?? (await authenticate(signingIn ? "signin" : "signup", credentials));
      if (signingIn || !language) {
        login(account);
        return;
      }
      const saved = await saveLanguage(account.id, language);
      // The account exists either way: signed in without a language, this
      // page stays open on that one question.
      if (!user) login(saved ? { ...account, lastLanguage: language } : account);
      if (!saved) {
        setError("Could not save your language. Please try again.");
        return;
      }
      if (user) updateUser({ lastLanguage: language });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const setField = (field: keyof typeof credentials) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setCredentials((prev) => ({ ...prev, [field]: e.target.value }));

  const title = {
    language: "Welcome! What language are you studying?",
    signup: "Create your account",
    signin: "Welcome back",
  }[view];
  const submitLabel = {
    language: user ? "Get Started!" : "Continue",
    signup: "Create account",
    signin: "Sign in",
  }[view];

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center bg-ui-bg-secondary px-4 py-20">
      {!user && (
        <Button
          type="button"
          variant="ghost"
          disabled={busy}
          onClick={goBack}
          className="absolute left-4 top-4 h-11 rounded-xl px-3 text-muted-foreground"
        >
          <ArrowLeft aria-hidden="true" />
          Back
        </Button>
      )}

      {/* One tone above the ground, where a soft panel is normally the ground's
          own; its controls already step up a shade with it. */}
      <form
        key={view}
        aria-labelledby="get-started-title"
        className={`soft-panel w-full space-y-5 !rounded-2xl !bg-ui-surface p-6 ${view === "language" ? "max-w-[400px]" : "max-w-[360px]"}`}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h1 id="get-started-title" className="text-balance font-serif text-xl font-semibold">
          {title}
        </h1>

        {view === "language" ? (
          <div role="group" aria-labelledby="get-started-title" className="grid grid-cols-2 gap-2">
            {SELECTABLE_LANGUAGES.map((lang) => (
              <button
                key={lang.name}
                type="button"
                aria-pressed={language === lang.name}
                onClick={() => setLanguage(lang.name)}
                className={`flex h-10 items-center gap-2 rounded-xl px-3 text-left text-sm transition-colors [@media(pointer:coarse)]:h-11 ${
                  language === lang.name
                    ? "bg-primary font-semibold text-primary-foreground"
                    : "bg-ui-button-soft hover:bg-ui-button-soft-hover"
                }`}
              >
                {lang.flag}
                <span>{lang.name}</span>
              </button>
            ))}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="get-started-username">{labelPrefix}Username</Label>
              <Input
                id="get-started-username"
                value={credentials.username}
                onChange={setField("username")}
                autoComplete="username"
                autoCapitalize="none"
                autoFocus
                required
                className="rounded-xl bg-transparent"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="get-started-password">{labelPrefix}Password</Label>
              <Input
                id="get-started-password"
                type="password"
                value={credentials.password}
                onChange={setField("password")}
                autoComplete={signingIn ? "current-password" : "new-password"}
                required
                className="rounded-xl bg-transparent"
              />
            </div>
          </div>
        )}

        {(view === "signup" || user) && <p className="text-sm text-muted-foreground">{TIP}</p>}

        {error && (
          <p role="alert" className="rounded-xl bg-ui-button-soft px-3 py-2.5 text-support">
            {error}
          </p>
        )}

        <Button
          type="submit"
          variant="soft"
          className="w-full"
          disabled={busy || (!signingIn && !language)}
        >
          {busy && <Loader2 className="animate-spin" />}
          {submitLabel}
        </Button>

        {!user && view !== "signup" && (
          <p className="text-center text-sm text-muted-foreground">
            {signingIn ? "New to Kazura?" : "Already have an account?"}{" "}
            <button
              type="button"
              disabled={busy}
              onClick={() => goTo(signingIn ? "language" : "signin")}
              className="font-medium text-primary underline underline-offset-4 transition hover:opacity-80"
            >
              {signingIn ? "Create an account" : "Sign in"}
            </button>
          </p>
        )}
      </form>
    </main>
  );
}
