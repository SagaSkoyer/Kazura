import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Get current directory
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* `npm run build:app` (mode "app") is the same site, built to be carried inside
 * the desktop and Android apps. index.html takes its fonts off a CDN, and an app
 * that draws its screens from the device should not wait on that: the Google
 * Fonts link becomes the extension's own self-hosted copies of the same faces,
 * which both apps already ship and serve at APP_FONTS
 * (desktop/src/shared/site-paths.js, SiteAssets.kt). Nothing else differs, and
 * nothing in client/src may branch on the mode. */
const APP_FONTS = "/__kazura_app__/fonts";

function appShell(): Plugin {
  return {
    name: "kazura-app-shell",
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const stripped = html
          .replace(/<link[^>]+fonts\.(?:googleapis|gstatic)\.com[^>]*>\s*/g, "");
        if (/googleapis|gstatic/.test(stripped)) {
          throw new Error("build:app: index.html still loads something from a CDN");
        }
        return {
          html: stripped,
          tags: ["fonts.css", "ui.css"].map((file) => ({
            tag: "link",
            attrs: { rel: "stylesheet", href: `${APP_FONTS}/${file}` },
            injectTo: "head" as const,
          })),
        };
      },
    },
  };
}

/* The license texts are published with the site and with the copy of it inside
 * both apps. They live at the repository root, outside Vite's own root. */
function licenses(): Plugin {
  return {
    name: "kazura-licenses",
    generateBundle() {
      for (const fileName of ["LICENSE", "licenses.txt"]) {
        this.emitFile({ type: "asset", fileName, source: fs.readFileSync(path.resolve(__dirname, fileName)) });
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), licenses(), ...(mode === "app" ? [appShell()] : [])],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "client", "src"),
      "@assets": path.resolve(__dirname, "attached_assets"),
    },
  },
  root: path.resolve(__dirname, "client"),
  build: {
    outDir: path.resolve(__dirname, mode === "app" ? "dist/app" : "dist/public"),
    emptyOutDir: true,
  },
  server: {
    fs: {
      strict: false, // Allow serving files from outside the root
      allow: [".."], // Allow access to parent directory
    },
    proxy: {
      '/api': {
        target: 'http://localhost:5001',
        changeOrigin: true,
      }
    }
  },
  // @sqlite.org/sqlite-wasm locates sqlite3.wasm with
  // `new URL("sqlite3.wasm", import.meta.url)`. Dep pre-bundling rewrites the
  // module into .vite/deps/ and the wasm does not travel with it, so the URL
  // resolves to a 404 and SQLite fails to initialise. Excluding it keeps the
  // package's own directory layout intact.
  optimizeDeps: {
    exclude: ["@sqlite.org/sqlite-wasm"],
  },
  // Tell Vite where to find node_modules
  cacheDir: path.resolve(__dirname, "node_modules/.vite"),
}));