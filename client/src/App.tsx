import React from "react";
import { Switch, Route, Redirect, useLocation, Router } from "wouter";
import { useState, useEffect } from "react";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";

import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import NotFound from "@/pages/not-found";
import Dashboard from "@/pages/dashboard-simple";
import Vocabulary from "@/pages/vocabulary";
import Stats from "@/pages/stats";
import AssistedReader from "@/pages/assisted-reader";
import DocumentReader from "@/pages/document-reader";
import LoginPage from "@/pages/login";
import SavedSentences from "@/pages/saved-sentences";
import QuickReader from "@/pages/quick-reader";
import WordLookup from "@/pages/word-lookup";
import ComicReader from "@/pages/comic-reader";
import OcrReader from "@/pages/ocr-reader";
import AlignSubtitles from "@/pages/align-subtitles";
import WordPage, { PublicWordShell } from "@/pages/word";
import PrivacyPage from "@/pages/privacy";
import AboutMePage from "@/pages/about-me";
import PreLearnResults from "@/pages/pre-learn-results";
import PreLearn from "@/pages/pre-learn";
import Create from "@/pages/create";
import SettingsPage from "@/pages/settings";
import DownloadsPage from "@/pages/downloads";
import Header from "@/components/layout/header";
import { ColorSchemeProvider } from "@/components/color-scheme-provider";
import { OnboardingModal } from "@/components/onboarding-modal";
import { AppUpdatePrompt } from "@/components/app-update-prompt";

// Moved to main.tsx for highest-level capture

/* The signed-out front page's two ways in. Both open the app itself, with the
 * onboarding pop-up over it asking for the account. */
const ENTRY_ROUTES = ["/start", "/sign-in"];

function AppLayout() {
  const { user } = useAuth();
  const [location] = useLocation();
  const isAssistedReader = location.startsWith('/r');
  const [focusedReading, setFocusedReading] = useState(false);

  // Signed out (an entry route), or an account with no language set yet.
  const showOnboarding = !user?.lastLanguage;

  // Listen for focused reading changes
  useEffect(() => {
    const savedFocusedReading = localStorage.getItem('focused-reading') === 'true';
    setFocusedReading(savedFocusedReading);

    const handleFocusedReadingChange = (event: CustomEvent) => {
      setFocusedReading(event.detail);
    };

    window.addEventListener('focusedReadingChanged', handleFocusedReadingChange as EventListener);

    return () => {
      window.removeEventListener('focusedReadingChanged', handleFocusedReadingChange as EventListener);
    };
  }, []);

  const isDocumentReader = location.startsWith('/r/read/');
  const isPreLearnResults = location.startsWith('/pre-learn/');
  const hideHeaderInFocused = isDocumentReader && focusedReading;

  const tempHideHeader = hideHeaderInFocused || isDocumentReader || isPreLearnResults;

  return (
    <>
      {showOnboarding && (
        <OnboardingModal initialAction={location === "/sign-in" ? "signin" : "signup"} />
      )}
      {/* `app-has-sidebar` is how the shell tells the reader dock where the body
          column starts (`--body-inset` in index.css). The dock is fixed to the
          viewport, so without it the dock centres on the window and sits half a
          sidebar left of the text — plain in the desktop companion's narrow
          window. It tracks the sidebar, so it is absent on the routes below
          that hide it.

          `inert` while the pop-up is up: signed out, a link tabbed to behind it
          would lead back to the front page. React 18 has no prop for it, hence
          the lowercase string attribute. */}
      <div {...(showOnboarding ? { inert: "" } : {})} className={`flex min-h-screen ${tempHideHeader ? "" : "app-has-sidebar"}`}>
        {!tempHideHeader && <Header />}
        <div className="flex-1 min-w-0">
          <main className={tempHideHeader ? "" : "p-4 sm:p-6 md:p-8"}>
            <div className={tempHideHeader ? "" : "max-w-6xl mx-auto"}>
              <Switch>
                <Route path="/" component={Dashboard} />
                {ENTRY_ROUTES.map((path) => (
                  <Route key={path} path={path}>
                    {() => (user ? <Redirect to="/" replace /> : <Dashboard />)}
                  </Route>
                ))}
                <Route path="/my-vocabulary" component={Vocabulary} />
                <Route path="/stats" component={Stats} />
                <Route path="/saved-sentences" component={SavedSentences} />
                {/* Rendered as children rather than through `component`: both
                    pages take optional props (the OCR Reader renders them in
                    its reader pane), and a router that passes its own params
                    in has nothing in common with that shape. */}
                <Route path="/quick-reader">{() => <QuickReader />}</Route>
                <Route path="/word-lookup">{() => <WordLookup />}</Route>
                {/* Comics had a library page of its own until it became a section of /r. */}
                <Route path="/comics">{() => <Redirect to="/r" replace />}</Route>
                <Route path="/comics/read/:id" component={ComicReader} />
                <Route path="/dict/:lang/:word" component={WordPage} />
                <Route path="/align-subtitles" component={AlignSubtitles} />
                <Route path="/create" component={Create} />
                <Route path="/settings" component={SettingsPage} />
                <Route path="/downloads" component={DownloadsPage} />
                <Route path="/pre-learn" component={PreLearn} />
                <Route path="/r" component={AssistedReader} />
                <Route path="/r/read/:id" component={DocumentReader} />
                <Route path="/pre-learn/:id" component={PreLearnResults} />
                <Route component={NotFound} />
              </Switch>
            </div>
          </main>
        </div>
      </div>
    </>
  );
}

function Layout() {
  const { isAuthenticated, isLoading } = useAuth();
  const [location] = useLocation();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-lg">Loading...</div>
      </div>
    );
  }

  if (!isAuthenticated && !ENTRY_ROUTES.includes(location)) {
    return <LoginPage />;
  }

  return <AppLayout />;
}

/* A word page is a link people share, so — unlike every other route but
 * /privacy and /about-me — it does not demand a session. Signed in, it is an ordinary page
 * inside the app's layout; signed out, the public shell. See pages/word.tsx. */
function WordRoute({ params }: { params: { lang: string; word: string } }) {
  const { isAuthenticated, isLoading } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-lg">Loading...</div>
      </div>
    );
  }

  return isAuthenticated ? <AppLayout /> : <PublicWordShell params={params} />;
}

function App() {
  // Clear TanStack Query cache on app start to ensure fresh data
  React.useEffect(() => {
    console.log('🚮 Clearing TanStack Query cache to prevent React error #31');
    queryClient.clear();
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <ColorSchemeProvider>
          <TooltipProvider>
            <Toaster />
            <Router>
              <Switch>
                <Route path="/privacy" component={PrivacyPage} />
                <Route path="/about-me" component={AboutMePage} />
                <Route path="/dict/:lang/:word" component={WordRoute} />
                {/* Outside the Layout on purpose: this route IS the app's
                    reader pane — a third of the window, with the host's browse
                    pane above it — so it draws its own chrome row and no
                    sidebar. A 64px icon rail in a pane this short would cost
                    the width and lead nowhere the row does not. */}
                <Route path="/ocr-reader" component={OcrReader} />
                <Route component={Layout} />
              </Switch>
              {/* Outside the routes, so it is there on the sign-in page too. */}
              <AppUpdatePrompt />
            </Router>
          </TooltipProvider>
        </ColorSchemeProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

export default App;
