// What the Steam binding does with no Steam client running, loaded as the Electron app's main
// process loads it: `node check.mjs [main]`, `main` being the main-process bundle (by default the
// built app's). It prints the entry `require('steamworks.js')` resolves to from there, the
// callbacks the binding lists, what `init` did, then calls the callback pump once and waits half
// a second. `STEAM-BINDING-OK` and status 0 mean the project's build: it lists
// `GameOverlayActivated`, `init` threw, and the pump returned. The published binary lists no such
// callback and aborts the process inside the pump.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { judge, loaded, MAIN } from './binding.mjs';

// Written before the process ends: a Steam client that is running leaves the binding's own
// timer behind, which would keep the process alive.
const end = (verdict, status) => process.stdout.write(`${verdict}\n`, () => process.exit(status));

try {
  const main = resolve(process.argv[2] ?? MAIN);
  const { entry, binary } = loaded(main);
  const require = createRequire(main);
  console.log(`binding ${entry}`);
  const steam = require('steamworks.js');
  // The list is an enum: each name, and each number back to its name.
  const callbacks = Object.keys(steam.SteamCallback).filter((key) => Number.isNaN(Number(key)));
  console.log(`callbacks ${callbacks.length}: ${callbacks.join(',')}`);
  let init = 'returned';
  try {
    steam.init(480);
    console.log('init returned');
  } catch (error) {
    init = 'threw';
    console.log(`init threw: ${String(error?.message ?? error).split('\n')[0]}`);
  }
  // The package's entry starts the pump only after an `init` that succeeded, so it is called on
  // the binary itself, which Node loads once however it is reached.
  require(binary).runCallbacks();
  console.log('pump returned');
  setTimeout(() => {
    console.log('alive 500 ms later');
    const failures = judge({ callbacks, init });
    if (failures.length === 0) end('STEAM-BINDING-OK', 0);
    else end(`STEAM-BINDING-FAILED: ${failures.join('; ')}`, 1);
  }, 500);
} catch (error) {
  end(`STEAM-BINDING-FAILED: ${error.message}`, 1);
}
