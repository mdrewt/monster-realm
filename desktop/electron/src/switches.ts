// The Chromium switches the app starts with, per operating system.

/**
 * `in-process-gpu` and `disable-direct-composition` everywhere: the two the Steam overlay was
 * measured to need over an Electron window on Windows (`docs/local-play.md` section 2); the second
 * does nothing elsewhere. Linux adds an X11 window, which is what Steam's Linux overlay hooks.
 * No backend switch: Windows draws through Direct3D 11 and Linux through Chromium's default.
 */
export function chromiumSwitches(
  platform: string,
): readonly (readonly [string] | readonly [string, string])[] {
  const overlay = [['in-process-gpu'], ['disable-direct-composition']] as const;
  return platform === 'linux' ? [...overlay, ['ozone-platform', 'x11']] : overlay;
}
