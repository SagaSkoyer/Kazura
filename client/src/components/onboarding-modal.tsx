import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { SELECTABLE_LANGUAGES } from "@/lib/languages";
import { Sparkles } from "lucide-react";

interface OnboardingModalProps {
  userId: number;
  onComplete: (language: string) => void;
}

export function OnboardingModal({ userId, onComplete }: OnboardingModalProps) {
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleGetStarted = async () => {
    if (!selectedLanguage) return;

    setIsSubmitting(true);
    try {
      // Set the user's language
      await fetch(`/api/user/${userId}/language`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: selectedLanguage }),
      });

      // Dispatch event so header and reader components react
      window.dispatchEvent(new CustomEvent('languageChanged', { detail: selectedLanguage }));

      onComplete(selectedLanguage);
    } catch (error) {
      console.error('Onboarding failed:', error);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
      <Card className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border-transparent bg-background shadow-ui-elevated">
        <CardHeader className="pb-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-primary" />
            <CardTitle>Welcome to Kazura!</CardTitle>
          </div>
        </CardHeader>

        <CardContent className="space-y-6">
          {/* Language Selection */}
          <div className="space-y-3">
            <h3 className="text-lg font-semibold">What language are you studying?</h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {SELECTABLE_LANGUAGES.map((lang) => (
                <button
                  key={lang.name}
                  onClick={() => setSelectedLanguage(lang.name)}
                  className={`flex items-center gap-2 p-2.5 rounded-xl transition-colors cursor-pointer text-left ${
                    selectedLanguage === lang.name
                      ? "bg-primary font-semibold text-primary-foreground"
                      : "bg-ui-button-soft hover:bg-ui-button-soft-hover"
                  }`}
                >
                  {lang.flag}
                  <span className="text-sm">{lang.name}</span>
                </button>
              ))}
            </div>
          </div>

          {/* To Start Section */}
          <div className="space-y-2">
            <h3 className="text-lg font-semibold">To Start</h3>
            <p className="text-muted-foreground leading-relaxed">
              Our program works best when you find reading material that interests you! Don't worry about its complexity/difficulty, with our tool to assist you it's more important to find something that you <em>want</em> to read than something approachable for beginners.
            </p>
          </div>

          {/* Get Started Button */}
          <Button
            className="w-full rounded-xl"
            size="lg"
            disabled={!selectedLanguage || isSubmitting}
            onClick={handleGetStarted}
          >
            {isSubmitting ? "Setting up..." : "Get Started!"}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
