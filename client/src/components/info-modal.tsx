import { createPortal } from "react-dom";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Info, X } from "lucide-react";
import { SiDiscord } from "react-icons/si";

interface InfoModalProps {
  onClose: () => void;
}

export function InfoModal({ onClose }: InfoModalProps) {
  return createPortal(
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50" onClick={onClose}>
      <Card className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border-transparent bg-background shadow-ui-elevated" onClick={(e) => e.stopPropagation()}>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-4">
          <div className="flex items-center gap-2">
            <Info className="h-5 w-5 text-primary" />
            <CardTitle>About</CardTitle>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="h-8 w-8 p-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </CardHeader>

        <CardContent className="space-y-6">
          {/* Community Section */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-semibold flex items-center gap-2">
                Join Our Community
              </h3>
              <a href="https://discord.gg/zdrGxDXgYF" target="_blank" rel="noopener noreferrer">
                <Button variant="soft" size="sm">
                  Join Community <SiDiscord className="h-3 w-3" />
                </Button>
              </a>
            </div>
            <p className="text-muted-foreground leading-relaxed">Connect with other language learners, share your progress, get study tips, and participate in discussions about learning strategies. We also keep our Discord updated with our development roadmap and upcoming planned features.</p>
          </div>

          {/* Learning Method Section */}
          <div className="space-y-3">
            <h3 className="text-lg font-semibold">Recommended Learning Method</h3>
            <p className="text-muted-foreground leading-relaxed">The most important thing is daily consistency. We would recommend a minimum of 20 minutes per day of reading for continued progression in language ability. To do this, the easiest way is to use our site to read whatever you find interesting! If you need advice or recommendations, the community on Discord can help you out.</p>
          </div>
        </CardContent>
      </Card>
    </div>,
    document.body
  );
}