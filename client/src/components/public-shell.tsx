import type { ReactNode } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import bookLogoCream from "@assets/kazura-book-logo-cream.png";

/** What a signed-out visitor sees around a page that is also part of the app
 *  (/dict/… and /downloads): the brand block, and a Sign in that opens the app's
 *  own sign-in page (`/sign-in`). `center` is an optional control between them. */
export function PublicShell({ center, children }: { center?: ReactNode; children: ReactNode }) {
  const [, navigate] = useLocation();

  return (
    <div className="min-h-screen">
      {/* Equal side columns keep the centre control centred on the window; on a
          phone it takes a row of its own under the brand and Sign in. */}
      <header className="grid grid-cols-2 items-center gap-3 bg-sidebar px-4 py-3 text-sidebar-foreground md:grid-cols-[1fr_minmax(0,28rem)_1fr]">
        <a href="/" className="flex items-center gap-3 justify-self-start">
          <img src={bookLogoCream} alt="Kazura" className="sidebar-brand-mark h-8 w-8 object-contain" />
          <span className="font-serif text-lg font-semibold text-[var(--sidebar-brand)]">Kazura</span>
        </a>
        <Button size="sm" variant="soft" className="justify-self-end md:col-start-3" onClick={() => navigate("/sign-in")}>
          Sign in
        </Button>
        {center && (
          <div className="col-span-2 md:col-span-1 md:col-start-2 md:row-start-1">{center}</div>
        )}
      </header>
      <main className="p-4 sm:p-6 md:p-8">{children}</main>
    </div>
  );
}
