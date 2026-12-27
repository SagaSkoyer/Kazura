import { useState } from "react";
import { useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue, softSelectContent, softSelectTrigger } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { Languages, Loader2 } from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";

export default function Create() {
  const [title, setTitle] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [translationMode, setTranslationMode] = useState<"beginner" | "advanced">("beginner");
  const [isTranslating, setIsTranslating] = useState(false);
  const { toast } = useToast();
  const { user } = useAuth();
  const [, navigate] = useLocation();

  if (!user) {
    return <p className="text-sm text-muted-foreground">Please log in to access translation learning.</p>;
  }

  const handleSubmit = async () => {
    if (!title.trim() || !sourceText.trim()) {
      toast({
        title: "Required fields",
        description: "Please enter both a title and some text.",
        variant: "destructive",
      });
      return;
    }

    setIsTranslating(true);

    const selectedLanguage = (user as any).lastLanguage || 'Japanese';

    try {
      // Step 1: Translate the pasted text into the study language. No source
      // language is sent — the box takes whatever the learner pasted.
      const translationResponse = await fetch('/api/translate-to-language', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: sourceText, targetLanguage: selectedLanguage, mode: translationMode }),
      });

      if (!translationResponse.ok) {
        throw new Error('Translation failed');
      }

      const { translation } = await translationResponse.json();

      // Step 2: Create document from translation
      const documentResponse = await fetch('/api/documents/create-from-text', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: title.trim(),
          content: translation,
          userId: user.id,
          language: selectedLanguage,
        }),
      });

      if (!documentResponse.ok) {
        throw new Error('Failed to create document');
      }

      const { document } = await documentResponse.json();

      toast({
        title: "Translation complete!",
        description: `Your text has been translated to ${selectedLanguage} and added to the Assisted Reader.`,
      });

      // Step 3: Go to the new document in the reader
      navigate(`/r/read/${document.id}`);

    } catch (error) {
      console.error('Translation error:', error);
      toast({
        title: "Translation failed",
        description: error instanceof Error ? error.message : "An unexpected error occurred",
        variant: "destructive",
      });
    } finally {
      setIsTranslating(false);
    }
  };

  return (
    <div className="space-y-4 max-w-4xl mx-auto">
      {/* Width matches Quick Reader and the Library so the edge margins agree across pages */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <Languages className="h-5 w-5 text-primary" />
          <h2 className="text-2xl font-semibold leading-none tracking-tight">Create Material</h2>
        </div>
        <p className="text-sm text-muted-foreground">
          Paste any article and we'll translate and grade it into reader-ready study material.
        </p>
      </section>

      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="title">Title</Label>
          <Input
            id="title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Enter a title for your translation"
            className="border-ui-border-soft"
            disabled={isTranslating}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="source-text">Text</Label>
          <Textarea
            id="source-text"
            value={sourceText}
            onChange={(e) => setSourceText(e.target.value)}
            placeholder="Paste the text you want to read here..."
            className="min-h-[200px] border-ui-border-soft"
            disabled={isTranslating}
          />
        </div>

        <div className="flex flex-wrap justify-end items-center gap-3 pt-4">
          <Select
            value={translationMode}
            onValueChange={(value: "beginner" | "advanced") => setTranslationMode(value)}
            disabled={isTranslating}
          >
            <SelectTrigger className={`w-full sm:w-64 ${softSelectTrigger}`}>
              <SelectValue placeholder="Select translation mode" />
            </SelectTrigger>
            <SelectContent className={softSelectContent}>
              <SelectItem value="beginner">Beginner (simplify language)</SelectItem>
              <SelectItem value="advanced">Intermediate+ (advanced language)</SelectItem>
            </SelectContent>
          </Select>

          {/* Soft, same as the Quick Reader's Parse button: this is the
              page's primary action and it greys out the same way when there is
              nothing to translate yet. Keep the two in step. */}
          <Button
            variant="soft"
            className="w-full sm:w-auto"
            onClick={handleSubmit}
            disabled={isTranslating || !title.trim() || !sourceText.trim()}
          >
            {isTranslating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Translating...
              </>
            ) : (
              "Translate & Create Document"
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}
