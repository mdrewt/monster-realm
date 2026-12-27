# The client's join gate: where a rule on who may join lives

A connection decides, at each applied snapshot, whether it joins the game, asks a world to check
the account first, asks the player for an account, or completes a guest claim. This plan says where
that decision lives and where the next rule of its kind is written. The decision and what it rules
out are in `docs/DECISIONS.md` ("A connection's join decision is a pure function in
`net/joinGate.ts`; the connection reads the facts and carries the answer out"). It is measured at
commit `7fea7caf`; `client/src/net/connection.ts` is unchanged since `5095cebd`.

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
| `lastRaised` | a `let` of `connect` | `runFirstContact`: two assignments, reached at three moments (an accepted account, a raised gate, a sign-in that did not start) |
| `accountRequired` | a `let` of `connect`, initially `opts.accountRequired === true \|\| opts.signIn === 'shell'` | `attemptJoin`, on an ownership refusal toward a target that is no world |
| the own account row is there | `store.ownAccount(identity) !== undefined \|\| ownAccountCached(conn)`, read only in the last arm | the server; `ingestAccount` (the store's copy); the store's reset on a drop or a new attempt (`wipeLink`) |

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
| `runScopeEffect` (in `build`) | The world scope's executor: a switch over a `ScopeEffect`'s kind, one case for each kind, that subscribes, unsubscribes, reports `settled` or drops the link. `net/worldScope.ts` decides the effects. |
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
  nothing. Where the repository ties a dispatch to its union it writes `x satisfies never`: in a
  default arm that does nothing else (the dispatches of `shell/input.ts`, `shell/screens.ts` and
  `shell/frames.ts`) or that then returns the fail-closed value (`tokenPersistenceFor` in
  `net/authToken.ts`), or as the last statement of an
  if-chain (`statusTagOf` in `tactics/storeMap.ts`). No file under `client/src/` has it as a bare
  statement after a switch whose every case returns. That form compiles and passes the linter, and
  it refuses a kind with no case (tried on a scratch copy with the client's compiler settings).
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
| 1. report a move | RT "checkIn() after a move runs the first contact: a ticket, check_account, entitled, then one join" (the row is in the snapshot and no insert follows, so the gate's report is the only one); RT "an own my_world_move row in the snapshot reports moved once with its time, even when its insert callback follows, and neither joins nor asks for a ticket" (no join, no ticket, and one report: the row's insert callback would report it without the gate) | the order of `moved` against `onReady` |
| 2. run first contact | RT "an unknown identity asks the source for a ticket for the world, calls check_account with it once the ticket resolved, and joins only after the procedure answered ok"; RT "a my_world_account row of another identity counts as unknown" | a page whose first unknown snapshot is a reconnect's |
| 3. say the gate again | RT "the automatic first contact runs once per connect()"; RT "after the automatic first contact reported refused with a reason"; RT "after the automatic first contact ended entitled"; RT "[rb-176.3] after a source answered none and a checkIn() then raised" | nothing |
| 4. ask for an account | CT "an anonymous build of a connection that requires an account calls no joinGame on its applied snapshot and reports onAccountRequired once, before onReady"; CT "each later applied snapshot of a required anonymous connection reports onAccountRequired again, just before onReconnect"; RT "after a join refused with "ownership required" toward an official target, the rebuilt snapshot sends no join" | nothing |
| 5. join, anonymous | RT "ANON: a never-authenticated tab makes no OIDC call, joins"; CT "with no account required an anonymous build joins on its applied snapshot" | that the snapshot's join passes the dev logger (the tests of a logged join clear the log after the snapshot, or log another join) |
| 5. join, account, no code | RT "ACCOUNT: a renewed session builds with the account JWT"; CT "an account build of a connection that requires an account joins on its applied snapshot" | nothing |
| 5. join, the world knows the identity | RT "a known identity (an own my_world_account row) joins at the applied snapshot and asks the source nothing" | nothing |
| 5. join, a world and no ticket source | RT "a join refused with "ownership required" for an unknown identity with no world source reports unreachable" (the join goes out); `main.protocolCheck.test.ts` "opens the base set and joins when the server numbers equal the client protocol" | nothing |
| 5. join, `joinsUnchecked` | RT "[rb-176.3] toward a ${kind} target, after a source answered none, the snapshot of the rebuilt connection joins again with no gate raised"; RT "[rb-176.3] after a world answered that it checks no account" | that the source is not asked again (the first asserts no `check_account` call, the second neither) |
| 6. send the claim | RT "a row inside the first snapshot sends once from the gate, and later inserts and updates send nothing more" (the cache); RT "a throw in the claim-success handler is not reported as a claim rejection" (the store's copy, through a stub of `store.ownAccount`) | that no `joinGame` goes out; that the send bypasses the dev logger (asserted for the late send only); `onClaimPending` ahead of `onReady` |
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
drives 4 and 5, and `client/e2e/local-identity.spec.ts` the join of a desktop page that has no
ticket source.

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
  /* the six statements from `scopeConn = c` to `runScope()` */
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

`passJoinGate` reads `isWorld`, `world`, `joinsUnchecked`, `accountRequired`, `credential`, `conn`
and `opts` and calls six other closures; the two parts it calls read or write `firstContactSpent`,
`lastRaised`, `store`, `identity` and `claim`. As functions of the file that take what they read,
the three would take all of those between them; as closures they take `c` and read the rest where
it is declared. No statement changes, so no test is needed that does not exist.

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
  is pending, and of a contact that settles after a drop. One rewritten statement has no test of
  its outcome: the memory of `unreachable` after a sign-in that did not start (the test of that
  path ends at the event and opens no later snapshot). The judge found none either for the slot
  being kept when an older build's contact settles while a newer build's is in flight.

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

Its tests (RT, eight titles that begin "[rb-176.3]", four of them inside three loops) each build a connection
and answer a contact, and five go on to the snapshot of a rebuilt connection.

| Shape | Places | What is written |
| --- | --- | --- |
| (a) | 3, in `connection.ts` | The same three lines; the clause is in `passJoinGate`. |
| (b) | 3 in `connection.ts`, 2 in `joinGate.ts` | The binding and its write as landed. `joinsUnchecked` in `JoinFacts` and `&& !facts.joinsUnchecked` in `decideJoin`; the facts literal then fails to compile until it passes the binding. The rule's rows go in `joinGate.test.ts`; the tests through `connect()` still show that a settled contact is remembered. |
| (c) | 4, in `net/worldTicket.ts` | The binding, its write in `settled`, and the `pass` answer of `atUnknownSnapshot` in its body and in its declared type, with the object's test. `connection.ts` names the `contact` and `repeat` answers and falls through on any other, so it does not change. |
| (b) and (c) | 4 in `net/worldTicket.ts`, 2 in `joinGate.ts` | The binding, its write, and the field of `remembered()` in its body and in its declared type; the fact and the clause. `connection.ts` spreads `remembered()` and does not change. |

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
| (b) | 8 in `connection.ts`, 3 in `joinGate.ts` | In `joinGate.ts`: `accountRequired` in `JoinFacts`, the step `account-required`, and `needsAccount` with its clause in `decideJoin`. In `connection.ts`: the two bindings, their two writes and `startSignIn`'s clause as landed; the fact in the literal and `case 'account-required'` in `runJoinStep`, each demanded by the compiler; `join()` calls `needsAccount`. Eleven places against seven, and the rule is written once. |
| (c) | 7, in `connection.ts` | Not changed by this remedy: `accountRequired` is not a binding of the world's gate. As landed. |
| (b) and (c) | as (b) | The object is not involved. |

### 3.3 lpw-24 (`b1fde336`): the world's gate

A connection to a single-player world or a friends server reads its own two rows there before it
joins: a move sends nothing, a known identity joins, an unknown one has the world check the
account when a ticket can be had.

**As it landed.** The pure half went to a new module, `net/worldTicket.ts` (`worldEntryFor`,
`firstContact`, `worldGateStep`), with its own test. In `connection.ts`:

```ts
const isWorld = …; const world = isWorld ? opts.world : undefined;   // in connect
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

and the `my_world_move` insert handler in `wireTables` with its new parameter, the two world
queries in the base set, the options `world`, `onWorldGate` and `desktop`, and where a browser
keeps a world's reconnect token (`tokenPersistence`, the device token's removal). The gate gained two arms and one nested choice;
the three bindings are written in the gate and in `runFirstContact`.

| Shape | Places for the gate's rule | What is written |
| --- | --- | --- |
| (a) | as landed | The two arms are in `passJoinGate` and the nested choice is `contactOrRepeat`. Everything else as landed. |
| (b) | `joinGate.ts` and the handler | In `joinGate.ts`: `entry`, `ticketSource` and `firstContactSpent` in `JoinFacts`, the steps `report-move`, `first-contact` and `repeat-gate`, and the two clauses of `decideJoin`, with their rows in `joinGate.test.ts`. In `connection.ts`: three facts in the literal and three cases in `runJoinStep`, each demanded by the compiler, and no arm in a chain. The bindings, `runFirstContact`, `reportMove`, `attemptJoin`'s branch, `checkIn` and the rest as landed. |
| (c) | the object and the handler | The three bindings are the object's, with `atUnknownSnapshot`, `begin`, `end`, `settled` and `raised` and the object's test. The handler's chain gains the `door` read and three arms; `runFirstContact` calls the object where it wrote a binding. The rest as landed. |
| (b) and (c) | `joinGate.ts`, the object and the handler | (b)'s facts, steps and clauses; the object's three bindings behind `remembered()`, `lastRaised()` and `spendAutomatic()`. The rest as landed. |

## 4. The judge's scores

A `judge` that wrote none of the remedies scored the four from sections 1 to 3 and the code,
without the sections below and without being told which the author preferred. The rubric was the
four questions set for this plan, each scored 0 (no) to 3 (yes), with the tie-break set
beforehand: between equal totals, the remedy that changes less code.

1. Does the change then touch one obvious place? (Per replayed commit; a remedy a commit would
   not have changed scores that commit as it landed.)
2. Does the remedy follow something the repository already does, named by file and symbol?
3. Is it no more general than the variation that exists today?
4. Is behaviour kept under the existing gate, with no assertion edited and no module mock added
   or widened, and does each part whose control flow it rewrites have a test that asserts its
   outcome?

| Remedy | 1 one place | 2 precedent | 3 no more general | 4 behaviour and tests | Total |
| --- | --- | --- | --- | --- | --- |
| (a) outline | 0 | 1 | 3 | 3 | 7 |
| (b) pure decision | 2 | 3 | 3 | 3 | 11 |
| (c) owning object | 1 | 3 | 3 | 2 | 9 |
| (b) and (c) | 2 | 2 | 2 | 2 | 8 |

Question 1 by replayed commit:

| Remedy | rb-176 | acs-7 | lpw-24 |
| --- | --- | --- | --- |
| (a) | 0 | 0 | 0 |
| (b) | 2 | 2 | 2 |
| (c) | 3 | 0 | 1 |
| (b) and (c) | 2 | 2 | 2 |

The judge's reasons:

- **(a)** is cosmetic splitting, which no plan may offer. Every commit lands as it landed: the
  chain already was the clause's one home, and the binding, its write and its clause stay tied by
  a name. Its precedents' parts are functions of the file that take what they read; its own parts
  are closures of `build`, the shape in question. It changes no statement, which is its whole
  score on questions 3 and 4.
- **(b)** puts the rule itself in `decideJoin` for all three commits, and the compiler then
  demands the fact in the handler's literal and the case in `runJoinStep`. It is not a 3 on
  question 1: a remembered fact is still a `let` of `connect`, and nothing demands its write.
  acs-7 would have touched eleven places against seven, with the rule written once instead of
  twice. Its precedent is exact and in the same function (`syncScope` and `runScopeEffect`), every
  fact and every step occurs today, and each rewritten arm has a test through `connect()`. No
  difference in a result, an error or an order was found: the reads keep their order, the claim
  code is read once and first, `firstContactSpent` is still written before the contact starts, and
  a throw still escapes the handler before the world scope opens.
- **(c)** is the best shape for rb-176 (all of it in the object) and does nothing for acs-7. For
  lpw-24 the bindings gather but the rule splits between the object and the handler's chain. It
  follows `createAuthTokenGate`, which also answers a question from its own state, though
  `atUnknownSnapshot` is a question that spends. It rewrites `runFirstContact`, and a rewritten
  statement there has no test of its outcome (2.3).
- **(b) and (c)** leaves the object with nothing to answer: seven methods in front of four values
  that one file uses, where both cited objects hide state behind behaviour. It gives a rule two
  homes, the memory and the decision.

**What would overturn the result.** An input for which `decideJoin` and `runJoinStep` give a
result or an order the chain does not, or an assertion or mock that has to change: question 4
falls and (c) can win. Evidence that the rules still to come are about what a world's contact
remembers and not about who joins: rb-176 is then the typical commit, (c) reaches 11 and the
tie-break decides. An arm of the chain that turns out to have no test through `connect()`.

**Six steps or seven.** Asked apart from the scores, the judge read the code as six steps. Whether
the claim is sent or awaited is settled partly by an effect (`sendClaim` can answer no code), so a
`send-claim` step's executor would still hold the whole wait and the function's answer would not
be the outcome. Handed in as a fact, the own account row would be read, and each cached row
converted, at every snapshot of every build, where today only an account build with a code past
the world's gate reads it: a moved read. And the veto does not depend on the row; only how the
claim proceeds does.

## 5. The chosen design: (b)

The snapshot's join decision is a pure function, `decideJoin`, in `client/src/net/joinGate.ts`.
`connection.ts` reads the facts, calls it and carries its step out. The contract is the sketch of
2.2: `JoinFacts`, `JoinStep`, `decideJoin` and `needsAccount`, with those names and shapes.

### 5.1 Module map

| Module | Holds | Imports |
| --- | --- | --- |
| `net/joinGate.ts` (new) | What a connection does about joining when its snapshot applies: `decideJoin` over `JoinFacts`, and `needsAccount`, the clause `join()` shares. No SDK, no DOM, no storage. | the type `WorldEntry` from `net/worldTicket.ts` |
| `net/worldTicket.ts` | As today: `worldEntryFor`, which reads the world's two rows into a `WorldEntry`; `firstContact`; `worldGateStep`. | as today |
| `net/connection.ts` | As today, less the chain: it reads the facts, calls `decideJoin`, and carries the step out in `runJoinStep`. It keeps every binding it has, and `shouldRejoinAfterAccountChange`. | adds `net/joinGate.ts` |

`net/joinGate.ts` imports nothing that imports `connection.ts`. It is measured by coverage, which
`connection.ts` is not.

### 5.2 Who owns what

No binding changes owner.

| Binding | Owner | Written by | Read by |
| --- | --- | --- | --- |
| `joinsUnchecked` | `connect` | `runFirstContact` | the handler, into `JoinFacts` |
| `firstContactSpent` | `connect` | `runJoinStep`, the `first-contact` case | the handler, into `JoinFacts` |
| `lastRaised` | `connect` | `runFirstContact` | `runJoinStep`, the `repeat-gate` case |
| `contactGen` | `connect` | `runFirstContact` | `runFirstContact` |
| `accountRequired` | `connect` | `attemptJoin` | the handler, into `JoinFacts`; `join()`, into `needsAccount`; `startSignIn` |
| `currentIsAccount` | `connect` | `attemptBuild` | `join()` |
| `claim` | `build` | `claimAtGate`, `sendClaim` | `sendAwaitedClaim` |

The limit of this design is the first four rows. A fact the gate remembers between snapshots is
still a `let` of `connect` written where its event happens. The field of `JoinFacts` makes the
handler pass it and the clause read it; nothing makes the event write it. A test through
`connect()` is what shows the write, as rb-176's tests do.

### 5.3 Each function: the row that reshapes it, or why it is left alone

| Function | Ruling |
| --- | --- |
| the `onApplied` handler | **Slice 1** reshapes its gate into the facts, `decideJoin` and `runJoinStep`. Its other four parts are left alone: the stale check, two straight runs of statements (the link coming up, the world scope opening) and the choice between `onReady` and `onReconnect`, in an order the section fixes. Naming them is remedy (a). |
| `build` | **Slice 1** adds `runJoinStep` beside `runScopeEffect` and `claimAtGate` beside `sendClaim`. The world scope's state stays per build. |
| `join` (returned object) | **Slice 1**: its account clause becomes a call of `needsAccount`. It keeps its own question (5.4). |
| `attemptBuild` | Left alone as a chain (5.4). **Slice 1** adds one statement that ties it to `ConnectCredential`. |
| `runScopeEffect` | Left alone: it already is the shape (b) leaves, a switch that carries out what `net/worldScope.ts` decided. **Slice 1** adds the statement that ties it to `ScopeEffect`. |
| `ingestAccount` | Left alone. Its re-join rule, `shouldRejoinAfterAccountChange`, is already a pure function with a truth-table test, and it stays where it is (section 7). |
| `connect` | Left alone: it keeps every binding (5.2). The object of (c) is not built. |
| `openBaseSet` | Left alone but for the handler: the query list is a registration list and a privacy roster with one owning test. |
| `attemptJoin` | Left alone. Its ownership branch has the family's shape: it decides what a refusal means and carries it out, and acs-7 and lpw-24 each wrote into it. But each wrote in one place: the branch holds the rule, the reads it needs (`isWorld`, `world`, the current connection and its cache) and its one write (`accountRequired`), and no second copy exists. A pure route would make that one place two. The gate was the opposite case: a clause, a binding and a write in three places, and the rule written twice. Two arms of the branch have no test (section 9), so no refactor may rewrite it as it stands. A rule on what a refusal means goes in that branch. |
| `runFirstContact` | Left alone. For what the gate remembers it has the family's shape, and rb-176 wrote there; the remedy for that is (c), which scored below (b) and is not built. What it does with an outcome is already decided by a pure function (`firstContact` answers a closed set), and an outcome the world's gate has no event for does not compile at `raise(outcome)`. |
| `sendClaim` | Left alone: one send, one latch, one answer routed. Slice 1 corrects its comment about `G18`. |
| `wireTables` | Left alone but for `ingestAccount`, which is left alone too: a registration list. |
| `resolveCredential` | Left alone: it gathers the inputs of decisions already pure in `net/credentialDecision.ts`. Past the sticky decline and the shut gate it returns what `decideShellCredential` or `decideConnectCredential` decides. |
| `openCheck` | Left alone: one part called for both server checks, its verdicts pure in `net/protocolCheck.ts`. |
| `handleDrop`, `wipeLink`, `supersede`, `failAttempt`, `scheduleRebuild` | Left alone: one job each, as the section says. |

### 5.4 What the plan decides

- **For each outcome of the gate, the test that asserts it, or that none does.** The table of 1.4.
  Every outcome has a test through `connect()`, so every arm slice 1 rewrites has one. What the
  table lists as asserted by no test is, for the rewritten arms, an order against `onReady`, a
  first unknown snapshot that is a reconnect's, a ticket not asked for, no join beside the gate's
  claim send, and the dev logger: the snapshot's join passing it, the gate's claim send not
  passing it. Slice 1's tester adds two tests before the production edit that assert the last
  three: `runJoinStep` rewrites the statement that picks which calls an answer makes and which
  connection object each goes through, and a claim code that reached the logger would be a
  leaked secret. The other unasserted parts of outcomes 6 and 7 are inside the claim arm, which
  `claimAtGate` keeps statement for statement.
- **Whether `join` reads the gate's answer or keeps its own clause.** It keeps its own question and
  shares one rule. `join()` is the claim flow's join on a link that already applied, and it reads
  neither the world's rows nor the claim code. It sends a join where the gate's answer would send
  none: toward a world whose rows say the character moved; toward a world that does not know the
  identity when a ticket source was given and the last contact did not find that there is no
  check; and for an account build with a code still stored (its one caller asks only once the
  code is cleared, but the function has no such clause). The clause it does share with the gate,
  an anonymous connection and a server that needs an account, is the same rule, so both call
  `needsAccount`.
- **Whether `ingestAccount` reads the gate's answer or keeps its own clause.** It keeps its own:
  `shouldRejoinAfterAccountChange` answers a different event (an account row whose deletion was
  cancelled, not a snapshot) from different facts (the row's status before and after). It is
  already pure and has its own truth table.
- **Whether `attemptBuild`'s chain becomes a switch with no default arm.** No. The chain carries
  out a decision that is already pure, each kind that does not simply build already has its
  clause, and a new kind is one more `if` there as it would be one more arm. A
  switch would rewrite arms whose order no test asserts: `current` cleared when a session terminal
  follows a live link, and `onSignInFailed` ahead of the build. What the chain lacks is a tie to
  its union: a `ConnectCredential` kind with no clause compiles, falls to `build`, which declines
  it at run time, and the attempt then neither links nor fails until its watchdog fires. One
  statement gives the tie with no control flow rewritten:
  `credential satisfies Extract<ConnectCredential, { kind: 'anon' | 'account' | 'sign-in-failed' }>;`
  ahead of the `try` block that builds. Slice 1 adds it, and `effect satisfies never;` after
  `runScopeEffect`'s switch, beside the same statement in `runJoinStep`.
- **Whether any check still reads the two statements that comments say `G18` pins.** None does
  (1.3). Both statements may be rewritten. Slice 1 keeps the claim code's read as the gate's first
  statement, because its order against the world's rows is behaviour, and corrects the comments
  that name the pin or say the veto is decided in `onApplied`: in `net/connection.ts` (`sendClaim`,
  and the comment above `shouldRejoinAfterAccountChange`), `net/claimCode.test.ts`,
  `shell/account.ts` (`applyClaim`), `main.ts`, `ui/claimModel.ts` and `ui/claimModel.test.ts`.
- **Which rows edit the two test files `test-pins.md` line 6 works in.** Slice 1 adds two tests to
  `client/src/net/connection.runtime.test.ts` (the logger tests above) and edits no assertion in
  either file. It is sectioned after line 6, as every row of this plan is.

### 5.5 Where the next rule lands

| The change | Where it is written |
| --- | --- |
| A new condition on joining at a snapshot | A clause of `decideJoin` and its rows in `joinGate.test.ts`; a new fact is a field of `JoinFacts`, which the handler's literal must then pass. |
| A new thing a snapshot can do instead of joining | A member of `JoinStep` and the clause that returns it; `runJoinStep` does not compile until it has the case. |
| A fact the gate has to remember between snapshots | A `let` of `connect`, written where its event happens, passed as a fact. A test through `connect()` shows the write. |
| How a stored claim proceeds once the gate put it first | `claimAtGate`, `sendClaim` and `sendAwaitedClaim` in `build`, over the `claim` latch. It stays there because the send's own answer settles part of it. |
| What a refused join means | The ownership branch of `attemptJoin`'s catch. |
| What a settled first contact does | `runFirstContact`. |
| When a changed account row joins again | `shouldRejoinAfterAccountChange`. |
| A new kind of credential | A clause of `attemptBuild`'s chain; the tie refuses a kind that has none. A kind that builds joins the tie's list and the guard at the top of `build`. |

## 6. Slices, in order

One slice. It is bound by `standards/spec-driven.md` section "Refactor slices": behaviour, every
asserted value, every callback's order and every public signature outside the named symbols stay
as they are, and a defect met on the way is reported, never fixed in the slice. It deletes its row,
and with it this file.

| # | What | Kind | Tier | Size | Edits `connection.test.ts` or `connection.runtime.test.ts` |
| --- | --- | --- | --- | --- | --- |
| 1 | the join decision | interface | hard | M | adds two tests to `connection.runtime.test.ts`; edits no assertion |

1. **The join decision is `decideJoin` in `net/joinGate.ts`.** Interface change.
   - Symbols: new `JoinFacts`, `JoinStep`, `decideJoin` and `needsAccount` in
     `client/src/net/joinGate.ts`, as in 2.2. In `client/src/net/connection.ts`: the gate of the
     `onApplied` handler, new `runJoinStep` and `claimAtGate` in `build`, the account clause of
     `join` in the returned object, and the two ties of 5.4 in `attemptBuild` and `runScopeEffect`.
   - What it leaves: the module map of 5.1 and the owners of 5.2. The handler reads the claim
     code, then the facts in the order of 2.2, and calls `runJoinStep(c, decideJoin(facts))` where
     the chain was, ahead of the world scope. `runJoinStep` is a switch over `step.kind` with one
     case for each step, each case the calls of that arm today on the same connection object (the
     join through `wrapReducerLogging(c, opts.onSend)`, the claim on `c`), no default arm, and
     `step satisfies never;` after it. `claimAtGate` is the claim arm's statements, lifted as they
     are. `attemptBuild` and `runScopeEffect` each gain one statement and no change of control
     flow. No `let` of `connect` or `build` changes owner, and `connect`'s options and returned
     object keep their signatures.
   - Tests, written by a tester before the production edit. `client/src/net/joinGate.test.ts`,
     with no mock and each expected step written by hand: for each step the facts that give it;
     for each fact the pair of cases it flips; and for every two clauses that can both hold, a
     case that shows which wins (a move over the account requirement, the join and the claim;
     first contact, and the repeated gate, over the same three; the account requirement over the
     join). It fails until the module exists. In `client/src/net/connection.runtime.test.ts`, two
     tests that pass at the base: the snapshot's join reaches the `onSend` logger once; and the
     gate's claim send does not reach it, in a test whose own account row is in the cache before
     the snapshot, that sees `completeGuestClaim` called once and `joinGame` not at all, and that
     sends one other reducer through `handle.live()` and sees that one reach `onSend`. The tester
     sees each of the two fail once against a local edit of the handler that is never committed.
     The suites that already reach the gate stay as they are: `connection.test.ts`,
     `connection.runtime.test.ts`, `connection.conversationCoalesce.test.ts`,
     `main.protocolCheck.test.ts` and `main.targetKindGate.test.ts`; through a page,
     `client/e2e/signin-gate.spec.ts`, `client/e2e/local-identity.spec.ts` and the desktop specs
     that join a `local` or `private` world (`desktop/e2e/shell.spec.ts`, `host.spec.ts`,
     `friends.spec.ts`).
   - Touches: `client/src/net/joinGate.ts`, `client/src/net/joinGate.test.ts`,
     `client/src/net/connection.ts`, `client/src/net/connection.runtime.test.ts`,
     `ARCHITECTURE.md` ("Connection and store": the sentences on the withheld join and on the
     world's rows; "Private worlds", the client's half; the claim's veto under the account
     lifecycle), `docs/DECISIONS.md` (the two sentences of this plan's entry that point at this
     file), this file, and the comments 5.4 lists, as comment-only edits.

## 7. What this plan does not offer

- **Remedy (a), the outline.** A part of `onApplied` that takes what it reads takes most of the
  gate's bindings, and one that does not is the same chain under a name: cosmetic splitting. The
  link coming up and the world scope opening are not named as parts for the same reason.
- **Remedy (c), the object, alone or with (b).** Two of the three replayed rules were about the
  decision and one about what the gate remembers. With `decideJoin` in place the object answers
  no question; it would be accessors over four values that two closures of one function use. If
  the next rules turn out to be about what a world's contact remembers, (c) is the remedy to
  score again, on its own.
- **A switch for `attemptBuild`** (5.4).
- **A table of rules.** The chain's clauses read better as `if`s in their order than as rows a
  loop walks: the order is part of the rule.
- **A move as the remedy.** `shouldRejoinAfterAccountChange` could move to `net/joinGate.ts`
  whole. It already is what this plan asks of a rule (pure, with its own truth table), and where
  it stands changes nothing about how the next rule is written. It stays beside its one caller.
- **The own account row as a fact, or a step each for the claim's send and its wait** (section 4).
- **A pure route for `attemptJoin`'s refusal** (5.3).
- **A default arm that carries a step out.** A step with no case must fail to compile, never fall
  to an arm. The section asks for a switch with no default arm; the tie this plan adds to it is
  `step satisfies never;` after the switch. The shell's dispatches write the same statement inside
  a default arm that does nothing else, which is as strict.
- **An edited assertion, a widened mock or a deleted test.** The slice needs none. It adds one
  test file and two tests.
- **A change to a result, an error value or an order.** The read order of the facts, the write of
  `firstContactSpent` before the contact, the gate before the world scope and every callback
  before `onReady` or `onReconnect` are kept by the shape of section 6.

## 8. Earlier plans

- **`docs/refactors/client-shell.md`** (decision "Code leaves `client/src/main.ts` into owner
  modules under `client/src/shell/`…"). Followed: `net/` imports neither `shell/` nor `main.ts`,
  and `net/joinGate.ts` keeps to that. Different, and outside its scope: that plan gives each
  mutable binding of `main.ts` a module-level owner, while the gate's memory stays local to a
  `connect()` call.
- **`docs/refactors/client-platform.md`.** It rules on `connect` (the ten sites that hand
  `globalThis` in as the host stay as they are; one of them is the gate's claim-code read) and
  records what was built in `wireTables` (its rows D2 and D5). This plan changes neither: slice 1
  keeps the claim-code read where it is, with `globalThis`.
- **`docs/refactors/test-pins.md`.** Followed: the subscription batch stays unexported and is read
  from what `connect()` sends; a slice that edits a test file does not run beside another that
  names it; a tester makes the test edits. Its decision's rule against rebuilding an expectation
  from the value it checks is why `joinGate.test.ts` writes each expected step by hand. Its line 6
  is sectioned before any row of this plan.
- **`docs/refactors/account-checks.md`.** It decides what the gate does toward a world (first
  contact when the world does not know the identity, the move, the join that follows a check).
  This plan moves where that is decided in the client and changes none of it.
- **`docs/refactors/tactics-content.md`.** Its rule that a rule takes the values it reads is the
  shape of `decideJoin`.
- **`docs/refactors/desktop-shells.md`, `combat-carried-rules.md`, `idle-tick.md`.** Nothing in
  them bears on `client/src/net/connection.ts`.

## 9. Not measured, and findings

- Nothing of the chosen design was run. The sketches of 2.2 were compiled and linted on a scratch
  copy; no test was run against them.
- The search for a test that makes `onReady` throw, and for one that orders a claim callback or
  `onWorldGate` against `onReady`, found none; it was a search by name and call, not a run.
- No desktop run built with a ticket issuer was looked for, so "no Playwright spec drives
  outcome 2" (1.4) is a search of `client/e2e` and `desktop/e2e` for the procedure's name.
- Comments that describe a check that is gone, none of them the slice's to correct: the comment
  above the coverage exclusion list in `client/vite.config.ts` names an eval that guards the set,
  and the header of `client/src/net/connection.ts` says reducer-rejection routing also lands in
  `main.ts` (`docs/refactors/client-platform.md`, finding F1, tracks that one).
- `ARCHITECTURE.md` ("Connection and store") says that toward any target but an official one the
  first ownership refusal teaches the connection that the server needs an account. `attemptJoin`
  does not learn it from a `local` or `private` world. Slice 1 corrects that sentence with the
  others it touches there. The entry of `docs/DECISIONS.md` that records the rule ("The client
  learns that a server needs an account from its kind or from the first refusal; the menu frame
  is the sign-in screen") said the same, and says what the code does as of this plan.
- Tests the gate lacks, none of them needed by the slice: the claim's fall back to a wait when
  the send answers no code; that an unchecked re-join asks the source for no ticket; and, in
  `attemptJoin`, a refusal toward a world that does not know the identity when a ticket source
  was given, and one that settles while no connection is current.
