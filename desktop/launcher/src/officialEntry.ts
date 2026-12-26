// The launcher's entry for the official server: a button, shown only when the shell says its
// build names one, and the line that shows the shell's refusal. The page holds no address.

import type { OfficialBridge } from './bridge';

const COULD_NOT_OPEN = 'the official server could not be opened';

/**
 * Mount the official server's entry in `root` when the shell offers one: nothing is shown until
 * `official.offered()` answers exactly `true`. A click asks the shell to open the server, one
 * request at a time, and a refusal's reason is shown as text.
 */
export function mountOfficialEntry(
  root: HTMLElement,
  deps: { readonly official: OfficialBridge | undefined },
): void {
  const { official } = deps;
  if (official === undefined) return;
  const show = (): void => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = 'official';
    button.textContent = 'Play on the official server';
    const status = document.createElement('p');
    status.dataset.status = 'official';
    status.setAttribute('role', 'status');
    button.addEventListener('click', () => {
      if (button.disabled) return;
      button.disabled = true;
      status.textContent = '';
      official
        .open()
        .then(
          (result) => {
            status.textContent = result.ok ? '' : result.reason;
          },
          () => {
            status.textContent = COULD_NOT_OPEN;
          },
        )
        .finally(() => {
          button.disabled = false;
        });
    });
    root.replaceChildren(button, status);
  };
  official.offered().then(
    (offered) => {
      if (offered === true) show();
    },
    () => undefined,
  );
}
