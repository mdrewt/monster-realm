// What the shell has to tell the player about a world, shown in frames of the launcher's page.

import type { MessagesBridge } from './bridge';
import type { Frames } from './frames';

/**
 * Show each message the shell holds in a frame, one at a time and in the shell's order, from now
 * on. The shell holds a message until this page asks for the next one and names it, which it does
 * once the player has closed it.
 */
export function mountMessages(messages: MessagesBridge, frames: Frames): void {
  let closed: number | undefined;
  let running = false;
  /** The shell may hold a message nobody has asked for yet. */
  let held = false;

  const run = async (): Promise<void> => {
    held = true;
    if (running) return;
    running = true;
    while (held) {
      held = false;
      // No answer shows nothing; the next message the shell holds asks again.
      const message = await messages.next(closed).catch(() => null);
      if (message === null) continue;
      const { title, text } = message;
      await frames.show({ title, text, choices: [{ action: 'close-message', label: 'Close' }] });
      closed = message.id;
      held = true;
    }
    running = false;
  };

  messages.onHeld(() => void run());
  void run();
}
