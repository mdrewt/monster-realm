/** The directory of the Steamworks binding that holds this system's library. */
export function bindingDirectory(platform: string): string;
/** Copy `host` to `<dir>/<name>` as an executable regular file, its licence text beside it. */
export function placeHost(host: string, dir: string, name: string, licence: string): void;
/** Lay the Electron app out under `out` as installed; answers the path of its program. */
export function packageElectron(
  out: string,
  repo?: string,
  platform?: string,
  host?: string,
): string;
