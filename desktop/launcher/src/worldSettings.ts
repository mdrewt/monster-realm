// The settings panel of one world. For friends: who may join it, its password, the address to
// listen on, and the button that opens it to friends; while it is open, the invite to give them
// and the button that closes it again; while it is being played, the button back to its game.
// Nothing opens until the host has chosen who may join.
// Where the shell keeps the setting, also whether the world sends telemetry, which is off until
// its player turns it on here. It runs under the launcher's content security policy, so it sets
// no `style` attribute and writes every string as text. The shell checks everything it is sent
// again.

import type {
  AccessRule,
  FriendsBridge,
  FriendsRequest,
  FriendsResult,
  FriendsStatus,
  TelemetryResult,
} from './bridge';

export interface WorldSettingsDeps {
  readonly friends: FriendsBridge;
  readonly world: { readonly id: string; readonly name: string };
  /** Leave the panel. With it the settings have a Back button. */
  readonly back?: () => void;
  /** Ask for this world's telemetry setting, or with `on` change it first. Without it the panel
   *  has no telemetry section. */
  readonly telemetry?: (on?: boolean) => Promise<TelemetryResult>;
}

const CHOOSE_FIRST = 'choose who may join first: Open or Password';
const PASSWORD_NEEDED = 'give the world a password of at least 8 characters';
const SHELL_SILENT = 'the shell did not answer';
/** How often the shell is asked whether the world is being played while it opens to friends. */
const PLAYED_POLL_MS = 500;
const TELEMETRY_LABEL = 'Send performance measurements from this world to the makers of the game';
const TELEMETRY_NOTE =
  'Off until you turn it on. What is sent: frame rates and timings, counts of movement ' +
  'corrections, the number of the zone you are in, the game version and the kind of device, ' +
  'with no account and no character. As with any request, the receiving server sees this ' +
  "device's network address. A change takes effect the next time this world is opened.";

/**
 * Build the panel inside `root` and ask the shell for the world's status.
 *
 * Closed to friends, it shows the settings: Open or Password (neither chosen until the host has
 * chosen once), a password field (left empty it keeps the password the world has), this
 * computer's addresses, and "Play and open to friends". Open to friends, it shows the invite,
 * "Copy invite" and "Close to friends". A refusal is said in the status line and changes nothing
 * else. One opening, closing, copy or change of the setting at a time: `busy()` of what it returns
 * says whether one is pending, and every press for another meanwhile is ignored.
 *
 * Below either stands "Back to the game" while the shell says this world is the one being played.
 * Its press is sent at once, whatever is pending. Nothing tells the page that play has begun, so
 * the shell is asked when the panel is built, after each opening and closing, and repeatedly while
 * an opening is pending, because that may start the world.
 *
 * With `deps.telemetry` a section below the friends settings holds one checkbox. It is disabled
 * until the shell has said what is stored and while any call of the panel is pending. A change is
 * sent once, and the box shows what was asked for until the shell answers; after the answer, a
 * refusal or no answer it shows the setting the shell last gave, with a refusal said in the
 * status line.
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
  /** The telemetry setting the shell last gave; `undefined` until it has given one. */
  let stored: boolean | undefined;
  /** The setting a pending change asked for. */
  let asked: boolean | undefined;
  let toggle: HTMLInputElement | undefined;
  const showToggle = (): void => {
    if (toggle === undefined) return;
    toggle.checked = (asked ?? stored) === true;
    toggle.disabled = pending || stored === undefined;
  };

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
    showToggle();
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
        asked = undefined;
        showToggle();
      });
  };

  /** The button back to the game, hidden until the shell says this world is being played. */
  const gameButton = () => {
    const control = button('show-game', 'Back to the game', () => {
      friends.showGame().catch(() => {
        line.textContent = SHELL_SILENT;
      });
    });
    control.hidden = true;
    /** Ask the shell; no answer leaves the button as it is. */
    const refresh = (): void => {
      friends.hosted().then(
        (played) => {
          control.hidden = played?.id !== world.id;
        },
        () => undefined,
      );
    };
    /** Make `call`, asking all the while and once more when it has settled. */
    const asking = async <T>(call: () => Promise<T>): Promise<T> => {
      const timer = setInterval(refresh, PLAYED_POLL_MS);
      try {
        return await call();
      } finally {
        clearInterval(timer);
        refresh();
      }
    };
    return { control, refresh, asking };
  };
  const game = gameButton();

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
      ask('Closing to friends…', () => friends.close().finally(game.refresh), show),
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
      ask('Opening to friends…', () => game.asking(() => friends.open(world.id, request)), show);
    });
    body.replaceChildren(anyone, withPassword, passwordLabel, addressLabel, open, ...backButton());
  }

  function render(status: FriendsStatus): void {
    if (status.open === null) renderSettings(status);
    else renderInvite(status.open);
  }

  /** The telemetry section: a sibling of the friends settings, which re-render without it. */
  const telemetrySection = (
    telemetry: NonNullable<WorldSettingsDeps['telemetry']>,
  ): HTMLElement => {
    const section = doc.createElement('section');
    section.dataset.telemetry = '';
    const title = doc.createElement('h3');
    title.textContent = 'Telemetry';
    const label = doc.createElement('label');
    const box = doc.createElement('input');
    box.type = 'checkbox';
    box.dataset.telemetryToggle = '';
    label.append(box, TELEMETRY_LABEL);
    const note = doc.createElement('p');
    note.dataset.telemetryNote = '';
    toggle = box;
    showToggle();
    box.addEventListener('change', () => {
      const wanted = box.checked;
      if (pending || stored === undefined) {
        showToggle();
        return;
      }
      asked = wanted;
      ask(
        '',
        () => telemetry(wanted),
        (result) => {
          if (result.ok) stored = result.on;
          else line.textContent = result.reason;
        },
      );
    });
    // The first read is not a press: the panel is not busy while it waits for it.
    telemetry().then(
      (result) => {
        if (result.ok) stored = result.on;
        note.textContent = result.ok ? TELEMETRY_NOTE : result.reason;
        showToggle();
      },
      () => {
        note.textContent = SHELL_SILENT;
      },
    );
    section.append(title, label, note);
    return section;
  };

  body.replaceChildren(...backButton());
  root.replaceChildren(
    heading,
    body,
    game.control,
    line,
    ...(deps.telemetry === undefined ? [] : [telemetrySection(deps.telemetry)]),
  );
  game.refresh();
  // The first status is not a press: the panel is not busy while it waits for it.
  friends.status(world.id).then(show, () => {
    line.textContent = SHELL_SILENT;
  });
  return { busy: () => pending };
}
