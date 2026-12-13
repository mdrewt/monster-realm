// Types of scripts/net-profiles.mjs, for the typechecked client/e2e files that import it.

export type Direction = 'rtt' | 'up' | 'down';
export type Transform = 'scale' | 'shift' | 'stretch' | 'splice' | 'stall' | 'step';
export type Generator = 'steady' | 'heavy-tail' | 'bursty' | 'ramp' | 'loss-stall' | 'step';
export type Split = 'half' | 'up' | 'down';

export interface TraceHeader {
  format: 1;
  label: string;
  network: 'wifi' | 'hotspot' | 'loopback' | 'synthetic';
  side: 'windows' | 'wsl' | 'none';
  timeOfDay: 'peak' | 'night' | 'none';
  route: 'near' | 'cross-continent' | 'overseas' | 'local' | 'none';
  mode: 'http' | 'ws' | 'synthetic';
  direction: Direction;
  linkLoad: 'idle' | 'download' | 'upload';
  rateHz: number;
  durationMs: number;
  toolVersion: number;
  cpuBusyPct: number;
  skipped: number;
  reconnects: number;
  speedIdleMs?: number;
  speedJitterMs?: number;
  speedLoadedMs?: number;
  minRttMs?: number;
  baseMs?: number;
  split?: Split;
  sourceSha256?: string;
  source2Sha256?: string;
  transform?: Transform;
  generator?: Generator;
  params?: Record<string, number>;
  seed?: number;
}

/** [ms since start, delay in ms]. */
export type TraceRow = [number, number];

export interface Trace {
  header: TraceHeader;
  rows: TraceRow[];
}

export interface TransformSpec {
  transform: Transform;
  params: Record<string, number>;
  seed: number;
}

export interface GeneratorSpec {
  generator: Generator;
  params: Record<string, number>;
  seed: number;
  label: string;
  direction: 'up' | 'down';
  durationMs: number;
  rateHz: number;
}

export interface LaneClock {
  now?: () => number;
  setTimer?: (fn: () => void, waitMs: number) => unknown;
  clearTimer?: (timer: never) => void;
}

export interface Lane {
  /** Queues `deliver` for its delivery time, which is returned. */
  send(deliver: () => void): number;
  restart(startMs: number, offsetMs: number): void;
  pendingUntil(): number;
  close(): void;
}

export interface LanePair {
  up: Lane;
  down: Lane;
}

export interface ProfileFiles {
  readonly up: string;
  readonly down: string;
}

export interface ProfileEntry {
  readonly name: string;
  readonly windowMs: number;
  readonly tuning: ProfileFiles;
  readonly heldOut: ProfileFiles;
}

export type ProfileSplit = 'tuning' | 'heldOut';

export interface LoadedProfile {
  name: string;
  split: ProfileSplit;
  windowMs: number;
  up: Trace;
  down: Trace;
  sha256: { up: string; down: string };
}

export interface WalkStart {
  k: number;
  atMs: number;
  upOffsetMs: number;
  downOffsetMs: number;
  /** How long the in-order rule can hold the walk's first messages behind earlier ones. */
  carriedMs: number;
}

export interface ProfileLink {
  lanes(): LanePair;
  startWalk(k: number, atMs?: number): WalkStart;
  close(): void;
}

export interface UniformLane {
  send(deliver: () => void): number;
  pendingUntil(): number;
  reseed(k: number): void;
  close(): void;
}

export interface UniformLink {
  lanes(): { up: UniformLane; down: UniformLane };
  startWalk(k: number, atMs?: number): { k: number; atMs: number; carriedMs: number };
  close(): void;
}

export interface RecordedFile {
  file: string;
  text: string;
}

export const FORMAT_VERSION: 1;
export const PROFILES_DIR: string;
export const PROFILES: readonly ProfileEntry[];

export function round3(x: number): number;
export function traceProblems(value: unknown): string[];
export function parseTrace(text: string): Trace;
export function serializeTrace(trace: Trace): string;
export function sha256Hex(text: string): string;
export function convertTrace(rttText: string, split: Split): { up: string; down: string };
export function transformTrace(
  sourceText: string,
  spec: TransformSpec,
  secondText?: string,
): string;
export function sampleDelay(trace: Trace, traceMs: number): number;
export function createLane(
  options: { trace: Trace; startMs: number; offsetMs?: number } & LaneClock,
): Lane;
export function walkOffsetMs(k: number, windowMs: number, durationMs: number): number;
export function createProfileLink(
  options: { profile: Pick<LoadedProfile, 'windowMs' | 'up' | 'down'> } & LaneClock,
): ProfileLink;
export function createUniformLink(
  options: { upMs: [number, number]; downMs: [number, number]; seed: number } & LaneClock,
): UniformLink;
export function generateTrace(spec: GeneratorSpec): string;
export function regenerateTrace(text: string): string;
export function profileSpecs(): { file: string; spec: GeneratorSpec }[];
export function loadProfile(name: string, split: ProfileSplit, dir?: string): LoadedProfile;
export function recordedSplit(dir?: string): { tuning: RecordedFile[]; heldOut: RecordedFile[] };
export function splitProblems(sets: { tuning: string[]; heldOut: string[] }): string[];
export function checkProfilesDir(dir: string): { file: string; problems: string[] }[];
