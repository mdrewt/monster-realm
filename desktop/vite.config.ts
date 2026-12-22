import { defineConfig } from 'vite';

// The launcher page (the address form), built to launcher/dist, which the shell serves on its
// launcher scheme under `launcher_policy()`: script and style from the page's own origin only.
export default defineConfig({
  root: 'launcher',
  build: { outDir: 'dist', emptyOutDir: true, modulePreload: { polyfill: false } },
});
