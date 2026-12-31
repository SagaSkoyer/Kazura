import type { ReactNode } from "react";

/** One kind of content on the Library page: its heading over its rows. */
export function LibrarySection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="text-xl font-semibold text-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** What a section says while it has no rows. */
export function LibraryEmpty({ children }: { children: ReactNode }) {
  return <p className="py-3 text-sm text-muted-foreground">{children}</p>;
}
