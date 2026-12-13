// A lane's vite dev server (docs/net-experiment.md, "How a stage runs"): the client's own
// config with a cache directory of the lane's own, no hot reload and no file watcher.
// `node vite-server.mjs <clientDir> <port> <cacheDir>`.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [clientDir, port, cacheDir] = process.argv.slice(2);
process.chdir(clientDir);
const entry = createRequire(join(clientDir, 'package.json')).resolve('vite');
const { createServer } = await import(pathToFileURL(entry).href);
const server = await createServer({
  root: clientDir,
  cacheDir,
  server: { port: Number(port), strictPort: true, hmr: false, watch: null },
});
await server.listen();
console.log(`vite serves ${clientDir} on ${port}`);
