// ui/i18n/messageIds.ts — the i18n module's type SSOT: the `MessageId` literal union, the
// parameter table, and the compile-total `Catalog` shape.
//
// TYPES ONLY, ZERO IMPORTS. Everything the resolver, the catalogs and the compile suite agree on
// lives here, so a key that is misspelt, omitted from a locale, or handed to the wrong resolver
// is a `tsc` error and never a runtime blank (M24 §2.0, §2.3). The negative-compile suite
// (`i18nTypes.compile.test.ts`) proves each guarantee by spawning `tsc` on fixtures that must
// NOT compile — which, unlike `@ts-expect-error`, cannot pass on an unrelated error.
//
// KEY GRAMMAR: dot-separated segments `[a-z][a-zA-Z0-9]*`, at least two. The
// camelCase tail is deliberate — the M23 `OverlayId` stays verbatim inside a key
// (`a11y.overlay.boxView.title`), so the spec's own `[a-z0-9]+` is corrected here.

/** Every message the catalogs must define. S1 seeded the `chrome.*` namespace; S3
 *  added `battle.*` and `pvp.*` as it migrated the 1v1 battle view and pvpView.ts (bt-17 kept only the
 *  four `battle.*` keys the tactical frame reads: `battle.title`, `battle.outcome.*`); S4 added
 *  `evolution.*`, `raising.*`, `box.*`, `trade.*` and `shop.*` for the five mid-density views;
 *  S5 added the tail — `dialogue.*`, `claim.*`, `leaderboard.*`,
 *  `errorOverlay.*`, `questLog.*`, `heal.*`, `privacy.*`, `evolutionNotice.*` — and gave three
 *  `chrome.*` keys their first call sites; S6 wires boot; 21r-b2 grew `claim.*` and `privacy.*`
 *  with the claim overlay's and the privacy surface's own copy (claimModel.ts, privacyBanner.ts).
 *  Adding a literal here is what forces EVERY
 *  registered catalog to grow (the mapped `Catalog` below is total over this union). Keys are
 *  `<namespace>.<screen>.<element>` (M24 §2.3), semantic — named for what the string IS, never
 *  for the DOM mechanism that shows it (`tactics.menu.flee`, not `captionText`). */
export type MessageId =
  | 'chrome.chip.menu'
  | 'chrome.chip.help'
  | 'chrome.chip.ok'
  | 'chrome.chip.back'
  | 'chrome.chip.close'
  | 'chrome.chip.view'
  | 'chrome.chip.dismiss'
  | 'chrome.chip.done'
  // bt-11 (BT11.6): the tactical battle's hint-bar verbs (ui/hintBarModel.ts, given the shell's hint).
  | 'chrome.chip.danger'
  | 'chrome.chip.prevUnit'
  | 'chrome.chip.nextUnit'
  | 'chrome.chip.undo'
  | 'chrome.chip.endTurn'
  | 'chrome.chip.guard'
  | 'chrome.chip.submit'
  // bt-12 B (BT12.2): the deploy panel's verbs (the confirm screen and the formation editor).
  | 'chrome.chip.deploy'
  | 'chrome.chip.editFormation'
  | 'chrome.chip.assign'
  | 'chrome.chip.prevMonster'
  | 'chrome.chip.nextMonster'
  | 'chrome.badge.request'
  | 'notice.sheet.accept'
  | 'notice.sheet.decline'
  | 'notice.sheet.view'
  | 'notice.request.trade'
  | 'notice.request.challenge'
  | 'notice.request.trades'
  // interact.* / key.* : the world interaction chip and picker (main.ts, ctl-10a).
  | 'interact.chip'
  | 'interact.choose'
  | 'interact.chip.choose'
  | 'interact.entry'
  | 'interact.verb.talk'
  | 'interact.verb.shop'
  | 'interact.verb.heal'
  | 'interact.verb.trade'
  | 'interact.verb.challenge'
  | 'interact.confirm.challenge'
  | 'interact.challenge.size'
  | 'interact.healer'
  | 'key.enter'
  // key.* / controls.* : keycap names (input/glyphs.ts) and Options › Controls (ui/controlsModel.ts, ctl-12).
  | 'key.numpadEnter'
  | 'key.backspace'
  | 'key.space'
  | 'key.escape'
  | 'key.arrowUp'
  | 'key.arrowDown'
  | 'key.arrowLeft'
  | 'key.arrowRight'
  | 'key.pageUp'
  | 'key.pageDown'
  | 'key.slash'
  | 'key.numpad'
  | 'pad.view'
  | 'pad.menu'
  | 'pad.dpadUp'
  | 'pad.dpadDown'
  | 'pad.dpadLeft'
  | 'pad.dpadRight'
  | 'pad.button'
  | 'pad.keys.type'
  | 'pad.keys.shift'
  | 'pad.keys.symbols'
  | 'pad.keys.letters'
  | 'pad.keys.space'
  | 'pad.keys.delete'
  | 'controls.button.up'
  | 'controls.button.down'
  | 'controls.button.left'
  | 'controls.button.right'
  | 'controls.button.a'
  | 'controls.button.b'
  | 'controls.button.x'
  | 'controls.button.y'
  | 'controls.button.lb'
  | 'controls.button.rb'
  | 'controls.button.start'
  | 'controls.button.select'
  | 'controls.accel.storage'
  | 'controls.accel.bag'
  | 'controls.accel.party'
  | 'controls.accel.journal'
  | 'controls.accel.trades'
  | 'controls.accel.challenges'
  | 'controls.accel.rankings'
  | 'controls.accel.name'
  | 'controls.accel.account'
  | 'controls.accel.controls'
  | 'controls.accel.bugReport'
  | 'controls.accel.dismissError'
  | 'controls.capture.prompt'
  | 'controls.capture.promptLeave'
  | 'controls.refused.reserved'
  | 'controls.refused.protected'
  | 'controls.cancelled'
  | 'controls.bound'
  | 'controls.swapped'
  | 'controls.swappedUnbound'
  | 'controls.swappedSlots'
  // The Controls Pad column (ui/controlsModel.ts, ui/controlsView.ts).
  | 'controls.slot.pad'
  | 'controls.capture.padPrompt'
  | 'controls.capture.padPromptLeave'
  | 'controls.refused.padReserved'
  | 'controls.refused.padProtected'
  | 'controls.swappedPadUnbound'
  // ctl-12b: the Options › Controls view (ui/controlsView.ts).
  | 'controls.title'
  | 'controls.tab.buttons'
  | 'controls.tab.shortcuts'
  | 'controls.slot.primary'
  | 'controls.slot.alt'
  | 'controls.slot.none'
  | 'controls.clear'
  | 'controls.cleared'
  | 'controls.clearedPad'
  | 'controls.resetAll'
  | 'controls.reset.question'
  | 'controls.reset.done'
  | 'controls.cancel'
  | 'controls.saveFailed'
  // uif-13: the Display tab of Controls (ui/controlsView.ts).
  | 'controls.tab.display'
  | 'controls.text.normal'
  | 'controls.text.large'
  | 'controls.text.xlarge'
  | 'controls.text.row'
  | 'controls.text.current'
  | 'controls.text.set'
  | 'chrome.help.title'
  // Not `chrome.journal.title`: catalog.test.ts pins the exact plain `chrome.*` roster.
  | 'journal.title'
  | 'help.tab.intro'
  | 'help.tab.encyclopedia'
  | 'help.intro.p1'
  | 'help.intro.p2'
  | 'help.intro.report'
  | 'help.entry.party.term'
  | 'help.entry.party.def'
  | 'help.entry.storage.term'
  | 'help.entry.storage.def'
  | 'help.entry.recruit.term'
  | 'help.entry.recruit.def'
  | 'help.entry.bait.term'
  | 'help.entry.bait.def'
  | 'help.entry.evolution.term'
  | 'help.entry.evolution.def'
  | 'help.entry.essence.term'
  | 'help.entry.essence.def'
  | 'help.entry.affinity.term'
  | 'help.entry.affinity.def'
  | 'help.entry.status.term'
  | 'help.entry.status.def'
  | 'help.entry.ap.term'
  | 'help.entry.ap.def'
  | 'help.entry.initiative.term'
  | 'help.entry.initiative.def'
  | 'help.entry.queue.term'
  | 'help.entry.queue.def'
  | 'help.entry.idle.term'
  | 'help.entry.idle.def'
  | 'help.entry.stance.term'
  | 'help.entry.stance.def'
  | 'help.entry.guard.term'
  | 'help.entry.guard.def'
  | 'help.entry.deploy.term'
  | 'help.entry.deploy.def'
  | 'help.entry.ranked.term'
  | 'help.entry.ranked.def'
  | 'help.detail.related'
  | 'chrome.rename.submit'
  | 'chrome.status.exportBlocked'
  | 'chrome.status.disconnected'
  | 'chrome.status.contentStale'
  | 'chrome.status.serverNewer'
  | 'chrome.status.serverOlder'
  | 'chrome.status.privateHostNotice'
  | 'chrome.status.bugBundleBlocked'
  | 'chrome.status.partyFull'
  | 'chrome.status.zoneEntered'
  | 'chrome.feedback.disconnected'
  | 'chrome.rename.updated'
  | 'chrome.session.expired.title'
  | 'chrome.session.expired.body'
  | 'chrome.session.unreachable.title'
  | 'chrome.session.unreachable.body'
  | 'chrome.session.continue'
  | 'chrome.session.confirmPrompt'
  | 'session.retry'
  | 'session.hint'
  | 'battle.title'
  | 'battle.outcome.victory'
  | 'battle.outcome.defeat'
  | 'battle.outcome.fled'
  | 'pvp.title.idle'
  | 'pvp.title.challenge'
  | 'pvp.incoming.label'
  | 'pvp.outgoing.label'
  | 'pvp.empty'
  // Evolution.* : the evolution screen (evolutionView.ts).
  | 'evolution.title'
  | 'evolution.hint'
  | 'evolution.monsters.empty'
  | 'evolution.card.stats'
  | 'evolution.card.noPaths'
  | 'evolution.card.ready'
  | 'evolution.path.heading'
  | 'evolution.path.allMet'
  | 'evolution.gate.metRow'
  | 'evolution.gate.unmetRow'
  // Raising.* : the raising / inventory screen (raisingView.ts).
  | 'raising.title'
  | 'raising.inventory.empty'
  | 'raising.inventory.item'
  | 'raising.feedback.cared'
  // Box.* : the party / box screen (boxView.ts).
  | 'box.title'
  | 'box.hint'
  | 'box.party.emptySlot'
  | 'box.box.empty'
  | 'box.storage.emptyCue'
  | 'box.storage.emptyNext'
  | 'box.card.stats'
  | 'box.summary.stats'
  | 'box.card.evolveBadge'
  | 'box.rename.prompt'
  | 'box.tab.party'
  | 'box.tab.storage'
  | 'box.sheet.summary'
  | 'box.sheet.nickname'
  | 'box.sheet.move'
  | 'box.feedback.movedToParty'
  | 'box.feedback.movedToBox'
  // ctl-8c: the sheet's Care / Feed… / Evolve… rows, the no-food reason, the food row, the Evolve
  // confirm and the fed line (boxView.ts).
  | 'box.sheet.care'
  | 'box.sheet.feed'
  | 'box.sheet.evolve'
  | 'box.sheet.feedNone'
  | 'box.feed.item'
  | 'box.evolve.confirm'
  | 'box.feedback.fed'
  // qf-3: the disabled Care row's remaining-cooldown hint.
  | 'box.sheet.careCooldown'
  // Trade.* : the Social Trades panel (tradeView.ts) and the side rows of the session editor
  // (tradeSessionView.ts); `tradeSession.*` is the session editor.
  | 'trade.status.none'
  | 'trade.side.card'
  | 'trade.side.currency'
  | 'trade.side.nothing'
  | 'trade.status.open'
  | 'trade.row.title'
  | 'trade.row.marks'
  // tradeSession.* : the trade session editor (tradeSessionView.ts); the closed notice is main.ts's.
  | 'tradeSession.title'
  | 'tradeSession.side.mine'
  | 'tradeSession.side.theirs'
  | 'tradeSession.mark.confirmed'
  | 'tradeSession.mark.unconfirmed'
  | 'tradeSession.row.blocked'
  | 'tradeSession.reason.fainted'
  | 'tradeSession.reason.inAnotherTrade'
  | 'tradeSession.reason.inBattle'
  | 'tradeSession.reason.limit'
  | 'tradeSession.reason.unsent'
  | 'tradeSession.reason.nothingToSend'
  | 'tradeSession.row.item'
  | 'tradeSession.row.coins'
  | 'tradeSession.row.apply'
  | 'tradeSession.row.confirm'
  | 'tradeSession.row.cancel'
  | 'tradeSession.prompt.confirm'
  | 'tradeSession.prompt.confirmMonsters'
  | 'tradeSession.prompt.cancel'
  | 'tradeSession.notice.changed'
  | 'tradeSession.notice.closed'
  // Shop.* : the shop overlay (shopView.ts).
  | 'shop.title'
  | 'shop.noShop'
  | 'shop.forSale.empty'
  | 'shop.inventory.empty'
  | 'shop.buy.row'
  | 'shop.buy.submit'
  | 'shop.sell.row'
  | 'shop.sell.submit'
  | 'shop.sell.unsellable'
  | 'shop.feedback.buy.item'
  | 'shop.feedback.buy.count'
  | 'shop.feedback.sell.item'
  | 'shop.feedback.sell.count'
  // ctl-8a: the Buy | Sell tabs, the Y description slot's "none" mark, and the quantity and
  // confirm prompts of the D-pad shop (shopView.ts, painted by ui/screens/shopScreen.ts).
  | 'shop.tab.buy'
  | 'shop.tab.sell'
  | 'shop.description.none'
  | 'shop.qty.buy'
  | 'shop.qty.sell'
  | 'shop.confirm.buy'
  | 'shop.confirm.sell'
  // prompt.* : the Yes / No options every confirm shares (shopView.ts, healView.ts; ctl-8a).
  | 'prompt.yes'
  | 'prompt.no'
  // social.* : the Social frame's tab strip, action sheet and Yes / No questions (tradeView.ts's
  // `paintSocial`; ctl-8d), and the Players tab (leaderboardView.ts's `paintSocial`; ctl-8g).
  | 'social.tab.players'
  | 'social.tab.trades'
  | 'social.tab.challenges'
  | 'social.tab.rankings'
  | 'social.players.nearby'
  | 'social.players.none'
  | 'social.players.walkUp'
  | 'social.action.accept'
  | 'social.action.decline'
  | 'social.action.cancel'
  | 'social.confirm.declineChallenge'
  // identity.* : a player's tag and the name-with-tag join (playerTag.ts).
  | 'identity.tag'
  | 'identity.taggedName'
  // rename.* : the Profile Name section's empty-name stand-in (renameModel.ts).
  | 'rename.unnamed'
  // Dialogue.* : the NPC dialogue overlay (dialogueView.ts).
  | 'dialogue.action.shop'
  // Claim.* : the guest-claim overlay — four button labels (claimView.ts); its titles, bodies,
  // prompts, feedback lines and the Sign In label (claimModel.ts).
  | 'claim.signInWithProvider'
  | 'claim.joinButton'
  | 'claim.declineButton'
  | 'claim.declineConfirmButton'
  | 'claim.declineCancelButton'
  | 'claim.feedback.veto'
  | 'claim.nudge'
  | 'claim.decline.confirmPrompt'
  | 'claim.pending.title'
  | 'claim.pending.body'
  | 'claim.prompt.noProvider'
  | 'claim.awaiting.title'
  | 'claim.awaiting.body'
  | 'claim.claimed.title'
  | 'claim.claimed.body'
  | 'claim.signInFailed.title'
  | 'claim.signInFailed.rejected'
  | 'claim.signInFailed.expired'
  | 'claim.signInFailed.declined'
  | 'claim.signInFailed.unreachable'
  | 'claim.signInFailed.fallback'
  | 'claim.signInFailed.steamNotRunning'
  | 'claim.signInFailed.steamRefused'
  | 'claim.signInFailed.steamUnreachable'
  | 'claim.reject.unusable.title'
  | 'claim.reject.unusable.body'
  | 'claim.reject.destination.title'
  | 'claim.reject.destination.body'
  | 'claim.reject.transient.title'
  | 'claim.reject.transient.body'
  | 'claim.reject.generic.title'
  | 'claim.reject.generic.body'
  // The sign-in gate (claimModel.ts `buildSignInGateView`): the screen before play on a server that
  // admits only players who own the game.
  | 'claim.gate.signIn.title'
  | 'claim.gate.signIn.body'
  | 'claim.gate.signIn.desc'
  | 'claim.gate.signIn.shellDesc'
  | 'claim.gate.notOwned.title'
  | 'claim.gate.notOwned.body'
  | 'claim.gate.store.title'
  | 'claim.gate.store.desc'
  | 'claim.gate.stays'
  // The account gate of a single-player world or a friends server (shell/session.ts
  // `buildWorldGateView`): the screen before play until the world knows the player's account.
  | 'world.gate.check.title'
  | 'world.gate.signIn.body'
  | 'world.gate.signIn.row'
  | 'world.gate.unreachable.body'
  | 'world.gate.retry.row'
  | 'world.gate.retry.desc'
  | 'world.gate.again.row'
  | 'world.gate.again.desc'
  | 'world.gate.moved.title'
  | 'world.gate.moved.body'
  | 'world.gate.removed.title'
  | 'world.gate.removed.body'
  | 'world.gate.removed.row'
  | 'world.gate.removed.desc'
  | 'world.gate.failed.body'
  | 'world.gate.refused.body'
  | 'world.gate.door.title'
  | 'world.gate.door.required.body'
  | 'world.gate.door.wrong.body'
  | 'world.gate.door.locked.body'
  | 'world.gate.door.busy.body'
  | 'world.gate.door.closed.body'
  | 'world.gate.door.refused.body'
  | 'world.gate.door.away.body'
  | 'world.gate.door.asking'
  | 'world.gate.door.field'
  | 'world.gate.door.enter.row'
  | 'world.gate.door.enter.desc'
  | 'world.gate.door.retry.desc'
  | 'world.gate.door.stays'
  // Leaderboard.* : the ranked leaderboard overlay (leaderboardView.ts).
  | 'leaderboard.empty'
  | 'leaderboard.row'
  // errorOverlay.* : the F9 error overlay (errorOverlayView.ts).
  | 'errorOverlay.footer'
  // questLog.* : the quest log overlay (questLogView.ts).
  | 'questLog.entry'
  // Heal.* : the heal overlay (healView.ts).
  | 'heal.title'
  | 'heal.location'
  // ctl-8a: the heal frame's question and the reason it is disabled with no bound healer.
  | 'heal.prompt.question'
  | 'heal.prompt.unavailable'
  // Privacy.* : the privacy surface — its heading and buttons (privacyView.ts) and, since
  // 21r-b2, its copy layer (privacyBanner.ts): the HUD countdown, status/notice lines, export
  // status lines and control labels.
  | 'privacy.title'
  | 'privacy.disclosure'
  | 'privacy.close'
  | 'privacy.confirm.delete'
  | 'privacy.confirm.keep'
  | 'privacy.countdown.dark'
  | 'privacy.countdown.due'
  | 'privacy.countdown.grace'
  | 'privacy.countdown.days'
  | 'privacy.countdown.hours'
  | 'privacy.countdown.minutes'
  | 'privacy.countdown.seconds'
  | 'privacy.notice.terminal'
  | 'privacy.notice.disconnected'
  | 'privacy.status.active'
  | 'privacy.status.unknown'
  | 'privacy.status.terminal'
  | 'privacy.export.none'
  | 'privacy.export.incomplete'
  | 'privacy.export.incompleteDark'
  | 'privacy.export.inconsistent'
  | 'privacy.export.complete'
  | 'privacy.action.delete'
  | 'privacy.confirm.prompt'
  | 'privacy.action.cancel'
  | 'privacy.action.export'
  | 'privacy.action.download'
  | 'privacy.action.unbind'
  | 'privacy.unbind.prompt'
  | 'privacy.unbind.confirm'
  | 'privacy.unbind.keep'
  // evolutionNotice.* : the post-evolve reveal banner (evolutionNotice.ts).
  | 'evolutionNotice.ok'
  | 'evolutionNotice.species.fallback'
  | 'evolutionNotice.reveal.nicknamed'
  | 'evolutionNotice.reveal.anonymous'
  // menu.* : the main menu (menuModel.ts, screens/mainMenuScreen.ts).
  | 'menu.title'
  | 'menu.monsters.title'
  | 'menu.monsters.desc'
  | 'menu.bag.title'
  | 'menu.bag.desc'
  | 'menu.journal.title'
  | 'menu.journal.desc'
  | 'menu.social.title'
  | 'menu.social.desc'
  | 'menu.profile.title'
  | 'menu.profile.desc'
  | 'menu.close.title'
  | 'menu.close.desc'
  | 'menu.profile.name.title'
  | 'menu.profile.account.title'
  | 'menu.help.title'
  | 'menu.help.desc'
  | 'menu.controls.title'
  | 'menu.controls.desc'
  | 'menu.disabled.inBattle'
  | 'menu.disabled.battleBag'
  // ctl-8f: the Bag frame (raisingView.ts) and the Journal detail (questLogView.ts).
  | 'bag.pocket.bait'
  | 'bag.pocket.food'
  | 'bag.pocket.medicine'
  | 'bag.pocket.other'
  | 'bag.action.feed'
  | 'bag.action.use'
  | 'bag.action.info'
  | 'bag.picker.title'
  | 'bag.feed.noMonsters'
  | 'bag.empty.cue'
  | 'bag.empty.next'
  | 'journal.detail.step'
  | 'journal.empty'
  // qf-6 (QF6.2): the status line when a refused advance_dialogue ends the conversation —
  // the parties too far apart, in different zones, or the NPC gone (shell/commands.ts endedLine).
  | 'dialogue.ended.walkedAway'
  | 'dialogue.ended.leftZone'
  | 'dialogue.ended.npcGone'
  // qf-6 (QF6.4): the status line acknowledging a completed quest, with and without gold.
  | 'quest.complete.reward'
  | 'quest.complete.done'
  // bt-10 (BT10.6): the tactical client's text (client/src/tactics/strings.ts is their only requester).
  | 'tactics.board.label'
  | 'tactics.dock.label'
  | 'tactics.ticker.label'
  | 'tactics.turnbar.label'
  | 'tactics.turnbar.locked'
  | 'tactics.turnbar.surgeActive'
  | 'tactics.hud.guard'
  | 'tactics.hud.firstStand'
  | 'tactics.stance.aggressive'
  | 'tactics.stance.territorial'
  | 'tactics.stance.skittish'
  | 'tactics.status.poison'
  | 'tactics.status.burn'
  | 'tactics.status.paralysis'
  | 'tactics.status.sleep'
  | 'tactics.status.freeze'
  | 'tactics.intent.attack'
  | 'tactics.intent.move'
  | 'tactics.intent.hold'
  | 'tactics.halt.targetGone'
  | 'tactics.halt.outOfReach'
  | 'tactics.halt.cannotAct'
  | 'tactics.halt.itemNotHeld'
  | 'tactics.halt.unaffordable'
  | 'tactics.halt.partyFull'
  | 'tactics.halt.notAllowed'
  | 'tactics.ticker.battleStarted'
  | 'tactics.ticker.won'
  | 'tactics.ticker.lost'
  | 'tactics.ticker.fled'
  | 'tactics.ticker.battleEnded'
  | 'tactics.turnbar.round'
  | 'tactics.turnbar.surgeIn'
  | 'tactics.turnbar.retreatAt'
  | 'tactics.hud.level'
  | 'tactics.hud.hp'
  | 'tactics.hud.ap'
  | 'tactics.hud.role'
  | 'tactics.ticker.holdToClear'
  | 'tactics.ticker.executed'
  | 'tactics.ticker.hit'
  | 'tactics.ticker.missed'
  | 'tactics.ticker.halted'
  | 'tactics.ticker.voided'
  | 'tactics.ticker.autoPass'
  | 'tactics.ticker.stoodGround'
  | 'tactics.ticker.statusApplied'
  | 'tactics.ticker.statusTick'
  | 'tactics.ticker.statusCured'
  | 'tactics.ticker.statusBlocked'
  | 'tactics.ticker.surge'
  | 'tactics.ticker.ko'
  | 'tactics.ticker.recruitOk'
  | 'tactics.ticker.recruitFail'
  | 'tactics.ticker.awards'
  | 'tactics.ticker.moved'
  | 'tactics.ticker.itemUsed'
  | 'tactics.ticker.turnEnded'
  | 'tactics.ticker.guarded'
  | 'tactics.ticker.roundEnded'
  | 'tactics.banner.turn'
  // bt-11 (BT11.1/BT11.2/BT11.6): the command menu, its reasons, the plan strip, the ghost and the
  // dock buttons (client/src/tactics/strings.ts is their only requester).
  | 'tactics.menu.label'
  | 'tactics.menu.move'
  | 'tactics.menu.skills'
  | 'tactics.menu.item'
  | 'tactics.menu.recruit'
  | 'tactics.menu.flee'
  | 'tactics.menu.endTurn'
  | 'tactics.menu.guard'
  | 'tactics.menu.submit'
  | 'tactics.menu.clearPlan'
  | 'tactics.menu.clearYes'
  | 'tactics.menu.clearNo'
  | 'tactics.menu.noBait'
  | 'tactics.reason.outOfRange'
  | 'tactics.reason.partyFull'
  | 'tactics.reason.unaffordable'
  | 'tactics.reason.strideCap'
  | 'tactics.reason.notAvailable'
  | 'tactics.reason.planComplete'
  | 'tactics.reason.boxedIn'
  | 'tactics.queue.label'
  | 'tactics.queue.tooLate'
  | 'tactics.ghost.label'
  | 'tactics.dock.danger'
  | 'tactics.dock.prevUnit'
  | 'tactics.dock.nextUnit'
  | 'tactics.reason.recruitFullAp'
  | 'tactics.reason.fleeFullAp'
  // bt-11 (BT11.3/BT11.4/BT11.5): the plan strip's badges, AP-pip label and over-planned-bait note,
  // the forecast panel's lines, the Projected style (client/src/tactics/strings.ts requests them).
  | 'tactics.badge.firm'
  | 'tactics.badge.provisional'
  | 'tactics.badge.stale'
  | 'tactics.forecast.label'
  | 'tactics.forecast.miss'
  | 'tactics.forecast.typeImmune'
  | 'tactics.forecast.stab'
  | 'tactics.forecast.lethal'
  | 'tactics.forecast.lethalMax'
  | 'tactics.forecast.firstStand'
  | 'tactics.projected.label'
  | 'tactics.projected.enemiesHold'
  // bt-12 (BT12.2/BT12.3/BT12.4/BT12.6): the deploy panel (the pack >= 2 confirm screen and its
  // formation editor) and the results panel (client/src/tactics/strings.ts requests them).
  | 'tactics.deploy.title'
  | 'tactics.deploy.label'
  | 'tactics.deploy.empty'
  | 'tactics.deploy.deploy'
  | 'tactics.deploy.edit'
  | 'tactics.deploy.sending'
  | 'tactics.deploy.candidateLabel'
  | 'tactics.deploy.prevMonster'
  | 'tactics.deploy.nextMonster'
  | 'tactics.deploy.confirm'
  | 'tactics.deploy.back'
  | 'tactics.deploy.wilds'
  | 'tactics.clock.stillThere'
  | 'tactics.deploy.slot'
  | 'tactics.results.label'
  | 'tactics.results.none'
  | 'tactics.results.continue'
  | 'tactics.results.monster'
  | 'tactics.results.currency'
  | 'tactics.results.recruited'
  | 'tactics.results.whiteout'
  | 'tactics.players.label'
  | 'tactics.clock.ring'
  | 'tactics.clock.strikes'
  | 'tactics.menu.forfeit'
  | 'tactics.menu.forfeitYes'
  | 'tactics.menu.forfeitNo'
  | 'tactics.results.rating'
  | 'tactics.results.ratingNew'
  | 'tactics.results.endHow.adjudicatedHpPercent'
  | 'tactics.results.endHow.adjudicatedConscious'
  | 'tactics.results.endHow.adjudicatedDamageDealt'
  | 'tactics.results.endHow.adjudicatedCoin'
  | 'tactics.results.endHow.forfeit'
  | 'tactics.badge.onlyHeld'
  | 'tactics.chip.cost'
  | 'tactics.forecast.vs'
  | 'tactics.forecast.hit'
  | 'tactics.forecast.damage'
  | 'tactics.forecast.typeTimes'
  | 'tactics.forecast.typeOver'
  | 'tactics.forecast.flank'
  | 'tactics.forecast.guard'
  | 'tactics.forecast.status'
  | 'tactics.forecast.recruit'
  | 'tactics.forecast.recruitLines'
  | 'tactics.forecast.bait'
  | 'tactics.projected.assumes'
  // uif-7: the context sheet's closing rows (the kit's, reused by later slices).
  | 'kit.sheet.close'
  | 'kit.sheet.back';

/** The ONE hand-written parameter table: a key appears here iff its message takes
 *  parameters, and `ParamMessageId` is DERIVED from it — one table, not two lists to keep in
 *  sync. A key listed here that is not a `MessageId` fails to compile at the resolver's catalog
 *  indexing, so no separate subset assert is needed. */
export interface MessageParams {
  readonly 'chrome.status.disconnected': { readonly where: string };
  readonly 'chrome.status.zoneEntered': { readonly name: string };
  readonly 'interact.chip': { readonly key: string; readonly verb: string; readonly name: string };
  readonly 'notice.request.trade': { readonly name: string };
  readonly 'notice.request.challenge': { readonly name: string };
  readonly 'notice.request.trades': { readonly count: number };
  readonly 'interact.choose': { readonly key: string };
  readonly 'interact.entry': { readonly verb: string; readonly name: string };
  readonly 'interact.confirm.challenge': { readonly name: string };
  readonly 'interact.challenge.size': { readonly n: number };
  readonly 'key.numpad': { readonly key: string };
  readonly 'pad.button': { readonly n: number };
  readonly 'controls.capture.prompt': { readonly label: string };
  readonly 'controls.capture.promptLeave': { readonly label: string; readonly key: string };
  readonly 'controls.swapped': {
    readonly key: string;
    readonly label: string;
    readonly otherKey: string;
    readonly otherLabel: string;
  };
  readonly 'controls.swappedSlots': {
    readonly key: string;
    readonly otherKey: string;
    readonly label: string;
  };
  readonly 'controls.swappedUnbound': {
    readonly key: string;
    readonly label: string;
    readonly otherLabel: string;
  };
  readonly 'controls.slot.primary': { readonly label: string; readonly key: string };
  readonly 'controls.slot.alt': { readonly label: string; readonly key: string };
  readonly 'controls.slot.pad': { readonly label: string; readonly key: string };
  readonly 'controls.capture.padPrompt': { readonly label: string };
  readonly 'controls.capture.padPromptLeave': { readonly label: string; readonly key: string };
  readonly 'controls.swappedPadUnbound': {
    readonly key: string;
    readonly label: string;
    readonly otherLabel: string;
  };
  readonly 'controls.clear': { readonly label: string };
  readonly 'controls.cleared': { readonly label: string };
  readonly 'controls.clearedPad': { readonly label: string };
  // uif-13: {label} is a catalogued text-size name (controls.text.normal / large / xlarge).
  readonly 'controls.text.row': { readonly label: string };
  readonly 'controls.text.current': { readonly label: string };
  readonly 'controls.text.set': { readonly label: string };
  // uif-14: {terms} is a list of catalogued Encyclopedia entry names (help.entry.*.term).
  readonly 'help.detail.related': { readonly terms: string };
  // Every param below is MODEL DATA — affinity names, weather labels,
  // status names, species/skill/item names, player display names and counts — interpolated
  // verbatim, never catalogued (M24 §2.5: content stays English this milestone).
  readonly 'pvp.incoming.label': { readonly challenger: string };
  readonly 'pvp.outgoing.label': { readonly target: string };
  // Again MODEL DATA only — species/nick/item names, server-derived
  // tiers, stats, counts and prices. `bigint` where the model is bigint (trade currency, shop
  // prices): template interpolation of a bigint is byte-identical to the literal it replaced.
  readonly 'evolution.card.stats': {
    readonly level: number;
    readonly stage: number;
    readonly trust: string;
    readonly qualityTime: number;
    readonly nutrition: number;
  };
  readonly 'evolution.card.ready': { readonly species: string };
  readonly 'evolution.path.heading': { readonly species: string };
  readonly 'evolution.gate.metRow': {
    readonly label: string;
    readonly current: string;
    readonly required: string;
  };
  readonly 'evolution.gate.unmetRow': {
    readonly label: string;
    readonly current: string;
    readonly required: string;
  };
  readonly 'raising.inventory.item': { readonly name: string; readonly count: number };
  readonly 'box.party.emptySlot': { readonly slot: number };
  readonly 'box.card.stats': {
    readonly species: string;
    readonly level: number;
    readonly current: number;
    readonly max: number;
    readonly percent: number;
  };
  readonly 'box.summary.stats': {
    readonly trust: string;
    readonly attack: number;
    readonly defense: number;
    readonly speed: number;
    readonly spAttack: number;
    readonly spDefense: number;
  };
  readonly 'box.feed.item': { readonly name: string; readonly count: number };
  readonly 'box.evolve.confirm': { readonly name: string; readonly species: string };
  readonly 'box.feedback.fed': { readonly name: string };
  readonly 'box.sheet.careCooldown': { readonly hours: number; readonly minutes: number };
  readonly 'trade.side.card': {
    readonly nickname: string;
    readonly species: string;
    readonly level: number;
    readonly current: number;
    readonly max: number;
  };
  readonly 'trade.side.currency': { readonly amount: bigint };
  readonly 'trade.row.title': { readonly name: string };
  readonly 'trade.row.marks': { readonly mine: string; readonly theirs: string };
  readonly 'tradeSession.title': { readonly name: string };
  readonly 'tradeSession.row.blocked': { readonly label: string; readonly reason: string };
  readonly 'tradeSession.row.item': {
    readonly name: string;
    readonly qty: number;
    readonly held: number;
  };
  readonly 'tradeSession.row.coins': { readonly amount: bigint; readonly balance: bigint };
  readonly 'shop.buy.row': { readonly name: string; readonly price: bigint };
  readonly 'shop.sell.row': {
    readonly name: string;
    readonly count: number;
    readonly price: bigint;
  };
  readonly 'shop.sell.unsellable': { readonly name: string; readonly count: number };
  readonly 'shop.feedback.buy.item': {
    readonly qty: number;
    readonly name: string;
    readonly gold: bigint;
  };
  readonly 'shop.feedback.buy.count': { readonly qty: number };
  readonly 'shop.feedback.sell.item': {
    readonly qty: number;
    readonly name: string;
    readonly gold: bigint;
  };
  readonly 'shop.feedback.sell.count': { readonly qty: number };
  // ctl-8a: the D-pad shop's prompts — the item name, the chosen quantity and the total in gold
  // (unit price × quantity, bigint), all model data.
  readonly 'shop.qty.buy': { readonly name: string; readonly qty: number };
  readonly 'shop.qty.sell': { readonly name: string; readonly qty: number };
  readonly 'shop.confirm.buy': {
    readonly qty: number;
    readonly name: string;
    readonly gold: bigint;
  };
  readonly 'shop.confirm.sell': {
    readonly qty: number;
    readonly name: string;
    readonly gold: bigint;
  };
  // MODEL DATA only, again — ranked numbers, a quest content id and step,
  // the heal model's own cost text, species/nickname names. The leaderboard DISPLAY NAME is
  // deliberately NOT a param (I18N-21): it renders in a sibling `<bdi>`, never through a catalog.
  readonly 'leaderboard.row': {
    readonly rating: number;
    readonly wins: number;
    readonly losses: number;
  };
  readonly 'questLog.entry': { readonly name: string; readonly step: number };
  readonly 'heal.location': { readonly cost: string };
  readonly 'heal.prompt.question': { readonly cost: string };
  readonly 'evolutionNotice.species.fallback': { readonly id: number };
  readonly 'evolutionNotice.reveal.nicknamed': {
    readonly nickname: string;
    readonly from: string;
    readonly to: string;
  };
  readonly 'evolutionNotice.reveal.anonymous': { readonly from: string; readonly to: string };
  // 21r-b2 (privacyBanner.ts). `duration` is the ONE param that is not model data: it is the
  // countdown formatter's output, itself composed from the four catalogued unit closures, so both
  // halves of the sentence come from the same locale. `n` is the bigint group count the formatter
  // derived; `received` / `total` are the export assembly's chunk counts.
  readonly 'privacy.countdown.grace': { readonly duration: string };
  readonly 'privacy.countdown.days': { readonly n: bigint };
  readonly 'privacy.countdown.hours': { readonly n: bigint };
  readonly 'privacy.countdown.minutes': { readonly n: bigint };
  readonly 'privacy.countdown.seconds': { readonly n: bigint };
  readonly 'privacy.export.incomplete': { readonly received: number; readonly total: number };
  readonly 'privacy.export.complete': { readonly received: number };
  readonly 'journal.detail.step': { readonly step: number };
  // qf-6: the completed quest's id (the Journal shows it verbatim too) and the gold gained.
  readonly 'quest.complete.reward': { readonly name: string; readonly amount: bigint };
  readonly 'quest.complete.done': { readonly name: string };
  readonly 'social.players.walkUp': { readonly name: string };
  // `digits` is the minted number in decimal, zero-padded to at least four digits; `tag` is the
  // resolved `identity.tag`.
  readonly 'identity.tag': { readonly digits: string };
  readonly 'identity.taggedName': { readonly name: string; readonly tag: string };
  // The build's provider name, or its issuer string when the build names none: build text, never
  // player data.
  readonly 'claim.signInWithProvider': { readonly provider: string };
  // `time` is a date and time the caller formatted for the locale; `reason` is the world's own
  // refusal text, bounded and plain by the time it reaches the catalog.
  readonly 'world.gate.moved.body': { readonly time: string };
  readonly 'world.gate.refused.body': { readonly reason: string };
  // bt-10: the tactical client's parameterised lines. Names, status words and halt reasons are
  // catalog text or model data resolved by the caller; `currency` is a bigint, every other count a number.
  readonly 'tactics.turnbar.round': { readonly round: number };
  readonly 'tactics.turnbar.surgeIn': { readonly n: number };
  readonly 'tactics.turnbar.retreatAt': { readonly round: number };
  readonly 'tactics.hud.level': { readonly level: number };
  readonly 'tactics.hud.hp': { readonly hp: number; readonly max: number };
  readonly 'tactics.hud.ap': { readonly ap: number; readonly max: number };
  readonly 'tactics.hud.role': { readonly role: string };
  readonly 'tactics.ticker.holdToClear': { readonly key: string };
  readonly 'tactics.ticker.executed': { readonly unit: string; readonly skill: string };
  readonly 'tactics.ticker.hit': { readonly target: string; readonly damage: number };
  readonly 'tactics.ticker.missed': { readonly unit: string; readonly target: string };
  readonly 'tactics.ticker.halted': { readonly unit: string; readonly reason: string };
  readonly 'tactics.ticker.voided': { readonly unit: string };
  readonly 'tactics.ticker.autoPass': { readonly unit: string; readonly strike: number };
  readonly 'tactics.ticker.stoodGround': { readonly unit: string };
  readonly 'tactics.ticker.statusApplied': { readonly unit: string; readonly status: string };
  readonly 'tactics.ticker.statusTick': {
    readonly unit: string;
    readonly status: string;
    readonly amount: number;
  };
  readonly 'tactics.ticker.statusCured': { readonly unit: string; readonly status: string };
  readonly 'tactics.ticker.statusBlocked': { readonly unit: string; readonly status: string };
  readonly 'tactics.ticker.surge': { readonly unit: string; readonly amount: number };
  readonly 'tactics.ticker.ko': { readonly unit: string };
  readonly 'tactics.ticker.recruitOk': { readonly target: string };
  readonly 'tactics.ticker.recruitFail': { readonly target: string; readonly pct: number };
  readonly 'tactics.ticker.awards': {
    readonly unit: string;
    readonly xp: number;
    readonly essence: number;
    readonly currency: bigint;
  };
  readonly 'tactics.ticker.moved': { readonly unit: string; readonly tiles: number };
  readonly 'tactics.ticker.itemUsed': {
    readonly unit: string;
    readonly item: string;
    readonly target: string;
  };
  readonly 'tactics.ticker.turnEnded': { readonly unit: string };
  readonly 'tactics.ticker.guarded': { readonly unit: string };
  readonly 'tactics.ticker.roundEnded': { readonly round: number };
  readonly 'tactics.banner.turn': { readonly unit: string };
  // bt-11: the two full-budget reasons; {ap} is the rules' fresh budget (never a literal).
  readonly 'tactics.reason.recruitFullAp': { readonly ap: number };
  readonly 'tactics.reason.fleeFullAp': { readonly ap: number };
  // bt-11 (BT11.3/BT11.4/BT11.5): every number is the rules' answer carried verbatim; unit / item /
  // status / tile are model data (a name, a resolved status word, an A1 tile) already resolved.
  readonly 'tactics.badge.onlyHeld': { readonly n: number };
  readonly 'tactics.chip.cost': { readonly ap: number };
  readonly 'tactics.forecast.vs': { readonly unit: string };
  readonly 'tactics.forecast.hit': { readonly pct: number };
  readonly 'tactics.forecast.damage': { readonly min: number; readonly max: number };
  readonly 'tactics.forecast.typeTimes': { readonly num: number };
  readonly 'tactics.forecast.typeOver': { readonly num: number; readonly den: number };
  readonly 'tactics.forecast.flank': { readonly num: number; readonly den: number };
  readonly 'tactics.forecast.guard': { readonly num: number; readonly den: number };
  readonly 'tactics.forecast.status': { readonly status: string };
  readonly 'tactics.forecast.recruit': { readonly pct: number };
  readonly 'tactics.forecast.recruitLines': {
    readonly base: number;
    readonly bait: number;
    readonly weakened: number;
    readonly pct: number;
  };
  readonly 'tactics.forecast.bait': { readonly item: string };
  readonly 'tactics.projected.assumes': { readonly unit: string; readonly tile: string };
  // bt-12: the deploy panel's 1-based slot label and the results panel's lines. `amount` is the
  // player's gold as the u64 the server pays (a bigint, printed digit for digit).
  readonly 'tactics.deploy.slot': { readonly n: number };
  readonly 'tactics.clock.stillThere': { readonly s: number };
  readonly 'tactics.results.monster': {
    readonly name: string;
    readonly xp: number;
    readonly essence: number;
  };
  readonly 'tactics.results.currency': { readonly amount: bigint };
  readonly 'tactics.results.recruited': { readonly name: string };
  readonly 'tactics.results.whiteout': { readonly place: string };
  // bt-15 increment B: the clock ring's seconds, a player's strike pips, and the rating lines (the
  // delta is pre-formatted SIGNED text: `+16` / `-16` / `+0`).
  readonly 'tactics.clock.ring': { readonly s: number };
  readonly 'tactics.clock.strikes': {
    readonly name: string;
    readonly n: number;
    readonly max: number;
  };
  readonly 'tactics.results.rating': {
    readonly before: number;
    readonly after: number;
    readonly delta: string;
  };
  readonly 'tactics.results.ratingNew': { readonly after: number };
}

/** Keys resolved by `tf(key, params)`. */
export type ParamMessageId = keyof MessageParams;

/** Keys resolved by `t(key)` — everything that is not parameterized. */
export type PlainMessageId = Exclude<MessageId, ParamMessageId>;

/**
 * The accessible-name keys `t()` also accepts: the sixteen `a11y.overlay.<OverlayId>.title`
 * dialog names (derived from `OVERLAY_IDS` with the id kept verbatim, so no mapping table) and the
 * world region's name. Kept OUT of `MessageId`, so `tf()` (keyed by `ParamMessageId`) can never
 * take one and the dead-key census over `MessageId` never sees them — they are reached through
 * `OVERLAY_A11Y[id].labelKey`, and their orphan check is the set-equality gate in a11yCopy.test.ts.
 * Every registered catalog is total over them (`Catalog` below), so a missing translation is a
 * `tsc` error.
 */
export type A11yKey =
  | 'a11y.overlay.battleView.title'
  | 'a11y.overlay.boxView.title'
  | 'a11y.overlay.raisingView.title'
  | 'a11y.overlay.evolutionView.title'
  | 'a11y.overlay.dialogueView.title'
  | 'a11y.overlay.questLogView.title'
  | 'a11y.overlay.healView.title'
  | 'a11y.overlay.shopView.title'
  | 'a11y.overlay.tradeView.title'
  | 'a11y.overlay.pvpView.title'
  | 'a11y.overlay.leaderboardView.title'
  | 'a11y.overlay.profileView.title'
  | 'a11y.overlay.tradeSessionView.title'
  | 'a11y.overlay.helpView.title'
  | 'a11y.overlay.menuView.title'
  | 'a11y.overlay.controlsView.title'
  | 'a11y.world.region';

/** A locale's complete catalog: TOTAL over `MessageId` and `A11yKey` (omit one key → TS2741), with each
 *  parameterized key holding a closure over its declared params and every other key a plain
 *  string. `readonly` is the declared invariant; `Object.freeze` in each catalog makes it real. */
export type Catalog = {
  readonly [K in MessageId | A11yKey]: K extends ParamMessageId
    ? (p: MessageParams[K]) => string
    : string;
};

/** Type-level assert: no parameterized key may live in the `a11y.*` namespace — accessible
 *  names are plain strings by construction (M23 bans `{`/`}` in a11y values), so an `a11y.*`
 *  entry in `MessageParams` is a modelling error caught here at `tsc` time (TS2344 on the
 *  `ExpectTrue` constraint). A bare conditional alias that resolves to `never` raises nothing,
 *  so the constraint is what makes this bite. Exported because `noUnusedLocals` would
 *  otherwise flag the alias (TS6196). */
type ExpectTrue<T extends true> = T;
export type AssertNoA11yParamKey = ExpectTrue<
  [Extract<ParamMessageId, `a11y.${string}`>] extends [never] ? true : false
>;
