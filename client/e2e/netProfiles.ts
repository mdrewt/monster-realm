// Puts a page's SpacetimeDB connection on a rig cell's link: every WebSocket the page opens is
// relayed through one pair of the link's delay lanes (scripts/net-profiles.mjs), page-to-server
// messages on `up` and server-to-page messages on `down`; `onDownlink` sees each server message
// as the down lane delivers it, with the time it does, and `onUplink` each page message as the
// page sends it. The lanes own every timer; this file wires sockets to them.
import type { Page } from '@playwright/test';
import type { ProfileLink } from '../../scripts/net-profiles.mjs';

/**
 * Routes every WebSocket of `page` whose URL matches `url` through one lane pair of `link`. When
 * either side of a socket closes, the other side is closed with the same code and reason, and a
 * message of that socket still waiting in a lane is dropped. A later socket of the page uses the
 * same pair, so its first messages are still held in order behind the dropped ones' places.
 * `onSocket` is handed, for each socket once it is connected, a function that drops it: both
 * sides closed once each, and what it still has waiting in a lane dropped.
 * Close the page before the link: a closed link's lanes refuse sends.
 */
export async function routeThroughLink(
  page: Pick<Page, 'routeWebSocket'>,
  link: Pick<ProfileLink, 'lanes'>,
  url: string | RegExp = /.*/,
  opts: {
    onDownlink?: (message: string | Buffer, atMs: number) => void;
    onUplink?: (message: string | Buffer, atMs: number) => void;
    onSocket?: (drop: () => void) => void;
  } = {},
): Promise<void> {
  const { up, down } = link.lanes();
  await page.routeWebSocket(url, (ws) => {
    const server = ws.connectToServer();
    let open = true;
    ws.onMessage((message) => {
      if (!open) return;
      opts.onUplink?.(message, performance.timeOrigin + performance.now());
      up.send(() => {
        if (open) server.send(message);
      });
    });
    server.onMessage((message) => {
      down.send(() => {
        if (!open) return;
        opts.onDownlink?.(message, performance.timeOrigin + performance.now());
        ws.send(message);
      });
    });
    // A side closes the other once: a close this file makes, echoed back, closes nothing more.
    ws.onClose((code, reason) => {
      if (!open) return;
      open = false;
      server.close({ code, reason });
    });
    server.onClose((code, reason) => {
      if (!open) return;
      open = false;
      ws.close({ code, reason });
    });
    opts.onSocket?.(() => {
      if (!open) return;
      open = false;
      ws.close();
      server.close();
    });
  });
}
