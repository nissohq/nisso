import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { DEV_CSP, STRICT_CSP } from "./src/shared/csp";
import { engineTestBuildFromEnv } from "./scripts/engine/test-build.mjs";

function csp(): Plugin {
  let serve = false;
  return {
    name: "nisso-csp",
    configResolved(c) {
      serve = c.command === "serve";
    },
    transformIndexHtml: {
      order: "post",
      // The bridge sends the phone entry's CSP as a header; only index.html gets the meta.
      handler: (_html, ctx) =>
        !/[\\/]index\.html$/.test(ctx.filename)
          ? []
          : [
              {
                tag: "meta",
                attrs: {
                  "http-equiv": "Content-Security-Policy",
                  content: serve ? DEV_CSP : STRICT_CSP,
                },
                injectTo: "head-prepend",
              },
            ],
    },
  };
}

const MOBILE_FILES: Record<string, string> = {
  "manifest.webmanifest": "src/renderer/mobile/manifest.webmanifest",
  "sw.js": "src/renderer/mobile/sw.js",
  "icons/icon-180.png": "src/renderer/mobile/icons/icon-180.png",
  "icons/icon-192.png": "src/renderer/mobile/icons/icon-192.png",
  "icons/icon-512.png": "src/renderer/mobile/icons/icon-512.png",
  "icons/icon-512-maskable.png": "src/renderer/mobile/icons/icon-512-maskable.png",
};

/** Emits the PWA files at the site root (the service worker needs scope /) and links them from mobile.html. */
function mobilePwa(): Plugin {
  return {
    name: "nisso-mobile-pwa",
    apply: "build",
    generateBundle() {
      // The public tree's favicon (the export writes it; the private tree has none).
      const favicons = Object.fromEntries(
        ["favicon.ico", "favicon.svg"]
          .map((f): [string, string] => [f, `src/renderer/mobile/icons/${f}`])
          .filter(([, src]) => existsSync(resolve(src))),
      );
      for (const [fileName, src] of Object.entries({ ...MOBILE_FILES, ...favicons })) {
        this.emitFile({
          type: "asset",
          fileName,
          source: readFileSync(resolve(src)),
        });
      }
    },
    transformIndexHtml: {
      handler: (_html, ctx) =>
        /[\\/]mobile\.html$/.test(ctx.filename)
          ? [
              {
                tag: "link",
                attrs: { rel: "manifest", href: "/manifest.webmanifest" },
                injectTo: "head",
              },
              {
                tag: "link",
                attrs: { rel: "apple-touch-icon", href: "/icons/icon-180.png" },
                injectTo: "head",
              },
            ]
          : [],
    },
  };
}

export default defineConfig({
  main: {
    // The coexistence test build's engine overrides (src/main/engine/test-build.ts): null unless ENGINE_TEST_BUILD is set.
    define: {
      __ENGINE_TEST_BUILD__: JSON.stringify(engineTestBuildFromEnv(process.env)),
      // The app version the sync tells the other machine (src/shared/app-version.ts).
      __NISSO_APP_VERSION__: JSON.stringify(process.env.npm_package_version ?? JSON.parse(readFileSync(resolve("package.json"), "utf8")).version),
    },
    build: {
      rollupOptions: {
        // The dictation worker is a process of its own, found beside index.js (src/core/dictation/node-fork.ts).
        input: { index: resolve("src/main/index.ts"), "dictation-worker": resolve("src/core/dictation/worker.ts") },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        // The second is the VPS's page's (src/preload/vps-view.ts): the two must share no chunk.
        input: { index: resolve("src/preload/index.ts"), "vps-view": resolve("src/preload/vps-view.ts") },
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    resolve: { alias: { "@shared": resolve("src/shared") } },
    build: {
      rollupOptions: {
        input: {
          index: resolve("src/renderer/index.html"),
          mobile: resolve("src/renderer/mobile.html"),
          // The same interface as index.html, served by a VPS to the Mac app (src/renderer/desk/main.tsx).
          desktop: resolve("src/renderer/desktop.html"),
        },
      },
    },
    plugins: [react(), tailwindcss(), csp(), mobilePwa()],
  },
});
