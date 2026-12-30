// net/joinGate.test.ts: what a connection does about joining when its snapshot applies.
// Every expected step is written by hand, never computed from the facts.

import { describe, expect, it } from 'vitest';
import { decideJoin, type JoinFacts, type JoinStep, needsAccount } from './joinGate';
import type { WorldEntry } from './worldTicket';

const MOVED: WorldEntry = { kind: 'moved', movedAtMs: 1234 };
const UNKNOWN: WorldEntry = { kind: 'first-contact' };
const KNOWN: WorldEntry = { kind: 'join' };

/** An anonymous connection toward no world, with nothing required and nothing stored. */
const PLAIN: JoinFacts = {
  entry: undefined,
  ticketSource: false,
  joinsUnchecked: false,
  firstContactSpent: false,
  accountRequired: false,
  isAccount: false,
  codeUnconsumed: false,
};

const decide = (facts: Partial<JoinFacts>): JoinStep => decideJoin({ ...PLAIN, ...facts });

interface Case {
  readonly title: string;
  readonly facts: Partial<JoinFacts>;
  readonly step: JoinStep;
}

describe('decideJoin: the facts that give each step', () => {
  it.each<Case>([
    {
      title: 'a character that plays under another identity reports the move with its time',
      facts: { entry: MOVED },
      step: { kind: 'report-move', movedAtMs: 1234 },
    },
    {
      title: 'an identity the world does not know runs the first contact when a ticket can be had',
      facts: { entry: UNKNOWN, ticketSource: true },
      step: { kind: 'first-contact' },
    },
    {
      title: 'after the first contact was spent the gate is said again',
      facts: { entry: UNKNOWN, ticketSource: true, firstContactSpent: true },
      step: { kind: 'repeat-gate' },
    },
    {
      title: 'an anonymous connection to a server that needs an account asks for one',
      facts: { accountRequired: true },
      step: { kind: 'account-required' },
    },
    {
      title: 'an anonymous connection to a server that needs no account joins',
      facts: {},
      step: { kind: 'join' },
    },
    {
      title: 'an account connection with a stored code claims',
      facts: { isAccount: true, codeUnconsumed: true },
      step: { kind: 'claim' },
    },
    {
      title: 'an identity the world knows joins, whatever the first contact left behind',
      facts: { entry: KNOWN, ticketSource: true, firstContactSpent: true },
      step: { kind: 'join' },
    },
    {
      title: 'a target that is no world joins, whatever the first contact left behind',
      facts: { ticketSource: true, firstContactSpent: true },
      step: { kind: 'join' },
    },
  ])('$title', ({ facts, step }) => {
    expect(decide(facts)).toEqual(step);
  });
});

interface Pair {
  readonly title: string;
  readonly facts: Partial<JoinFacts>;
  readonly before: JoinStep;
  /** The one fact that changes. */
  readonly flip: Partial<JoinFacts>;
  readonly after: JoinStep;
}

describe('decideJoin: each fact alone flips the answer', () => {
  it.each<Pair>([
    {
      title: 'entry: a move turns the join into a report',
      facts: { entry: KNOWN },
      before: { kind: 'join' },
      flip: { entry: MOVED },
      after: { kind: 'report-move', movedAtMs: 1234 },
    },
    {
      title: 'entry: an unknown identity turns the join into the first contact',
      facts: { entry: KNOWN, ticketSource: true },
      before: { kind: 'join' },
      flip: { entry: UNKNOWN },
      after: { kind: 'first-contact' },
    },
    {
      title: 'ticketSource: an unknown identity joins until a ticket can be had',
      facts: { entry: UNKNOWN },
      before: { kind: 'join' },
      flip: { ticketSource: true },
      after: { kind: 'first-contact' },
    },
    {
      title: 'joinsUnchecked: a world with no check to pass is joined, with no first contact',
      facts: { entry: UNKNOWN, ticketSource: true },
      before: { kind: 'first-contact' },
      flip: { joinsUnchecked: true },
      after: { kind: 'join' },
    },
    {
      title: 'joinsUnchecked: a world with no check to pass is joined, with no gate said again',
      facts: { entry: UNKNOWN, ticketSource: true, firstContactSpent: true },
      before: { kind: 'repeat-gate' },
      flip: { joinsUnchecked: true },
      after: { kind: 'join' },
    },
    {
      title: 'firstContactSpent: the first contact runs once, then the gate is said again',
      facts: { entry: UNKNOWN, ticketSource: true },
      before: { kind: 'first-contact' },
      flip: { firstContactSpent: true },
      after: { kind: 'repeat-gate' },
    },
    {
      title: 'accountRequired: an anonymous connection stops joining',
      facts: {},
      before: { kind: 'join' },
      flip: { accountRequired: true },
      after: { kind: 'account-required' },
    },
    {
      title: 'isAccount: an account joins a server that needs one',
      facts: { accountRequired: true },
      before: { kind: 'account-required' },
      flip: { isAccount: true },
      after: { kind: 'join' },
    },
    {
      title: 'isAccount: an anonymous connection ignores a stored code, an account claims with it',
      facts: { codeUnconsumed: true },
      before: { kind: 'join' },
      flip: { isAccount: true },
      after: { kind: 'claim' },
    },
    {
      title: 'codeUnconsumed: a stored code vetoes the join of an account connection',
      facts: { isAccount: true },
      before: { kind: 'join' },
      flip: { codeUnconsumed: true },
      after: { kind: 'claim' },
    },
  ])('$title', ({ facts, before, flip, after }) => {
    expect(decide(facts)).toEqual(before);
    expect(decide({ ...facts, ...flip })).toEqual(after);
  });
});

describe('decideJoin: which clause wins when two hold', () => {
  const WORLD_GATE: readonly Case[] = [
    {
      title: 'a move',
      facts: { entry: MOVED },
      step: { kind: 'report-move', movedAtMs: 1234 },
    },
    {
      title: 'the first contact',
      facts: { entry: UNKNOWN, ticketSource: true },
      step: { kind: 'first-contact' },
    },
    {
      title: 'the repeated gate',
      facts: { entry: UNKNOWN, ticketSource: true, firstContactSpent: true },
      step: { kind: 'repeat-gate' },
    },
  ];

  describe.each(WORLD_GATE)('$title', ({ facts, step }) => {
    it('wins over the account requirement', () => {
      expect(decide({ ...facts, accountRequired: true })).toEqual(step);
    });

    it('wins over the join of an account connection', () => {
      expect(decide({ ...facts, isAccount: true })).toEqual(step);
    });

    it('wins over the claim', () => {
      expect(decide({ ...facts, isAccount: true, codeUnconsumed: true })).toEqual(step);
    });
  });

  it('the account requirement wins over the join, a stored code or not', () => {
    expect(decide({ accountRequired: true })).toEqual({ kind: 'account-required' });
    expect(decide({ accountRequired: true, codeUnconsumed: true })).toEqual({
      kind: 'account-required',
    });
  });

  it('an unknown identity with no ticket source still meets the account requirement and the claim', () => {
    expect(decide({ entry: UNKNOWN, accountRequired: true })).toEqual({ kind: 'account-required' });
    expect(decide({ entry: UNKNOWN, isAccount: true, codeUnconsumed: true })).toEqual({
      kind: 'claim',
    });
  });
});

describe('needsAccount', () => {
  it.each([
    { accountRequired: false, isAccount: false, needs: false },
    { accountRequired: false, isAccount: true, needs: false },
    { accountRequired: true, isAccount: false, needs: true },
    { accountRequired: true, isAccount: true, needs: false },
  ])('is $needs for required $accountRequired, account $isAccount', ({ needs, ...facts }) => {
    expect(needsAccount(facts)).toBe(needs);
  });
});
