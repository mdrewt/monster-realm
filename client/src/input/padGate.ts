// padGate.ts — whether the pad is another window's or another surface's to read right now. A
// window builds one gate over its reasons and asks it once per animation frame, before anything
// else reads the pad: while a reason holds, the window acts on no pad press, and on the read where
// that begins it lets go of everything it holds.
//
// PURE: no import, no document, no clock. The reasons are the caller's.

/** Why the pad may be elsewhere: true while the reason holds. */
export type PadReason = () => boolean;

export interface PadGateReading {
  /** Some reason holds now. */
  readonly elsewhere: boolean;
  /** Some reason holds now and none did at the read before; the first read begins one too. */
  readonly began: boolean;
}

export interface PadGate {
  read(): PadGateReading;
}

/** A gate over `reasons`, with its own memory of the read before. No reason: never elsewhere. */
export function createPadGate(reasons: readonly PadReason[]): PadGate {
  let before = false;
  return {
    read: () => {
      const elsewhere = reasons.some((reason) => reason());
      const began = elsewhere && !before;
      before = elsewhere;
      return { elsewhere, began };
    },
  };
}
