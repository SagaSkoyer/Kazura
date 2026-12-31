import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useState } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/contexts/AuthContext";
import { authenticate, type AuthAction } from "@/lib/auth";
import { SELECTABLE_LANGUAGES } from "@/lib/languages";
import { Loader2, X } from "lucide-react";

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

/** The first thing a new user sees, over the app itself. Signed out (`/start`,
 *  `/sign-in`) it also creates the account or signs in; an account that has no
 *  language yet is asked for the language alone. */
export function OnboardingModal({ initialAction = "signup" }: { initialAction?: AuthAction }) {
  const { user, login, updateUser } = useAuth();
  const [, navigate] = useLocation();
  const [action, setAction] = useState<AuthAction>(initialAction);
  const [language, setLanguage] = useState<string | null>(null);
  const [credentials, setCredentials] = useState({ username: "", password: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const signingIn = !user && action === "signin";

  const submit = async () => {
    if (busy || (!signingIn && !language)) return;
    setError(null);
    setBusy(true);
    try {
      const account = user ?? (await authenticate(action, credentials));
      if (signingIn || !language) {
        login(account);
        return;
      }
      const saved = await saveLanguage(account.id, language);
      // The account exists either way: signed in without a language, this
      // pop-up stays open on that one question.
      if (!user) login(saved ? { ...account, lastLanguage: language } : account);
      if (!saved) {
        setError("Could not save your language. Please try again.");
        return;
      }
      if (user) updateUser({ lastLanguage: language });
      // The header and the reader pages listen for this.
      window.dispatchEvent(new CustomEvent("languageChanged", { detail: language }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const setField = (field: keyof typeof credentials) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setCredentials((prev) => ({ ...prev, [field]: e.target.value }));

  // A pop-up from `sm` up; on a phone it is the whole screen, with no edge.
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="onboarding-title" className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 sm:p-4">
      <Card className={`w-full ${signingIn ? "sm:max-w-md" : "sm:max-w-2xl"} h-full overflow-y-auto overscroll-contain rounded-none border-0 bg-background shadow-none sm:h-auto sm:max-h-[90vh] sm:rounded-2xl sm:border sm:border-transparent sm:shadow-ui-elevated`}>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <h2 id="onboarding-title" className="text-lg font-semibold">
              {signingIn ? "Welcome back" : "Welcome! What language are you studying?"}
            </h2>
            {!user && (
              <button
                type="button"
                onClick={() => navigate("/")}
                aria-label="Close"
                className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-ui-surface-hover hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </CardHeader>

        <CardContent>
          <form
            className="space-y-5 sm:space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            {!signingIn && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {SELECTABLE_LANGUAGES.map((lang) => (
                  <button
                    key={lang.name}
                    type="button"
                    aria-pressed={language === lang.name}
                    onClick={() => setLanguage(lang.name)}
                    className={`flex items-center gap-2 p-2.5 rounded-xl transition-colors cursor-pointer text-left ${
                      language === lang.name
                        ? "bg-primary font-semibold text-primary-foreground"
                        : "bg-ui-button-soft hover:bg-ui-button-soft-hover"
                    }`}
                  >
                    {lang.flag}
                    <span className="text-sm">{lang.name}</span>
                  </button>
                ))}
              </div>
            )}

            {!user && (
              <div className="space-y-3">
                {!signingIn && <h3 className="text-lg font-semibold">Create your account</h3>}
                <div className={`grid gap-3 ${signingIn ? "" : "sm:grid-cols-2"}`}>
                  <div className="space-y-1.5">
                    <Label htmlFor="onboarding-username">Username</Label>
                    <Input
                      id="onboarding-username"
                      value={credentials.username}
                      onChange={setField("username")}
                      autoComplete="username"
                      autoCapitalize="none"
                      required
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="onboarding-password">Password</Label>
                    <Input
                      id="onboarding-password"
                      type="password"
                      value={credentials.password}
                      onChange={setField("password")}
                      autoComplete={signingIn ? "current-password" : "new-password"}
                      required
                    />
                  </div>
                </div>
              </div>
            )}

            {!signingIn && (
              <div className="space-y-2">
                <h3 className="text-lg font-semibold">To Start</h3>
                <p className="text-muted-foreground leading-relaxed">
                  This program works best with content that interests you. Prioritize interesting books and shows over easy ones.
                </p>
              </div>
            )}

            <div className="space-y-3">
              {error && <p role="alert" className="text-sm font-medium">{error}</p>}
              <Button
                type="submit"
                className="w-full rounded-xl"
                size="lg"
                disabled={busy || (!signingIn && !language)}
              >
                {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                {signingIn ? "Sign in" : user ? "Get Started!" : "Create account"}
              </Button>
              {!user && (
                <p className="text-center text-sm text-muted-foreground">
                  {signingIn ? "New to Kazura?" : "Already have an account?"}{" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setAction(signingIn ? "signup" : "signin");
                    }}
                    className="font-medium text-primary underline underline-offset-4 transition hover:opacity-80"
                  >
                    {signingIn ? "Create an account" : "Sign in"}
                  </button>
                </p>
              )}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
