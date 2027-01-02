// net/joinGate.ts — what a connection does about joining when its snapshot applies. Pure: no SDK,
// no DOM, no storage. connection.ts reads the facts and carries the step out.
import type { WorldEntry } from './worldTicket';

/** What an applied snapshot's connection knows when it decides whether to join. */
export interface JoinFacts {
  /** What the world's two rows say; `undefined` toward a target that is no world. */
  readonly entry: WorldEntry | undefined;
  /** Whether a ticket for the world can be had. */
  readonly ticketSource: boolean;
  /** Whether the last first contact to settle found no account check to pass. */
  readonly joinsUnchecked: boolean;
  /** Whether this page already ran a first contact nobody asked for. */
  readonly firstContactSpent: boolean;
  /** Whether the server admits no player without an account. */
  readonly accountRequired: boolean;
  /** Whether the connection was built with an account token. */
  readonly isAccount: boolean;
  /** Whether a guest-claim code is stored and not yet consumed. */
  readonly codeUnconsumed: boolean;
}

export type JoinStep =
  /** The character plays under another identity: nothing is sent. */
  | { readonly kind: 'report-move'; readonly movedAtMs: number }
  /** The world does not know this identity: it checks the account before any join. */
  | { readonly kind: 'first-contact' }
  /** The same on a later snapshot: say again what the gate was last told, and wait for the player. */
  | { readonly kind: 'repeat-gate' }
  /** Nothing is sent: the caller offers the sign-in. */
  | { readonly kind: 'account-required' }
  | { readonly kind: 'join' }
  /** The stored claim goes before any join: sent now or awaited, as the own account row allows. */
  | { readonly kind: 'claim' };

/** An anonymous connection does not join a server that needs an account. */
export function needsAccount(facts: Pick<JoinFacts, 'accountRequired' | 'isAccount'>): boolean {
  return facts.accountRequired && !facts.isAccount;
}

/**
 * The first clause that holds decides. A player who asked the world to erase them never gets here
 * while the world does not know them: connection.ts repeats the gate and sends nothing. A world's own gate comes first. While no ticket can be had,
 * or the last first contact found no check to pass, an unknown identity goes on to the clauses
 * below and the world answers the join. An account connection has one veto on its join, the claim
 * code; whether its own account row is there is no fact here (AUTH-52).
 */
export function decideJoin(facts: JoinFacts): JoinStep {
  const { entry } = facts;
  if (entry?.kind === 'moved') return { kind: 'report-move', movedAtMs: entry.movedAtMs };
  if (entry?.kind === 'first-contact' && facts.ticketSource && !facts.joinsUnchecked) {
    return facts.firstContactSpent ? { kind: 'repeat-gate' } : { kind: 'first-contact' };
  }
  if (needsAccount(facts)) return { kind: 'account-required' };
  if (!facts.isAccount || !facts.codeUnconsumed) return { kind: 'join' };
  return { kind: 'claim' };
}
