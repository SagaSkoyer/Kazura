import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { ArrowLeft } from 'lucide-react';

/** The full-screen shell of a page of prose that opens without sign-in and
 *  draws no sidebar: /privacy and /about-me. The way back sits below the text. */
export function StaticPage({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-screen bg-background text-foreground">
      <div className="mx-auto w-full max-w-3xl space-y-8 px-6 py-10">
        {children}
        <Link
          href="/"
          className="inline-flex items-center gap-2 py-1.5 text-sm text-muted-foreground transition hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          Back
        </Link>
      </div>
    </main>
  );
}
