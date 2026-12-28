// The Steam overlay's state in the main process: open or closed, as Steam's callback last
// reported it, and the windows that are told. A window gets the state of the moment it is created
// in its arguments (./windows) and every report after that as a message; its preload answers the
// bridge's `overlayOpen` from the newest. Closed until Steam says otherwise. The keyboard's handler
// (./steamKeyboard) hears every report too: it joins as a window does, with a function that takes
// the state.
//
// PURE: no import and no Electron object. A window is the function that sends it a state.

/** One window's place among those the signal tells. */
export interface OverlaySeat {
  /** The window's page finished a load, so its preload has read the window's arguments again:
   *  the window is told the state now when that differs from the state it joined at. A report
   *  sent before the preload listened is made good the same way. */
  loaded(): void;
  /** The window is gone: it is told nothing more. */
  leave(): void;
}

export interface OverlaySignal {
  /** Whether the overlay is open, by the last report. */
  open(): boolean;
  /** Steam reported the overlay open or closed. Every window joined is told every report, one
   *  that repeats the state included: a page may have taken the overlay as closed on its own
   *  (a press reached it), and the next opening must reach it all the same. A window that cannot
   *  be told is passed over; this never throws. */
  report(open: boolean): void;
  /** Join a window at the state of this moment, which is the one its arguments were given in the
   *  same turn; `tell` sends the window a state, and each window brings a function of its own.
   *  Joining tells nothing. */
  join(tell: (open: boolean) => void): OverlaySeat;
}

export function createOverlaySignal(): OverlaySignal {
  let open = false;
  const seats = new Set<(open: boolean) => void>();
  /** A window that is closing may refuse a message; the others are still told. */
  const telling = (tell: (open: boolean) => void): void => {
    try {
      tell(open);
    } catch {
      // Nothing to tell a window that is going.
    }
  };
  return {
    open: () => open,
    report: (reported) => {
      open = reported;
      for (const tell of seats) telling(tell);
    },
    join: (tell) => {
      const joinedAt = open;
      seats.add(tell);
      return {
        loaded: () => {
          if (seats.has(tell) && open !== joinedAt) telling(tell);
        },
        leave: () => {
          seats.delete(tell);
        },
      };
    },
  };
}
