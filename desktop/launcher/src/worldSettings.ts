// The friends panel of one world: who may join it, its password, the address to listen on, and
// the button that opens it to friends; while it is open, the invite to give them and the button
// that closes it again. Nothing opens until the host has chosen who may join. It runs under the
// launcher's content security policy, so it sets no `style` attribute and writes every string as
// text. The shell checks everything it is sent again.

import type {
  AccessRule,
  FriendsBridge,
  FriendsRequest,
  FriendsResult,
  FriendsStatus,
} from './bridge';

export interface WorldSettingsDeps {
  readonly friends: FriendsBridge;
  readonly world: { readonly id: string; readonly name: string };
  /** Leave the panel. With it the settings have a Back button. */
  readonly back?: () => void;
}

const CHOOSE_FIRST = 'choose who may join first: Open or Password';
const PASSWORD_NEEDED = 'give the world a password of at least 8 characters';
const SHELL_SILENT = 'the shell did not answer';

/**
 * Build the panel inside `root` and ask the shell for the world's status.
 *
 * Closed to friends, it shows the settings: Open or Password (neither chosen until the host has
 * chosen once), a password field (left empty it keeps the password the world has), this
 * computer's addresses, and "Play and open to friends". Open to friends, it shows the invite,
 * "Copy invite" and "Close to friends". A refusal is said in the status line and changes nothing
 * else. One call to the shell at a time: `busy()` of what it returns says whether one is pending,
 * and every press meanwhile is ignored.
 */
export function mountWorldSettings(
  root: HTMLElement,
  deps: WorldSettingsDeps,
): { busy(): boolean } {
  const doc = root.ownerDocument;
  const { friends, world } = deps;
  const heading = doc.createElement('h2');
  heading.textContent = `Friends of ${world.name}`;
  const body = doc.createElement('div');
  body.dataset.friendsBody = '';
  const line = doc.createElement('p');
  line.dataset.friendsStatus = '';
  line.setAttribute('role', 'alert');

  let pending = false;

  const button = (action: string, label: string, pressed: () => void): HTMLButtonElement => {
    const control = doc.createElement('button');
    control.type = 'button';
    control.dataset.action = action;
    control.textContent = label;
    control.addEventListener('click', pressed);
    return control;
  };

  /** Make `call` the one pending call; `done` gets its answer. A call that rejects says so. */
  const ask = <T>(saying: string, call: () => Promise<T>, done: (answer: T) => void): void => {
    if (pending) return;
    pending = true;
    line.textContent = saying;
    call()
      .then(
        (answer) => {
          line.textContent = '';
          done(answer);
        },
        () => {
          line.textContent = SHELL_SILENT;
        },
      )
      .then(() => {
        pending = false;
      });
  };

  /** Show what the shell answered: the status it gave, or why it refused. */
  const show = (result: FriendsResult): void => {
    if (result.ok) render(result.status);
    else line.textContent = result.reason;
  };

  const backButton = (): HTMLButtonElement[] =>
    deps.back === undefined ? [] : [button('back', 'Back', deps.back)];

  function renderInvite(open: NonNullable<FriendsStatus['open']>): void {
    const said = doc.createElement('p');
    said.textContent = `Open to friends at ${open.address}. Give them this invite:`;
    const invite = doc.createElement('textarea');
    invite.readOnly = true;
    invite.dataset.invite = '';
    invite.rows = 4;
    invite.setAttribute('aria-label', 'Invite');
    invite.value = open.invite;
    const copy = button('copy-invite', 'Copy invite', () =>
      ask(
        '',
        () => friends.copyInvite(),
        (copied) => {
          line.textContent = copied ? 'Copied.' : 'the invite could not be copied';
        },
      ),
    );
    const close = button('close-friends', 'Close to friends', () =>
      ask('Closing to friends…', () => friends.close(), show),
    );
    body.replaceChildren(said, invite, copy, close);
  }

  function renderSettings(status: FriendsStatus): void {
    const choice = (value: AccessRule, label: string): HTMLLabelElement => {
      const wrapper = doc.createElement('label');
      const input = doc.createElement('input');
      input.type = 'radio';
      input.name = 'access';
      input.value = value;
      input.checked = status.access === value;
      wrapper.append(input, label);
      return wrapper;
    };
    const anyone = choice('open', 'Open: anyone with the invite');
    const withPassword = choice('password', 'Password: the invite and a password');
    const chosen = (): AccessRule | undefined =>
      [anyone, withPassword]
        .map((wrapper) => wrapper.querySelector('input') as HTMLInputElement)
        .find((input) => input.checked)?.value as AccessRule | undefined;

    const passwordLabel = doc.createElement('label');
    passwordLabel.textContent = status.passwordSet
      ? 'Password (empty keeps the one it has)'
      : 'Password';
    const password = doc.createElement('input');
    password.type = 'password';
    password.dataset.password = '';
    password.autocomplete = 'off';
    passwordLabel.append(password);

    const addressLabel = doc.createElement('label');
    addressLabel.textContent = "This computer's address";
    const address = doc.createElement('select');
    address.dataset.address = '';
    address.append(
      ...status.addresses.map((value) => {
        const option = doc.createElement('option');
        option.value = value;
        option.textContent = value;
        return option;
      }),
    );
    addressLabel.append(address);

    const open = button('open-friends', 'Play and open to friends', () => {
      if (pending) return;
      const access = chosen();
      if (access === undefined) {
        line.textContent = CHOOSE_FIRST;
        return;
      }
      const typed = access === 'password' ? password.value : '';
      if (access === 'password' && typed === '' && !status.passwordSet) {
        line.textContent = PASSWORD_NEEDED;
        return;
      }
      const request: FriendsRequest = {
        access,
        address: address.value,
        ...(typed === '' ? {} : { password: typed }),
      };
      ask('Opening to friends…', () => friends.open(world.id, request), show);
    });
    body.replaceChildren(anyone, withPassword, passwordLabel, addressLabel, open, ...backButton());
  }

  function render(status: FriendsStatus): void {
    if (status.open === null) renderSettings(status);
    else renderInvite(status.open);
  }

  body.replaceChildren(...backButton());
  root.replaceChildren(heading, body, line);
  // The first status is not a press: the panel is not busy while it waits for it.
  friends.status(world.id).then(show, () => {
    line.textContent = SHELL_SILENT;
  });
  return { busy: () => pending };
}
