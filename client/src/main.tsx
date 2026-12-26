import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { applyReaderTextScale, loadReaderTextSize } from "./lib/reader-text-scale";

// Reader text size is device-local (localStorage), so it is readable
// synchronously and applied before the first paint — the same reason
// ColorSchemeProvider seeds its <html> class from localStorage rather than
// waiting on a preferences round-trip.
applyReaderTextScale(loadReaderTextSize());

// Fetch tracer to identify which component calls /api/documents
const originalFetch = window.fetch;
window.fetch = function(...args) {
  const url = args[0] as string;
  if (url.includes('/api/documents')) {
    console.log('🔍 FETCH TRACER: API call detected');
    console.log('📍 URL:', url);
    console.log('📋 Current location:', window.location.pathname);
    console.trace('🗂️ Call Stack:');
  }
  return originalFetch.apply(this, args);
};

createRoot(document.getElementById("root")!).render(<App />);
