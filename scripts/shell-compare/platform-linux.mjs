// The Linux platform of scripts/shell-compare: the app's process tree in a systemd user scope of
// its own, so the caps of a profile and the CPU time and peak memory are the kernel's (cgroup
// v2), and ending a run ends exactly that tree. Needs a systemd user manager with the cpu, cpuset
// and memory controllers delegated (`XDG_RUNTIME_DIR` set).

import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Quote one word for `sh`. */
const shellQuote = (word) => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * The scope properties of a profile: the processors the tree may run on, its CPU time as a
 * percentage of one processor, and the most memory it may hold. An absent cap adds no property.
 */
export function scopeProperties(profile) {
  const properties = [];
  const processors = profile.processors ?? [];
  if (processors.length > 0) properties.push(`AllowedCPUs=${processors.join(',')}`);
  if (profile.cpuShareOfProcessors !== undefined) {
    properties.push(
      `CPUQuota=${Math.round(100 * profile.cpuShareOfProcessors * processors.length)}%`,
    );
  }
  if (profile.memoryBytes !== undefined) {
    properties.push(`MemoryMax=${profile.memoryBytes}`, 'MemorySwapMax=0');
  }
  return properties;
}

/** `0-3,8` as the processors it names. */
const processorList = (text) =>
  text
    .trim()
    .split(',')
    .filter(Boolean)
    .flatMap((part) => {
      const [from, to = from] = part.split('-').map(Number);
      return Array.from({ length: to - from + 1 }, (_unused, index) => from + index);
    });

/**
 * Whether a tree holds exactly a profile's caps. `read(name)` gives a file of its cgroup (`null`
 * for one that is absent); `allowed` is each live process's own list of the processors it may
 * run on. The processors hold when the cgroup's cpuset names them or, where the cpuset
 * controller is not delegated to the scope, when every process's own list does.
 */
export function capsHeld(profile, read, allowed) {
  const processors = profile.processors ?? [];
  if (processors.length > 0) {
    const same = (text) => processorList(text).join() === processors.join();
    const effective = read('cpuset.cpus.effective');
    const byCpuset = effective !== null && same(effective);
    if (!byCpuset && !(allowed.length > 0 && allowed.every(same))) return false;
  }
  const [quota, period] = (read('cpu.max') ?? 'max 100000').trim().split(' ');
  if (profile.cpuShareOfProcessors === undefined) {
    if (quota !== 'max') return false;
  } else if (
    Math.round((100 * Number(quota)) / Number(period)) !==
    Math.round(100 * profile.cpuShareOfProcessors * processors.length)
  ) {
    return false;
  }
  const memory = (read('memory.max') ?? 'max').trim();
  return profile.memoryBytes === undefined
    ? memory === 'max'
    : Number(memory) === profile.memoryBytes;
}

function field(text, name) {
  const match = new RegExp(`^${name}:?\\s+(\\d+)`, 'm').exec(text);
  return match === null ? 0 : Number(match[1]);
}

export async function linuxPlatform() {
  const machine = {
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalProcessors: cpus().length,
    memoryBytes: totalmem(),
    os: readFileSync('/proc/version', 'utf8').trim(),
    gpus: [],
    displays: [
      `DISPLAY=${process.env.DISPLAY ?? ''} WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY ?? ''}`,
    ],
  };
  let unit;
  let current;
  let cgroup;
  const scratch = mkdtempSync(join(tmpdir(), 'mr-shell-compare-'));

  const wrapped = (argv, profile) => {
    current = profile;
    unit = `mr-shell-compare-${process.pid}-${Date.now()}.scope`;
    return [
      'systemd-run',
      '--user',
      '--scope',
      '--quiet',
      `--unit=${unit}`,
      ...scopeProperties(profile).flatMap((property) => ['-p', property]),
      '--',
      // The processors are set on the app's first process too, which every later one inherits:
      // the scope's own cpuset holds only where that controller is delegated to it.
      ...((profile.processors ?? []).length > 0
        ? ['taskset', '-c', profile.processors.join(',')]
        : []),
      ...argv,
    ];
  };
  const adopt = async () => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const path = execFileSync(
        'systemctl',
        ['--user', 'show', '-p', 'ControlGroup', '--value', unit],
        {
          encoding: 'utf8',
        },
      ).trim();
      if (path !== '') {
        cgroup = join('/sys/fs/cgroup', path);
        return;
      }
      if (Date.now() > deadline) throw new Error(`the scope ${unit} never appeared`);
      await sleep(20);
    }
  };
  const read = (name) => readFileSync(join(cgroup, name), 'utf8');

  return {
    name: 'linux',
    machine,
    /** Start `argv` in a new scope with the profile's caps; `{ pid, startedAtMs }`. Each sample
     *  says whether the scope holds those caps (`capsApplied`). */
    start: async ({ argv, cwd, env = {}, profile }) => {
      const command = wrapped(argv, profile);
      const startedAtMs = Date.now();
      const child = spawn(command[0], command.slice(1), {
        cwd,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      await adopt();
      return { pid: child.pid, startedAtMs };
    },
    /**
     * For an app another program starts (WebKit's driver): a script that notes the time and
     * becomes the app in a new scope. `started()` waits for the scope and answers as `start`.
     */
    script: ({ argv, env = {}, profile }) => {
      const stamp = join(scratch, 'started-at');
      const file = join(scratch, 'start-app.sh');
      const exports = Object.entries(env).map(
        ([name, value]) => `export ${name}=${shellQuote(value)}`,
      );
      const command = wrapped(argv, profile).map(shellQuote).join(' ');
      writeFileSync(
        file,
        [
          '#!/bin/sh',
          ...exports,
          `date +%s%3N > ${shellQuote(stamp)}`,
          `exec ${command} "$@"`,
          '',
        ].join('\n'),
      );
      chmodSync(file, 0o755);
      return {
        file,
        started: async () => {
          await adopt();
          return { pid: null, startedAtMs: Number(readFileSync(stamp, 'utf8').trim()) };
        },
      };
    },
    /** CPU time and peak memory of the tree from its cgroup, and each live process's memory. */
    sample: async () => {
      const atMs = Date.now();
      const cpuMs = field(read('cpu.stat'), 'usage_usec') / 1000;
      const processes = [];
      const allowed = [];
      for (const pid of read('cgroup.procs').split('\n').filter(Boolean)) {
        try {
          const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
          const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
          allowed.push(
            /^Cpus_allowed_list:\s*(\S+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ??
              '',
          );
          processes.push({
            pid: Number(pid),
            name: args[0].split('/').pop(),
            role: /--type=([a-z-]+)/.exec(args.join(' '))?.[1] ?? 'main',
            memoryBytes: 1024 * field(rollup, 'Pss'),
            workingSetBytes: 1024 * field(rollup, 'Rss'),
            commitBytes: null,
          });
        } catch {
          // The process ended between the listing and the read.
        }
      }
      const sum = (key) => processes.reduce((total, row) => total + row[key], 0);
      return {
        atMs,
        cpuMs,
        peakBytes: Number(read('memory.peak')),
        // Proportional set size: each shared page counted by the share of it this tree maps.
        memoryBytes: sum('memoryBytes'),
        workingSetBytes: sum('workingSetBytes'),
        commitBytes: null,
        capsApplied: capsHeld(
          current,
          (name) => (existsSync(join(cgroup, name)) ? read(name) : null),
          allowed,
        ),
        // Absent where the cpuset controller is not delegated to the scope: the cap is then not applied.
        effectiveProcessors: existsSync(join(cgroup, 'cpuset.cpus.effective'))
          ? read('cpuset.cpus.effective').trim()
          : null,
        processes,
      };
    },
    /** End every process still in the scope. */
    end: async () => {
      if (unit === undefined) return;
      try {
        execFileSync('systemctl', ['--user', 'kill', '--signal=SIGKILL', unit], {
          stdio: 'ignore',
        });
      } catch {
        // The scope went with its last process.
      }
      unit = undefined;
    },
    dispose: async () => undefined,
  };
}
