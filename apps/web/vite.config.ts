import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: "autoUpdate",
      // The SPA navigation fallback must NOT swallow server routes — otherwise the
      // Google OAuth redirect (/auth/google/*), avatar images, the WebSocket, and
      // health check would be served index.html from the cache instead of hitting
      // the server. Keep them off the precache too (they're dynamic / auth'd).
      workbox: {
        navigateFallbackDenylist: [/^\/auth/, /^\/avatars/, /^\/ws/, /^\/healthz/],
        // Take control and swap to the new bundle on the very next load instead of
        // waiting for every tab to close — otherwise a deploy sits behind the
        // cached SW and users (and I, testing) keep seeing the stale build.
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
      },
      manifest: {
        name: "Kig",
        short_name: "Kig",
        description: "Private No-Limit Hold'em with friends",
        // Match the default (neon) theme so the installed-PWA splash + OS chrome
        // blend into the table instead of flashing a black frame. The live meta
        // theme-color is updated per selected theme in applyTheme().
        theme_color: "#0d1a22",
        background_color: "#0d1a22",
        display: "standalone",
        orientation: "portrait",
        icons: [
          { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any maskable" },
        ],
      },
    }),
  ],
  // In the pnpm workspace, framer-motion can resolve a second copy of React,
  // which triggers "Invalid hook call" and blanks the app. Force a single copy.
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 5173,
    proxy: {
      "/ws": { target: "ws://localhost:3000", ws: true },
      "/auth": "http://localhost:3000",
      "/avatars": "http://localhost:3000",
      "/healthz": "http://localhost:3000",
    },
  },
});
