// @vitest-environment happy-dom
//
// ui/domParts.test.ts — the shared DOM helpers the constructed views build on: `ensureElement`
// finds an element by id or creates a hidden one under a parent, and `frameAnchor` picks where a
// constructed frame mounts (#frame-layer, else #game-screen, else <body>) without creating anything.
import { beforeEach, describe, expect, it } from 'vitest';
import { ensureElement, frameAnchor } from './domParts';

function countById(id: string): number {
  return document.querySelectorAll(`[id="${id}"]`).length;
}

beforeEach(() => {
  document.body.replaceChildren();
});

describe('ensureElement creates a missing element', () => {
  it('creates a div appended as the last child of document.body by default', () => {
    const sibling = document.createElement('span');
    sibling.id = 'dp-sibling-default';
    document.body.appendChild(sibling);

    const el = ensureElement('dp-default');

    expect(el.tagName).toBe('DIV');
    expect(el.id).toBe('dp-default');
    expect(el.parentElement).toBe(document.body);
    expect(document.body.lastElementChild).toBe(el);
    expect(document.body.children.length).toBe(2);
    expect(document.body.firstElementChild).toBe(sibling);
  });

  it('creates the element hidden with an inline display of none', () => {
    const el = ensureElement('dp-hidden');
    expect(el.style.display).toBe('none');
  });

  it('creates the element with the requested tag', () => {
    expect(ensureElement('dp-tag-button', 'button').tagName).toBe('BUTTON');
    expect(ensureElement('dp-tag-h2', 'h2').tagName).toBe('H2');
    expect(ensureElement('dp-tag-p', 'p').tagName).toBe('P');
  });

  it('appends the created element as the last child of an explicit parent, not of body', () => {
    const parent = document.createElement('section');
    parent.id = 'dp-parent';
    const existingChild = document.createElement('span');
    parent.appendChild(existingChild);
    document.body.appendChild(parent);

    const el = ensureElement('dp-in-parent', 'p', parent);

    expect(el.parentElement).toBe(parent);
    expect(parent.lastElementChild).toBe(el);
    expect(parent.children.length).toBe(2);
    expect(document.body.children.length).toBe(1);
    expect(el.tagName).toBe('P');
    expect(el.style.display).toBe('none');
  });

  it('creates exactly one element carrying the id', () => {
    ensureElement('dp-once');
    expect(countById('dp-once')).toBe(1);
  });
});

describe('ensureElement returns an element already in the document', () => {
  it('returns the existing node itself, without creating a second one', () => {
    const existing = document.createElement('div');
    existing.id = 'dp-existing';
    document.body.appendChild(existing);

    const el = ensureElement('dp-existing');

    expect(el).toBe(existing);
    expect(countById('dp-existing')).toBe(1);
    expect(document.body.children.length).toBe(1);
  });

  it('leaves a nested existing node in its container instead of moving it to the given parent', () => {
    const container = document.createElement('div');
    container.id = 'dp-container';
    const existing = document.createElement('div');
    existing.id = 'dp-nested';
    container.appendChild(existing);
    const otherParent = document.createElement('div');
    otherParent.id = 'dp-other-parent';
    document.body.append(container, otherParent);

    const el = ensureElement('dp-nested', 'div', otherParent);

    expect(el).toBe(existing);
    expect(existing.parentElement).toBe(container);
    expect(otherParent.children.length).toBe(0);
  });

  it('keeps the visible display of an existing node', () => {
    const blockNode = document.createElement('div');
    blockNode.id = 'dp-visible-block';
    blockNode.style.display = 'block';
    const unsetNode = document.createElement('div');
    unsetNode.id = 'dp-visible-unset';
    document.body.append(blockNode, unsetNode);

    expect(ensureElement('dp-visible-block').style.display).toBe('block');
    expect(ensureElement('dp-visible-unset').style.display).toBe('');
  });

  it('keeps the tag of an existing node when a different tag is requested', () => {
    const existing = document.createElement('span');
    existing.id = 'dp-span';
    document.body.appendChild(existing);

    const el = ensureElement('dp-span', 'button');

    expect(el).toBe(existing);
    expect(el.tagName).toBe('SPAN');
    expect(countById('dp-span')).toBe(1);
  });

  it('returns on a second call the identical node the first call created', () => {
    const first = ensureElement('dp-idem', 'h2');
    const second = ensureElement('dp-idem', 'h2');

    expect(second).toBe(first);
    expect(countById('dp-idem')).toBe(1);
    expect(document.body.children.length).toBe(1);
  });
});

describe('the body default is read at call time', () => {
  it('creates under and anchors to the current document.body after the body is replaced', () => {
    const fresh = document.createElement('body');
    document.documentElement.replaceChild(fresh, document.body);
    expect(document.body).toBe(fresh);

    expect(ensureElement('dp-fresh-body').parentElement).toBe(fresh);
    expect(frameAnchor()).toBe(fresh);
  });
});

describe('frameAnchor', () => {
  it('returns #frame-layer when it sits inside an existing #game-screen', () => {
    const gameScreen = document.createElement('div');
    gameScreen.id = 'game-screen';
    const frameLayer = document.createElement('div');
    frameLayer.id = 'frame-layer';
    gameScreen.appendChild(frameLayer);
    document.body.appendChild(gameScreen);

    expect(frameAnchor()).toBe(frameLayer);
  });

  it('returns #game-screen when there is no #frame-layer', () => {
    const gameScreen = document.createElement('div');
    gameScreen.id = 'game-screen';
    document.body.appendChild(gameScreen);

    expect(frameAnchor()).toBe(gameScreen);
  });

  it('returns a #frame-layer that sits straight under body with no #game-screen present', () => {
    const frameLayer = document.createElement('div');
    frameLayer.id = 'frame-layer';
    document.body.appendChild(frameLayer);

    expect(frameAnchor()).toBe(frameLayer);
  });

  it('returns document.body when neither #frame-layer nor #game-screen exists', () => {
    expect(frameAnchor()).toBe(document.body);
  });

  it('creates no element in any of its three outcomes', () => {
    expect(frameAnchor()).toBe(document.body);
    expect(document.body.children.length).toBe(0);

    const gameScreen = document.createElement('div');
    gameScreen.id = 'game-screen';
    document.body.appendChild(gameScreen);
    expect(frameAnchor()).toBe(gameScreen);
    expect(document.body.children.length).toBe(1);
    expect(gameScreen.children.length).toBe(0);

    const frameLayer = document.createElement('div');
    frameLayer.id = 'frame-layer';
    gameScreen.appendChild(frameLayer);
    expect(frameAnchor()).toBe(frameLayer);
    expect(document.body.children.length).toBe(1);
    expect(gameScreen.children.length).toBe(1);
    expect(frameLayer.children.length).toBe(0);
  });
});
