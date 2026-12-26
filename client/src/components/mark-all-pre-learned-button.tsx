import { Button } from "@/components/ui/button";
import { Sparkles } from "lucide-react";

interface Props {
  onClick: () => void;
  /** True while the mark-all request is in flight (the button disables, the icon does not change). */
  marking: boolean;
  /** Disabled when marking is in flight or there are no unset words left to mark. */
  disabled?: boolean;
  className?: string;
}

/**
 * The "Mark All Pre-Learned" button, rendered once on the pre-learn results
 * page, directly under Export on the sentence step. It deliberately does NOT
 * appear in the export-complete dialog as well: two copies of one control had
 * the user pressing it twice or hunting for it in the dialog, and the page's
 * copy is reachable whether or not the export ran. The mark-all logic lives in
 * the parent and is passed in via `onClick`.
 *
 * The icon is the spark on every state, in flight included: it deliberately
 * does NOT swap to the swinging pickaxe the export buttons use. Those buttons
 * build a deck and the swing is the build; this one only flips a status, and
 * the pickaxe read as a different action starting.
 */
export function MarkAllPreLearnedButton({ onClick, marking, disabled, className }: Props) {
  return (
    <Button
      variant="outline"
      onClick={onClick}
      disabled={disabled ?? marking}
      title="Only sets Pre-Learned for words that have no current status"
      size="sm"
      className={className}
    >
      <Sparkles className="h-4 w-4 mr-2" />
      Mark All Pre-Learned
    </Button>
  );
}
