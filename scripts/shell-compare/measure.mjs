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
    label: { type: 'string' },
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
  browserArgs: options['browser-arg'],
  storedAddress: options['stored-address'],
  machine: platform.machine,
};
let driver;

/** While a person uses the desk a start would take their keyboard, and their work would be in
 *  its figures: the cursor and the window in front must stay as they are for five seconds. */
async function requireFreeDesk() {
  if (platform.desk === undefined) return undefined;
  const before = await platform.desk();
  await sleep(5000);
  const after = await platform.desk();
  if (before.cursor !== after.cursor || before.foreground !== after.foreground) {
    throw new Error('the desk is in use: the cursor or the window in front changed');
  }
  return before;
}

try {
  const desk = await requireFreeDesk();
  if (platform.steam !== undefined) row.steam = await platform.steam();
  mkdirSync(options['data-dir'], { recursive: true });

  // The debugging port is a measurement's: Electron takes it as a switch, WebView2 from the
  // variable it reads, and neither app opens it itself.
  const browserArgs = options['browser-arg'];
  const appArgs = [...options.arg, `--user-data-dir=${options['data-dir']}`];
  const charactersBefore = (
    await sqlRows(options.server, options.database, 'SELECT * FROM character')
  ).length;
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
  await until(
    async () =>
      (await sqlRows(options.server, options.database, 'SELECT * FROM player')).some(
        (player) => player[3] === true,
      ),
    30_000,
    'the server holds the player',
  );
  row.joinToPlayerRowMs = Date.now() - joinAt;
  // Which player the server holds: the last eight hex digits of its identity, enough to see
  // that a later start on the same profile directory is the same player.
  const online = (await sqlRows(options.server, options.database, 'SELECT * FROM player')).filter(
    (player) => player[3] === true,
  );
  row.playersOnline = online.length;
  row.identity = String(online[0]?.[0]?.[0] ?? '').slice(-8);
  const ownEntity = online[0]?.[1];
  row.startToFirstFrameMs = row.startToLauncherPaintMs + row.joinToGamePaintMs;

  // The window in front, where a player has it, then time for the world to settle.
  if (platform.windows !== undefined) {
    const visible = (await platform.windows()).filter(
      (window) => window.visible && window.title === 'Monster Realm',
    );
    row.windows = (await platform.windows()).map(({ handle: _handle, pid: _pid, ...rest }) => rest);
    const gameWindow = visible.find((window) => !/Overlay/.test(window.class));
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
    row.windowInFront = await platform.focus(row.gameWindowHandle);
    await platform.click(rect[0] + Math.round(rect[2] / 2), rect[1] + Math.round(rect[3] / 2));
    await sleep(600);
    await platform.capture(row.gameWindowHandle, shot('a'));
    await game.evaluate(RESET_FRAMES);
    row.overlayKeysAccepted = await platform.shiftTab();
    await sleep(4000);
    await platform.capture(row.gameWindowHandle, shot('b'));
    row.overlayFramesWhileOpen = (await game.evaluate(READ_FRAMES)).length;
    row.overlayOpened = await platform.difference(shot('a'), shot('b'));
    row.overlayForegroundClass = (await platform.desk()).foregroundClass;
    await platform.shiftTab();
    await sleep(2000);
    await platform.capture(row.gameWindowHandle, shot('c'));
    row.overlayClosed = await platform.difference(shot('a'), shot('c'));
    row.steamAfter = await platform.steam();
  }
  delete row.gameWindowHandle;

  // Ask each window to close as its title bar would, and see whether the app ends by itself.
  if (platform.closeWindow !== undefined) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const open = (await platform.windows()).filter(
        (window) => window.visible && window.title === 'Monster Realm',
      );
      if (open.length === 0) break;
      for (const window of open) await platform.closeWindow(window.handle);
      await sleep(1500);
    }
    row.exitedByItself = (await platform.sample()).processes.length === 0;
    if (desk !== undefined) {
      const [x, y] = desk.cursor.split(',').map(Number);
      await platform.moveCursor(x, y);
    }
  }
} catch (error) {
  row.error = String(error?.message ?? error);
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
