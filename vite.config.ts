import { defineConfig } from 'vitest/config';
import { VitePWA } from 'vite-plugin-pwa';

// Production is served from https://<user>.github.io/Traffic-Sim/; dev stays at root.
export default defineConfig(({ command }) => ({
  base: command === 'build' ? '/Traffic-Sim/' : '/',
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      manifestFilename: 'manifest.webmanifest',
      manifest: false,
      includeAssets: ['apple-touch-icon.png', 'icon-192.png', 'icon-512.png'],
      workbox: { globPatterns: ['**/*.{js,css,html,png,webmanifest}'] },
    }),
  ],
  test: { include: ['tests/**/*.test.ts'] },
}));
