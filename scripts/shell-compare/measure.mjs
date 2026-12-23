// One start of one desktop app, measured: start to first frame, the game page's frame time over
// a walk in the zone a new character starts in, the CPU time and memory of the app's whole
// process tree, and what the page and the browser say of where they draw. Appends one JSON row to
// the file `--out` names. README.md has the whole procedure and what each field means.
//
//   node measure.mjs --shell electron --exe <app> [--arg <first argument>]... --profile low-end \
//     --data-dir <profile directory> --out rows.jsonl --label e01

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { cdpDriver } from './cdp.mjs';
import {
  FIRST_PAINT,
  LAUNCHER_FOCUS,
  LAUNCHER_STATUS,
  PAGE_FACTS,
  pageOrigins,
  READ_FRAMES,
  RESET_FRAMES,
  START_FRAMES,
} from './page.mjs';
import { profileNamed } from './profiles.mjs';
import { cpuPercent, frameSummary, median } from './stats.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(read, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs} ms`);
    await sleep(25);
  }
}

/** A window of the app a player sees: visible, with a client area. */
const shown = (window) => {
  const [, , width, height] = window.client.split(',').map(Number);
  return window.visible && width > 0 && height > 0;
};

/** The window the game is drawn in: the largest one shown that is not the overlay's surface.
 *  The two apps title and class theirs differently, so neither is asked. */
function gameWindowOf(windows) {
  const area = (window) => {
    const [, , width, height] = window.client.split(',').map(Number);
    return width * height;
  };
  return windows
    .filter((window) => shown(window) && !/Overlay/.test(window.class))
    .sort((a, b) => area(b) - area(a))[0];
}

/** Rows of a public table of the world's database, over the server's HTTP API. */
async function sqlRows(server, database, query) {
  const response = await fetch(`${server.replace(/^ws/, 'http')}/v1/database/${database}/sql`, {
    method: 'POST',
    body: query,
  });
  if (!response.ok) throw new Error(`${query}: ${response.status} ${await response.text()}`);
  return (await response.json())[0].rows;
}

const { values: options } = parseArgs({
  options: {
    shell: { type: 'string' },
    exe: { type: 'string' },
    arg: { type: 'string', multiple: true, default: [] },
    'browser-arg': { type: 'string', multiple: true, default: [] },
    profile: { type: 'string', default: 'unconstrained' },
    'data-dir': { type: 'string' },
    server: { type: 'string', default: 'ws://127.0.0.1:3961' },
    database: { type: 'string', default: 'mr-shell-compare' },
    port: { type: 'string', default: '9334' },
    seconds: { type: 'string', default: '60' },
    settle: { type: 'string', default: '8' },
    walk: { type: 'string', default: 'ArrowRight,ArrowLeft' },
    'step-ms': { type: 'string', default: '600' },
    overlay: { type: 'boolean', default: false },
    'stored-address': { type: 'boolean', default: false },
    'desk-idle-seconds': { type: 'string', default: '5' },
    label: { type: 'string' },
    variant: { type: 'string', default: 'default' },
    purpose: { type: 'string', default: 'run' },
    out: { type: 'string' },
    shots: { type: 'string' },
  },
});
for (const needed of ['shell', 'exe', 'data-dir', 'label', 'out']) {
  if (options[needed] === undefined) throw new Error(`--${needed} is required`);
}

const windows = process.platform === 'win32';
const platform = windows
  ? await (await import('./platform-win.mjs')).windowsPlatform()
  : await (await import('./platform-linux.mjs')).linuxPlatform();
const profile = profileNamed(options.profile);
const origins = pageOrigins(options.shell, platform.name);
const port = Number(options.port);
const seconds = Number(options.seconds);
const webkit = options.shell === 'tauri' && !windows;
const row = {
  label: options.label,
  shell: options.shell,
  platform: platform.name,
  profile: profile.name,
  // The name of the browser-argument set, and what the start is for: `run` (a counted run),
  // `first` (a first start on an empty profile directory), `warmup` or `probe`.
  variant: options.variant,
  purpose: options.purpose,
  browserArgs: options['browser-arg'],
  storedAddress: options['stored-address'],
  machine: platform.machine,
};
let driver;

/** While a person uses the desk a start would take their keyboard, and their work would be in
 *  its figures: the cursor and the window in front must stay as they are, read once a second,
 *  for `--desk-idle-seconds`. */
async function requireFreeDesk() {
  if (platform.desk === undefined) return;
  const before = await platform.desk();
  for (let second = 0; second < Number(options['desk-idle-seconds']); second++) {
    await sleep(1000);
    const now = await platform.desk();
    if (before.cursor !== now.cursor || before.foreground !== now.foreground) {
      throw new Error('the desk is in use: the cursor or the window in front changed');
    }
  }
}

try {
  await requireFreeDesk();
  if (platform.steam !== undefined) {
    row.steam = await platform.steam();
    row.steamSignedIn = row.steam.signedIn === true;
  }
  mkdirSync(options['data-dir'], { recursive: true });

  // The debugging port is a measurement's: Electron takes it as a switch, WebView2 from the
  // variable it reads, and neither app opens it itself.
  const browserArgs = options['browser-arg'];
  const appArgs = [...options.arg, `--user-data-dir=${options['data-dir']}`];
  const charactersBefore = (
    await sqlRows(options.server, options.database, 'SELECT * FROM character')
  ).length;
  // The player this start reads on the server must be its own: nobody is online before it.
  const onlinePlayers = async () =>
    (await sqlRows(options.server, options.database, 'SELECT * FROM player')).filter(
      (player) => player[3] === true,
    );
  if ((await onlinePlayers()).length > 0) throw new Error('a player is online before the start');
  if (!webkit) {
    // An app left from an earlier start would answer on the port in place of this one.
    const taken = await fetch(`http://127.0.0.1:${port}/json/version`).then(
      () => true,
      () => false,
    );
    if (taken) throw new Error(`the debugging port ${port} already answers`);
  }
  let started;
  if (webkit) {
    const { webDriver } = await import('./webdriver.mjs');
    const script = platform.script({ argv: [options.exe], profile });
    driver = await webDriver(script.file, appArgs, origins);
    started = await script.started();
  } else {
    const env = {};
    if (options.shell === 'electron')
      appArgs.push(`--remote-debugging-port=${port}`, ...browserArgs);
    else
      env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = [
        `--remote-debugging-port=${port}`,
        ...browserArgs,
      ].join(' ');
    started = await platform.start({
      argv: [options.exe, ...appArgs],
      cwd: dirname(options.exe),
      env,
      profile,
    });
    driver = cdpDriver(port, origins);
  }
  row.startedAtMs = started.startedAtMs;
  if (started.capsApplied !== undefined) row.capsApplied = started.capsApplied;

  // The launcher: when it first painted, then the address, typed as a player would or taken
  // from the list the launcher keeps.
  const launcher = await driver.page('launcher', 60_000);
  const launcherPaintAt = await until(
    () => launcher.evaluate(FIRST_PAINT).catch(() => null),
    30_000,
    'the launcher painted',
  );
  row.startToLauncherPaintMs = launcherPaintAt - started.startedAtMs;
  await until(
    async () => (await launcher.evaluate(LAUNCHER_FOCUS)) === 'uri',
    15_000,
    'the address field has the focus',
  );
  if (options['stored-address']) {
    await launcher.keyDown('ArrowUp');
    await launcher.keyUp('ArrowUp');
  } else {
    await launcher.type(options.server);
    await launcher.keyDown('ArrowDown');
    await launcher.keyUp('ArrowDown');
    await launcher.type(options.database);
  }
  const joinAt = Date.now();
  await launcher.keyDown('Enter');
  await launcher.keyUp('Enter').catch(() => undefined);

  // The game page: its first paint, and the moment the server holds the player's row.
  const game = await driver.page('game', 60_000).catch(async (error) => {
    throw new Error(
      `${error.message}; the launcher says ${JSON.stringify(await launcher.evaluate(LAUNCHER_STATUS).catch(() => '?'))}`,
    );
  });
  await game.evaluate(START_FRAMES);
  const gamePaintAt = await until(
    () => game.evaluate(FIRST_PAINT),
    30_000,
    'the game page painted',
  );
  row.joinToGamePaintMs = gamePaintAt - joinAt;
  // Again in the page that painted: the first call may have reached the document it replaced.
  await game.evaluate(START_FRAMES);
  await until(
    async () => (await onlinePlayers()).length > 0,
    30_000,
    'the server holds the player',
  );
  row.joinToPlayerRowMs = Date.now() - joinAt;
  // Which player the server holds: the last eight hex digits of its identity, enough to see
  // that a later start on the same profile directory is the same player.
  const online = await onlinePlayers();
  row.playersOnline = online.length;
  row.identity = String(online[0]?.[0]?.[0] ?? '').slice(-8);
  const ownEntity = online[0]?.[1];
  row.startToFirstFrameMs = row.startToLauncherPaintMs + row.joinToGamePaintMs;

  // The window in front, where a player has it, then time for the world to settle.
  if (platform.windows !== undefined) {
    row.windows = (await platform.windows()).map(({ handle: _handle, pid: _pid, ...rest }) => rest);
    const gameWindow = gameWindowOf(await platform.windows());
    if (gameWindow !== undefined) {
      row.windowInFront = await platform.focus(gameWindow.handle);
      row.gameWindowHandle = gameWindow.handle;
    }
  }
  await sleep(1000 * Number(options.settle));
  row.page = await game.evaluate(PAGE_FACTS);
  row.gpu = await driver.gpu();
  if (platform.modules !== undefined) {
    const modules = await platform.modules();
    row.overlayModuleIn = modules.filter((p) =>
      p.modules.some((m) => m.startsWith('gameoverlayrenderer')),
    ).length;
    row.vulkanModuleIn = modules.filter((p) =>
      p.modules.some((m) => m.startsWith('vulkan')),
    ).length;
  }
  const zones = await sqlRows(options.server, options.database, 'SELECT * FROM zone_def');
  const whereIs = async () => {
    const characters = await sqlRows(options.server, options.database, 'SELECT * FROM character');
    return characters.map((c) => ({
      entity: c[0],
      zone: zones.find((z) => z[0] === c[1])?.[1] ?? c[1],
      x: c[2],
      y: c[3],
    }));
  };
  row.charactersBefore = charactersBefore;
  row.charactersAtStart = await whereIs();
  const shot = (name) => join(options.shots, `${options.label}-${name}.png`);
  if (options.shots !== undefined) {
    mkdirSync(options.shots, { recursive: true });
    writeFileSync(shot('still'), await game.screenshot());
    // What the screen shows of the game where the window is, pixel for pixel: the picture the
    // visual check compares between the apps.
    if (row.windowInFront === true) {
      await platform.capture(row.gameWindowHandle, shot('screen'), { client: true });
    }
  }
  const deskAtWindowStart = platform.desk === undefined ? undefined : await platform.desk();

  // The measured window: the walk, with the tree's CPU time and memory read at both ends and
  // its memory every ten seconds between.
  const keys = options.walk === '' ? [] : options.walk.split(',');
  const stepMs = Number(options['step-ms']);
  await game.threadSeconds();
  await game.evaluate(RESET_FRAMES);
  const threadBefore = await game.threadSeconds();
  const first = await platform.sample();
  if (first.capsApplied !== undefined) row.capsApplied = first.capsApplied;
  const memory = [first];
  // The player's own tile as the server held it at the window's ends and at each memory reading:
  // a walk shows as more than one.
  const ownTile = async () => {
    const at = (await whereIs()).find((character) => character.entity === ownEntity);
    return at === undefined ? 'gone' : `${at.x},${at.y}`;
  };
  const tiles = new Set([await ownTile()]);
  const windowEnd = first.atMs + 1000 * seconds;
  let nextMemoryAt = first.atMs + 10_000;
  let step = 0;
  while (Date.now() < windowEnd) {
    const key = keys.length === 0 ? undefined : keys[step++ % keys.length];
    if (key !== undefined) await game.keyDown(key);
    await sleep(Math.max(0, Math.min(stepMs, windowEnd - Date.now())));
    if (key !== undefined) await game.keyUp(key);
    if (Date.now() >= nextMemoryAt && Date.now() < windowEnd - 2000) {
      memory.push(await platform.sample());
      tiles.add(await ownTile());
      nextMemoryAt += 10_000;
    }
  }
  const intervals = await game.evaluate(READ_FRAMES);
  const last = await platform.sample();
  const threadAfter = await game.threadSeconds();
  memory.push(last);
  const wallMs = last.atMs - first.atMs;
  row.windowSeconds = wallMs / 1000;
  row.frames = frameSummary(intervals);
  row.cpuPercentOfOneProcessor = cpuPercent(last.cpuMs - first.cpuMs, wallMs);
  row.cpuMsPerFrame = (last.cpuMs - first.cpuMs) / row.frames.frames;
  if (last.accountedCpuMs !== undefined) {
    row.cpuPercentByJobAccounting = cpuPercent(last.accountedCpuMs - first.accountedCpuMs, wallMs);
  }
  row.memoryUnread = memory.reduce((sum, sample) => sum + (sample.memoryUnread ?? 0), 0);
  row.visibleAtWindowEnd = (await game.evaluate('document.visibilityState')) === 'visible';
  row.cpuMsStartToWindowEnd = last.cpuMs;
  row.memoryBytes = median(memory.map((sample) => sample.memoryBytes));
  row.workingSetBytes = median(memory.map((sample) => sample.workingSetBytes));
  row.commitBytes =
    last.commitBytes === null ? null : median(memory.map((sample) => sample.commitBytes));
  row.peakBytes = last.peakBytes;
  row.processes = last.processes.map(({ pid: _pid, ...rest }) => rest);
  if (last.effectiveProcessors !== undefined) row.effectiveProcessors = last.effectiveProcessors;
  if (threadBefore.task !== null && threadAfter.task !== null) {
    row.pageThreadPercent = cpuPercent(1000 * (threadAfter.task - threadBefore.task), wallMs);
    row.pageScriptPercent = cpuPercent(1000 * (threadAfter.script - threadBefore.script), wallMs);
  }
  row.charactersAtEnd = await whereIs();
  tiles.add(await ownTile());
  row.tilesSeen = [...tiles].sort();
  row.playerOnlineAtEnd = (
    await sqlRows(options.server, options.database, 'SELECT * FROM player')
  ).some((player) => player[3] === true);

  if (deskAtWindowStart !== undefined) {
    // A person back at the desk moved the cursor or brought another window forward: the row
    // says so, and the comparison leaves it out.
    const deskAtWindowEnd = await platform.desk();
    row.disturbed =
      deskAtWindowEnd.cursor !== deskAtWindowStart.cursor ||
      deskAtWindowEnd.foreground !== deskAtWindowStart.foreground;
  }
  if (options.shots !== undefined) writeFileSync(shot('walked'), await game.screenshot());

  // What follows reads the app's flows. A failure in it is the flow's, written beside the
  // figures above, which stand.
  try {
    // The client's own flows a key reaches: the menu opens on Escape and closes on Escape.
    const menuShown = `(() => { const m = document.getElementById('menu-overlay'); return m !== null && getComputedStyle(m).display !== 'none'; })()`;
    const press = async (key) => {
      await game.keyDown(key);
      await game.keyUp(key);
      await sleep(400);
    };
    row.menuShownBefore = await game.evaluate(menuShown);
    await press('Escape');
    row.menuOpensOnEscape = await game.evaluate(menuShown);
    await press('Escape');
    row.menuClosesOnEscape = !(await game.evaluate(menuShown));

    // The Steam overlay, as a player opens it: Shift+Tab, a capture of the screen, Shift+Tab.
    // The helper sends a key or a click only while the window in front is the app's.
    if (options.overlay) {
      if (
        platform.shiftTab === undefined ||
        row.gameWindowHandle === undefined ||
        options.shots === undefined
      ) {
        throw new Error('--overlay needs Windows, a game window and --shots');
      }
      const rect = (await platform.windows())
        .find((w) => w.handle === row.gameWindowHandle)
        .rect.split(',')
        .map(Number);
      const cursorBefore = (await platform.desk()).cursor;
      const clickAt = [rect[0] + Math.round(rect[2] / 2), rect[1] + Math.round(rect[3] / 2)];
      row.windowInFront = await platform.focus(row.gameWindowHandle);
      row.overlayClickAccepted = row.windowInFront ? await platform.click(...clickAt) : 0;
      if (row.overlayClickAccepted !== 2) throw new Error('the game window is not in front');
      await sleep(600);
      await platform.capture(row.gameWindowHandle, shot('a'));
      await game.evaluate(RESET_FRAMES);
      row.overlayKeysAccepted = await platform.shiftTab();
      await sleep(4000);
      await platform.capture(row.gameWindowHandle, shot('b'));
      row.overlayFramesWhileOpen = (await game.evaluate(READ_FRAMES)).length;
      row.overlayOpened = await platform.difference(shot('a'), shot('b'));
      row.overlayForegroundClass = (await platform.desk()).foregroundClass;
      row.overlayCloseKeysAccepted = await platform.shiftTab();
      await sleep(2000);
      await platform.capture(row.gameWindowHandle, shot('c'));
      row.overlayClosed = await platform.difference(shot('a'), shot('c'));
      row.steamAfter = await platform.steam();
      // The cursor goes back where it was only if it still is where the click left it: a person
      // who has moved it since keeps it.
      if ((await platform.desk()).cursor === clickAt.join(',')) {
        await platform.moveCursor(...cursorBefore.split(',').map(Number));
      }
    }

    // Ask each window to close as its title bar would, and see whether the app ends by itself
    // within ten seconds.
    if (platform.closeWindow !== undefined) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const open = (await platform.windows()).filter(shown);
        if (open.length === 0) break;
        for (const window of open) await platform.closeWindow(window.handle);
        await sleep(1500);
      }
      row.exitedByItself = false;
      for (const deadline = Date.now() + 10_000; Date.now() < deadline; await sleep(250)) {
        if ((await platform.sample()).processes.length === 0) {
          row.exitedByItself = true;
          break;
        }
      }
    }
  } catch (error) {
    row.flowError = String(error?.message ?? error);
  }
  delete row.gameWindowHandle;
} catch (error) {
  row.error = String(error?.message ?? error);
  delete row.gameWindowHandle;
} finally {
  await driver?.close().catch(() => undefined);
  await platform.end().catch(() => undefined);
  await platform.dispose();
}

mkdirSync(dirname(options.out), { recursive: true });
appendFileSync(options.out, `${JSON.stringify(row)}\n`);
console.log(
  JSON.stringify(
    row.error === undefined
      ? {
          label: row.label,
          startToFirstFrameMs: row.startToFirstFrameMs,
          frames: row.frames,
          cpu: row.cpuPercentOfOneProcessor,
          memoryMiB: row.memoryBytes / 1048576,
        }
      : { label: row.label, error: row.error },
  ),
);
process.exitCode = row.error === undefined ? 0 : 1;
