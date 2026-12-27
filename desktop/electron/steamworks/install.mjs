// `just desktop-steamworks`: make the project's build of the Steam binding the binary the
// Electron app loads (./binding.mjs). `--lock` prints where the lock file of that build is kept
// and does nothing else.
import { install, lockFile, SOURCE } from './binding.mjs';

if (process.argv.includes('--lock')) {
  console.log(lockFile());
} else {
  try {
    const { outcome, binary, built } = install();
    const what = {
      unsupported: 'this platform keeps the published binary',
      current: `${binary} is this checkout's build`,
      installed: `${built ? 'built' : 'taken from the cache'} and installed at ${binary}`,
    }[outcome];
    console.log(`steam binding: ${what} (steamworks.js ${SOURCE.commit.slice(0, 12)}, patched)`);
  } catch (error) {
    console.error(`desktop-steamworks: ${error.message}`);
    process.exitCode = 1;
  }
}
