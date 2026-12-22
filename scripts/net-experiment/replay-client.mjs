// replay-client.mjs: the checkout's own client modules, loaded into node for the replay: the
// store that keeps a character's rows and move events, the resolver that draws remotes by their
// watchers, and the watcher's values.
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

register(new URL('./ts-resolve.mjs', import.meta.url));

const CLIENT_DIR = fileURLToPath(new URL('../../client', import.meta.url));

export async function loadClient(clientDir = CLIENT_DIR) {
  const load = (path) => import(pathToFileURL(`${clientDir}/src/${path}`).href);
  const [store, resolver, timeline] = await Promise.all([
    load('net/store.ts'),
    load('render/renderResolver.ts'),
    load('render/remoteTimeline.ts'),
  ]);
  return {
    AuthoritativeStore: store.AuthoritativeStore,
    RenderResolver: resolver.RenderResolver,
    walkableIn: resolver.walkableIn,
    warpIn: resolver.warpIn,
    whyRemote: resolver.whyRemote,
    WATCHER_VALUES: timeline.WATCHER_VALUES,
  };
}
