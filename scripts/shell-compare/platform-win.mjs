// The Windows platform of scripts/shell-compare: win/helper.ps1 behind promises. The helper
// keeps the app's process tree in a job object, so the caps of a profile, the CPU time and the
// peak memory are the kernel's, and ending a run ends exactly that tree.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('./win/helper.ps1', import.meta.url));
const CALL_TIMEOUT_MS = 60_000;

/** Quote one argument for a Windows command line. */
export function quoteArg(arg) {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * The job caps of a profile on a machine with `logicalProcessors`: an affinity mask over the
 * profile's processors, a hard CPU rate in hundredths of a percent of the whole machine, and a
 * commit limit. 0 means no cap.
 */
export function jobCaps(profile, logicalProcessors) {
  const processors = profile.processors ?? [];
  let affinity = 0n;
  for (const index of processors) {
    if (index >= logicalProcessors) {
      throw new Error(`the profile names processor ${index}; the machine has ${logicalProcessors}`);
    }
    affinity |= 1n << BigInt(index);
  }
  const share = profile.cpuShareOfProcessors;
  const cpuRate =
    share === undefined ? 0 : Math.round((10_000 * share * processors.length) / logicalProcessors);
  return { affinity: affinity.toString(), cpuRate, memoryBytes: profile.memoryBytes ?? 0 };
}

/** Start the helper and answer the platform once it is ready. */
export async function windowsPlatform() {
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HELPER],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  let ready;
  const whenReady = new Promise((resolve, reject) => {
    ready = resolve;
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the helper exited with ${code}`)));
  });
  lines.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.ready) return ready();
    const waiting = pending.get(message.id);
    if (waiting === undefined) return;
    pending.delete(message.id);
    if (message.ok) waiting.resolve(message.value);
    else waiting.reject(new Error(`helper ${waiting.cmd}: ${message.error}`));
  });
  const call = (cmd, args = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      // A helper that never answers must not hold a start open with the app running.
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`helper ${cmd}: no answer within ${CALL_TIMEOUT_MS} ms`));
      }, CALL_TIMEOUT_MS);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        cmd,
      });
      child.stdin.write(`${JSON.stringify({ id, cmd, ...args })}\n`);
    });
  await whenReady;
  const machine = await call('machine');
  // The cycles each process of the tree had run for when last read. A process that has ended
  // keeps its last reading, so the tree's total never falls.
  const cycles = new Map();

  return {
    name: 'windows',
    machine,
    steam: () => call('steam'),
    desk: () => call('desk'),
    moveCursor: (x, y) => call('cursor', { x, y }),
    /**
     * Start `argv` in a new job with the profile's caps; `{ pid, startedAtMs, capsApplied }`,
     * `capsApplied` saying whether the job, read back, holds exactly the caps asked for.
     */
    start: async ({ argv, cwd, env = {}, profile }) => {
      const caps = jobCaps(profile, machine.logicalProcessors);
      const started = await call('start', {
        commandLine: argv.map(quoteArg).join(' '),
        cwd,
        env,
        ...caps,
      });
      return {
        pid: started.pid,
        startedAtMs: started.startedAtMs,
        capsApplied:
          started.affinity === caps.affinity &&
          started.cpuRate === caps.cpuRate &&
          started.memoryBytes === caps.memoryBytes,
      };
    },
    /** CPU time and peak memory of the tree from the job, and each live process's memory. */
    sample: async () => {
      const raw = await call('sample');
      for (const row of raw.processes ?? []) {
        if (row.cycles != null) cycles.set(row.pid, BigInt(row.cycles));
      }
      let total = 0n;
      for (const count of cycles.values()) total += count;
      return {
        atMs: raw.atMs,
        // CPU time from the cycles the tree's threads ran for, which the kernel charges at each
        // context switch.
        cpuMs: Number((total * 1_000_000n) / BigInt(machine.cyclesPerSecond)) / 1000,
        // The job's own CPU time, charged a clock tick at a time: kept beside it.
        accountedCpuMs: raw.cpuMs,
        // The most the tree has had committed at once, by the job's own count.
        peakBytes: raw.peakJobMemoryBytes,
        // Private working set: the physical memory no other program shares, which is what Task
        // Manager shows as a process's memory.
        memoryBytes: raw.privateWorkingSet,
        workingSetBytes: raw.workingSet,
        commitBytes: raw.privateBytes,
        memoryUnread: raw.memoryUnread,
        processes: (raw.processes ?? []).map((row) => ({
          pid: row.pid,
          name: row.name,
          role: row.role,
          memoryBytes: row.privateWorkingSet,
          workingSetBytes: row.workingSet,
          commitBytes: row.privateBytes,
        })),
      };
    },
    windows: async () => (await call('windows')).windows ?? [],
    modules: async () => (await call('modules')).processes ?? [],
    focus: async (handle) => (await call('focus', { handle })).inFront,
    /** Shift+Tab to the window in front; how many of its four events were sent (0 when the
     *  window in front is not the app's). */
    shiftTab: async () => (await call('shiftTab')).accepted,
    /** A click at a screen point; how many of its two events were sent (0 as above). */
    click: async (x, y) => (await call('click', { x, y })).accepted,
    /** The window as the desktop shows it; `client` keeps its client area alone, unscaled. */
    capture: (handle, file, { client = false } = {}) => call('capture', { handle, file, client }),
    difference: async (a, b) => (await call('diff', { a, b })).difference,
    closeWindow: (handle) => call('close', { handle }),
    /** End every process still in the job. */
    end: async () => {
      cycles.clear();
      return call('end');
    },
    /** Stop the helper itself. */
    dispose: async () => {
      child.stdin.end();
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}
