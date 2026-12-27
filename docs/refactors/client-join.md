# The client's join gate: where a rule on who may join lives

A connection decides, at each applied snapshot, whether it joins the game, asks a world to check
the account first, asks the player for an account, or completes a guest claim. This plan says where
that decision lives and where the next rule of its kind is written. It is measured at commit
`7fea7caf`; `client/src/net/connection.ts` is unchanged since `5095cebd`.

## 1. What exists

### 1.1 The gate

The gate is the if-chain in the `onApplied` handler of `openBaseSet`, which is declared in the
`onConnect` callback of the builder in `build`, in `connect` (`client/src/net/connection.ts`). It
runs once per applied base snapshot, after the stale check and the link's unfreeze and before the
world scope opens.

What it reads:

| Fact | Where it comes from | Written by |
| --- | --- | --- |
| the claim code is unconsumed | `claimCode.hasUnconsumed(globalThis, opts.uri, opts.db)`, read first | `startSignIn` (mint, and clear when the registration is refused), `applyClaim` in `shell/account.ts` (clear) |
| the build is an account build | `credential.kind === 'account'`, a parameter of `build` | `attemptBuild` passes it |
| the target is a world | `isWorld`, a constant of `connect` from `opts.targetKind` | nothing |
| the world's two rows | `worldEntryFor({ known: worldKnowsIdentity(conn), movedAtMs: ownMoveTime(conn) })`, read from the SDK cache only when `isWorld` | the server |
| a ticket source was given | `world !== undefined`, a constant of `connect` | nothing |
| `joinsUnchecked` | a `let` of `connect` | `runFirstContact`, when a contact settles |
| `firstContactSpent` | a `let` of `connect` | the gate itself |
| `lastRaised` | a `let` of `connect` | `runFirstContact`, three writes |
| `accountRequired` | a `let` of `connect`, initially `opts.accountRequired === true \|\| opts.signIn === 'shell'` | `attemptJoin`, on an ownership refusal toward a target that is no world |
| the own account row is there | `store.ownAccount(identity) !== undefined \|\| ownAccountCached(conn)`, read only in the last arm | the server; `ingestAccount` |

What it picks, in this order (the first that holds):

1. **Report a move.** The world's rows say the character plays under another identity:
   `reportMove(entry.movedAtMs)`. Nothing is sent.
2. **Run first contact.** The world does not know the identity, a ticket source was given,
   `joinsUnchecked` is off and `firstContactSpent` is off: the gate sets `firstContactSpent` and
   calls `runFirstContact(c, false)`.
3. **Say the world's gate again.** The same, with `firstContactSpent` on:
   `opts.onWorldGate?.(lastRaised)`.
4. **Ask for an account.** `accountRequired` and an anonymous build: `opts.onAccountRequired?.()`.
5. **Join.** An anonymous build, or an account build with no unconsumed claim code:
   `attemptJoin(wrapReducerLogging(c, opts.onSend), opts.onError)`.
6. **Send the claim.** An account build with an unconsumed code whose own account row is in the
   store or the cache: `sendClaim(c)`, then `opts.onClaimPending?.(code)`.
7. **Await the claim.** The same with no own account row, and also when `sendClaim` answered no
   code (none stored by then, or the reducer call threw): `claim = 'awaiting'` and
   `opts.onClaimAwaitingAccount?.()`.

Outcomes 6 and 7 are one arm of the chain. Which of them happens is settled inside the arm, partly
by what `sendClaim` returns.

### 1.2 The functions of `connection.ts` the section names

| Function | What it holds |
| --- | --- |
| `connect` | Every binding that outlives a build (the gate's `joinsUnchecked`, `firstContactSpent`, `lastRaised` and `accountRequired` among them), the page listeners, and every function below as a closure. |
| `build` | One connection: the per-build claim latch (`claim`, `sendClaim`, `sendAwaitedClaim`), the move report (`reportedMoveAt`, `reportMove`), the world scope's state and executor (`scope`, `scopeHandles`, `scopeConn`, `scopeTimer`, `endScope`, `scopeEvent`, `runScopeEffect`, `runScope`), the builder chain with its four lifecycle callbacks, and the call to `wireTables`. |
| `openBaseSet` | The base subscription: its `onApplied` handler, its error callback and the query list. |
| the `onApplied` handler | Five parts in a fixed order: the stale check; the link coming up (watchdog, rebuild timer, owner views, reconnect state, session terminal); the gate of 1.1; the world scope opening; the hydration flag, `hadSession` and `onReady` or `onReconnect`. |
| `attemptJoin` | The one `joinGame` send, and what its rejection means: an ownership refusal (nothing when a newer build exists; toward a world `unreachable`, `not-entitled` or `onOwnershipRefused` by the world's row in the cache and whether a source was given; toward any other target `accountRequired` on and `onOwnershipRefused`), `already joined` (nothing), anything else (`onError('join', …)`). |
| `runFirstContact` | One first contact at a time per build (`contactGen`), the wiring of `firstContact` to the ticket source and the `checkAccount` procedure, and what a settled contact does: it writes `joinsUnchecked` and `lastRaised`, reports to the world's gate, joins, and starts the sign-in when the player asked. |
| `join` (returned object) | A join the page asks for on the live link: nothing while frozen or unbuilt, nothing for an anonymous build while `accountRequired` (the clause the gate also holds, written a second time with `currentIsAccount`), else `attemptJoin`. Its one caller is the claim flow (`applyClaim` in `shell/account.ts`). |
| `ingestAccount` (in `wireTables`) | An own or foreign `my_account` row: the superseded-socket guard, the store write, the re-join on the `PendingDeletion` to `Active` edge (`shouldRejoinAfterAccountChange`, a pure exported function of this file, vetoed by an unconsumed claim code), and `onOwnAccount`, which sends a claim the gate left waiting. |
| `wireTables` | The row handlers of every table and view, registered per build. |
| `resolveCredential` | The inputs of the credential decision: the sticky decline, the shell's answer or the OIDC renewal, and the transient-error counter. Past its two anonymous returns it returns what `decideShellCredential` or `decideConnectCredential` decides. |
| `attemptBuild` | The one caller of `build`: the attempt's start (generation, watchdog), the credential resolve inside its exception boundary, and an if-chain over the credential's kind that carries each kind out. |
| `sendClaim` (in `build`) | The `complete_guest_claim` send on the raw connection, the `'sent'` latch and the routing of the reducer's answer to `onClaimResult`. |
| `openCheck` | One server check: its subscription, the verdict from `net/protocolCheck.ts`, the re-judge on a row change. |
| `handleDrop`, `wipeLink`, `supersede`, `failAttempt`, `scheduleRebuild` | The drop path, the wipe of a dead link's rows, the end of a build with no link, one rung of the ladder, one rebuild timer. |

### 1.3 The section's claims, checked at the base

Each claim of the spec section holds at `7fea7caf`, with these differences and additions.

- **The gate reads one more input than the section lists:** the target's kind (`isWorld`). The
  world's rows are read only for a world.
- **"Send the claim" and "await the claim" are one arm.** The chain has five arms and one nested
  choice (first contact or say again); the seven outcomes are what those produce.
- **Three files reach the real `connect()` besides the two the section names:**
  `connection.conversationCoalesce.test.ts`, `main.protocolCheck.test.ts` and
  `main.targetKindGate.test.ts`. The second asserts a join toward a `local` target with no ticket
  source.
- **A switch with no default arm is not checked by the compiler in a function that returns
  nothing.** `runScopeEffect` is one: a `ScopeEffect` kind with no case would compile and do
  nothing. Where the repository ties such a switch to its union it writes `x satisfies never`
  (`tokenPersistenceFor` in `net/authToken.ts` in a default arm; `statusTagOf` in
  `tactics/storeMap.ts` as the last statement, with no default arm).
- **No check reads the two statements comments say `G18` pins.** No test, eval or script reads
  `connection.ts` as text. The comment in `sendClaim` ("G18 pins that exact needle") and the header
  of `net/claimCode.test.ts` ("pinned by G18 as the contiguous statement") describe a pin that was
  replaced by `connection.runtime.test.ts`.
- **Coverage.** `client/vite.config.ts` excludes `src/net/connection.ts` by path. The comment
  above the list names an eval that guards the set (`dom-shell-coverage-exclusion`); that eval is
  gone, and coverage is a report with no threshold. A new file under `client/src/net/` is measured.
- **`serve` exists twice** in `desktop/electron/src/`: the section means the exported one in
  `server.ts`, whose `run` is the outline. `listenBeyond` is a closure of `startGate` in
  `hostGate.ts`. The parts they call (`securedServer`, `connectionCounts` and `limitConnections` in
  `hostGate.ts`, `settledOptions` in `server.ts`) are functions of the file that take what they
  read.

### 1.4 The tests that assert each outcome

Every test here drives `connect()` over a mocked `../module_bindings` (and a scripted
`createOidcClient`); `claimCode`, the store, `worldTicket.ts` and `credentialDecision.ts` are real.
CT is `client/src/net/connection.test.ts`; RT is `client/src/net/connection.runtime.test.ts`. A
test is named by the start of its title.

| Outcome | Asserted by | Not asserted by any test |
| --- | --- | --- |
| 1. report a move | RT "an own my_world_move row in the snapshot reports moved once with its time, even when its insert callback follows, and neither joins nor asks for a ticket" | the order of `moved` against `onReady` |
| 2. run first contact | RT "an unknown identity asks the source for a ticket for the world, calls check_account with it once the ticket resolved, and joins only after the procedure answered ok"; RT "a my_world_account row of another identity counts as unknown" | a page whose first unknown snapshot is a reconnect's |
| 3. say the gate again | RT "the automatic first contact runs once per connect()"; RT "after the automatic first contact reported refused with a reason"; RT "after the automatic first contact ended entitled"; RT "[rb-176.3] after a source answered none and a checkIn() then raised" | nothing |
| 4. ask for an account | CT "an anonymous build of a connection that requires an account calls no joinGame on its applied snapshot and reports onAccountRequired once, before onReady"; CT "each later applied snapshot of a required anonymous connection reports onAccountRequired again, just before onReconnect"; RT "after a join refused with "ownership required" toward an official target, the rebuilt snapshot sends no join" | nothing |
| 5. join, anonymous | RT "ANON: a never-authenticated tab makes no OIDC call, joins"; CT "with no account required an anonymous build joins on its applied snapshot" | nothing |
| 5. join, account, no code | RT "ACCOUNT: a renewed session builds with the account JWT"; CT "an account build of a connection that requires an account joins on its applied snapshot" | nothing |
| 5. join, the world knows the identity | RT "a known identity (an own my_world_account row) joins at the applied snapshot and asks the source nothing" | nothing |
| 5. join, a world and no ticket source | RT "a join refused with "ownership required" for an unknown identity with no world source reports unreachable" (the join goes out); `main.protocolCheck.test.ts` "opens the base set and joins when the server numbers equal the client protocol" | nothing |
| 5. join, `joinsUnchecked` | RT "[rb-176.3] toward a ${kind} target, after a source answered none, the snapshot of the rebuilt connection joins again with no gate raised"; RT "[rb-176.3] after a world answered that it checks no account" | that the source is not asked again (the first asserts no `check_account` call, the second neither) |
| 6. send the claim | RT "a row inside the first snapshot sends once from the gate, and later inserts and updates send nothing more" (the cache); RT "a throw in the claim-success handler is not reported as a claim rejection" (the store) | that no `joinGame` goes out; that the send bypasses the dev logger (asserted for the late send only); `onClaimPending` ahead of `onReady` |
| 7. await the claim | RT "CLAIM-VETO: an unconsumed claim code vetoes the join on an ACCOUNT build only"; CT "an account build with an unconsumed claim code keeps the claim veto while an account is required"; RT "a row landing after the first snapshot sends complete_guest_claim once"; RT "a snapshot row of another identity is no account of this player: the gate awaits" | the fall back from a send that answered no code; `onClaimAwaitingAccount` ahead of `onReady` |

The orders the section fixes: the stale check first is asserted (RT "a late base-set apply of a
timed-out attempt leaves input frozen", RT "a late snapshot apply from a connection that already
dropped revives nothing"); `onAccountRequired` ahead of `onReady` and `onReconnect` is asserted
(the two CT tests of outcome 4). The gate ahead of the world scope is asserted only for the gate's
first statement (RT "an applied snapshot whose onApplied throws from %s still connects the link").
No test asserts a claim callback or `onWorldGate` ahead of `onReady`, and none makes `onReady`
throw to see the hydration flag.

The neighbours: `join()` has eleven E1-JOIN tests and four acs-7 tests in CT, among them "join() on
an anonymous build while an account is required calls no joinGame" and "join() on an account build
while an account is required sends joinGame". `ingestAccount`'s re-join has E1-REJOIN-01 to -18
and the pure rule E1-DECIDE-01 to -08. `attemptBuild`'s six kinds each have a test in RT's
"connect() credential wiring (runtime)" (`RETRY`, `SESSION-EXPIRED`, `SIGN-IN-FAILED`, `ANON`,
`ACCOUNT`; `auth-service-unreachable` inside `RETRY`). `attemptJoin`'s refusal has a test for every
arm but two: a world that does not know the identity when a ticket source was given (the tested
case has no source), and a refusal that settles while no connection is current.

No Playwright spec drives outcomes 1, 2, 3, 6 or 7 through a page. `client/e2e/signin-gate.spec.ts`
drives 4 and 5, and `client/e2e/local-identity.spec.ts` the known-identity join.

## 2. The remedies

Four are sketched: the three the section lists, and (b) and (c) together, since neither excludes
the other. Each sketch is the gate at `7fea7caf` in that shape. A trailing comment names the
replayed commit that would have written the line.

### 2.1 (a) A restructure: `onApplied` as an outline

One function reshaped in one file. The parts are closures of `build`.

```ts
// in build(), beside sendClaim and reportMove
const contactOrRepeat = (c: DbConnection): void => {                      // lpw-24
  if (firstContactSpent) {
    opts.onWorldGate?.(lastRaised);
  } else {
    firstContactSpent = true;
    runFirstContact(c, false);
  }
};
const claimAtGate = (c: DbConnection): void => {
  const code =
    store.ownAccount(identity) !== undefined || ownAccountCached(conn) ? sendClaim(c) : undefined;
  if (code !== undefined) {
    opts.onClaimPending?.(code);
  } else {
    claim = 'awaiting';
    opts.onClaimAwaitingAccount?.();
  }
};
const passJoinGate = (c: DbConnection): void => {
  const codeUnconsumed = claimCode.hasUnconsumed(globalThis, opts.uri, opts.db);
  const isAccount = credential.kind === 'account';
  const entry = isWorld                                                    // lpw-24
    ? worldEntryFor({ known: worldKnowsIdentity(conn), movedAtMs: ownMoveTime(conn) })
    : undefined;
  if (entry?.kind === 'moved') reportMove(entry.movedAtMs);                // lpw-24
  else if (entry?.kind === 'first-contact' && world !== undefined && !joinsUnchecked) {
    contactOrRepeat(c);                                 // lpw-24; `!joinsUnchecked` is rb-176
  } else if (accountRequired && !isAccount) opts.onAccountRequired?.();    // acs-7
  else if (!isAccount || !codeUnconsumed) {
    attemptJoin(wrapReducerLogging(c, opts.onSend), opts.onError);
  } else claimAtGate(c);
};
const openWorldScope = (c: DbConnection): void => {
  /* the eight statements from `scopeConn = c` to `runScope()` */
};

// the handler
.onApplied(() => {
  if (stale() || dropped.has(conn)) return;
  disarmWatchdog();
  cancelRebuild();
  ownerViews.markAllDirty();
  state = onConnected(state);
  sessionMode = 'hidden';
  passJoinGate(c);
  openWorldScope(c);
  snapshotApplied = true;
  hadSession = true;
  if (reconnecting) opts.onReconnect(identity);
  else opts.onReady(identity);
})
```

`passJoinGate` reads `isWorld`, `world`, `joinsUnchecked`, `firstContactSpent`, `lastRaised`,
`accountRequired`, `credential`, `conn`, `identity`, `store`, `opts` and `claim`, and calls five
other closures. As a function of the file that takes what it reads it would take all of those; as
a closure it takes `c` and reads the rest where they are declared. No statement changes, so no
test is needed that does not exist.

### 2.2 (b) The decision as a pure function in `client/src/net/joinGate.ts`

A new module with its own test, and the gate in `connection.ts` reduced to the facts, the call and
a switch.

```ts
// net/joinGate.ts
import type { WorldEntry } from './worldTicket';

/** What an applied snapshot's connection knows when it decides whether to join. */
export interface JoinFacts {
  /** What the world's two rows say; `undefined` toward a target that is no world. */
  readonly entry: WorldEntry | undefined;                                  // lpw-24
  /** Whether a ticket for the world can be had. */
  readonly ticketSource: boolean;                                          // lpw-24
  /** Whether the last first contact to settle found no account check to pass. */
  readonly joinsUnchecked: boolean;                                        // rb-176
  /** Whether this page already ran a first contact nobody asked for. */
  readonly firstContactSpent: boolean;                                     // lpw-24
  /** Whether the server admits no player without an account. */
  readonly accountRequired: boolean;                                       // acs-7
  /** Whether the connection was built with an account token. */
  readonly isAccount: boolean;
  /** Whether a guest-claim code is stored and not yet consumed. */
  readonly codeUnconsumed: boolean;
}

export type JoinStep =
  | { readonly kind: 'report-move'; readonly movedAtMs: number }           // lpw-24
  | { readonly kind: 'first-contact' }                                     // lpw-24
  | { readonly kind: 'repeat-gate' }                                       // lpw-24
  | { readonly kind: 'account-required' }                                  // acs-7
  | { readonly kind: 'join' }
  /** The stored claim goes before any join: sent now or awaited, as the own account row allows. */
  | { readonly kind: 'claim' };

/** An anonymous connection does not join a server that needs an account. */
export function needsAccount(facts: Pick<JoinFacts, 'accountRequired' | 'isAccount'>): boolean {
  return facts.accountRequired && !facts.isAccount;                        // acs-7
}

export function decideJoin(facts: JoinFacts): JoinStep {
  const { entry } = facts;
  if (entry?.kind === 'moved') return { kind: 'report-move', movedAtMs: entry.movedAtMs };  // lpw-24
  if (entry?.kind === 'first-contact' && facts.ticketSource && !facts.joinsUnchecked) {     // lpw-24; rb-176
    return facts.firstContactSpent ? { kind: 'repeat-gate' } : { kind: 'first-contact' };
  }
  if (needsAccount(facts)) return { kind: 'account-required' };            // acs-7
  if (!facts.isAccount || !facts.codeUnconsumed) return { kind: 'join' };
  return { kind: 'claim' };
}
```

```ts
// net/connection.ts, in build(), beside runScopeEffect
const runJoinStep = (c: DbConnection, step: JoinStep): void => {
  switch (step.kind) {
    case 'report-move':                                                    // lpw-24
      reportMove(step.movedAtMs);
      return;
    case 'first-contact':                                                  // lpw-24
      firstContactSpent = true;
      runFirstContact(c, false);
      return;
    case 'repeat-gate':                                                    // lpw-24
      opts.onWorldGate?.(lastRaised);
      return;
    case 'account-required':                                               // acs-7
      opts.onAccountRequired?.();
      return;
    case 'join':
      attemptJoin(wrapReducerLogging(c, opts.onSend), opts.onError);
      return;
    case 'claim':
      claimAtGate(c);   // the arm's statements as they are today, as in 2.1
      return;
  }
  step satisfies never;
};

// the gate, in the handler
const codeUnconsumed = claimCode.hasUnconsumed(globalThis, opts.uri, opts.db);
runJoinStep(
  c,
  decideJoin({
    entry: isWorld                                                         // lpw-24
      ? worldEntryFor({ known: worldKnowsIdentity(conn), movedAtMs: ownMoveTime(conn) })
      : undefined,
    ticketSource: world !== undefined,                                     // lpw-24
    joinsUnchecked,                                                        // rb-176
    firstContactSpent,                                                     // lpw-24
    accountRequired,                                                       // acs-7
    isAccount: credential.kind === 'account',
    codeUnconsumed,
  }),
);

// join(), in the returned object
if (needsAccount({ accountRequired, isAccount: currentIsAccount })) return;   // acs-7
```

- The function returns six steps for the seven outcomes. The own account row is read only inside
  the claim arm today, from the store and then the cache, and what `sendClaim` answers can still
  turn a send into a wait. A function given the row as a fact would have it read at every
  snapshot, and could still not say which of the two happens. So `claim` is one step, and
  `claimAtGate` keeps the arm's statements as they are.
- The facts are read in today's order: the claim code, then the world's two rows.
- The four bindings stay `let`s of `connect`, written where they are written today. What ties a
  binding to its clause is the field of `JoinFacts`: the literal in the handler does not compile
  without it, and `runJoinStep` does not compile without a case for each step.
- `joinGate.test.ts` needs no mock: it calls `decideJoin` with literals.
- The chain's control flow is rewritten. Each step has a test that asserts its outcome through
  `connect()` (1.4); the two outcomes of the `claim` step are not rewritten.

### 2.3 (c) An object that owns the world gate's bindings

`firstContactSpent`, `lastRaised`, `joinsUnchecked` and `contactGen` leave `connect` for an object
built once there, as `createOwnerViewReconciler` and `createAuthTokenGate` are. The chain stays in
the handler.

```ts
// net/worldTicket.ts
export interface WorldContactMemory {
  /** A snapshot of an identity the world does not know, with a ticket source: pass on to the
   *  rest of the gate, run the page's one unasked contact (this call spends it), or say again
   *  what the gate was last told. */
  atUnknownSnapshot():
    | { readonly kind: 'pass' }
    | { readonly kind: 'contact' }
    | { readonly kind: 'repeat'; readonly event: WorldGateEvent };
  /** Takes build `gen`'s contact slot; false while a contact is in flight on it. */
  begin(gen: number): boolean;
  /** Frees the slot if build `gen` still holds it. */
  end(gen: number): void;
  /** A contact settled on the live link. */
  settled(outcome: Exclude<FirstContactOutcome, { readonly kind: 'superseded' }>): void;
  /** The gate was told `event` after the contact settled. */
  raised(event: WorldGateEvent): void;
}

export function createWorldContactMemory(): WorldContactMemory {
  let automaticSpent = false;                                              // lpw-24
  let lastRaised: WorldGateEvent = { kind: 'sign-in-needed' };             // lpw-24
  let joinsUnchecked = false;                                              // rb-176
  let contactGen = 0;                                                      // lpw-24
  return {
    atUnknownSnapshot() {
      if (joinsUnchecked) return { kind: 'pass' };                         // rb-176
      if (automaticSpent) return { kind: 'repeat', event: lastRaised };
      automaticSpent = true;
      return { kind: 'contact' };
    },
    begin(gen) {
      if (contactGen === gen) return false;
      contactGen = gen;
      return true;
    },
    end(gen) {
      if (contactGen === gen) contactGen = 0;
    },
    settled(outcome) {
      joinsUnchecked = outcome.kind === 'no-check';                        // rb-176
      if (outcome.kind === 'entitled') lastRaised = { kind: 'sign-in-needed' };
      else if (outcome.kind !== 'no-check') lastRaised = outcome;
    },
    raised(event) {
      lastRaised = event;
    },
  };
}
```

```ts
// net/connection.ts
const contact = createWorldContactMemory();          // in connect, in place of four `let`s

// the gate, in the handler
const door =
  entry?.kind === 'first-contact' && world !== undefined ? contact.atUnknownSnapshot() : undefined;
if (entry?.kind === 'moved') reportMove(entry.movedAtMs);
else if (door?.kind === 'contact') runFirstContact(c, false);
else if (door?.kind === 'repeat') opts.onWorldGate?.(door.event);
else if (accountRequired && !isAccount) opts.onAccountRequired?.();
else if (!isAccount || !codeUnconsumed) attemptJoin(wrapReducerLogging(c, opts.onSend), opts.onError);
else { /* the claim arm as it is */ }

// runFirstContact
if (world === undefined || !contact.begin(buildGen)) return;
const gen = buildGen;
// … firstContact({ … }) as today …
  .then(async (outcome) => {
    if (outcome.kind === 'superseded' || !live()) return;
    contact.settled(outcome);
    if (outcome.kind === 'entitled' || outcome.kind === 'no-check') {
      if (outcome.kind === 'entitled') opts.onWorldGate?.(outcome);
      if (current !== undefined) attemptJoin(current, opts.onError);
      return;
    }
    opts.onWorldGate?.(outcome);
    if (asked && outcome.kind === 'sign-in-needed' && !(await tickets.signIn()) && live()) {
      contact.raised({ kind: 'unreachable' });
      opts.onWorldGate?.({ kind: 'unreachable' });
    }
  })
  .catch((err) => console.error('[net] world gate handler threw', err))
  .finally(() => contact.end(gen));
```

- The object takes no collaborator: it holds four values and answers from them. Its test needs no
  connection.
- `accountRequired` is not one of its bindings, and neither is the claim latch. The account
  clause, the claim veto and the move stay in the handler's chain.
- Each memory write still happens before the report it belongs to, as today.
- The world arm of the chain and the body of `runFirstContact`'s `then` are rewritten. Their
  outcomes are asserted by the tests of outcomes 2, 3 and 5 (`joinsUnchecked`) in 1.4 and by RT's
  "connect(): the world account gate" tests of each contact outcome, of `checkIn()` while a contact
  is pending, and of a contact that settles after a drop.

### 2.4 (b) and (c) together

`decideJoin` of 2.2 holds the rule, so the object of 2.3 has no question left to answer. It holds
the four values behind accessors:

```ts
// net/worldTicket.ts
export interface WorldContactMemory {
  /** The two facts the gate's decision reads. */
  remembered(): { readonly firstContactSpent: boolean; readonly joinsUnchecked: boolean };
  lastRaised(): WorldGateEvent;
  spendAutomatic(): void;
  begin(gen: number): boolean;
  end(gen: number): void;
  settled(outcome: Exclude<FirstContactOutcome, { readonly kind: 'superseded' }>): void;
  raised(event: WorldGateEvent): void;
}

// net/connection.ts, the gate's facts
decideJoin({ entry, ticketSource: world !== undefined, ...contact.remembered(),
  accountRequired, isAccount: credential.kind === 'account', codeUnconsumed })

// runJoinStep
case 'first-contact':
  contact.spendAutomatic();
  runFirstContact(c, false);
  return;
case 'repeat-gate':
  opts.onWorldGate?.(contact.lastRaised());
  return;
```

`runFirstContact` is as in 2.3.

## 3. The three commits, sketched twice

Each commit's change to `connection.ts` as it landed, then as it would land on each shape of
section 2. "Places" are separate sites in production code that the change has to write and keep in
step with each other.

### 3.1 rb-176 (`5095cebd`): a world with no check

A contact that finds nothing to check (the source gets no ticket for this world, or the world's
build checks no account) joins, and every later snapshot of the page joins as one with no ticket
source does.

**As it landed.** Three places in `connection.ts`, tied by the name `joinsUnchecked`:

```ts
let joinsUnchecked = false;                                    // in connect
joinsUnchecked = outcome.kind === 'no-check';                  // in runFirstContact's then
} else if (entry?.kind === 'first-contact' && world !== undefined && !joinsUnchecked) {   // the gate
```

Its tests (RT, eight titles that begin "[rb-176.3]", three of them loops) each build a connection
and answer a contact, and six of them apply a second snapshot.

| Shape | Places | What is written |
| --- | --- | --- |
| (a) | 3, in `connection.ts` | The same three lines; the clause is in `passJoinGate`. |
| (b) | 3 in `connection.ts`, 2 in `joinGate.ts` | The binding and its write as landed. `joinsUnchecked` in `JoinFacts` and `&& !facts.joinsUnchecked` in `decideJoin`; the facts literal then fails to compile until it passes the binding. The rule's rows go in `joinGate.test.ts`; the tests through `connect()` still show that a settled contact is remembered. |
| (c) | 3, in `createWorldContactMemory` | The binding, its write in `settled` and the `pass` answer of `atUnknownSnapshot`, with the object's test. `connection.ts` already reads `door` and falls through on `pass`: it does not change. |
| (b) and (c) | 3 in the object, 2 in `joinGate.ts` | The binding, its write and the field of `remembered()`; the fact and the clause. `connection.ts` spreads `remembered()` and does not change. |

### 3.2 acs-7 (`5616a510`): the account-required outcome

An anonymous connection sends no `join_game` to a server that needs an account: the caller says so
up front, or the first ownership refusal teaches it.

**As it landed.** Seven places in `connection.ts` besides the three new options:

```ts
let accountRequired = opts.accountRequired === true;           // in connect
let currentIsAccount = false;                                  // in connect
accountRequired = true; opts.onOwnershipRefused?.(); return;   // in attemptJoin's catch
if (accountRequired && !isAccount) { opts.onAccountRequired?.(); } else if (…)   // the gate
currentIsAccount = credential.kind === 'account';              // in attemptBuild
if (accountRequired) { beginOidcRedirect(oidc); return; }      // in startSignIn
if (accountRequired && !currentIsAccount) return;              // in join()
```

The gate's clause and `join()`'s clause are the same rule written twice.

| Shape | Places | What is written |
| --- | --- | --- |
| (a) | 7, in `connection.ts` | The same seven; the gate's clause is in `passJoinGate`. |
| (b) | 6 in `connection.ts`, 3 in `joinGate.ts` | In `joinGate.ts`: `accountRequired` in `JoinFacts`, the step `account-required`, and `needsAccount` with its clause in `decideJoin`. In `connection.ts`: the two bindings, their two writes and `startSignIn`'s clause as landed; the fact in the literal and `case 'account-required'` in `runJoinStep`, each demanded by the compiler; `join()` calls `needsAccount`. The rule is written once. |
| (c) | 7, in `connection.ts` | Not changed by this remedy: `accountRequired` is not a binding of the world's gate. As landed. |
| (b) and (c) | as (b) | The object is not involved. |

### 3.3 lpw-24 (`b1fde336`): the world's gate

A connection to a single-player world or a friends server reads its own two rows there before it
joins: a move sends nothing, a known identity joins, an unknown one has the world check the
account when a ticket can be had.

**As it landed.** The pure half went to a new module, `net/worldTicket.ts` (`worldEntryFor`,
`firstContact`, `worldGateStep`), with its own test. In `connection.ts`:

```ts
let firstContactSpent = false;                                 // in connect
let lastRaised: WorldGateEvent = { kind: 'sign-in-needed' };   // in connect
let contactGen = 0;                                            // in connect
function worldKnowsIdentity(c) { … }  function ownMoveTime(c) { … }   // new, cache reads
function runFirstContact(raw, asked) { … }                     // new: writes contactGen and lastRaised
if (isWorld) { /* unreachable, not-entitled or onOwnershipRefused */ } else { accountRequired = true; }   // attemptJoin
let reportedMoveAt; const reportMove = (movedAtMs) => { … };   // in build
const entry = isWorld ? worldEntryFor({ … }) : undefined;      // the gate
if (entry?.kind === 'moved') { reportMove(entry.movedAtMs); }
else if (entry?.kind === 'first-contact' && world !== undefined) {
  if (firstContactSpent) { opts.onWorldGate?.(lastRaised); }
  else { firstContactSpent = true; runFirstContact(c, false); }
} else if (accountRequired && !isAccount) { … }
checkIn: () => { … runFirstContact(raw, true); }               // the returned object
```

and the `my_world_move` insert handler in `wireTables`, the two world queries in the base set, and
the options `world`, `onWorldGate` and `desktop`. The gate gained two arms and one nested choice;
the three bindings are written in the gate and in `runFirstContact`.

| Shape | Places for the gate's rule | What is written |
| --- | --- | --- |
| (a) | as landed | The two arms are in `passJoinGate` and the nested choice is `contactOrRepeat`. Everything else as landed. |
| (b) | `joinGate.ts` and the handler | In `joinGate.ts`: `entry`, `ticketSource` and `firstContactSpent` in `JoinFacts`, the steps `report-move`, `first-contact` and `repeat-gate`, and the two clauses of `decideJoin`, with their rows in `joinGate.test.ts`. In `connection.ts`: three facts in the literal and three cases in `runJoinStep`, each demanded by the compiler, and no arm in a chain. The bindings, `runFirstContact`, `reportMove`, `attemptJoin`'s branch, `checkIn` and the rest as landed. |
| (c) | the object and the handler | The three bindings are the object's, with `atUnknownSnapshot`, `begin`, `end`, `settled` and `raised` and the object's test. The handler's chain gains the `door` read and three arms; `runFirstContact` calls the object where it wrote a binding. The rest as landed. |
| (b) and (c) | `joinGate.ts`, the object and the handler | (b)'s facts, steps and clauses; the object's three bindings behind `remembered()`, `lastRaised()` and `spendAutomatic()`. The rest as landed. |
