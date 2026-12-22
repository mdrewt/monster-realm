import { defineConfig } from 'vitest/config';

// The unit tests of everything TypeScript under desktop/. The Electron modules' tests load the
// wasm build of shell-core (`just desktop-test` builds it first).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['electron/src/**/*.test.ts', 'launcher/src/**/*.test.ts'],
  },
});
