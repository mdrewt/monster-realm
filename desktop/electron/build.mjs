// Bundle the Electron app's main process and its two preloads to electron/dist as CommonJS. A
// sandboxed preload can require nothing but `electron`, so each is one file. The wasm build of
// shell-core and steamworks.js stay outside the bundle: the first reads its `.wasm` beside
// itself, the second loads a native module.
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const shared = {
  outdir: here('./dist'),
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'info',
};

await build({
  ...shared,
  entryPoints: { main: here('./src/main.ts') },
  external: ['electron', 'steamworks.js'],
  // `core.ts` resolves the wasm package from its own address, which a CommonJS bundle has only
  // as `__filename`.
  define: { 'import.meta.url': '__mrFileUrl' },
  banner: { js: "const __mrFileUrl = require('node:url').pathToFileURL(__filename).href;" },
});

// No banner: the sandbox gives a preload `electron` and no Node module.
await build({
  ...shared,
  entryPoints: {
    gamePreload: here('./src/gamePreload.ts'),
    launcherPreload: here('./src/launcherPreload.ts'),
  },
  external: ['electron'],
});
