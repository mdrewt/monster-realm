// The profiles a start runs under. Each is a cap the operating system applies to the app's whole
// process tree (a job object on Windows, a systemd scope on Linux); none emulates a machine: a
// capped tree still runs on this machine's processors at their own speed, and the caps withhold
// processors, CPU time and memory from it.

const GIB = 1024 * 1024 * 1024;

export const PROFILES = {
  /** No cap: the tree is only counted. */
  unconstrained: { name: 'unconstrained' },
  /**
   * Four logical processors (the two threads of two cores), a hard cap at a quarter of their
   * time (as much CPU time as one processor kept busy), and at most 1 GiB committed by all the
   * app's processes together.
   */
  'low-end': {
    name: 'low-end',
    processors: [0, 1, 2, 3],
    cpuShareOfProcessors: 0.25,
    memoryBytes: GIB,
  },
};

/** The profile named `name`; throws for a name this file does not hold. */
export function profileNamed(name) {
  const profile = PROFILES[name];
  if (profile === undefined) {
    throw new Error(`no profile ${JSON.stringify(name)}: ${Object.keys(PROFILES).join(', ')}`);
  }
  return profile;
}
