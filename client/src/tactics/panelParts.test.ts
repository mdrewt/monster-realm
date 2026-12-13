// @vitest-environment happy-dom
// tactics/panelParts.test.ts — the battle panels' shared element parts, reached through their own
// module: `el` (one element with its class and, when given, its text), `battleRoot` (a panel's
// hidden root holding its focusable title) and `CountdownLine` (the "Still there?" line a panel
// paints into a parent it chooses).
//
// Strings are read from CATALOG_EN / CATALOG_FR with the resolver's locale switched per case; the
// battle overlay's initial-focus selector is read from the overlay registry. "Writes nothing" is
// observed with a MutationObserver's synchronous takeRecords(), beside a positive control.

import { afterEach, describe, expect, it } from 'vitest';
import { CATALOG_EN } from '../ui/i18n/catalog.en';
import { CATALOG_FR } from '../ui/i18n/catalog.fr';
import { setLocale } from '../ui/i18n/resolver';
import { OVERLAY_A11Y } from '../ui/overlayRegistry';
import { DeployPanel } from './deployPanel';
import { battleRoot, CountdownLine, el } from './panelParts';
import { TacticsBattle, type TacticsBattleDeps } from './tacticsBattle';

type Catalog = Record<string, unknown>;
const EN = CATALOG_EN as unknown as Catalog;
const FR = CATALOG_FR as unknown as Catalog;
const LOCALES = [
  ['en', EN],
  ['fr', FR],
] as const;

/** A catalog value (a closure called with `params`); a missing key fails loudly by name. */
function cat(catalog: Catalog, key: string, params: Record<string, unknown> = {}): string {
  const value = catalog[key];
  if (typeof value === 'function') return (value as (p: Record<string, unknown>) => string)(params);
  if (typeof value !== 'string') throw new Error(`catalog key missing: ${key}`);
  return value;
}

const stillThere = (catalog: Catalog, seconds: number): string =>
  cat(catalog, 'tactics.clock.stillThere', { s: seconds });

/** A parent under document.body that already holds one bystander child. */
function host(): HTMLElement {
  const parent = document.createElement('section');
  const bystander = document.createElement('span');
  bystander.className = 'bystander';
  parent.appendChild(bystander);
  document.body.appendChild(parent);
  return parent;
}

/** A child appended after whatever the parent holds now. */
function appendBystander(parent: HTMLElement): HTMLElement {
  const after = document.createElement('span');
  after.className = 'bystander-after';
  parent.appendChild(after);
  return after;
}

const lines = (parent: ParentNode): HTMLElement[] => [
  ...parent.querySelectorAll<HTMLElement>('.tactics-countdown'),
];

function onlyLine(parent: HTMLElement): HTMLElement {
  const found = lines(parent);
  if (found.length !== 1) throw new Error(`expected one countdown line, found ${found.length}`);
  return found[0] as HTMLElement;
}

const observers: MutationObserver[] = [];

/** Records every mutation under `parent`; read them with takeRecords(). */
function watch(parent: HTMLElement): MutationObserver {
  const observer = new MutationObserver(() => undefined);
  observer.observe(parent, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  observers.push(observer);
  return observer;
}

const attributeNames = (node: Element): string[] => node.getAttributeNames().sort();

/** Deps for a tactical shell that is never rendered: the rules port, bound lazily, throws if read. */
function shellDeps(): TacticsBattleDeps {
  return {
    now: () => 0,
    reduceMotion: () => false,
    names: {
      mySide: 'A',
      unit: (id) => `unit#${id}`,
      skill: (id) => `skill#${id}`,
      item: (id) => `item#${id}`,
    },
    rules: () => {
      throw new Error('the rules port is not read');
    },
    onSubmitQueue: () => undefined,
    onCancelQueue: () => undefined,
    onForfeit: () => undefined,
    keycap: () => '',
    announce: () => undefined,
  };
}

afterEach(() => {
  for (const observer of observers.splice(0)) observer.disconnect();
  document.body.replaceChildren();
  setLocale('en');
});

describe('panel parts: el', () => {
  it('el builds one detached element of the tag with exactly the class given and the text given as its one text node [ST44-PARTS-EL]', () => {
    // WRONG IMPL KILLED: a fixed tag; a class appended to a default or split into one token; text
    // dropped or doubled; the element attached to the document or to a shared parent.
    const cases: ReadonlyArray<readonly [keyof HTMLElementTagNameMap, string, string]> = [
      ['span', 'tactics-deploy-name', 'Sprigg'],
      ['li', 'tactics-deploy-wild extra', 'Mirefin'],
      ['p', 'tactics-countdown', '42'],
      ['button', 'tactics-results-continue', 'Continue'],
    ];
    for (const [tag, className, text] of cases) {
      const node = el(tag, className, text);
      expect(node.tagName, `${tag}: the tag`).toBe(tag.toUpperCase());
      expect(node.className, `${tag}: exactly the class given`).toBe(className);
      expect(node.textContent, `${tag}: the text`).toBe(text);
      expect(node.childNodes.length, `${tag}: one child`).toBe(1);
      expect(node.firstChild?.nodeType, `${tag}: a text node`).toBe(Node.TEXT_NODE);
      expect(node.parentNode, `${tag}: detached`).toBeNull();
      expect(node.ownerDocument, `${tag}: of this document`).toBe(document);
    }
  });

  it('el without text leaves the element empty, empty text gives empty content, and markup in the text stays text [ST44-PARTS-EL-TEXT]', () => {
    // WRONG IMPL KILLED: a placeholder text when none is given ('undefined' painted); text written
    // through innerHTML (the markup would build an img and a b element).
    const bare = el('div', 'tactics-field');
    expect([bare.tagName, bare.className], 'a div with its class').toEqual([
      'DIV',
      'tactics-field',
    ]);
    expect(bare.childNodes.length, 'no text: no child').toBe(0);
    expect(bare.textContent, 'no text: empty').toBe('');

    const blank = el('span', 'tactics-title', '');
    expect(blank.textContent, 'empty text: empty').toBe('');
    expect(blank.children.length, 'empty text: no element child').toBe(0);

    const hostile = '<img src=x onerror="alert(1)"><b>bold</b>';
    const node = el('span', 'tactics-player-name', hostile);
    expect(node.textContent, 'the markup is the text').toBe(hostile);
    expect(node.children.length, 'no element was built from it').toBe(0);
    expect(node.querySelector('img'), 'no img').toBeNull();
  });
});

describe('panel parts: battleRoot', () => {
  it('battleRoot builds a hidden detached div with the battle-frame classes and the panel`s own class, holding only its title [ST44-PARTS-ROOT]', () => {
    // WRONG IMPL KILLED: a class list missing a frame class or the panel's class, or reordered; a
    // root left visible; a root attached to a parent; an extra attribute or child; the title
    // returned but never put in the root, or put after another child.
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['tactics-deploy', 'mr-frame mr-shell mr-shell--top mr-shell--battle tactics-deploy'],
      ['tactics-results', 'mr-frame mr-shell mr-shell--top mr-shell--battle tactics-results'],
      ['tactics-battle', 'mr-frame mr-shell mr-shell--top mr-shell--battle tactics-battle'],
    ];
    for (const [panelClass, classList] of cases) {
      const { root, title } = battleRoot(panelClass);
      expect(root.tagName, `${panelClass}: a div`).toBe('DIV');
      expect(root.className, `${panelClass}: the class list`).toBe(classList);
      expect(root.style.display, `${panelClass}: hidden`).toBe('none');
      expect(root.parentNode, `${panelClass}: detached`).toBeNull();
      expect(attributeNames(root), `${panelClass}: class and style only`).toEqual([
        'class',
        'style',
      ]);
      expect(root.getAttributeNames(), `${panelClass}: class, then style`).toEqual([
        'class',
        'style',
      ]);
      expect(root.childNodes.length, `${panelClass}: one child`).toBe(1);
      expect(root.firstChild, `${panelClass}: the title`).toBe(title);
    }
  });

  it('battleRoot`s title is an empty h2.tactics-title with data-testid battle-title and tabindex -1, found by the battle overlay`s initial-focus selector [ST44-PARTS-TITLE]', () => {
    // WRONG IMPL KILLED: another heading level; a missing or misspelt test id (six e2e specs and
    // the overlay focus select it); tabindex 0 (a permanent tab stop) or none; a default text.
    const { root, title } = battleRoot('tactics-battle');
    expect(title.tagName, 'an h2').toBe('H2');
    expect(title.className, 'its class').toBe('tactics-title');
    expect(title.getAttribute('data-testid'), 'its test id').toBe('battle-title');
    expect(title.getAttribute('tabindex'), 'focusable, no tab stop').toBe('-1');
    expect(attributeNames(title), 'no other attribute').toEqual([
      'class',
      'data-testid',
      'tabindex',
    ]);
    expect(title.getAttributeNames(), 'set in this order, as serialised').toEqual([
      'class',
      'data-testid',
      'tabindex',
    ]);
    expect(title.textContent, 'no text').toBe('');
    expect(title.childNodes.length, 'no child').toBe(0);
    const selector = OVERLAY_A11Y.battleView.initialFocusSelector;
    expect(root.querySelector(selector), 'the overlay focus anchor is the title').toBe(title);
  });

  it('two battleRoot calls give two independent roots and titles [ST44-PARTS-ROOT-FRESH]', () => {
    // WRONG IMPL KILLED: a cached root or title shared between panels (one panel's show or title
    // text would leak into the other).
    const a = battleRoot('tactics-deploy');
    const b = battleRoot('tactics-results');
    expect(a.root === b.root, 'two roots').toBe(false);
    expect(a.title === b.title, 'two titles').toBe(false);
    a.root.style.display = 'flex';
    a.title.textContent = 'A';
    expect(b.root.style.display, 'the other root stays hidden').toBe('none');
    expect(b.title.textContent, 'the other title stays empty').toBe('');
    expect(b.root.firstChild, 'each root holds its own title').toBe(b.title);
    expect(a.root.contains(b.title), 'and not the other one').toBe(false);
  });
});

describe('panel parts: CountdownLine', () => {
  it('a new line writes nothing to its parent [ST44-PARTS-LINE-IDLE]', () => {
    // WRONG IMPL KILLED: a constructor that appends an empty line (a blank band in every panel).
    const parent = host();
    const observer = watch(parent);
    new CountdownLine('p', parent);
    expect(observer.takeRecords(), 'no mutation').toHaveLength(0);
    expect(parent.children.length, 'only the bystander').toBe(1);
  });

  it('null while no line shows writes nothing [ST44-PARTS-LINE-IDLE-NULL]', () => {
    // WRONG IMPL KILLED: null that paints an empty line or rewrites the parent.
    const parent = host();
    const line = new CountdownLine('div', parent);
    const observer = watch(parent);
    line.set(null);
    expect(observer.takeRecords(), 'no mutation').toHaveLength(0);
    expect(lines(parent), 'no line').toHaveLength(0);
  });

  it('set(n) paints one <tag>.tactics-countdown as the parent`s last child with the catalog`s "Still there?" line, for p and div, in English and French [ST44-PARTS-LINE-PAINT]', () => {
    // WRONG IMPL KILLED: a fixed tag; another class; a literal English line (a French boot reads
    // English); the line put first or outside the parent; the number not read.
    expect(stillThere(FR, 42), 'fixture: French differs').not.toBe(stillThere(EN, 42));
    for (const tag of ['p', 'div'] as const) {
      for (const [locale, C] of LOCALES) {
        setLocale(locale);
        const parent = host();
        new CountdownLine(tag, parent).set(42);
        const node = onlyLine(parent);
        expect(node.tagName, `${tag} ${locale}: the tag`).toBe(tag.toUpperCase());
        expect(node.className, `${tag} ${locale}: the class`).toBe('tactics-countdown');
        expect(node.textContent, `${tag} ${locale}: the line`).toBe(stillThere(C, 42));
        expect(parent.lastElementChild, `${tag} ${locale}: last`).toBe(node);
        expect(parent.children.length, `${tag} ${locale}: bystander kept`).toBe(2);
        expect(lines(document), `${tag} ${locale}: none elsewhere`).toEqual([node]);
        parent.remove();
      }
    }
  });

  it('the same value again writes nothing: no text write and no move [ST44-PARTS-LINE-SAME]', () => {
    // WRONG IMPL KILLED: a same-value call that rewrites the text or re-appends the node (the
    // frame pump calls every frame: a screen reader re-reads, the DOM churns).
    const parent = host();
    const line = new CountdownLine('div', parent);
    line.set(9);
    const node = onlyLine(parent);
    const after = appendBystander(parent);
    node.textContent = 'sentinel';
    const observer = watch(parent);
    line.set(9);
    expect(observer.takeRecords(), 'no mutation').toHaveLength(0);
    expect(node.textContent, 'the text is untouched').toBe('sentinel');
    expect(parent.lastElementChild, 'the line is not moved').toBe(after);
    expect(lines(parent), 'the same one line').toEqual([node]);

    line.set(8);
    expect(observer.takeRecords().length > 0, 'control: a new value is seen').toBe(true);
    expect(node.textContent, 'control: rewritten').toBe(stillThere(EN, 8));
  });

  it('a new value rewrites the same node and moves it to the parent`s end [ST44-PARTS-LINE-NEW]', () => {
    // WRONG IMPL KILLED: a node appended per value (two lines); a rewrite that leaves the line
    // behind a later child; a fresh node per value.
    const parent = host();
    const line = new CountdownLine('p', parent);
    line.set(5);
    const node = onlyLine(parent);
    appendBystander(parent);
    line.set(4);
    expect(lines(parent), 'the same one node').toEqual([node]);
    expect(node.textContent, 'the new line').toBe(stillThere(EN, 4));
    expect(parent.lastElementChild, 'moved last').toBe(node);
    expect(parent.children.length, 'both bystanders kept').toBe(3);
  });

  it('null removes the line, and the same seconds afterwards paint a fresh node [ST44-PARTS-LINE-NULL]', () => {
    // WRONG IMPL KILLED: null that blanks the text but keeps the node; a memo kept across null (the
    // same seconds would paint nothing); the removed node reused.
    const parent = host();
    const line = new CountdownLine('p', parent);
    line.set(7);
    const first = onlyLine(parent);
    line.set(null);
    expect(lines(parent), 'removed').toHaveLength(0);
    expect(first.parentNode, 'detached').toBeNull();
    expect(parent.children.length, 'the bystander kept').toBe(1);

    line.set(7);
    const second = onlyLine(parent);
    expect(second === first, 'a fresh node').toBe(false);
    expect(second.textContent, 'the line for 7').toBe(stillThere(EN, 7));
    expect(parent.lastElementChild, 'last').toBe(second);
  });

  it('two lines on two parents are independent [ST44-PARTS-LINE-TWO]', () => {
    // WRONG IMPL KILLED: a memo or node shared between lines (the second panel's equal seconds
    // would paint nothing, or one panel's null would remove the other's line).
    const deploy = host();
    const field = host();
    const a = new CountdownLine('p', deploy);
    const b = new CountdownLine('div', field);
    a.set(3);
    b.set(3);
    const nodeA = onlyLine(deploy);
    const nodeB = onlyLine(field);
    expect([nodeA.tagName, nodeB.tagName], 'each its own tag').toEqual(['P', 'DIV']);
    a.set(null);
    expect(lines(deploy), 'a removed its line').toHaveLength(0);
    expect(lines(field), 'b keeps its line').toEqual([nodeB]);
    b.set(4);
    expect(nodeB.textContent, 'b repaints').toBe(stillThere(EN, 4));
    expect(lines(deploy), 'a stays empty').toHaveLength(0);
  });
});

describe('panel parts: the panels` countdown lines', () => {
  it('the tactical shell paints its countdown as a div last in its field, the deploy panel as a p last in its root, and null removes each [ST44-PARTS-CALLERS]', () => {
    // WRONG IMPL KILLED: the shell's line built as a p, or put under its root instead of the
    // field; the deploy panel's line built as a div, or put inside its body.
    const shellParent = host();
    const shell = new TacticsBattle(shellParent, shellDeps());
    shell.setCountdown(7);
    const shellLine = onlyLine(shellParent);
    const field = shellParent.querySelector<HTMLElement>('.tactics-field');
    const shellRoot = shellParent.querySelector<HTMLElement>('.tactics-battle');
    expect(shellLine.tagName, 'shell: a div').toBe('DIV');
    expect(field?.lastElementChild, 'shell: the field`s last child').toBe(shellLine);
    expect(shellLine.parentElement === shellRoot, 'shell: not a child of the root').toBe(false);
    expect(shellLine.textContent, 'shell: the line').toBe(stillThere(EN, 7));
    shell.setCountdown(null);
    expect(lines(shellParent), 'shell: removed').toHaveLength(0);

    const deployParent = host();
    const panel = new DeployPanel(deployParent, { onDeploy: () => Promise.resolve() });
    panel.setCountdown(7);
    const deployLine = onlyLine(deployParent);
    const deployRoot = deployParent.querySelector<HTMLElement>('.tactics-deploy');
    expect(deployLine.tagName, 'deploy: a p').toBe('P');
    expect(deployRoot?.lastElementChild, 'deploy: the root`s last child').toBe(deployLine);
    expect(deployLine.textContent, 'deploy: the line').toBe(stillThere(EN, 7));
    panel.setCountdown(null);
    expect(lines(deployParent), 'deploy: removed').toHaveLength(0);
  });
});
