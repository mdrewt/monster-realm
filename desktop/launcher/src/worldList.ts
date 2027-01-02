// The world list: the launcher's screen for the worlds this shell hosts itself. A button per
// world, a button for its friends settings where the shell has them, a field and a button to
// create one, and a line that says what the shell answered. It
// runs under the launcher's content security policy, so it sets no `style` attribute and writes
// every string as text. The shell checks every id and name again. Before it asks the shell to
// delete a world it asks the player, in a frame of the page.

import type { OpenWorldResult, WorldSummary, WorldsBridge } from './bridge';
import type { Frames } from './frames';

export interface WorldListDeps {
  readonly worlds: WorldsBridge;
  readonly frames: Frames;
  readonly close: () => void;
  /** A time for the player's eyes. */
  readonly formatTime: (ms: number) => string;
  /** Show the friends settings of `world`. With it each readable world has a Friends button. */
  readonly friends?: (world: WorldSummary) => void;
}

/** The longest name the field takes; the shell's own check is the rule. */
const NAME_MAX_CHARS = 40;
/** The choice that deletes, of the question's two. */
const CONFIRM_DELETE = 'confirm-delete';

/**
 * Build the list inside `root`.
 *
 * Keys: ArrowDown and ArrowUp move the focus through the world buttons, the name field and
 * Create, wrapping (a delete or Friends button is reached with Tab); Enter opens the focused
 * world, creates from the name field or Create, asks for the removal on a delete button and shows
 * the settings on a Friends button; Delete on a focused world asks for its removal; Escape closes. One call to the shell at a time: while it is pending
 * the status line says what is happening and every other action is ignored, Escape too (closing
 * the launcher ends the app, and would cut short what the shell is doing). The list is read again
 * after every call, and the focus stays on the world it was on, or on its neighbour.
 *
 * A removal is sent once the player has chosen Delete in the question's frame, which names the
 * world and what is lost; any other answer sends nothing.
 *
 * `busy()` of what it returns says whether a call to the shell is pending, for whatever else on
 * the page can close the launcher. `listed` resolves once the first list is shown or refused.
 */
export function mountWorldList(
  root: HTMLElement,
  deps: WorldListDeps,
): { busy(): boolean; readonly listed: Promise<void> } {
  const doc = root.ownerDocument;
  const heading = doc.createElement('h2');
  heading.textContent = 'Your worlds';
  const list = doc.createElement('div');
  list.dataset.worldList = '';
  const nameField = doc.createElement('input');
  nameField.type = 'text';
  nameField.dataset.newWorld = '';
  nameField.setAttribute('aria-label', 'New world name');
  nameField.maxLength = NAME_MAX_CHARS;
  nameField.spellcheck = false;
  nameField.autocomplete = 'off';
  const create = doc.createElement('button');
  create.type = 'button';
  create.dataset.action = 'create-world';
  create.textContent = 'Create world';
  const status = doc.createElement('p');
  status.dataset.worldStatus = '';
  status.setAttribute('role', 'alert');

  let worlds: WorldSummary[] = [];
  let pending = false;
  let listedOnce = false;

  const worldButtons = (): HTMLElement[] => [
    ...list.querySelectorAll<HTMLElement>('button[data-world]'),
  ];

  const act = (
    saying: string,
    call: () => Promise<OpenWorldResult>,
    succeeded: () => void = () => undefined,
  ): void => {
    if (pending) return;
    pending = true;
    status.textContent = saying;
    call()
      .then(
        (result) => {
          status.textContent = result.ok ? '' : result.reason;
          if (result.ok) succeeded();
        },
        () => {
          status.textContent = 'the shell did not answer';
        },
      )
      .then(() => {
        pending = false;
        return refresh();
      });
  };

  const open = (world: WorldSummary): void =>
    act(`Opening ${world.name}…`, () => deps.worlds.open(world.id));
  const remove = async (world: WorldSummary): Promise<void> => {
    if (pending) return;
    const played =
      world.lastPlayed === null
        ? 'It has never been played.'
        : `It was last played ${deps.formatTime(world.lastPlayed)}.`;
    const answer = await deps.frames.show({
      title: `Delete the world "${world.name}"?`,
      text: `${played} Its saved game is removed from this computer and cannot be brought back. (World ${world.id})`,
      choices: [
        { action: 'cancel-delete', label: 'Cancel' },
        { action: CONFIRM_DELETE, label: 'Delete' },
      ],
    });
    if (answer === CONFIRM_DELETE) {
      act(`Deleting ${world.name}…`, () => deps.worlds.remove(world.id));
    } else {
      status.textContent = 'cancelled';
    }
  };
  const friends = (world: WorldSummary): void => {
    if (!pending) deps.friends?.(world);
  };
  const createWorld = (): void => {
    const name = nameField.value.trim();
    act(
      `Creating ${name}…`,
      () => deps.worlds.create(name),
      () => {
        nameField.value = '';
      },
    );
  };

  const label = (world: WorldSummary): string => {
    if (!world.readable) return `${world.id} · cannot be read`;
    return world.lastPlayed === null
      ? `${world.name} · never played`
      : `${world.name} · last played ${deps.formatTime(world.lastPlayed)}`;
  };

  function render(): void {
    // The rows are made anew, so the focus is put back where it was: on the same world's
    // button, or on the world that took its place, or on the name field when none is left.
    const focused = doc.activeElement as HTMLElement | null;
    const held = focused !== null && list.contains(focused);
    const kind = (['delete', 'friends'] as const).find((k) => focused?.dataset[k] !== undefined);
    const heldId = focused?.dataset.world ?? focused?.dataset.delete ?? focused?.dataset.friends;
    const heldAt = held ? worldButtons().findIndex((b) => b.dataset.world === heldId) : -1;

    list.replaceChildren(
      ...worlds.map((world) => {
        const row = doc.createElement('div');
        row.dataset.worldRow = '';
        const opener = doc.createElement('button');
        opener.type = 'button';
        opener.dataset.world = world.id;
        opener.textContent = label(world);
        opener.addEventListener('click', () => open(world));
        const deleter = doc.createElement('button');
        deleter.type = 'button';
        deleter.dataset.delete = world.id;
        deleter.textContent = 'Delete';
        deleter.setAttribute('aria-label', `Delete ${world.name}`);
        deleter.addEventListener('click', () => void remove(world));
        row.append(opener, deleter);
        if (deps.friends !== undefined && world.readable) {
          const settings = doc.createElement('button');
          settings.type = 'button';
          settings.dataset.friends = world.id;
          settings.textContent = 'Friends…';
          settings.setAttribute('aria-label', `Friends of ${world.name}`);
          settings.addEventListener('click', () => friends(world));
          row.append(settings);
        }
        return row;
      }),
    );

    if (!held) return;
    const same = list.querySelector<HTMLElement>(`button[data-${kind ?? 'world'}="${heldId}"]`);
    const buttons = worldButtons();
    (same ?? buttons[Math.min(heldAt, buttons.length - 1)] ?? nameField).focus();
  }

  async function refresh(): Promise<void> {
    try {
      worlds = await deps.worlds.list();
    } catch {
      // A refusal already shown says more than this does.
      if (status.textContent === '') status.textContent = 'the shell did not answer';
      return;
    }
    render();
    if (listedOnce) return;
    listedOnce = true;
    // A page nobody has typed into yet starts on the first world.
    const focused = doc.activeElement as HTMLElement | null;
    const untouched =
      focused === null ||
      focused === doc.body ||
      (focused.tagName === 'INPUT' && (focused as HTMLInputElement).value === '');
    if (untouched) worldButtons()[0]?.focus();
  }

  const worldOf = (id: string | undefined): WorldSummary | undefined =>
    worlds.find((world) => world.id === id);

  create.addEventListener('click', createWorld);
  root.addEventListener('keydown', (event) => {
    const focused = doc.activeElement as HTMLElement | null;
    const onWorld = worldOf(focused?.dataset.world);
    const onDelete = worldOf(focused?.dataset.delete);
    const onFriends = worldOf(focused?.dataset.friends);
    // A row's other buttons stand for its world when the arrows move on.
    const beside = onDelete ?? onFriends;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const order = [...worldButtons(), nameField, create];
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const at = order.findIndex(
          (control) =>
            control === focused || (beside !== undefined && control.dataset.world === beside.id),
        );
        const from = at === -1 ? (step === 1 ? -1 : 0) : at;
        order[(from + step + order.length) % order.length]?.focus();
        break;
      }
      case 'Enter':
        if (
          onWorld === undefined &&
          beside === undefined &&
          focused !== nameField &&
          focused !== create
        ) {
          break;
        }
        // Prevented: a button would otherwise also take its own click from this key.
        event.preventDefault();
        if (onWorld !== undefined) open(onWorld);
        else if (onDelete !== undefined) void remove(onDelete);
        else if (onFriends !== undefined) friends(onFriends);
        else createWorld();
        break;
      case 'Delete':
        if (onWorld === undefined) break;
        event.preventDefault();
        void remove(onWorld);
        break;
      case 'Escape':
        event.preventDefault();
        if (!pending) deps.close();
        break;
    }
  });

  root.replaceChildren(heading, list, nameField, create, status);
  return { busy: () => pending, listed: refresh() };
}
