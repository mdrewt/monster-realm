// ui/i18n/catalog.en.ts — the English (source-locale) catalog.
//
// ONE ENTRY PER `MessageId` AND `A11yKey`, and the type makes that total: `satisfies Catalog` is load-bearing
// — `Object.freeze<T>` is generic, so without it a stowaway key would be swallowed
// into `T`; `satisfies` restores the excess-property check, and the mapped type reports an
// omitted key by name (TS2741). Frozen for the same reason `a11yCopy` is: the type annotation is
// erased at runtime, and a caller that casts it away must not be able to rewrite the shared
// singleton for every later importer.
//
// THE `// @desc:` CONVENTION (M24 §2.3). The contiguous `//` block directly above every entry
// carries one `// @desc:` line — a translator note (≥10 non-whitespace chars) saying WHAT the
// string is, WHERE the player sees it, and any width constraint. S8 exports it to the TMS as the
// ICU `description` field, so it is written for a translator, not for us; the `main.ts:NNN` /
// `index.html:NNN` citations are the S5/S6 migration targets, for the engineer.
//
// The `<view>.ts:NNN` citations on entries name where each string is rendered
// (pre-migration line numbers, kept as the translator's "where").
// Every value is byte-identical to the literal it replaced — including `’` U+2019 and `…`
// U+2026, the `—` U+2014 / `→` / `★` / `✓` / `•` / `·` U+00B7 glyphs, the `×` U+00D7 in
// `shop.sell.*` versus the ASCII `x` in `raising.*`, the TRAILING SPACE in `shop.buy.row` /
// `shop.sell.row` (the Buy/Sell button follows the text) and the LEADING SPACE in
// `leaderboard.row` (the player's display name is NOT a param, I18N-21, but a sibling `<bdi>`
// element that the catalog text follows) — because catalog.test.ts pins the English bytes and
// several e2e specs match them. Still no plural key: `(${turns} turns)` keeps its pre-existing
// English plural defect on purpose — fixing it is a reword, which takes a FRESH key and the
// first `oneOther` use; likewise `Slot ${slot}` (0-based) and
// `(x${count})` keep their pre-existing shape. Model data (affinities,
// weather labels, species/skill/item/player names, tiers, stats, counts, prices) are PARAMS,
// interpolated verbatim, never catalogued (M24 §2.5).

import type { Catalog } from './messageIds';

export const CATALOG_EN: Catalog = Object.freeze({
  // @desc: Verb on the Start button chip in the hint bar at the bottom of the game screen; the
  // button name "Start" is drawn beside it. One short word (at most 12 characters).
  // index.html #chip-start (painted by hintBar.ts from hintBarModel.ts)
  'chrome.chip.menu': 'Menu',
  // @desc: Verb on the Select button chip in the hint bar at the bottom of the game screen; the
  // button name "Select" is drawn beside it. Opens the help screen. One short word (at most 12
  // characters). index.html #chip-select (painted by hintBar.ts)
  'chrome.chip.help': 'Help',
  // @desc: Hint-bar chip verb for A inside a sheet or a frame: confirm the highlighted item. One
  // short word (at most 12 characters). hintBarModel.ts (#hint-bar)
  'chrome.chip.ok': 'OK',
  // @desc: Hint-bar chip verb for B inside a sheet or a frame: go back one level. One short word
  // (at most 12 characters). hintBarModel.ts (#hint-bar)
  'chrome.chip.back': 'Back',
  // @desc: Hint-bar chip verb for Start while a frame is open: close every frame. Also the key of
  // the page's own keyboard that closes it and keeps the text. One short word (at most 12
  // characters). hintBarModel.ts (#hint-bar), shell/padTyping.ts
  'chrome.chip.close': 'Close',
  // @desc: Hint-bar chip verb for Y in the world while a trade or challenge request waits: open
  // that request's Accept / Decline / View sheet. One short word. hintBarModel.ts (#hint-bar)
  'chrome.chip.view': 'View',
  // @desc: Hint-bar chip verb for B in the world while a notice shows: hide the newest notice (the
  // error toast or the request banner). One short word. hintBarModel.ts (#hint-bar)
  'chrome.chip.dismiss': 'Dismiss',
  // @desc: Hint-bar chip verb for Start while typing in a text field: stop typing. Also the key of
  // the page's own keyboard that closes it and commits the field. One short word.
  // hintBarModel.ts (#hint-bar), shell/padTyping.ts
  'chrome.chip.done': 'Done',
  // bt-11 (BT11.6): the tactical battle's hint-bar verbs (ui/hintBarModel.ts, given the shell's hint).
  // @desc: Verb on the X button chip in the hint bar during a tactical battle: toggles the purple
  // danger overlay (every enemy's attackable tiles). One short word.
  'chrome.chip.danger': 'Danger',
  // @desc: Verb on the LB button chip in the hint bar during a tactical battle: selects the
  // previous one of the player's units. Two short words.
  'chrome.chip.prevUnit': 'Previous unit',
  // @desc: Verb on the RB button chip in the hint bar during a tactical battle: selects the next
  // one of the player's units. Two short words.
  'chrome.chip.nextUnit': 'Next unit',
  // @desc: Verb on the B button chip in the hint bar during a tactical battle while a planned
  // step can be taken back for free. One short word.
  'chrome.chip.undo': 'Undo',
  // @desc: Verb on the Start button chip during a tactical battle on the player's live turn when
  // ending it grants no Guard. Two short words.
  'chrome.chip.endTurn': 'End turn',
  // @desc: Verb on the Start button chip during a tactical battle on the player's live turn when
  // ending it grants Guard (reduced damage until the next turn). One short word.
  'chrome.chip.guard': 'Guard',
  // @desc: Verb on the Start button chip during a tactical battle while the player pre-plans a
  // unit's next turn: sends the plan. One short word.
  'chrome.chip.submit': 'Submit',
  // @desc: Verb on the A button chip at the deploy confirm screen of a wild pack battle: sends the
  // remembered formation into battle. One word.
  'chrome.chip.deploy': 'Deploy',
  // @desc: Verb on the X button chip at the deploy confirm screen: opens the formation editor. Two
  // short words.
  'chrome.chip.editFormation': 'Edit formation',
  // @desc: Verb on the A button chip in the formation editor: puts the shown monster into the
  // highlighted slot. One word.
  'chrome.chip.assign': 'Assign',
  // @desc: Verb on the LB button chip in the formation editor: shows the previous party monster.
  // Two short words.
  'chrome.chip.prevMonster': 'Prev monster',
  // @desc: Verb on the RB button chip in the formation editor: shows the next party monster. Two
  // short words.
  'chrome.chip.nextMonster': 'Next monster',
  // @desc: Badge beside the Start chip and the Social menu row while a trade or challenge request
  // waits for an answer. One short word. hintBar.ts, menuModel.ts
  'chrome.badge.request': 'New',
  // @desc: Row of the world request sheet: accept the waiting trade or challenge. main.ts
  // (#interact-prompt rows)
  'notice.sheet.accept': 'Accept',
  // @desc: Row of the world request sheet: decline the waiting trade or challenge. main.ts
  // (#interact-prompt rows)
  'notice.sheet.decline': 'Decline',
  // @desc: Row of the world request sheet: open Social on the request's tab. main.ts
  // (#interact-prompt rows)
  'notice.sheet.view': 'View',
  // @desc: The request banner and sheet heading for an incoming trade; {name} is the other
  // player's display name (player text). Names no key. main.ts (#notice-banner)
  'notice.request.trade': (p) => `${p.name} wants to trade`,
  // @desc: The request banner and sheet heading for an incoming PvP challenge; {name} is the
  // challenger's display name (player text). Names no key. main.ts (#notice-banner)
  'notice.request.challenge': (p) => `${p.name} challenges you to a battle`,
  // @desc: The request banner's line when several trade requests wait; {count} is how many.
  // Digits, one short line.
  // main.ts
  'notice.request.trades': (p) => `${p.count} trade requests`,
  // @desc: The world interaction chip above what the character faces: {key} is the A button's
  // keycap, {verb} a resolved interact.verb.* word, {name} the npc id or the healer name. main.ts
  // (#interact-prompt)
  'interact.chip': (p) => `[${p.key}] ${p.verb} — ${p.name}`,
  // @desc: The world interaction chip when A would open a picker of several things to act on; {key}
  // is the A button's keycap. main.ts (#interact-prompt)
  'interact.choose': (p) => `[${p.key}] Choose…`,
  // @desc: The hint bar's A verb while the world picker of several things to act on is open (uif-12).
  // One short word. ui/hintBarModel.ts (#hint-bar)
  'interact.chip.choose': 'Choose',
  // @desc: One row of the world picker / action sheet: {verb} a resolved interact.verb.* word,
  // {name} the npc id or the healer name. main.ts (#interact-prompt rows)
  'interact.entry': (p) => `${p.verb} — ${p.name}`,
  // @desc: Verb in the world interaction chip and picker for talking to a character. One short
  // word. main.ts
  'interact.verb.talk': 'Talk',
  // @desc: Verb in the world interaction chip and picker for opening a shopkeeper's shop. One short
  // word. main.ts
  'interact.verb.shop': 'Shop',
  // @desc: Verb in the world interaction chip and picker for healing the party at a healer. One
  // short word. main.ts
  'interact.verb.heal': 'Heal',
  // @desc: Verb in the world picker for proposing a trade to the player the character faces. One
  // short word. main.ts
  'interact.verb.trade': 'Trade',
  // @desc: Verb in the world picker for challenging the player the character faces to a PvP
  // battle. One short word. main.ts
  'interact.verb.challenge': 'Challenge',
  // @desc: The Yes / No question asked before a challenge is sent to the faced player; {name} is
  // that player's display name. main.ts (#interact-prompt)
  'interact.confirm.challenge': (p) => `Challenge ${p.name}?`,
  // @desc: One row of the Challenge confirm's party-size pick (bt-15): how many monsters each side
  // fields, {n} vs {n}, largest first. Very short — up to three rows sit side by side. main.ts
  // (#interact-prompt rows)
  'interact.challenge.size': (p) => `${p.n} vs ${p.n}`,
  // @desc: Name shown for a heal location in the world interaction chip and picker. One short word.
  // main.ts
  'interact.healer': 'Healer',
  // @desc: Keycap label of the Enter key, drawn in square brackets in the world interaction chip.
  // One short word. main.ts
  'key.enter': 'Enter',
  // @desc: Keycap label of the numeric keypad's Enter key, drawn in square brackets on hint chips.
  // One short word or two. input/glyphs.ts
  'key.numpadEnter': 'Num Enter',
  // @desc: Keycap label of the Backspace key (the B button by default), drawn in square brackets on
  // hint chips. A symbol or one short word. input/glyphs.ts
  'key.backspace': '⌫',
  // @desc: Keycap label of the space bar, drawn in square brackets on hint chips. One short word.
  // input/glyphs.ts
  'key.space': 'Space',
  // @desc: Keycap label of the Escape key (the Start button by default), drawn in square brackets on
  // hint chips. One short word, abbreviated as printed on keyboards. input/glyphs.ts
  'key.escape': 'Esc',
  // @desc: Keycap label of the up arrow key, drawn in square brackets on hint chips. Keep the arrow
  // symbol. input/glyphs.ts
  'key.arrowUp': '↑',
  // @desc: Keycap label of the down arrow key, drawn in square brackets on hint chips. Keep the
  // arrow symbol. input/glyphs.ts
  'key.arrowDown': '↓',
  // @desc: Keycap label of the left arrow key, drawn in square brackets on hint chips. Keep the
  // arrow symbol. input/glyphs.ts
  'key.arrowLeft': '←',
  // @desc: Keycap label of the right arrow key, drawn in square brackets on hint chips. Keep the
  // arrow symbol. input/glyphs.ts
  'key.arrowRight': '→',
  // @desc: Keycap label of the Page Up key, abbreviated as printed on keyboards, drawn in square
  // brackets on hint chips. input/glyphs.ts
  'key.pageUp': 'PgUp',
  // @desc: Keycap label of the Page Down key, abbreviated as printed on keyboards, drawn in square
  // brackets on hint chips. input/glyphs.ts
  'key.pageDown': 'PgDn',
  // @desc: Keycap label of the slash key (US layout position), shown until the player's own layout
  // has been learned from a press. input/glyphs.ts
  'key.slash': '/',
  // @desc: Keycap label of a numeric keypad digit key; {key} is the digit. Must differ from the bare
  // digit key. input/glyphs.ts
  'key.numpad': (p) => `Num ${p.key}`,
  // @desc: Keycap label of the controller's View button (the small left centre button, the Select
  // button), drawn in square brackets on hint chips. One short word. input/padGlyphs.ts
  'pad.view': 'View',
  // @desc: Keycap label of the controller's Menu button (the small right centre button, the Start
  // button), drawn in square brackets on hint chips. One short word. input/padGlyphs.ts
  'pad.menu': 'Menu',
  // @desc: Keycap label of the controller's D-pad up button, drawn in square brackets on hint chips.
  // The D-pad's short name, then the arrow symbol. input/padGlyphs.ts
  'pad.dpadUp': 'D-pad ↑',
  // @desc: Keycap label of the controller's D-pad down button, drawn in square brackets on hint
  // chips. The D-pad's short name, then the arrow symbol. input/padGlyphs.ts
  'pad.dpadDown': 'D-pad ↓',
  // @desc: Keycap label of the controller's D-pad left button, drawn in square brackets on hint
  // chips. The D-pad's short name, then the arrow symbol. input/padGlyphs.ts
  'pad.dpadLeft': 'D-pad ←',
  // @desc: Keycap label of the controller's D-pad right button, drawn in square brackets on hint
  // chips. The D-pad's short name, then the arrow symbol. input/padGlyphs.ts
  'pad.dpadRight': 'D-pad →',
  // @desc: Keycap label of a controller button with no printed label; {n} is the button's number.
  // One short word plus the number. input/padGlyphs.ts
  'pad.button': (p) => `Button ${p.n}`,
  // @desc: On the on-screen keyboard a controller types on: what the A button does to the key under
  // the cursor (it types that key), after the button's glyph. One short word. shell/padTyping.ts
  'pad.keys.type': 'Type',
  // @desc: Key of the on-screen keyboard: the next letter is a capital. One short word, as printed
  // on a keyboard. shell/padTyping.ts
  'pad.keys.shift': 'Shift',
  // @desc: Key of the on-screen keyboard: shows the punctuation and symbol keys. One short word.
  // shell/padTyping.ts
  'pad.keys.symbols': 'Symbols',
  // @desc: Key of the on-screen keyboard: goes back from the symbols to the letters. One short word.
  // shell/padTyping.ts
  'pad.keys.letters': 'Letters',
  // @desc: Key of the on-screen keyboard: types a space. One short word. shell/padTyping.ts
  'pad.keys.space': 'Space',
  // @desc: Key of the on-screen keyboard: deletes the character before the caret. One short word.
  // shell/padTyping.ts
  'pad.keys.delete': 'Delete',
  // @desc: Name of the D-pad Up button in Controls (a row label). One short word.
  // ui/controlsModel.ts
  'controls.button.up': 'Up',
  // @desc: Name of the D-pad Down button in Controls (a row label). One short word.
  // ui/controlsModel.ts
  'controls.button.down': 'Down',
  // @desc: Name of the D-pad Left button in Controls (a row label). One short word.
  // ui/controlsModel.ts
  'controls.button.left': 'Left',
  // @desc: Name of the D-pad Right button in Controls (a row label). One short word.
  // ui/controlsModel.ts
  'controls.button.right': 'Right',
  // @desc: Name of the A button (confirm / interact) in Controls; keep the button letter
  // in parentheses. ui/controlsModel.ts
  'controls.button.a': 'Confirm (A)',
  // @desc: Name of the B button (back / cancel) in Controls; keep the button letter in
  // parentheses. ui/controlsModel.ts
  'controls.button.b': 'Back (B)',
  // @desc: Name of the X button (jump) in Controls; keep the button letter in parentheses.
  // ui/controlsModel.ts
  'controls.button.x': 'Jump (X)',
  // @desc: Name of the Y button (more / info) in Controls; keep the button letter in
  // parentheses. ui/controlsModel.ts
  'controls.button.y': 'Info (Y)',
  // @desc: Name of the LB button (previous tab) in Controls; keep the button name in
  // parentheses. ui/controlsModel.ts
  'controls.button.lb': 'Previous tab (LB)',
  // @desc: Name of the RB button (next tab) in Controls; keep the button name in
  // parentheses. ui/controlsModel.ts
  'controls.button.rb': 'Next tab (RB)',
  // @desc: Name of the Start button (opens the main menu) in Controls; keep the button
  // name in parentheses. ui/controlsModel.ts
  'controls.button.start': 'Menu (Start)',
  // @desc: Name of the Select button (opens help) in Controls; keep the button name in
  // parentheses. ui/controlsModel.ts
  'controls.button.select': 'Help (Select)',
  // @desc: Name of the shortcut that opens Monsters › Storage, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.storage': 'Storage',
  // @desc: Name of the shortcut that opens the Inventory, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.bag': 'Inventory',
  // @desc: Name of the shortcut that opens Monsters › Party, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.party': 'Party',
  // @desc: Name of the shortcut that opens the Journal, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.journal': 'Journal',
  // @desc: Name of the shortcut that opens Social › Trades, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.trades': 'Trades',
  // @desc: Name of the shortcut that opens Social › Challenges, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.challenges': 'Challenges',
  // @desc: Name of the shortcut that opens Social › Rankings, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.rankings': 'Rankings',
  // @desc: Name of the shortcut that opens Profile › Name, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.name': 'Name',
  // @desc: Name of the shortcut that opens Profile › Account, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.account': 'Account',
  // @desc: Name of the shortcut that opens Controls, a row of the Shortcuts tab in
  // Controls. One short word. ui/controlsModel.ts
  'controls.accel.controls': 'Controls',
  // @desc: Name of the shortcut that saves the local bug-report bundle, a row of the Shortcuts tab
  // in Controls. ui/controlsModel.ts
  'controls.accel.bugReport': 'Save bug report',
  // @desc: Name of the shortcut that dismisses the error notice, a row of the Shortcuts tab in
  // Controls. ui/controlsModel.ts
  'controls.accel.dismissError': 'Dismiss error',
  // @desc: Line shown in Controls while a slot waits for a key press; {label} is the row
  // name (e.g. Confirm (A)). ui/controlsModel.ts
  'controls.capture.prompt': (p) => `Press a key for ${p.label}…`,
  // @desc: Line shown in Controls while a slot waits for a key press and the player's last
  // input is the pad; {label} is the row name (e.g. Confirm (A)), {key} the glyph of the pad button
  // that leaves the slot as it is. ui/controlsModel.ts
  'controls.capture.promptLeave': (p) =>
    `Press a key for ${p.label}… To leave it unchanged, press ${p.key} on the pad.`,
  // @desc: Feedback line in Controls when the pressed key is reserved (Tab, F5, F11, F12,
  // a modifier or a Ctrl/Alt/Meta chord). One sentence. ui/controlsModel.ts
  'controls.refused.reserved': 'That key belongs to the browser and cannot be bound.',
  // @desc: Feedback line in Controls when a change would leave a protected button (D-pad,
  // A, B, Start) with no key. One sentence. ui/controlsModel.ts
  'controls.refused.protected': 'Movement, Confirm, Back and Menu must always keep a key.',
  // @desc: Feedback line in Controls when a key or pad button capture ends without a change.
  // One or two words. ui/controlsModel.ts
  'controls.cancelled': 'Unchanged.',
  // @desc: Feedback line in Controls when a free key or pad button has been bound. One or two
  // words. ui/controlsModel.ts
  'controls.bound': 'Saved.',
  // @desc: Feedback line in Controls when the pressed key or pad button was bound elsewhere and
  // the two bindings swapped; {key}/{otherKey} are keycaps or pad button glyphs,
  // {label}/{otherLabel} row names. ui/controlsModel.ts
  'controls.swapped': (p) =>
    `Swapped: ${p.key} is now ${p.label}, ${p.otherKey} is now ${p.otherLabel}`,
  // @desc: Feedback line in Controls when the pressed key moved from another row into an
  // empty slot, leaving that row without a key; {key} is a keycap, {label}/{otherLabel} row names.
  // ui/controlsModel.ts
  'controls.swappedUnbound': (p) =>
    `Swapped: ${p.key} is now ${p.label}, ${p.otherLabel} has no key`,
  // @desc: Feedback line in Controls when a row's Primary and Alt keys traded places;
  // {key}/{otherKey} are keycaps, {label} the row name. ui/controlsModel.ts
  'controls.swappedSlots': (p) => `Swapped: ${p.key} and ${p.otherKey} on ${p.label}`,
  // @desc: A Pad cell of a Controls row: the row name and the pad button bound to it; {label}
  // is the row name (e.g. Confirm (A)), {key} a pad button glyph or — when none. ui/controlsView.ts
  'controls.slot.pad': (p) => `${p.label} (pad): ${p.key}`,
  // @desc: Line shown in Controls while a Pad cell waits for a pad button press; {label} is the
  // row name (e.g. Confirm (A)). ui/controlsModel.ts
  'controls.capture.padPrompt': (p) => `Press a pad button for ${p.label}…`,
  // @desc: Line shown in Controls while a Pad cell waits for a pad button press and the player's last
  // input is the pad; {label} is the row name (e.g. Confirm (A)), {key} the glyph of the pad button
  // that leaves the cell as it is. ui/controlsModel.ts
  'controls.capture.padPromptLeave': (p) =>
    `Press a pad button for ${p.label}… To leave it unchanged, press ${p.key}.`,
  // @desc: Feedback line in Controls when the pressed pad button cannot be bound (the Home /
  // Guide button, or one past the bindable range). One sentence. ui/controlsModel.ts
  'controls.refused.padReserved': 'That button cannot be bound.',
  // @desc: Feedback line in Controls when a pad change would leave a protected button (D-pad,
  // A, B, Start) with no pad button. One sentence. ui/controlsModel.ts
  'controls.refused.padProtected':
    'Movement, Confirm, Back and Menu must always keep a pad button.',
  // @desc: Feedback line in Controls when the pressed pad button moved from another row into an
  // empty Pad cell, leaving that row without a pad button; {key} is a pad button glyph,
  // {label}/{otherLabel} row names. ui/controlsModel.ts
  'controls.swappedPadUnbound': (p) =>
    `Swapped: ${p.key} is now ${p.label}, ${p.otherLabel} has no pad button`,
  // @desc: Heading of the Controls screen (key remapping). ui/controlsView.ts
  'controls.title': 'Controls',
  // @desc: Tab of Controls listing the twelve virtual buttons. ui/controlsView.ts
  'controls.tab.buttons': 'Buttons',
  // @desc: Tab of Controls listing the optional shortcut keys. ui/controlsView.ts
  'controls.tab.shortcuts': 'Shortcuts',
  // @desc: A row's Primary key cell in Controls; {label} is the row name
  // (e.g. Confirm (A)), {key} its keycap or the no-key mark. ui/controlsView.ts
  'controls.slot.primary': (p) => `${p.label}: ${p.key}`,
  // @desc: A row's Alt (second) key cell in Controls; {label} is the row name, {key}
  // its keycap or the no-key mark. ui/controlsView.ts
  'controls.slot.alt': (p) => `${p.label} (alt): ${p.key}`,
  // @desc: Mark shown in an Controls key cell that holds no key. ui/controlsView.ts
  'controls.slot.none': '—',
  // @desc: Cell on a shortcut row of Controls that removes the shortcut's keys and pad button;
  // {label} is the row name. ui/controlsView.ts
  'controls.clear': (p) => `Clear ${p.label}`,
  // @desc: Feedback line in Controls after the keys of a shortcut no pad can bind were removed;
  // {label} is the row name. One sentence. ui/controlsModel.ts
  'controls.cleared': (p) => `${p.label} has no key now.`,
  // @desc: Feedback line in Controls after a shortcut's keys and pad button were removed; {label}
  // is the row name. One sentence. ui/controlsModel.ts
  'controls.clearedPad': (p) => `${p.label} has no key and no pad button now.`,
  // @desc: Last row of each Controls tab: restore every default key and pad button.
  // ui/controlsView.ts
  'controls.resetAll': 'Reset all',
  // @desc: Yes / No question asked before Controls restores every default key and pad button.
  // ui/controlsView.ts
  'controls.reset.question': 'Reset every control to its default?',
  // @desc: Feedback line in Controls after every default key and pad button was restored. One
  // sentence. ui/controlsView.ts
  'controls.reset.done': 'All controls are back to their defaults.',
  // @desc: Button shown in Controls while a slot waits for a key press; it ends the
  // wait with nothing changed. One word. ui/controlsView.ts
  'controls.cancel': 'Cancel',
  // @desc: Appended to an Controls feedback line when the browser refused to store
  // the new keys: they work now and are lost on reload. One sentence. ui/controlsView.ts
  'controls.saveFailed': 'Could not save: this lasts until you reload.',
  // @desc: Tab of Controls holding the text-size setting. One word. ui/controlsView.ts
  'controls.tab.display': 'Display',
  // @desc: The default (x1) text size on the Controls › Display tab. One word. ui/controlsView.ts
  'controls.text.normal': 'Normal',
  // @desc: The x1.5 text size on the Controls › Display tab. One or two words. ui/controlsView.ts
  'controls.text.large': 'Large',
  // @desc: The x2 text size on the Controls › Display tab. Two words at most. ui/controlsView.ts
  'controls.text.xlarge': 'Extra large',
  // @desc: A row of the Controls › Display tab; {label} is a text size (Normal, Large, Extra
  // large). ui/controlsView.ts
  'controls.text.row': (p) => `Text size: ${p.label}`,
  // @desc: The row of the Controls › Display tab for the size in use; {label} is that size.
  // ui/controlsView.ts
  'controls.text.current': (p) => `Text size: ${p.label} (current)`,
  // @desc: Feedback line after a text size was chosen on Controls › Display; {label} is the size.
  // One sentence. ui/controlsView.ts
  'controls.text.set': (p) => `Text size: ${p.label}.`,
  // @desc: Heading of the How to Play (help) overlay.
  // index.html #help-title (literal removed from index.html; resolved in HelpView show())
  'chrome.help.title': 'How to Play',
  // @desc: Heading of the Journal overlay listing the player's active quests. One or two words.
  // questLogView.ts #quest-log-title (resolved in render())
  'journal.title': 'Journal',
  // @desc: How to Play tab with a short introduction to the game. Short (at most 14 characters).
  // ui/helpModel.ts
  'help.tab.intro': 'Introduction',
  // @desc: How to Play tab listing the game's terms and mechanics. Short (at most 14 characters).
  // ui/helpModel.ts
  'help.tab.encyclopedia': 'Encyclopedia',
  // @desc: First paragraph of How to Play's Introduction: a book-jacket blurb, no spoilers. Two or three sentences.
  // ui/helpModel.ts
  'help.intro.p1':
    'Beyond the village paths, the tall grass is alive. Wild monsters roam the realm, each one a creature like no other, and none of them belongs to anyone yet. Step off the road, face them on the battlefield and win the bold ones over to your side.',
  // @desc: Second paragraph of How to Play's Introduction: a book-jacket blurb, no spoilers. Two or three sentences.
  // ui/helpModel.ts
  'help.intro.p2':
    'Raise your team through training, care and the essence you gather, and watch them grow into forms you have never seen. Plan every move on the tactical grid, then share the world with other players: trade, challenge and climb the rankings. Your realm is waiting.',
  // @desc: How to Play's Introduction row that saves a bug report bundle (as F9 does). A short action label.
  // ui/helpModel.ts
  'help.intro.report': 'Report a problem',
  // @desc: Encyclopedia entry name (party): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.party.term': 'Party',
  // @desc: Encyclopedia definition of the party entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.party.def':
    'The monsters you carry, up to six. Only party monsters can battle or be swapped in.',
  // @desc: Encyclopedia entry name (storage): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.storage.term': 'Storage',
  // @desc: Encyclopedia definition of the storage entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.storage.def':
    'Where your other monsters wait. New recruits arrive here; select one and choose Move to bring it into an open party slot.',
  // @desc: Encyclopedia entry name (recruit): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.recruit.term': 'Recruit',
  // @desc: Encyclopedia definition of the recruit entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.recruit.def':
    'Win a wild monster over instead of defeating it: weaken it, move next to it and spend a whole turn trying. A failed attempt costs the turn.',
  // @desc: Encyclopedia entry name (bait): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.bait.term': 'Bait',
  // @desc: Encyclopedia definition of the bait entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.bait.def':
    'An item offered with a recruit attempt to improve the odds. It is used up whether or not the attempt succeeds.',
  // @desc: Encyclopedia entry name (evolution): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.evolution.term': 'Evolution',
  // @desc: Encyclopedia definition of the evolution entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.evolution.def':
    'A monster that meets a path’s requirements grows into a new species. With one path open it happens on its own; with several, you choose from the Evolve list.',
  // @desc: Encyclopedia entry name (essence): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.essence.term': 'Essence',
  // @desc: Encyclopedia definition of the essence entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.essence.def':
    'A resource of each affinity, earned by winning wild battles. Evolution paths ask for certain amounts of it.',
  // @desc: Encyclopedia entry name (affinity): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.affinity.term': 'Affinity',
  // @desc: Encyclopedia definition of the affinity entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.affinity.def':
    'A monster’s elemental type, such as Fire, Water or Plant. Matchups decide which attacks hit hard and which hit weakly.',
  // @desc: Encyclopedia entry name (status): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.status.term': 'Status effects',
  // @desc: Encyclopedia definition of the status entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.status.def':
    'Conditions on a unit. Poison and Burn hurt it at the end of each round; Paralysis can make it lose a turn; Sleep and Freeze stop it acting until they wear off.',
  // @desc: Encyclopedia entry name (ap): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.ap.term': 'Action points (AP)',
  // @desc: Encyclopedia definition of the ap entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.ap.def':
    'What a monster spends on its turn in a tactical battle: moving, skills, items and recruiting. Points left at the end of the turn are lost.',
  // @desc: Encyclopedia entry name (initiative): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.initiative.term': 'Initiative',
  // @desc: Encyclopedia definition of the initiative entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.initiative.def':
    'Each round, units act fastest first. The turn-order bar shows who is next; speed changes apply from the next round.',
  // @desc: Encyclopedia entry name (queue): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.queue.term': 'Action queue',
  // @desc: Encyclopedia definition of the queue entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.queue.def':
    'A plan of up to three actions for a monster’s next turn. When its turn comes the plan runs; if a step can no longer happen, the plan stops there and the unspent points come back.',
  // @desc: Encyclopedia entry name (idle): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.idle.term': 'Idle clock',
  // @desc: Encyclopedia definition of the idle entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.idle.def':
    'A turn timer that runs only while a battle waits on you. In PvP a missed turn passes on its own; in a wild battle, waiting too long ends it as a flee.',
  // @desc: Encyclopedia entry name (stance): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.stance.term': 'Stances',
  // @desc: Encyclopedia definition of the stance entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.stance.def':
    'How a wild monster behaves in battle: an aggressive one comes at you, one that holds its turf defends its ground without chasing, and a skittish one keeps away.',
  // @desc: Encyclopedia entry name (guard): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.guard.term': 'Guard',
  // @desc: Encyclopedia definition of the guard entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.guard.def':
    'End a turn without attacking and with at least 2 points unspent, and your monster guards: it takes less damage until its next turn.',
  // @desc: Encyclopedia entry name (deploy): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.deploy.term': 'Deploy',
  // @desc: Encyclopedia definition of the deploy entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.deploy.def':
    'Before a battle, choose which party monsters take the field and where they stand. Your last formation is remembered.',
  // @desc: Encyclopedia entry name (ranked): a game term. One to three words.
  // ui/helpModel.ts
  'help.entry.ranked.term': 'Ranked',
  // @desc: Encyclopedia definition of the ranked entry. One or two sentences.
  // ui/helpModel.ts
  'help.entry.ranked.def':
    'Battles against other players that change your rating. Win them to climb the Rankings leaderboard.',
  // @desc: Encyclopedia detail line naming the related entries; {terms} is a comma-separated list of entry names.
  // ui/helpModel.ts
  'help.detail.related': (p) => `Related: ${p.terms}.`,
  // @desc: Submit button of the profile-rename dialog; short verb, fits a narrow button.
  // index.html:60 (literal removed from index.html; resolved in RenameView show())
  'chrome.rename.submit': 'Rename',
  // @desc: Status-strip error shown when the browser blocked the account data-export download.
  // main.ts:582
  'chrome.status.exportBlocked': 'data export: download blocked by the browser',
  // @desc: Status-strip error shown when an action failed because the connection dropped;
  // {where} is the name of the action or view that was in progress (e.g. "shop").
  // main.ts:961
  'chrome.status.disconnected': (p) => `${p.where}: disconnected — try again`,
  // @desc: Status-strip error shown when the loaded game content is older than the server's and
  // the page must be reloaded.
  // main.ts:1040
  'chrome.status.contentStale': 'content out of date — reload',
  // @desc: Status-strip error shown when the server needs a newer game than this one. The client
  // has left the server and stays out until the page is reloaded.
  'chrome.status.serverNewer': 'This server runs a newer Monster Realm. Update the game to join.',
  // @desc: Status-strip error shown when the server is older than this game, or publishes no
  // protocol numbers. The client has left the server and stays out until the page is reloaded.
  'chrome.status.serverOlder': 'This server runs an older Monster Realm. Its host must update it.',
  // @desc: Status-strip notice shown once per server, the first time a player joins a privately
  // hosted server: whoever runs that server can read and change the player's data there.
  'chrome.status.privateHostNotice':
    "This server's host can read and change your data in this world.",
  // @desc: Status-strip error shown when the browser blocked the bug-report bundle download; the
  // bundle is still printed to the developer console.
  // main.ts:2442
  'chrome.status.bugBundleBlocked': 'bug bundle: download blocked — copy from console',
  // @desc: Status-strip error shown when the player moves a monster from the box to the party
  // but every party slot is taken; nothing is moved.
  'chrome.status.partyFull': 'party is full — move a monster to the box first',
  // @desc: Status-line notice, also spoken by the live region, when the player's own character
  // enters another zone; {name} is the destination zone's content-sourced display name.
  'chrome.status.zoneEntered': (p) => `Entering ${p.name}`,
  // @desc: Feedback line inside an overlay (shop, trade, trade offer, rename, care, session) when
  // the player acted while the connection was down, so nothing was sent. Same wording as
  // chrome.status.disconnected without its {where} prefix.
  // careAction.ts:72 (performCare, for the care, shop and rename arms of shell/commands.ts),
  // sessionModel.ts:31
  'chrome.feedback.disconnected': 'disconnected — try again',
  // @desc: Feedback line in the profile-rename dialog after the new display name was saved.
  // shell/commands.ts (dispatch, the `setProfileName` arm)
  'chrome.rename.updated': 'Name updated!',
  // @desc: Heading of the session overlay shown when the player's sign-in has expired.
  // sessionModel.ts:124
  'chrome.session.expired.title': 'Session expired',
  // @desc: Body text of the session-expired overlay; offers signing in again or continuing as a guest
  // on this device.
  // sessionModel.ts:125
  'chrome.session.expired.body':
    'Your sign-in has expired. Sign in again to keep saving progress across your devices, or continue as a guest on this one.',
  // @desc: Heading of the session overlay shown when the sign-in service cannot be reached.
  // sessionModel.ts:127
  'chrome.session.unreachable.title': 'Sign-in service unavailable',
  // @desc: Body text of the sign-in-unavailable overlay; reassures the player and offers the
  // overlay's two buttons by name: the two labels must match session.retry and
  // chrome.session.continue. Nothing is retried until the player presses Retry.
  // sessionModel.ts:128
  'chrome.session.unreachable.body':
    'We could not reach the sign-in service. Your account is safe. Choose Retry to try again, or Continue as guest to play without your account for now.',
  // @desc: Button on the session overlay that starts continuing as a guest (a confirmation step
  // follows). Short, fits a button.
  // sessionModel.ts:130
  'chrome.session.continue': 'Continue as guest',
  // @desc: Confirmation question on the session overlay; must name the irreversible consequence
  // (the account session on this tab is given up) before the player confirms.
  // sessionModel.ts:133
  'chrome.session.confirmPrompt':
    'Continuing as a guest gives up this account session on this tab and cannot be undone. Continue as a guest?',
  // @desc: Button on the session overlay that tries signing in again; the default action, so it is
  // focused when the overlay opens. One short word, fits a button.
  // sessionModel.ts (buildSessionViewModel)
  'session.retry': 'Retry',
  // @desc: Line at the foot of the session overlay; says the B and Start buttons do nothing while it
  // is up, and names the keys and the pad buttons that move between its buttons and choose one.
  // sessionModel.ts (buildSessionViewModel)
  'session.hint':
    'B and Start do nothing here. Tab or the D-pad moves, Enter or the A button chooses.',
  // @desc: Heading of the battle overlay; the first thing announced when a PvE or PvP battle opens.
  // One word, fits a 320px-wide column.
  // tactics/strings.ts, deployPanel.ts, results.ts, tacticsBattle.ts (the battle frame's title)
  'battle.title': 'Battle',
  // @desc: Outcome banner when the player's side wins the battle. Large bold text, one or two
  // words.
  // tactics/strings.ts (the results panel's victory title)
  'battle.outcome.victory': 'Victory!',
  // @desc: Outcome banner when the player's side loses the battle. Large bold text, one or two
  // words.
  // tactics/strings.ts (the results panel's defeat title)
  'battle.outcome.defeat': 'Defeat...',
  // @desc: Outcome banner when the player successfully flees a wild battle. Large bold text, one
  // short phrase.
  // tactics/strings.ts (the results panel's fled title)
  'battle.outcome.fled': 'Got away safely!',
  // @desc: Title of the PvP challenge overlay when the player has no incoming or outgoing
  // challenge; "PvP" is the player-versus-player abbreviation. One word.
  // pvpView.ts:135
  'pvp.title.idle': 'PvP',
  // @desc: Title of the PvP challenge overlay while an incoming or outgoing challenge exists. Two
  // words, one line.
  // pvpView.ts:142
  'pvp.title.challenge': 'PvP Challenge',
  // @desc: Announcement in the PvP overlay that another player wants to fight; {challenger} is that
  // player's display name. One line; the Social sheet's Accept / Decline rows answer it.
  // pvpView.ts:190
  'pvp.incoming.label': (p) => `${p.challenger} has challenged you!`,
  // @desc: Status line while the player's own challenge is pending; {target} is the challenged
  // player's display name; carries a spaced em dash and an ellipsis. One line; the Social
  // sheet's Cancel row withdraws it.
  // pvpView.ts:221
  'pvp.outgoing.label': (p) => `Challenge sent to ${p.target} — waiting…`,
  // @desc: The Challenges tab's empty line, shown while the player has no incoming request and no
  // pending challenge of their own. Two words, one line.
  // pvpView.ts (#renderEmpty)
  'pvp.empty': 'No challenges',
  // @desc: Heading of the evolution overlay, listing every party monster's evolution paths.
  // One word, fits a 320px-wide column.
  // evolutionView.ts:102 (resolved in show())
  'evolution.title': 'Evolution',
  // @desc: Explainer paragraph under the evolution heading telling the player how to read the
  // path cards and that they pick a path only when several are ready at once. Two sentences,
  // wraps freely up to 700px wide.
  // evolutionView.ts:113-115 (resolved in show())
  'evolution.hint':
    'Each path lists what it needs and how close this monster is. When two or more paths are ready at once, you choose which one to take.',
  // @desc: Empty-state line of the evolution overlay when the player owns no monster yet. One
  // short line.
  // evolutionView.ts:162
  'evolution.monsters.empty': 'No monsters yet.',
  // @desc: Stats line under a monster's name on its evolution card; {level} is the level ("Lv"
  // abbreviates "Level"), {stage} the evolution stage number, {trust} the trust tier name (e.g.
  // "Devoted"), {qualityTime} the quality-time tier number and {nutrition} a percentage. One
  // line of small text, about 60 characters wide.
  // evolutionView.ts:187-189
  'evolution.card.stats': (p) =>
    `Lv.${p.level} · Stage ${p.stage} · Trust ${p.trust} · Quality time ${p.qualityTime} · Nutrition ${p.nutrition}%`,
  // @desc: Line on a monster's evolution card when the species has no evolution path at all; also
  // the reason after the Monsters sheet's disabled Evolve… row. One short line of small text.
  // evolutionView.ts:195, boxView.ts (the Monsters frame)
  'evolution.card.noPaths': 'No evolution paths.',
  // @desc: Informational note on a monster's card when exactly one path is ready: the server
  // evolves it automatically on the player's next action; {species} is the species it becomes.
  // One line; carries a spaced em dash.
  // evolutionView.ts:207
  'evolution.card.ready': (p) => `Ready — evolves into ${p.species} on your next action.`,
  // @desc: Heading of one evolution path row; {species} is the species this path leads to and
  // the leading arrow means "evolves into". Very short, one line.
  // evolutionView.ts:242
  'evolution.path.heading': (p) => `→ ${p.species}`,
  // @desc: Status line of an evolution path row when every requirement is satisfied (the
  // unsatisfied case shows a model-supplied reason instead). One short line of small text.
  // evolutionView.ts:248
  'evolution.path.allMet': 'All requirements met.',
  // @desc: One requirement row of an evolution path that IS satisfied: a check mark, then
  // {label} (the requirement name, e.g. "Level"), the monster's {current} value and the
  // {required} value. Same shape as evolution.gate.unmetRow with a different leading mark. One
  // line of small text.
  // evolutionView.ts:264
  'evolution.gate.metRow': (p) => `✓ ${p.label}: ${p.current} / ${p.required}`,
  // @desc: One requirement row of an evolution path that is NOT yet satisfied: a bullet, then
  // {label} (the requirement name), the monster's {current} value and the {required} value. Same
  // shape as evolution.gate.metRow with a different leading mark. One line of small text.
  // evolutionView.ts:264
  'evolution.gate.unmetRow': (p) => `• ${p.label}: ${p.current} / ${p.required}`,
  // @desc: Heading of the raising overlay, which shows the player's inventory (the Bag pockets;
  // monster stats live on the Monsters Summary). One short line.
  // raisingView.ts:104 (resolved in show())
  'raising.title': 'Inventory',
  // @desc: Empty-state line of the raising overlay's inventory section when the player carries
  // nothing. One short line.
  // raisingView.ts:308
  'raising.inventory.empty': 'No items.',
  // @desc: Name line of an inventory card; {name} is the item name and {count} how many the
  // player carries (the "x" is a plain letter x). Bold, one line.
  // raisingView.ts:318
  'raising.inventory.item': (p) => `${p.name} (x${p.count})`,
  // @desc: Feedback line on the Monsters sheet after the server accepted a Care action on a
  // monster. One short line.
  // shell/commands.ts (dispatch, the `care` arm)
  'raising.feedback.cared': 'Cared!',
  // @desc: Heading of the Monsters overlay, where the player arranges which monsters are in
  // the active party and which stay in storage. One short line.
  // boxView.ts:69 (resolved in show())
  'box.title': 'Monsters',
  // @desc: Explainer under the heading telling the player that only Party monsters battle and
  // that new recruits land in Storage; the quoted "Move" must match the box.sheet.move row
  // label exactly (the Monsters sheet's Move row is the one way to move a monster). Two
  // sentences, wraps freely up to 600px wide; carries a spaced em dash.
  // boxView.ts:94-96 (resolved in show())
  'box.hint':
    'Only monsters in your Party can battle or be swapped in. New recruits arrive in Storage — select one there and choose "Move" to bring it into an open party slot.',
  // @desc: Placeholder text of an unoccupied party slot; {slot} is the slot index as shown today
  // (counted from 0). One short line, dimmed.
  // boxView.ts:160
  'box.party.emptySlot': (p) => `Slot ${p.slot}: (empty)`,
  // @desc: The empty Storage panel's reason line (the EmptyState, uif-6) when no monster is in
  // storage. One short line.
  // boxView.ts:173
  'box.box.empty': 'No monsters in storage.',
  // @desc: The empty Storage panel's cue (uif-6, the EmptyState): where stored monsters come
  // from. One short sentence, muted.
  // boxView.ts (#buildBox)
  'box.storage.emptyCue': 'Monsters you recruit are kept here.',
  // @desc: The empty Storage panel's next step (uif-6, the EmptyState): what the player can do to
  // fill it. One short sentence.
  // boxView.ts (#buildBox)
  'box.storage.emptyNext': 'Recruit a wild monster in battle, then come back.',
  // @desc: Info line on a monster card in the party or box; {species} is the species name,
  // {level} the level ("Lv" abbreviates "Level"), {current}/{max} its hit points and {percent}
  // the same as a percentage. Keep the "HP {current}/{max}" shape — tests read it. One line of
  // small text.
  // boxView.ts:205
  'box.card.stats': (p) => `${p.species} · Lv${p.level} · HP ${p.current}/${p.max} (${p.percent}%)`,
  // @desc: The full-stats line of the Monsters Summary pane; {trust} is the server's trust tier
  // tag, not translated (e.g. "Friendly"), and the five numbers are {attack}, {defense},
  // {speed}, {spAttack} (special attack) and {spDefense} (special defense), each prefixed by its
  // abbreviation. One line of small text, about 65 characters wide.
  // boxView.ts (the Summary part)
  'box.summary.stats': (p) =>
    `Trust ${p.trust} · ATK ${p.attack} · DEF ${p.defense} · SPD ${p.speed} · SP.ATK ${p.spAttack} · SP.DEF ${p.spDefense}`,
  // @desc: Badge on a monster card when the monster can evolve but the player must choose a path
  // on the Monsters sheet's Evolve list first. One short line; carries a leading star and a
  // spaced em dash.
  // boxView.ts:216
  'box.card.evolveBadge': '★ Ready to evolve — choose a path',
  // @desc: Label of the in-frame text field asking for a monster's new nickname; the current name
  // is pre-filled. Short, ends with a colon.
  // boxView.ts (the Monsters nickname row)
  'box.rename.prompt': 'New nickname:',
  // @desc: Tab of the Monsters screen listing the party (up to six monsters). One word.
  // boxView.ts (the Monsters frame)
  'box.tab.party': 'Party',
  // @desc: Tab of the Monsters screen listing the monsters kept in storage (the box). One word.
  // boxView.ts (the Monsters frame)
  'box.tab.storage': 'Storage',
  // @desc: Action on a monster's action sheet that shows its details. One word.
  // boxView.ts (the Monsters frame)
  'box.sheet.summary': 'Summary',
  // @desc: Action on a monster's action sheet that opens a text field to rename it. One word.
  // boxView.ts (the Monsters frame)
  'box.sheet.nickname': 'Nickname',
  // @desc: Action on a monster's action sheet that moves it between the party and storage;
  // quoted verbatim inside box.hint, so the two must stay identical. One word.
  // boxView.ts (the Monsters frame)
  'box.sheet.move': 'Move',
  // @desc: Confirmation line after a monster moved from storage into the party; the screen draws a
  // check mark before it. Short phrase.
  // boxView.ts (the Monsters frame)
  'box.feedback.movedToParty': 'Moved to party',
  // @desc: Confirmation line after a monster moved from the party into storage; the screen draws a
  // check mark before it. Short phrase.
  // boxView.ts (the Monsters frame)
  'box.feedback.movedToBox': 'Moved to storage',
  // @desc: Action on a monster's action sheet that sends it a care visit (the raising screen's Care
  // action, on a server cooldown). One word.
  // boxView.ts (the Monsters frame)
  'box.sheet.care': 'Care',
  // @desc: Action on a monster's action sheet that opens the list of foods to feed it; the
  // trailing ellipsis (one character) marks a row that opens a list. One word plus the ellipsis.
  // boxView.ts (the Monsters frame)
  'box.sheet.feed': 'Feed…',
  // @desc: Action on a monster's action sheet that opens the list of its evolution paths; the
  // trailing ellipsis (one character) marks a row that opens a list. One word plus the ellipsis.
  // boxView.ts (the Monsters frame)
  'box.sheet.evolve': 'Evolve…',
  // @desc: Reason shown after the disabled Feed… row when the player holds no food. Two words.
  // boxView.ts (the Monsters frame)
  'box.sheet.feedNone': 'No food',
  // @desc: One row of the food list under a monster's action sheet; {name} is the item's name and
  // {count} how many the player holds. Keep the "(x{count})" shape. One short line.
  // boxView.ts (the Monsters frame)
  'box.feed.item': (p) => `${p.name} (x${p.count})`,
  // @desc: Question of the Yes / No confirm before evolving a monster; {name} is the monster's
  // nickname or species and {species} the species it would become. One question, ends with "?".
  // boxView.ts (the Monsters frame)
  'box.evolve.confirm': (p) => `Evolve ${p.name} into ${p.species}?`,
  // @desc: Confirmation line after a monster was fed; {name} is the monster's nickname or species;
  // the screen draws a check mark before it. Short phrase.
  // boxView.ts (the Monsters frame)
  'box.feedback.fed': (p) => `Fed ${p.name}`,
  // @desc: Reason shown after the disabled Care row while the monster's care cooldown runs;
  // {hours} and {minutes} are the time left, rounded up to the whole minute (1 ms reads 0h 1m).
  // Short phrase.
  // boxView.ts (the Monsters frame)
  'box.sheet.careCooldown': (p) => `Ready in ${p.hours}h ${p.minutes}m`,
  // @desc: Status line of the trade overlay when the player is in no trade. One short line.
  // tradeView.ts
  'trade.status.none': 'No active trade',
  // @desc: One monster row on a trade side; {nickname} is the monster's nickname, {species} its
  // species name, {level} its level ("Lv" abbreviates "Level") and {current}/{max} its hit
  // points. One line.
  // tradeSessionView.ts
  'trade.side.card': (p) => `${p.nickname} (${p.species}) Lv.${p.level} HP:${p.current}/${p.max}`,
  // @desc: Currency row on a trade side; {amount} is the number of gold coins offered. Very
  // short, one line.
  // tradeSessionView.ts
  'trade.side.currency': (p) => `${p.amount} gold`,
  // @desc: Placeholder row on a trade side that offers no monster, item or gold. One word in
  // parentheses.
  // tradeSessionView.ts
  'trade.side.nothing': '(nothing)',
  // @desc: Status line of the Social Trades panel when the player has at least one open trade
  // session. Two words.
  // tradeView.ts
  'trade.status.open': 'Open trades',
  // @desc: First line of a trade-session row on the Social Trades panel; {name} is the other
  // player's name.
  // tradeView.ts
  'trade.row.title': (p) => `Trade with ${p.name}`,
  // @desc: Second line of a trade-session row: whether each side has confirmed; {mine} and {theirs}
  // are the resolved tradeSession.mark.* words.
  // tradeView.ts
  'trade.row.marks': (p) => `You: ${p.mine} · Them: ${p.theirs}`,
  // @desc: Heading of the trade session editor; {name} is the other player's name.
  // tradeSessionView.ts
  'tradeSession.title': (p) => `Trade with ${p.name}`,
  // @desc: Heading of the editor's panel listing what the player has put into the trade.
  // tradeSessionView.ts
  'tradeSession.side.mine': 'Your offer',
  // @desc: Heading of the editor's panel listing what the other player has put into the trade.
  // tradeSessionView.ts
  'tradeSession.side.theirs': 'Their offer',
  // @desc: Mark on a side of a trade session whose owner has confirmed the trade. One word.
  // tradeSessionView.ts, tradeView.ts
  'tradeSession.mark.confirmed': 'Confirmed',
  // @desc: Mark on a side of a trade session whose owner has not confirmed yet. Two words.
  // tradeSessionView.ts, tradeView.ts
  'tradeSession.mark.unconfirmed': 'Not confirmed',
  // @desc: An editor row that cannot be used right now; {label} is the row's own text and {reason}
  // a resolved tradeSession.reason.* phrase.
  // tradeSessionView.ts
  'tradeSession.row.blocked': (p) => `${p.label} (${p.reason})`,
  // @desc: Why a party monster cannot be offered: it has no HP left. Lower case, one word.
  // tradeSessionView.ts
  'tradeSession.reason.fainted': 'fainted',
  // @desc: Why a party monster cannot be offered: it is already offered in another trade. Lower case.
  // tradeSessionView.ts
  'tradeSession.reason.inAnotherTrade': 'in another trade',
  // @desc: Why a party monster cannot be offered: it is in a battle. Lower case.
  // tradeSessionView.ts
  'tradeSession.reason.inBattle': 'in battle',
  // @desc: Why another monster cannot be added: the offer already holds the most a side may give.
  // Lower case.
  // tradeSessionView.ts
  'tradeSession.reason.limit': 'offer is full',
  // @desc: Why the trade cannot be confirmed yet: the player changed the offer and has not sent it.
  // Lower case.
  // tradeSessionView.ts
  'tradeSession.reason.unsent': 'update your offer first',
  // @desc: Why the offer cannot be sent: it is the same as the one already on the table. Lower case.
  // tradeSessionView.ts
  'tradeSession.reason.nothingToSend': 'no changes',
  // @desc: An item row of the editor's picker; {name} is the item, {qty} how many are offered and
  // {held} how many the player has. Numbers are digits.
  // tradeSessionView.ts
  'tradeSession.row.item': (p) => `${p.name}: ${p.qty} of ${p.held}`,
  // @desc: The coins row of the editor's picker; {amount} is how many coins are offered and
  // {balance} how many the player has. Numbers are digits.
  // tradeSessionView.ts
  'tradeSession.row.coins': (p) => `Coins: ${p.amount} of ${p.balance}`,
  // @desc: Editor row that sends the player's changed offer to the other player. Two words.
  // tradeSessionView.ts
  'tradeSession.row.apply': 'Update offer',
  // @desc: Editor row that confirms the trade as it is shown. Two words.
  // tradeSessionView.ts
  'tradeSession.row.confirm': 'Confirm trade',
  // @desc: Editor row that cancels the whole trade for both players. Two words.
  // tradeSessionView.ts
  'tradeSession.row.cancel': 'Cancel trade',
  // @desc: The Yes / No question before the player confirms a trade; No is the default answer.
  // tradeSessionView.ts
  'tradeSession.prompt.confirm': 'Confirm this trade? A completed trade cannot be undone.',
  // @desc: The Yes / No question before the player confirms a trade whose own side offers a
  // monster: a traded monster's trust and quality time start over, and trading it back does not
  // restore them. No is the default answer.
  // tradeSessionView.ts
  'tradeSession.prompt.confirmMonsters':
    'Confirm this trade? A completed trade cannot be undone. Traded monsters lose their trust and quality time with you, even if traded back.',
  // @desc: The Yes / No question before the player cancels a trade; No is the default answer.
  // tradeSessionView.ts
  'tradeSession.prompt.cancel': 'Cancel this trade?',
  // @desc: Notice inside the editor after either offer changed and every confirmation was cleared.
  // tradeSessionView.ts
  'tradeSession.notice.changed': 'The offer changed. Review it before you confirm.',
  // @desc: Toast shown when a trade the player was in is over: completed, cancelled or dropped.
  // main.ts
  'tradeSession.notice.closed': 'Trade closed.',
  // @desc: Fallback heading of the shop overlay when no shop is nearby (a real shop shows its
  // own name instead). One word.
  // shopView.ts:124
  'shop.title': 'Shop',
  // @desc: Only row of the for-sale list when the player is not standing at a shop. One short
  // line.
  // shopView.ts:125
  'shop.noShop': 'No shop available.',
  // @desc: Only row of the for-sale list when the shop stocks nothing. One short line.
  // shopView.ts:136
  'shop.forSale.empty': 'Nothing for sale.',
  // @desc: Only row of the sell list when the player carries nothing a shop would take. One
  // short line.
  // shopView.ts:144
  'shop.inventory.empty': 'No items to sell.',
  // @desc: Text of one for-sale row, followed on the same line by the Buy button; {name} is the
  // item name and {price} its cost in gold. Carries a spaced em dash and MUST END WITH A SPACE —
  // it separates the text from the button. One line.
  // shopView.ts:155
  'shop.buy.row': (p) => `${p.name} — ${p.price} gold `,
  // @desc: Button label to buy one unit of the item in its row. Short verb, fits a very narrow
  // button.
  // shopView.ts:157
  'shop.buy.submit': 'Buy',
  // @desc: Text of one sellable inventory row, followed on the same line by the Sell button;
  // {name} is the item name, {count} how many the player carries (after a multiplication sign)
  // and {price} what the shop pays in gold. Carries a spaced em dash and MUST END WITH A SPACE —
  // it separates the text from the button. One line.
  // shopView.ts:175
  'shop.sell.row': (p) => `${p.name} (×${p.count}) — ${p.price} gold `,
  // @desc: Button label to sell one unit of the item in its row. Short verb, fits a very narrow
  // button.
  // shopView.ts:177
  'shop.sell.submit': 'Sell',
  // @desc: Text of one inventory row for an item the shop will not buy (no button follows);
  // {name} is the item name and {count} how many the player carries (after a multiplication
  // sign). Carries a spaced em dash. One line.
  // shopView.ts:190
  'shop.sell.unsellable': (p) => `${p.name} (×${p.count}) — Cannot sell`,
  // @desc: Feedback line in the shop overlay after a purchase succeeded; {qty} is how many were
  // bought, {name} the item name and {gold} the total gold spent, after a minus sign (U+2212).
  // Starts with a check mark. One line.
  // shell/commands.ts (dispatch, buy)
  'shop.feedback.buy.item': (p) => `✓ Bought ${p.qty} ${p.name} (−${p.gold}g)`,
  // @desc: Feedback line in the shop overlay after a purchase succeeded while the item or its
  // price is not loaded; {qty} is how many were bought, after a multiplication sign. Starts with
  // a check mark. One short line.
  // shell/commands.ts (dispatch, buy)
  'shop.feedback.buy.count': (p) => `✓ Bought ×${p.qty}`,
  // @desc: Feedback line in the shop overlay after a sale succeeded; {qty} is how many were
  // sold, {name} the item name and {gold} the total gold received, after a plus sign. Starts
  // with a check mark. One line.
  // shell/commands.ts (dispatch, sell)
  'shop.feedback.sell.item': (p) => `✓ Sold ${p.qty} ${p.name} (+${p.gold}g)`,
  // @desc: Feedback line in the shop overlay after a sale succeeded while the item is not
  // loaded; {qty} is how many were sold, after a multiplication sign. Starts with a check mark.
  // One short line.
  // shell/commands.ts (dispatch, sell)
  'shop.feedback.sell.count': (p) => `✓ Sold ×${p.qty}`,
  // @desc: Label of the shop's Buy tab (the tab strip under the title; the frame opens on it).
  // One short word.
  // shopView.ts (paint, the tab strip)
  'shop.tab.buy': 'Buy',
  // @desc: Label of the shop's Sell tab, beside the Buy tab. One short word.
  // shopView.ts (paint, the tab strip)
  'shop.tab.sell': 'Sell',
  // @desc: The description slot's text when the item under the cursor has no description, shown
  // after Y. A single em dash (U+2014), a "nothing here" mark.
  // shopView.ts (paint, the description slot)
  'shop.description.none': '—',
  // @desc: The quantity row under the Buy tab after A on an item; {name} is the item, {qty} the
  // quantity the D-pad is changing, after a multiplication sign. One short line.
  // shopView.ts (paint, the prompt)
  'shop.qty.buy': (p) => `Buy how many ${p.name}? ×${p.qty}`,
  // @desc: The quantity row under the Sell tab; {name} is the item, {qty} the quantity the D-pad
  // is changing, after a multiplication sign. One short line.
  // shopView.ts (paint, the prompt)
  'shop.qty.sell': (p) => `Sell how many ${p.name}? ×${p.qty}`,
  // @desc: The Yes / No question before a purchase; {qty} items named {name} for {gold} gold in
  // total. One short line, a question.
  // shopView.ts (paint, the prompt)
  'shop.confirm.buy': (p) => `Buy ${p.qty} ${p.name} for ${p.gold} gold?`,
  // @desc: The Yes / No question before a sale; {qty} items named {name} for {gold} gold in
  // total. One short line, a question.
  // shopView.ts (paint, the prompt)
  'shop.confirm.sell': (p) => `Sell ${p.qty} ${p.name} for ${p.gold} gold?`,
  // @desc: The affirmative option of a Yes / No confirm (the shop's buy and sell, the heal
  // question, the Monsters sheet's Evolve confirm). One short word.
  // shopView.ts, healView.ts, boxView.ts, sessionModel.ts (the confirm options)
  'prompt.yes': 'Yes',
  // @desc: The negative option of a Yes / No confirm, beside Yes. One short word.
  // shopView.ts, healView.ts, boxView.ts, sessionModel.ts (the confirm options)
  'prompt.no': 'No',
  // @desc: Tab of the Social screen that will list the players online. One word, fits a narrow tab.
  // tradeView.ts (the Social tab strip)
  'social.tab.players': 'Players',
  // @desc: Tab of the Social screen showing the trade offered to or by the player. One word, fits a
  // narrow tab.
  // tradeView.ts (the Social tab strip)
  'social.tab.trades': 'Trades',
  // @desc: Tab of the Social screen showing PvP challenges sent to or by the player. One word, fits
  // a narrow tab.
  // tradeView.ts (the Social tab strip)
  'social.tab.challenges': 'Challenges',
  // @desc: Tab of the Social screen showing the ranked leaderboard. One word, fits a narrow tab.
  // tradeView.ts (the Social tab strip)
  'social.tab.rankings': 'Rankings',
  // @desc: Badge after a player's name on the Social screen's Players tab: that player is in the
  // same zone, a short walk away. One short word, fits a narrow badge.
  // leaderboardView.ts (the Players tab)
  'social.players.nearby': 'Nearby',
  // @desc: Line shown on the Social screen's Players tab when no other player is online. One short
  // sentence.
  // leaderboardView.ts (the Players tab)
  'social.players.none': 'No other players online',
  // @desc: Hint shown after choosing a player on the Social screen's Players tab: trading and
  // challenging are face to face. {name} is the player's display name. One short sentence.
  // leaderboardView.ts (the Players tab)
  'social.players.walkUp': (p) => `Walk up to ${p.name} and press A`,
  // @desc: Row of the action sheet opened on a PvP challenge: accept it. One short verb.
  // tradeView.ts (the Social action sheet)
  'social.action.accept': 'Accept',
  // @desc: Row of the action sheet opened on a PvP challenge: decline it (a Yes / No question
  // follows). One short verb.
  // tradeView.ts (the Social action sheet)
  'social.action.decline': 'Decline',
  // @desc: Row of the action sheet opened on the player's own PvP challenge: withdraw it. One short
  // verb.
  // tradeView.ts (the Social action sheet)
  'social.action.cancel': 'Cancel',
  // @desc: The Yes / No question before a PvP challenge is declined; No is the default answer.
  // tradeView.ts (the Social prompt)
  'social.confirm.declineChallenge': 'Decline this challenge?',
  // @desc: A player's tag, shown after their name where two players can share a name. {digits} is
  // the player's number, at least four digits. Keep it short: it sits inside a list row.
  // playerTag.ts (formatTag)
  'identity.tag': (p) => `#${p.digits}`,
  // @desc: A player's name followed by their tag, in a one-line notice or list row. {name} is the
  // player's display name, {tag} the tag already formatted.
  // playerTag.ts (taggedName)
  'identity.taggedName': (p) => `${p.name} ${p.tag}`,
  // @desc: Stand-in for the current name in the Name section of the Profile screen when the player
  // has never named themselves. Short: it sits where the name would be.
  // renameModel.ts (buildRenameViewModel)
  'rename.unnamed': '(unnamed)',
  // @desc: Button in the NPC dialogue overlay that opens the shop this NPC runs; shown only when
  // the NPC has one. One word, fits a narrow button.
  // dialogueView.ts:72
  'dialogue.action.shop': 'Shop',
  // @desc: Button in the Profile screen's Account section that starts sign-in at the build's
  // identity provider, where an account is also created. {provider} is that provider's name.
  'claim.signInWithProvider': (p) => `Sign in / create account with ${p.provider}`,
  // @desc: Button on the guest-claim overlay that returns to the game once the claim is settled or declined. Short phrase.
  'claim.joinButton': 'Continue playing',
  // @desc: Button on the guest-claim overlay: first step of declining the claim (a confirmation follows). One word.
  'claim.declineButton': 'Decline',
  // @desc: Button confirming the decline: permanently deletes the claim code. Short phrase.
  'claim.declineConfirmButton': 'Yes, decline',
  // @desc: Button cancelling the decline: keeps the claim code. Short phrase.
  'claim.declineCancelButton': 'Keep my code',
  // @desc: Feedback line on the guest-claim overlay, above its buttons, when the player tries to
  // rejoin the game while a claim code is still pending — the join is refused until the claim is
  // finished or declined. One line.
  // claimModel.ts:96 (resolved in claimStep)
  'claim.feedback.veto': 'Finish or decline the pending claim before rejoining.',
  // @desc: First-run notice on the guest-claim overlay: guest progress can only be claimed from
  // the device it was made on. One line.
  // claimModel.ts:320 (resolved in buildClaimViewModel)
  'claim.nudge': 'Guest progress transfers only from the device you claim it on.',
  // @desc: Confirmation prompt shown after the player asks to decline the claim; it names the
  // irreversible consequence (the claim code is deleted for good) and asks again. Two sentences.
  // claimModel.ts:321-322 (resolved in buildClaimViewModel)
  'claim.decline.confirmPrompt':
    'Declining permanently deletes this claim code — your guest progress cannot be undone once ' +
    'the code is gone. Decline and continue as a guest?',
  // @desc: Heading of the guest-claim overlay while a claim code is pending (also the initial
  // prompt). One short line.
  // claimModel.ts:324 (resolved in buildClaimViewModel)
  'claim.pending.title': 'Keep your guest progress',
  // @desc: Body of the guest-claim overlay while a claim code is pending: sign in to claim the
  // guest progress, or decline and stay a guest on this device. One sentence, two clauses.
  // claimModel.ts:325-326
  'claim.pending.body':
    'Sign in to claim the progress you made as a guest, or decline to keep playing as a guest ' +
    'on this device.',
  // @desc: Body of the Account section's prompt when this build has no identity provider:
  // accounts cannot be used on this server yet, and play goes on as a guest. Two sentences.
  'claim.prompt.noProvider':
    'Accounts are not available on this server yet. You can keep playing as a guest.',
  // @desc: Heading of the guest-claim overlay after sign-in while the account is still being
  // prepared. One short line.
  // claimModel.ts:327
  'claim.awaiting.title': 'Finishing your claim',
  // @desc: Body of the guest-claim overlay while waiting for the account to be ready before the
  // guest progress can transfer. One sentence.
  // claimModel.ts:328-329
  'claim.awaiting.body':
    'Waiting for your account to be ready before your guest progress can transfer.',
  // @desc: Heading of the guest-claim overlay once the guest progress is attached to the account.
  // One short line.
  // claimModel.ts:330
  'claim.claimed.title': 'Progress claimed',
  // @desc: Body of the guest-claim overlay once the claim succeeded. One sentence.
  // claimModel.ts:331
  'claim.claimed.body': 'Your guest progress is now attached to your account.',
  // @desc: Heading of the guest-claim overlay after a sign-in attempt failed. One short line.
  // claimModel.ts:381
  'claim.signInFailed.title': 'Sign-in did not finish',
  // @desc: Body of the guest-claim overlay when the sign-in provider rejected the attempt; invites
  // another try. Two short sentences.
  // claimModel.ts:353 (resolved in buildClaimViewModel)
  'claim.signInFailed.rejected': 'Sign-in was rejected. Please try signing in again.',
  // @desc: Body of the guest-claim overlay when the sign-in link had expired. Two short sentences.
  // claimModel.ts:354
  'claim.signInFailed.expired': 'That sign-in link expired. Please try signing in again.',
  // @desc: Body of the guest-claim overlay when the player cancelled the sign-in themselves. Two
  // short sentences.
  // claimModel.ts:355
  'claim.signInFailed.declined': 'Sign-in was cancelled. You can try again whenever you are ready.',
  // @desc: Body of the guest-claim overlay when the sign-in service could not be reached;
  // reassures that guest progress is kept. Two sentences.
  // claimModel.ts:356-357
  'claim.signInFailed.unreachable':
    'We could not reach the sign-in service. Please try again in a moment — your guest ' +
    'progress is safe.',
  // @desc: Body of the guest-claim overlay for any other sign-in failure; reassures that guest
  // progress is kept. Two sentences.
  // claimModel.ts:363
  'claim.signInFailed.fallback':
    'Sign-in did not complete. Please try again — your guest progress is safe.',
  // @desc: Line on the sign-in screen of the desktop app when Steam gave no answer because it is
  // not running. Two short sentences; "Steam" is a name.
  'claim.signInFailed.steamNotRunning': 'Steam is not running. Start Steam, then sign in again.',
  // @desc: Line on the sign-in screen of the desktop app when the sign-in service refused the
  // player's Steam sign-in; it does not say why. The wait is a few minutes. Two sentences; "Steam"
  // and "Monster Realm" are names.
  'claim.signInFailed.steamRefused':
    'Steam did not sign you in for this game. Sign in to Steam with the account that owns ' +
    'Monster Realm, then try again in a few minutes.',
  // @desc: Line on the sign-in screen of the desktop app when the sign-in service could not be
  // reached. Two sentences.
  'claim.signInFailed.steamUnreachable':
    'We could not reach the sign-in service. Please try again in a moment.',
  // @desc: Heading of the guest-claim overlay when the server refused the claim because the code
  // is invalid, already used or expired, or the guest progress has no monster. One short line.
  // claimModel.ts:335 (resolved in buildClaimViewModel)
  'claim.reject.unusable.title': 'That claim code is no longer usable',
  // @desc: Body for the unusable-code refusal: the code cannot complete a claim (already used,
  // expired, or the guest progress has no monster), and the player keeps playing on this device.
  // Two sentences.
  // claimModel.ts:336
  'claim.reject.unusable.body':
    'This claim code cannot be used: it was already used, it has expired, or the guest progress ' +
    'has no monster to bring over. You can keep playing on this device.',
  // @desc: Heading when the signed-in account already has its own game data and cannot take the
  // guest progress. One short line.
  // claimModel.ts:339
  'claim.reject.destination.title': 'This account cannot take that progress',
  // @desc: Body for that refusal: why the progress cannot move, and that the code still works on
  // another account. Two sentences.
  // claimModel.ts:340
  'claim.reject.destination.body':
    'This account already has game data, so the guest progress cannot be moved onto it. The ' +
    'claim code is still valid on another account.',
  // @desc: Heading when the claim is refused for a momentary reason (another tab open, a battle
  // in progress). One short line.
  // claimModel.ts:343
  'claim.reject.transient.title': 'Not ready to claim yet',
  // @desc: Body for the momentary refusal: close the other tab or finish the battle, then retry.
  // One sentence.
  // claimModel.ts:344
  'claim.reject.transient.body':
    'The claim could not complete right now — close your other tab or finish your current ' +
    'battle, then try again.',
  // @desc: Heading for any other claim refusal (e.g. not signed in). One short line.
  // claimModel.ts:347
  'claim.reject.generic.title': 'Could not complete the claim',
  // @desc: Body for the other refusals: sign-in is required first; guest progress is kept. Two
  // sentences.
  // claimModel.ts:348
  'claim.reject.generic.body':
    'Signing in is required before this progress can be claimed. Your guest progress is safe.',
  // @desc: Title of the sign-in screen a player sees before play on a server that needs an account.
  // Short heading.
  'claim.gate.signIn.title': 'Sign in to play',
  // @desc: Line under the sign-in screen's rows: why the screen is up. Two short sentences.
  'claim.gate.signIn.body': 'This server needs an account. Sign in to start playing.',
  // @desc: Description of the sign-in row on the sign-in screen, shown when the player asks what
  // the row does. One sentence.
  'claim.gate.signIn.desc': 'Opens the sign-in page, then brings you back here.',
  // @desc: Description of the sign-in row on the sign-in screen of the desktop app, where Steam
  // signs the player in and no page opens. One sentence; "Steam" is a name.
  'claim.gate.signIn.shellDesc': 'Asks Steam to sign you in again.',
  // @desc: Title of the sign-in screen after the server refused the player because the game is not
  // owned. Also the status line on a server that shows no sign-in screen. Short heading; "Monster
  // Realm" and "Steam" are names.
  'claim.gate.notOwned.title': 'You need to own Monster Realm on Steam',
  // @desc: Line under the sign-in screen's rows after the server refused the player: what to do
  // next. One sentence.
  'claim.gate.notOwned.body': 'Get the game on Steam, then sign in with the account that owns it.',
  // @desc: Row on the sign-in screen that opens the Steam store in a new browser tab. Short phrase.
  'claim.gate.store.title': 'Open the Steam store',
  // @desc: Description of the store row on the sign-in screen, shown when the player asks what the
  // row does. One sentence.
  'claim.gate.store.desc': 'Opens the Steam store in a new tab.',
  // @desc: Line shown when the player tries to close the sign-in screen: it cannot be closed. One
  // sentence.
  'claim.gate.stays': 'You need to sign in before you can play.',
  // @desc: Title of the screen a single-player world or a friends server shows before play when its
  // check of the player's account did not finish. Short heading.
  'world.gate.check.title': 'Account check',
  // @desc: Line under the rows of that screen when the player has to sign in first: why the screen is
  // up. Two short sentences.
  'world.gate.signIn.body': 'This world checks that your account owns the game. Sign in to play.',
  // @desc: Row on that screen that starts the sign-in. Short phrase.
  'world.gate.signIn.row': 'Sign in',
  // @desc: Line under the rows of that screen when our account service cannot be reached and the
  // world has not met this player before. One sentence.
  'world.gate.unreachable.body':
    'A first visit to this world needs the account service, and it cannot be reached.',
  // @desc: Row on that screen that runs the account check again. Short phrase.
  'world.gate.retry.row': 'Try again',
  // @desc: Description of the try-again row, shown when the player asks what the row does. One
  // sentence.
  'world.gate.retry.desc': 'Asks the account service again.',
  // @desc: Row on that screen that checks the player's account again, after the world said the account
  // does not own the game or that the character plays elsewhere. Short phrase.
  'world.gate.again.row': 'Sign in again',
  // @desc: Description of the sign-in-again row, shown when the player asks what the row does. One
  // sentence.
  'world.gate.again.desc': 'Checks your account again so you can play on this client.',
  // @desc: Title of that screen when the player's character is being played from another copy of the
  // game (another computer or browser). Short heading.
  'world.gate.moved.title': 'Playing on another client',
  // @desc: Line under the rows of that screen: the character is being played from another copy of
  // the game. `time` is a date and time already written for the player's locale. One sentence.
  'world.gate.moved.body': (p) =>
    `This character has been playing on another client since ${p.time}.`,
  // @desc: Title of that screen once the world has removed the player at their own request. Short
  // heading.
  'world.gate.removed.title': 'Removed from this world',
  // @desc: Line under the rows of that screen after such a removal, and the status line of a client
  // that has no such screen: the character in this world is deleted, and nothing else is touched.
  // Two sentences.
  'world.gate.removed.body':
    'You were removed from this world and your character here is deleted. Your account and your ' +
    'other worlds are not touched.',
  // @desc: Row on that screen after such a removal: joins this world again, from nothing. Short
  // phrase.
  'world.gate.removed.row': 'Start again here',
  // @desc: Description of the start-again row, shown when the player asks what the row does. One
  // sentence.
  'world.gate.removed.desc': 'Checks your account, then starts a new character in this world.',
  // @desc: Line under the rows of that screen when the account check failed and there is no reason
  // to show. One sentence.
  'world.gate.failed.body': 'The account check failed.',
  // @desc: Line under the rows of that screen when the world refused the account check. `reason` is
  // the world's own short English text, shown as it came. Two sentences.
  'world.gate.refused.body': (p) => `The account check failed. The world answered: ${p.reason}`,
  // @desc: Title of the screen a friends server that has a password shows before play. Short
  // heading.
  'world.gate.door.title': 'Server password',
  // @desc: Line under the rows of that screen when the server asks for its password: why the screen
  // is up. Two short sentences.
  'world.gate.door.required.body': 'This server has a password. Type it to come in.',
  // @desc: Line under the rows of that screen when the server said the password typed is wrong. Two
  // short sentences.
  'world.gate.door.wrong.body': 'That password is not right. Try again.',
  // @desc: Line under the rows of that screen when the server counted too many wrong passwords and
  // takes no more for a few minutes. Two short sentences.
  'world.gate.door.locked.body': 'Too many tries. Wait a few minutes, then try again.',
  // @desc: Line under the rows of that screen when the server is too busy to answer now. Two short
  // sentences.
  'world.gate.door.busy.body': 'The server is busy. Try again in a moment.',
  // @desc: Line under the rows of that screen when the host has closed the server to friends. One
  // sentence.
  'world.gate.door.closed.body': 'This server is closed to friends right now.',
  // @desc: Line under the rows of that screen when the server answered and kept the player out for
  // a reason the game cannot name. Two short sentences.
  'world.gate.door.refused.body': 'The server could not let you in. Try again.',
  // @desc: Line under the rows of that screen when the server gave no answer. Two short sentences.
  'world.gate.door.away.body': 'The server did not answer. Try again.',
  // @desc: Line under the rows of that screen while the server is being asked. Short phrase ending
  // in an ellipsis.
  'world.gate.door.asking': 'Asking the server…',
  // @desc: Label of the text field of that screen, where the player types the server's password.
  // One word or short phrase.
  'world.gate.door.field': 'Password',
  // @desc: Row on that screen that sends the typed password to the server. One word.
  'world.gate.door.enter.row': 'Enter',
  // @desc: Description of that row, shown when the player asks what the row does. One sentence.
  'world.gate.door.enter.desc': 'Sends the password to this server.',
  // @desc: Description of the try-again row of that screen, shown when the player asks what the row
  // does. One sentence.
  'world.gate.door.retry.desc': 'Asks the server again.',
  // @desc: What that screen answers when the player tries to close it. One sentence.
  'world.gate.door.stays': 'You can play once this server lets you in.',
  // @desc: Only row of the ranked leaderboard when no player has a rating yet (ratings exist
  // only after a decisive ranked battle). One short line.
  // leaderboardView.ts:60
  'leaderboard.empty': 'No ranked players yet',
  // @desc: Text that FOLLOWS a player's name on one leaderboard row: {rating} is the ranked
  // rating number, {wins}/{losses} the win and loss counts ("W" and "L" abbreviate them). MUST
  // START WITH A SPACE and a spaced em dash — the name is rendered just before this text in its
  // own element and is not a placeholder. One line.
  // leaderboardView.ts:69
  'leaderboard.row': (p) => ` — ${p.rating} (W${p.wins}/L${p.losses})`,
  // @desc: Footer of the error toast naming its keys: B or F8 closes it, F9 downloads a bug
  // report; "B" is a button name, "F8"/"F9" are key names. One short line, small text.
  // errorOverlayView.ts:81 (resolved in show())
  'errorOverlay.footer': 'B or F8 dismiss · F9 bug report',
  // @desc: One row of the quest log; {name} is the quest's content identifier (e.g.
  // "quest_001", not player text) and {step} the current step number counted from 0. One line.
  // questLogView.ts:45
  'questLog.entry': (p) => `${p.name} (step ${p.step})`,
  // @desc: The heal frame's title, the first line of its title bar. One or two words.
  // healView.ts (render, the title bar)
  'heal.title': 'Heal',
  // @desc: One row of the heal overlay offering a heal at this location; {cost} is the price
  // text the heal model produces (e.g. "Free" or "25 gold"). One short line.
  // healView.ts:47
  'heal.location': (p) => `Heal here (${p.cost})`,
  // @desc: The heal frame's Yes / No question; {cost} is the price text the heal model produces
  // (e.g. "Free" or "25 gold"), carried verbatim. One short line, a question.
  // healView.ts (paint, the question)
  'heal.prompt.question': (p) => `Heal party for ${p.cost}?`,
  // @desc: Why the heal frame's Yes is disabled: no healer is bound (the frame was left open
  // across a reconnect). One short sentence.
  // healView.ts (paint, the reason)
  'heal.prompt.unavailable': 'No healer in reach. Healing is unavailable.',
  // @desc: Heading of the privacy & account-data overlay (account deletion, data export). One
  // short line.
  // privacyView.ts (resolved in show())
  'privacy.title': 'Privacy & Account Data',
  // @desc: The pseudonymization disclosure under the Privacy section's controls: what account
  // deletion removes and what it keeps. Compliance text: the English is the exact mandated wording
  // (privacyBanner.ts PRIVACY_PSEUDONYMIZATION_DISCLOSURE, pinned byte for byte); translate it
  // faithfully, keep `Identity` in backticks, and never promise erasure. A paragraph.
  // privacyView.ts (resolved in show())
  'privacy.disclosure':
    'Direct name/display fields are severed on deletion. The `Identity` key and its associated ' +
    'timestamps/behavioral history are not purged from multi-user or historical rows; this is a ' +
    'documented, accepted pseudonymization limitation, not erasure.',
  // @desc: Button that closes the Profile screen; it is the last row and always enabled. Short
  // verb, fits a very narrow button.
  // ui/profileView.ts (resolved in show())
  'privacy.close': 'Close',
  // @desc: Second-step button that confirms the player's account deletion request, shown only
  // after they asked to delete. Two words, fits a narrow button.
  // privacyView.ts:187 (#paintButton label argument)
  'privacy.confirm.delete': 'Confirm deletion',
  // @desc: Second-step button that backs out of a pending account deletion request, shown
  // beside privacy.confirm.delete. Short phrase, fits a narrow button.
  // privacyView.ts:188 (#paintButton label argument)
  'privacy.confirm.keep': 'Keep my account',
  // @desc: Countdown banner in the HUD and the privacy overlay's status line while account
  // deletion is pending but the remaining time could not be computed. One line.
  // privacyBanner.ts:31 (resolved in privacyBannerLabel)
  'privacy.countdown.dark': 'Account deletion pending — time remaining unavailable',
  // @desc: Countdown banner / status line once the deletion deadline has passed and the account
  // may be deleted at any moment. One short line.
  // privacyBanner.ts:32 (resolved in privacyBannerLabel)
  'privacy.countdown.due': 'Account deletion is due now',
  // @desc: Ticking countdown banner / status line while deletion is pending; {duration} is the
  // remaining time already formatted from privacy.countdown.days/hours/minutes/seconds (e.g.
  // "6d 23h 59m 58s"). One line.
  // privacyBanner.ts:33 (resolved in privacyBannerLabel)
  'privacy.countdown.grace': (p) => `Account deletion in ${p.duration}`,
  // @desc: One group of the countdown duration: {n} whole days followed by the day unit symbol
  // (no space in English). Very short.
  // privacyBanner.ts:62 (resolved in formatDuration)
  'privacy.countdown.days': (p) => `${p.n}d`,
  // @desc: One group of the countdown duration: {n} hours (0-23) and the hour unit symbol. Very
  // short.
  // privacyBanner.ts:63 (resolved in formatDuration)
  'privacy.countdown.hours': (p) => `${p.n}h`,
  // @desc: One group of the countdown duration: {n} minutes (0-59) and the minute unit symbol.
  // Very short.
  // privacyBanner.ts:64 (resolved in formatDuration)
  'privacy.countdown.minutes': (p) => `${p.n}m`,
  // @desc: One group of the countdown duration: {n} seconds (0-59) and the second unit symbol;
  // this group is always present and ticks every second. Very short.
  // privacyBanner.ts:65 (resolved in formatDuration)
  'privacy.countdown.seconds': (p) => `${p.n}s`,
  // @desc: Notice on the privacy overlay when the account has already been permanently deleted
  // (shown on open, and after a refused cancel). Must not read like a generic rejection. Two
  // sentences.
  // privacyBanner.ts:126-127 (resolved in buildPrivacyViewModel)
  'privacy.notice.terminal':
    'This account has already been permanently deleted. It cannot be restored.',
  // @desc: Notice on the privacy overlay when a delete / cancel / export click could not be sent
  // because the connection is down; it is NOT a server rejection. Two short sentences.
  // privacyBanner.ts:131 (resolved in buildPrivacyViewModel)
  'privacy.notice.disconnected': 'Not connected — your request was not sent. Try again.',
  // @desc: Status line of the privacy overlay for an account with no deletion pending. One short
  // sentence.
  // privacyBanner.ts:133 (resolved in buildPrivacyViewModel)
  'privacy.status.active': 'This account is active.',
  // @desc: Status line of the privacy overlay before the account row has arrived. One short
  // sentence.
  // privacyBanner.ts:134
  'privacy.status.unknown': 'Account status unavailable.',
  // @desc: Status line of the privacy overlay for an account that has been permanently deleted.
  // One short sentence.
  // privacyBanner.ts:135
  'privacy.status.terminal': 'This account has been permanently deleted.',
  // @desc: Data-export line of the privacy overlay when no export has been delivered to this
  // device. One sentence.
  // privacyBanner.ts:147 (resolved in buildPrivacyViewModel)
  'privacy.export.none': 'No data export has arrived on this device yet.',
  // @desc: Data-export line while chunks are still missing; {received} chunks of {total} have
  // arrived (both counts). Deliberately does not promise the rest will arrive. One sentence.
  // privacyBanner.ts:148-149
  'privacy.export.incomplete': (p) =>
    `Data export incomplete — ${p.received} of ${p.total} chunks delivered.`,
  // @desc: Data-export line while chunks are missing and the total is unknown; deliberately no
  // number. One sentence.
  // privacyBanner.ts:150
  'privacy.export.incompleteDark': 'Data export incomplete — some chunks are missing.',
  // @desc: Data-export line when the delivered chunks contradict each other and the export must
  // be requested again; deliberately no number. Two sentences.
  // privacyBanner.ts:151-153
  'privacy.export.inconsistent':
    'Data export could not be assembled — the delivered chunks do not describe one request. ' +
    'Request it again.',
  // @desc: Data-export line once every chunk arrived; {received} is the chunk count. One short
  // sentence.
  // privacyBanner.ts:154-155
  'privacy.export.complete': (p) => `Data export ready — ${p.received} chunks.`,
  // @desc: Button on the privacy overlay that starts the two-step account deletion. Short phrase,
  // fits a narrow button.
  // privacyBanner.ts:157 (resolved in buildPrivacyViewModel)
  'privacy.action.delete': 'Delete my account',
  // @desc: Prompt shown beside the second-step buttons after the player asked to delete the
  // account; names the irreversibility. Two short sentences.
  // privacyBanner.ts:158
  'privacy.confirm.prompt': 'This cannot be undone. Confirm deletion?',
  // @desc: Button on the privacy overlay that withdraws a pending account deletion. Short phrase,
  // fits a narrow button.
  // privacyBanner.ts:159
  'privacy.action.cancel': 'Cancel account deletion',
  // @desc: Button on the privacy overlay that asks the server to build a data export. Short
  // phrase; it sits beside privacy.action.download, which must read differently.
  // privacyBanner.ts:160
  'privacy.action.export': 'Request my data export',
  // @desc: Button on the privacy overlay that saves the data export that has already arrived.
  // Short phrase, distinct from privacy.action.export.
  // privacyBanner.ts:164
  'privacy.action.download': 'Download my data export',
  // @desc: Button on the privacy overlay, shown in a single-player world or a friends server that
  // holds a link to the player's account: starts the two-step removal from that one world. It must
  // not read like privacy.action.delete, which deletes the account itself. Short phrase, fits a
  // narrow button.
  // privacyBanner.ts (resolved in buildPrivacyViewModel)
  'privacy.action.unbind': 'Remove me from this world',
  // @desc: Prompt shown above that removal's two answers: what is deleted for good in this world,
  // what is not touched, and that coming back starts over. A short paragraph.
  // privacyBanner.ts (resolved in buildPrivacyViewModel)
  'privacy.unbind.prompt':
    'This deletes your character in this world for good, with its monsters, items, money, quests ' +
    'and rank. Your account and your other worlds are not touched. If you come back, or load this ' +
    "page again, you start over with a new character, and this world's host may have to let you " +
    'in again.',
  // @desc: Second-step button that confirms the removal from this world. Short phrase, fits a
  // narrow button.
  // privacyView.ts (resolved in render())
  'privacy.unbind.confirm': 'Delete my character here',
  // @desc: Second-step button that backs out of the removal from this world. Short phrase, fits a
  // narrow button.
  // privacyView.ts (resolved in render())
  'privacy.unbind.keep': 'Keep my character',
  // @desc: Dismiss button of the small evolution-reveal banner near the bottom of the screen.
  // Very short — one or two characters wide.
  // evolutionNotice.ts:209 (resolved in render())
  'evolutionNotice.ok': 'OK',
  // @desc: Stand-in for a species name that has not loaded yet; {id} is the numeric species
  // id. Used inside the evolution-reveal sentences. Very short.
  // evolutionNotice.ts:71 (speciesLabel return)
  'evolutionNotice.species.fallback': (p) => `Species #${p.id}`,
  // @desc: Evolution-reveal sentence for a monster the player nicknamed; {nickname} is that
  // nickname, {from} the previous species name and {to} the new one. One line in a small
  // banner.
  // evolutionNotice.ts:93 (evolutionNoticeLabel return)
  'evolutionNotice.reveal.nicknamed': (p) => `${p.nickname} evolved from ${p.from} into ${p.to}!`,
  // @desc: Evolution-reveal sentence for a monster with no nickname; {from} is the previous
  // species name and {to} the new one. One line in a small banner.
  // evolutionNotice.ts:95 (evolutionNoticeLabel return)
  'evolutionNotice.reveal.anonymous': (p) => `Your ${p.from} evolved into ${p.to}!`,
  // @desc: Title of the main menu side panel.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.title': 'Menu',
  // @desc: Main-menu entry opening the monster box (party and storage).
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.monsters.title': 'Monsters',
  // @desc: Feedback-line description of the Monsters main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.monsters.desc': 'See your party and stored monsters.',
  // @desc: Main-menu entry opening the Inventory (items, feeding and care).
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.bag.title': 'Inventory',
  // @desc: Feedback-line description of the Inventory main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.bag.desc': 'Use items and care for your monsters.',
  // @desc: Main-menu entry opening the quest journal.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.journal.title': 'Journal',
  // @desc: Feedback-line description of the Journal main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.journal.desc': 'Review your quests and their progress.',
  // @desc: Main-menu entry opening the Social frame (Players, Trades, Challenges, Rankings tabs).
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.social.title': 'Social',
  // @desc: Feedback-line description of the Social main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.social.desc': 'Trades, challenges and rankings with other players.',
  // @desc: Main-menu entry opening the Profile screen (name, account, privacy).
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.profile.title': 'Profile',
  // @desc: Feedback-line description of the Profile main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.profile.desc': 'Your name, account and privacy settings.',
  // @desc: Main-menu entry that closes the menu and returns to the world.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.close.title': 'Close',
  // @desc: Feedback-line description of the Close main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.close.desc': 'Close the menu and return to the world.',
  // @desc: Header of the Name section of the Profile screen (the rename form).
  // ui/renameView.ts
  'menu.profile.name.title': 'Name',
  // @desc: Header of the Account section of the Profile screen (sign-in and guest claim).
  // ui/claimView.ts
  'menu.profile.account.title': 'Account',
  // @desc: Main-menu entry opening the How to Play help screen (uif-15c: a root entry; it was in
  // the retired Options sub-list).
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.help.title': 'How to Play',
  // @desc: Feedback-line description of the How to Play main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.help.desc': 'Controls and goals of the game.',
  // @desc: Main-menu entry opening the Controls screen (key remapping; uif-15c: a root entry).
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.controls.title': 'Controls',
  // @desc: Feedback-line description of the Controls main-menu entry, shown on Y.
  // ui/menuModel.ts (MENU_ENTRIES)
  'menu.controls.desc': 'Choose which key presses each button.',
  // @desc: Reason a main-menu entry is disabled while the menu is open over a battle (feedback
  // line); also the status-line and announced reason when an action is refused during a battle.
  // ui/screens/mainMenuScreen.ts (battleReason); shell/commands.ts (refusedInBattle)
  'menu.disabled.inBattle': 'Not during a battle',
  // @desc: Feedback-line reason the Inventory main-menu entry is disabled over a battle: use the
  // battle's own Items command (tactics.menu.item).
  // ui/screens/mainMenuScreen.ts (battleReason)
  'menu.disabled.battleBag': 'Use items from the battle Items command',
  // @desc: Bag pocket tab: items that help recruit a wild monster. One word.
  // raisingView.ts (the Bag frame)
  'bag.pocket.bait': 'Bait',
  // @desc: Bag pocket tab: items a monster can be fed to train a stat. One word.
  // raisingView.ts (the Bag frame)
  'bag.pocket.food': 'Food',
  // @desc: Bag pocket tab: items that cure a monster's status in battle. One word.
  // raisingView.ts (the Bag frame)
  'bag.pocket.medicine': 'Medicine',
  // @desc: Bag pocket tab: every item that fits no other pocket. One word.
  // raisingView.ts (the Bag frame)
  'bag.pocket.other': 'Other',
  // @desc: Bag item action: feed this food to a monster (opens a monster list). One word.
  // raisingView.ts (the Bag frame)
  'bag.action.feed': 'Feed',
  // @desc: Bag item action: use this item (only possible from the battle Bag command). One word.
  // raisingView.ts (the Bag frame)
  'bag.action.use': 'Use',
  // @desc: Bag item action: show the item's description. One short word.
  // raisingView.ts (the Bag frame)
  'bag.action.info': 'Info',
  // @desc: Heading of the Bag's monster list after choosing Feed. A short question.
  // raisingView.ts (the Bag frame)
  'bag.picker.title': 'Feed which monster?',
  // @desc: Feedback-line reason Feed is disabled: the player owns no monster. Short phrase.
  // raisingView.ts (the Bag frame)
  'bag.feed.noMonsters': 'No monsters to feed',
  // @desc: Bag empty-pocket cue: where items come from. One short sentence. uif-8 (UIF8.4).
  // raisingView.ts (the Bag frame's EmptyState)
  'bag.empty.cue': 'Items come from the shop and from battles in the wild.',
  // @desc: Bag empty-pocket next step: what the player can do. One short sentence; LB / RB are
  // the pocket-switch buttons. uif-8 (UIF8.4). raisingView.ts (the Bag frame's EmptyState)
  'bag.empty.next': 'Visit a shop, or press LB / RB to check another pocket.',
  // @desc: Journal quest detail line; {step} is the quest's current step number counted from 0.
  // questLogView.ts (the Journal detail)
  'journal.detail.step': (p) => `Step ${p.step}`,
  // @desc: Journal empty state, shown instead of a blank list when the player has no active
  // quest: the reason, then where quests come from and what to do next. Names no key or button
  // (bindings are remappable). One or two short sentences. questLogView.ts #quest-log-empty
  'journal.empty': 'No active quests yet. Talk to villagers to find out who needs help.',
  // @desc: Status line when a conversation ended because the player chose a reply after moving
  // too far from the NPC: says the conversation ended and why. One short sentence.
  // shell/commands.ts endedLine (the refused advance_dialogue, "walked too far away")
  'dialogue.ended.walkedAway': 'Conversation ended: you moved too far away.',
  // @desc: Status line when a conversation ended because the player and the NPC are no longer
  // in the same zone: says the conversation ended and why. One short sentence.
  // shell/commands.ts endedLine (the refused advance_dialogue, "no longer in same zone")
  'dialogue.ended.leftZone': 'Conversation ended: you left the area.',
  // @desc: Status line when a conversation ended because the NPC is gone: says the conversation
  // ended and why. One short sentence.
  // shell/commands.ts endedLine (the refused advance_dialogue, "npc not found" / "npc character not found")
  'dialogue.ended.npcGone': 'Conversation ended: they are no longer here.',
  // @desc: Status line acknowledging a completed quest and the gold it paid; {name} is the quest
  // content id shown verbatim (as in the Journal), {amount} the gold gained. One short line.
  // main.ts (the quest-completion batch listener)
  'quest.complete.reward': (p) => `Quest complete: ${p.name}. You received ${p.amount} gold.`,
  // @desc: Status line acknowledging a completed quest that paid no gold; {name} is the quest
  // content id shown verbatim (as in the Journal). One short line.
  // main.ts (the quest-completion batch listener)
  'quest.complete.done': (p) => `Quest complete: ${p.name}.`,
  // bt-10 (BT10.5/BT10.6): the tactical client's text (tactics/strings.ts is the only requester).
  // @desc: Accessible name of the tactical battle board (the grid of tiles and units). One or two
  // words.
  'tactics.board.label': 'Battlefield',
  // @desc: Accessible name of the tactical battle's bottom command band. One word.
  'tactics.dock.label': 'Commands',
  // @desc: Accessible name of the tactical battle's running list of event lines. One or two words.
  'tactics.ticker.label': 'Battle log',
  // @desc: Accessible name of the strip of unit chips that shows who acts next. One or two words.
  'tactics.turnbar.label': 'Turn order',
  // @desc: Label on a turn-bar chip whose unit has already locked its plan for the round. One or
  // two words.
  'tactics.turnbar.locked': 'Plan locked',
  // @desc: Turn-bar badge shown while the player-versus-player surge (rising damage) is in effect.
  // One word.
  'tactics.turnbar.surgeActive': 'Surge!',
  // @desc: Chip on a unit info box: the unit is guarding this round. One word.
  'tactics.hud.guard': 'Guard',
  // @desc: Chip on a unit info box: the unit still holds its one-time first-stand protection. Two
  // words.
  'tactics.hud.firstStand': 'First Stand',
  // @desc: A wild monster's AI stance: it attacks on sight. One word.
  'tactics.stance.aggressive': 'Aggressive',
  // @desc: A wild monster's AI stance: it defends its area but does not chase. A short phrase.
  'tactics.stance.territorial': 'Holds its turf',
  // @desc: A wild monster's AI stance: it keeps away and flees. One word.
  'tactics.stance.skittish': 'Skittish',
  // @desc: A status condition shown as an adjective on a unit: poison. One word.
  'tactics.status.poison': 'Poisoned',
  // @desc: A status condition shown as an adjective on a unit: burn. One word.
  'tactics.status.burn': 'Burned',
  // @desc: A status condition shown as an adjective on a unit: paralysis. One word.
  'tactics.status.paralysis': 'Paralyzed',
  // @desc: A status condition shown as an adjective on a unit: sleep. One word.
  'tactics.status.sleep': 'Asleep',
  // @desc: A status condition shown as an adjective on a unit: freeze. One word.
  'tactics.status.freeze': 'Frozen',
  // @desc: Marker over an enemy unit showing it plans to attack next. One word.
  'tactics.intent.attack': 'Attack',
  // @desc: Marker over an enemy unit showing it plans to move next. One word.
  'tactics.intent.move': 'Move',
  // @desc: Marker over an enemy unit showing it plans to hold its position next. One word.
  'tactics.intent.hold': 'Hold',
  // @desc: Reason a queued plan stopped: its target is no longer there. Lower-case, inserted after
  // a colon in the halted line.
  'tactics.halt.targetGone': 'target gone',
  // @desc: Reason a queued plan stopped: the target is too far or unreachable. Lower-case, inserted
  // after a colon in the halted line.
  'tactics.halt.outOfReach': 'out of reach',
  // @desc: Reason a queued plan stopped: the unit can no longer act. Lower-case, inserted after a
  // colon in the halted line.
  'tactics.halt.cannotAct': 'cannot act',
  // @desc: Reason a queued plan stopped: the item is not in the bag. Lower-case, inserted after a
  // colon in the halted line.
  'tactics.halt.itemNotHeld': 'item not held',
  // @desc: Reason a queued plan stopped: not enough action points or resources. Lower-case,
  // inserted after a colon in the halted line.
  'tactics.halt.unaffordable': 'cannot afford it',
  // @desc: Reason a recruit stopped: there is no room in the party. Lower-case, inserted after a
  // colon in the halted line.
  'tactics.halt.partyFull': 'party full',
  // @desc: Reason a queued plan stopped: the action is not allowed here. Lower-case, inserted after
  // a colon in the halted line.
  'tactics.halt.notAllowed': 'not allowed',
  // @desc: Battle-log line when a tactical battle starts. One short sentence.
  'tactics.ticker.battleStarted': 'The battle begins',
  // @desc: Battle-log line when the player's side wins. One short sentence.
  'tactics.ticker.won': 'You won the battle',
  // @desc: Battle-log line when the player's side loses. One short sentence.
  'tactics.ticker.lost': 'You lost the battle',
  // @desc: Battle-log line when the battle ends because a side fled. One short sentence.
  'tactics.ticker.fled': 'The battle ended: fled',
  // @desc: Battle-log line when the battle ends with no winner recorded. Two words.
  'tactics.ticker.battleEnded': 'Battle over',
  // @desc: Battle-log hint when Y is tapped while holding Y would clear the selected unit's READY
  // plan; {key} is the keycap or pad button glyph of Y, or the letter Y when none is bound.
  // One short sentence.
  'tactics.ticker.holdToClear': (p) => `Hold ${p.key} to clear the plan`,
  // @desc: Turn-bar heading with the current round; {round} is the round number counted from 1. Two
  // words.
  'tactics.turnbar.round': (p) => `Round ${p.round}`,
  // @desc: Turn-bar badge counting down the rounds until the surge begins; {n} is the number of
  // rounds left. A short phrase.
  'tactics.turnbar.surgeIn': (p) => `Surge in ${p.n}`,
  // @desc: Turn-bar badge naming the round at which a wild battle forces a retreat; {round} is that
  // round number. A short phrase.
  'tactics.turnbar.retreatAt': (p) => `Retreat at ${p.round}`,
  // @desc: Level label on a unit info box; {level} is the unit's level. Abbreviation plus number.
  'tactics.hud.level': (p) => `Lv.${p.level}`,
  // @desc: Hit-point line on a unit info box; {hp} is current and {max} the maximum hit points.
  // Abbreviation plus fraction.
  'tactics.hud.hp': (p) => `HP ${p.hp}/${p.max}`,
  // @desc: Action-point line on the active unit's info box; {ap} is points left and {max} the pool
  // size. Abbreviation plus fraction.
  'tactics.hud.ap': (p) => `AP ${p.ap}/${p.max}`,
  // @desc: Role chip on a unit info box; {role} is the unit's role name, carried verbatim from game
  // data. A short label.
  'tactics.hud.role': (p) => `Role: ${p.role}`,
  // @desc: Battle-log line when a unit uses a skill; {unit} is the actor and {skill} the skill
  // name. One short sentence.
  'tactics.ticker.executed': (p) => `${p.unit} uses ${p.skill}`,
  // @desc: Battle-log clause for a hit; {target} is the unit hit and {damage} the damage dealt. One
  // short clause.
  'tactics.ticker.hit': (p) => `${p.target} takes ${p.damage} damage`,
  // @desc: Battle-log clause for a miss; {unit} is the attacker and {target} the unit it missed.
  // One short clause.
  'tactics.ticker.missed': (p) => `${p.unit} misses ${p.target}`,
  // @desc: Battle-log line when a unit's queued plan stops; {unit} is the actor and {reason} is a
  // lower-case reason text from the tactics.halt.* keys. One short sentence.
  'tactics.ticker.halted': (p) => `${p.unit} stops: ${p.reason}`,
  // @desc: Battle-log line when a unit's queued plan is discarded; {unit} is the actor. One short
  // sentence.
  'tactics.ticker.voided': (p) => `${p.unit} loses the queued plan`,
  // @desc: Battle-log line when a unit is passed automatically for not acting in time; {unit} is
  // the actor and {strike} how many such misses it has. One short sentence.
  'tactics.ticker.autoPass': (p) => `${p.unit} passes (strike ${p.strike})`,
  // @desc: Battle-log line when a unit holds its position instead of moving; {unit} is the actor.
  // One short sentence.
  'tactics.ticker.stoodGround': (p) => `${p.unit} stands its ground`,
  // @desc: Battle-log line when a status condition lands; {unit} is the unit and {status} the
  // adjective from tactics.status.*. One short sentence.
  'tactics.ticker.statusApplied': (p) => `${p.unit} is now ${p.status}`,
  // @desc: Battle-log line for status damage at the end of a round; {unit} is the unit, {amount}
  // the damage, {status} the adjective from tactics.status.*. One short sentence.
  'tactics.ticker.statusTick': (p) => `${p.unit} takes ${p.amount} damage while ${p.status}`,
  // @desc: Battle-log line when a status condition ends; {unit} is the unit and {status} the
  // adjective from tactics.status.*. One short sentence.
  'tactics.ticker.statusCured': (p) => `${p.unit} is no longer ${p.status}`,
  // @desc: Battle-log line when a status condition fails to land; {unit} is the unit and {status}
  // the adjective from tactics.status.*. One short sentence.
  'tactics.ticker.statusBlocked': (p) => `${p.unit} resists being ${p.status}`,
  // @desc: Battle-log line when the Surge (rising damage late in a PvP battle) hurts a unit; {unit}
  // is the unit and {amount} the damage it takes. One short sentence.
  'tactics.ticker.surge': (p) => `${p.unit} takes ${p.amount} Surge damage`,
  // @desc: Battle-log clause when a unit faints; {unit} is the unit. One short clause.
  'tactics.ticker.ko': (p) => `${p.unit} is knocked out`,
  // @desc: Battle-log line when a recruit attempt succeeds; {target} is the recruited monster. One
  // short sentence.
  'tactics.ticker.recruitOk': (p) => `${p.target} joins your team`,
  // @desc: Battle-log line when a recruit attempt fails; {target} is the monster and {pct} the
  // percent chance it had. One short sentence.
  'tactics.ticker.recruitFail': (p) => `Recruiting ${p.target} failed (${p.pct}%)`,
  // @desc: Battle-log line for a unit's end-of-battle rewards; {unit} is the unit, {xp} experience,
  // {essence} essence and {currency} gold. One short sentence.
  'tactics.ticker.awards': (p) =>
    `${p.unit} earns ${p.xp} XP, ${p.essence} essence and ${p.currency} gold`,
  // @desc: Battle-log line when a unit moves; {unit} is the actor and {tiles} how many tiles it
  // moved. One short sentence.
  'tactics.ticker.moved': (p) => `${p.unit} moves (tiles: ${p.tiles})`,
  // @desc: Battle-log line when a unit uses a bag item; {unit} is the actor, {item} the item name
  // and {target} the unit it was used on. One short sentence.
  'tactics.ticker.itemUsed': (p) => `${p.unit} uses ${p.item} on ${p.target}`,
  // @desc: Battle-log line when a unit ends its turn; {unit} is the unit. One short sentence.
  'tactics.ticker.turnEnded': (p) => `${p.unit} ends the turn`,
  // @desc: Battle-log line when a unit ends its turn guarding; {unit} is the unit. One short
  // sentence.
  'tactics.ticker.guarded': (p) => `${p.unit} guards`,
  // @desc: Battle-log line when a round ends; {round} is the round number counted from 1. One short
  // sentence.
  'tactics.ticker.roundEnded': (p) => `Round ${p.round} ends`,
  // @desc: Banner for the current unit's turn while its plan is not yet locked (an own unit or a
  // human opponent's); {unit} is that unit's name. Neutral wording. One short phrase.
  'tactics.banner.turn': (p) => `${p.unit}'s turn`,
  // bt-11 (BT11.1/BT11.2/BT11.6): the command menu, its reasons, the plan strip, the ghost and the
  // dock buttons (tactics/strings.ts is the only requester).
  // @desc: Accessible name of the tactical battle's command menu (the list of actions a unit can
  // take). Two short words.
  'tactics.menu.label': 'Command menu',
  // @desc: Command-menu row and plan chip: move the unit to a tile. One short word.
  'tactics.menu.move': 'Move',
  // @desc: Command-menu row opening the unit's list of attack skills. One short word.
  'tactics.menu.skills': 'Skills',
  // @desc: Command-menu row for using an item (greyed in this phase of the game). One short word.
  'tactics.menu.item': 'Items',
  // @desc: Command-menu row and plan chip: try to recruit an adjacent wild monster. One short
  // word.
  'tactics.menu.recruit': 'Recruit',
  // @desc: Command-menu row and plan chip: leave the wild battle. One short word.
  'tactics.menu.flee': 'Flee',
  // @desc: Command-menu row and plan chip: end the unit's turn without Guard. Two short words.
  'tactics.menu.endTurn': 'End Turn',
  // @desc: Command-menu row label replacing End Turn when ending the turn now grants Guard
  // (reduced damage until the next turn). One short word.
  'tactics.menu.guard': 'Guard',
  // @desc: Command-menu row while pre-planning a unit's next turn: sends the planned steps. One
  // short word.
  'tactics.menu.submit': 'Submit',
  // @desc: Command-menu row that opens a confirmation to discard a unit's already-sent plan. Two
  // short words.
  'tactics.menu.clearPlan': 'Clear plan',
  // @desc: Confirmation row that discards the unit's sent plan. One short sentence.
  'tactics.menu.clearYes': 'Yes, clear the plan',
  // @desc: Confirmation row that keeps the unit's sent plan and closes the menu. One short
  // phrase.
  'tactics.menu.clearNo': 'Keep the plan',
  // @desc: Bait sub-list row: attempt the recruit without a bait item. Two short words.
  'tactics.menu.noBait': 'No bait',
  // @desc: Reason shown on a greyed skill row: no target can be hit from here. One short phrase.
  'tactics.reason.outOfRange': 'Out of range',
  // @desc: Reason shown on the greyed Recruit row: the party has no room for a recruit. Two short
  // words.
  'tactics.reason.partyFull': 'Party full',
  // @desc: Reason shown on a greyed row: the unit lacks the action points (AP) it costs. One
  // short phrase.
  'tactics.reason.unaffordable': 'Not enough AP',
  // @desc: Reason shown on the greyed Move row: the unit has already moved its two strides this
  // turn. One short phrase.
  'tactics.reason.strideCap': 'No strides left',
  // @desc: Reason shown on the greyed Item row: items cannot be used in tactical battles in this
  // phase. One short phrase.
  'tactics.reason.notAvailable': 'Not available yet',
  // @desc: Reason shown on greyed rows once the planned turn ends with End Turn, Recruit or Flee.
  // Two short words.
  'tactics.reason.planComplete': 'Plan complete',
  // @desc: Reason shown on the greyed Move row: a stride is affordable but no tile can be
  // reached. One short phrase.
  'tactics.reason.boxedIn': 'No tile in reach',
  // @desc: Accessible name of the strip of planned steps (chips) for the selected unit. One short
  // word.
  'tactics.queue.label': 'Plan',
  // @desc: Status notice when the player clears a sent plan after the unit's turn has already
  // begun. One short line; the dash is U+2014.
  'tactics.queue.tooLate': 'Too late — already acting',
  // @desc: Accessible name of the translucent sprite drawn where a planned move ends. Two short
  // words.
  'tactics.ghost.label': 'Planned position',
  // @desc: Accessible name of the command-dock button that toggles the purple danger overlay (the
  // pointer twin of the X button). Two short words.
  'tactics.dock.danger': 'Danger overlay',
  // @desc: Accessible name of the command-dock button selecting the previous own unit (the
  // pointer twin of LB). Two short words.
  'tactics.dock.prevUnit': 'Previous unit',
  // @desc: Accessible name of the command-dock button selecting the next own unit (the pointer
  // twin of RB). Two short words.
  'tactics.dock.nextUnit': 'Next unit',
  // @desc: Reason shown on the greyed Recruit row: recruiting needs the unit's whole action-point
  // budget AND an adjacent wild, so the turn must start next to one; {ap} is the full budget. One
  // short line; the dash is U+2014.
  'tactics.reason.recruitFullAp': (p) => `Needs all ${p.ap} AP — start your turn adjacent`,
  // @desc: Reason shown on the greyed Flee row: fleeing needs the unit's whole action-point
  // budget; {ap} is the full budget. One short phrase.
  'tactics.reason.fleeFullAp': (p) => `Needs all ${p.ap} AP`,
  // @desc: Word of the plan strip's badge on a step certain to execute as planned (a live-turn step,
  // End Turn or Flee). One short word; its glyph is a check mark.
  'tactics.badge.firm': 'Firm',
  // @desc: Word of the plan strip's badge on a pre-queued step that holds only if the board stays as
  // projected. One short word; its glyph is a tilde.
  'tactics.badge.provisional': 'Provisional',
  // @desc: Word of the plan strip's badge on a step the rules would now refuse (its target gone, its
  // path blocked, the plan unaffordable). One short word; its glyph is a cross.
  'tactics.badge.stale': 'Stale',
  // @desc: Accessible name of the forecast panel shown while the player aims a skill or a recruit
  // attempt. One short word.
  'tactics.forecast.label': 'Forecast',
  // @desc: Forecast line when the aimed skill cannot hit the target at any accuracy roll. One short
  // phrase.
  'tactics.forecast.miss': 'Cannot hit',
  // @desc: Forecast line item when the target's type takes no damage from the skill's type. Two
  // short words.
  'tactics.forecast.typeImmune': 'No effect',
  // @desc: Forecast line item for the same-type attack bonus (the skill shares the attacker's type).
  // The acronym STAB or a short phrase.
  'tactics.forecast.stab': 'STAB',
  // @desc: Accessible name of the full skull: the minimum damage roll knocks the target out. One
  // short word.
  'tactics.forecast.lethal': 'Lethal',
  // @desc: Accessible name of the hollow skull: only the maximum damage roll knocks the target out.
  // One short phrase.
  'tactics.forecast.lethalMax': 'Lethal on the top roll',
  // @desc: Forecast line when the target's First Stand would catch the blow and leave it at 1 HP.
  // One short phrase.
  'tactics.forecast.firstStand': 'Survives at 1 HP',
  // @desc: Label over a pre-queued forecast: its numbers are projected from planned moves and may
  // change before the unit acts. One short line; the dash is U+2014.
  'tactics.projected.label': 'Projected — the board may change',
  // @desc: Caveat under a pre-queued forecast in a player-versus-player battle: the projection
  // assumes the enemy units do not move. One short phrase.
  'tactics.projected.enemiesHold': 'assumes enemies hold',
  // @desc: Note on a plan-strip Recruit step whose bait is planned more often than the bag holds;
  // {n} is how many the player holds. One short phrase.
  'tactics.badge.onlyHeld': (p) => `only ${p.n} held`,
  // @desc: Accessible name of a plan-strip step's action-point pips; {ap} is the step's cost in
  // action points. A number and the unit.
  'tactics.chip.cost': (p) => `${p.ap} AP`,
  // @desc: First forecast line naming the aimed target; {unit} is the target's name. Two short words.
  'tactics.forecast.vs': (p) => `vs ${p.unit}`,
  // @desc: Forecast line with the chance to hit; {pct} is a whole percentage. One short phrase.
  'tactics.forecast.hit': (p) => `Hit ${p.pct}%`,
  // @desc: Forecast line with the damage range; {min} and {max} are hit points, the dash is U+2013.
  // One short phrase.
  'tactics.forecast.damage': (p) => `${p.min}–${p.max} damage`,
  // @desc: Forecast line item for a whole-number type multiplier; {num} is the multiplier. The sign is
  // U+00D7.
  'tactics.forecast.typeTimes': (p) => `Type ×${p.num}`,
  // @desc: Forecast line item for a fractional type multiplier; {num} over {den}. The sign is U+00D7.
  'tactics.forecast.typeOver': (p) => `Type ×${p.num}/${p.den}`,
  // @desc: Forecast line item for the flanking multiplier; {num} over {den}. The sign is U+00D7.
  'tactics.forecast.flank': (p) => `Flank ×${p.num}/${p.den}`,
  // @desc: Forecast line item for the target's Guard multiplier; {num} over {den}. The sign is U+00D7.
  'tactics.forecast.guard': (p) => `Guard ×${p.num}/${p.den}`,
  // @desc: Forecast line for the status the skill may inflict; {status} is the status word already
  // translated. One short phrase.
  'tactics.forecast.status': (p) => `May inflict ${p.status}`,
  // @desc: Forecast line with the recruit chance; {pct} is a whole percentage. One short phrase.
  'tactics.forecast.recruit': (p) => `Recruit ${p.pct}%`,
  // @desc: Forecast line item summing the recruit chance: {base} the species base, {bait} the bait's
  // share, {weakened} the low-health share, {pct} the total. Numbers and signs only.
  'tactics.forecast.recruitLines': (p) => `${p.base} + ${p.bait} + ${p.weakened} = ${p.pct}%`,
  // @desc: Forecast line naming the bait chosen for the recruit attempt; {item} is the item's name
  // or the no-bait label. One short phrase.
  'tactics.forecast.bait': (p) => `Bait: ${p.item}`,
  // @desc: Assumption line under a pre-queued forecast; {unit} is the target's name and {tile} its
  // projected board square in chess notation (a letter and a number). One short phrase.
  'tactics.projected.assumes': (p) => `if ${p.unit} is still at ${p.tile}`,
  // --- bt-12 (BT12.2/BT12.3/BT12.4/BT12.6): the deploy panel and the results panel ------------
  // tactics/strings.ts is their only requester.
  // @desc: Title of the wild pack confirm screen, where the player picks which monsters to send into
  // a tactical battle. One short phrase.
  'tactics.deploy.title': 'Choose your team',
  // @desc: Accessible name of the list showing the remembered formation, slot by slot. One or two
  // words.
  'tactics.deploy.label': 'Formation',
  // @desc: Text of a formation slot with no monster in it. One word.
  'tactics.deploy.empty': 'Empty',
  // @desc: Menu row that sends the shown formation into battle. One word (a verb).
  'tactics.deploy.deploy': 'Deploy',
  // @desc: Menu row that opens the formation editor; also the editor's title. Two words.
  'tactics.deploy.edit': 'Edit formation',
  // @desc: Status line while the deploy is being sent to the server. One word plus an ellipsis
  // (U+2026).
  'tactics.deploy.sending': 'Deploying…',
  // @desc: Accessible name of the editor's candidate group (the monster the next A press places into
  // a slot). Three short words.
  'tactics.deploy.candidateLabel': 'Monster to place',
  // @desc: Accessible name of the editor's previous-candidate button (the LB twin). Two words.
  'tactics.deploy.prevMonster': 'Previous monster',
  // @desc: Accessible name of the editor's next-candidate button (the RB twin). Two words.
  'tactics.deploy.nextMonster': 'Next monster',
  // @desc: Editor menu row that sends the edited formation into battle. One word.
  'tactics.deploy.confirm': 'Confirm',
  // @desc: Editor menu row that returns to the confirm screen, discarding the edits. One word.
  'tactics.deploy.back': 'Back',
  // @desc: Accessible name of the confirm screen's list of the wild monsters the player is about to
  // face (species name and level per row). Two short words.
  'tactics.deploy.wilds': 'Wild pack',
  // @desc: Label of a formation slot; {n} is the slot number, 1-based. One word plus the number.
  'tactics.deploy.slot': (p) => `Slot ${p.n}`,
  // @desc: The idle countdown shown during the last minute of a wild battle's decision window, asking
  // whether the player is still at the keyboard; {s} is the whole seconds left. A short question and
  // the seconds with the unit symbol.
  'tactics.clock.stillThere': (p) => `Still there? ${p.s} s`,
  // @desc: Accessible name of the results panel's list of rewards. One word.
  'tactics.results.label': 'Rewards',
  // @desc: The results panel's only line when nothing was earned. Two words.
  'tactics.results.none': 'No rewards',
  // @desc: The results panel's button that closes it at once (it also closes on its own after a
  // few seconds). One word.
  'tactics.results.continue': 'Continue',
  // @desc: One results line per own monster; {name} is the monster's name, {xp} and {essence} the
  // whole numbers it earned. Signs and units as in the English.
  'tactics.results.monster': (p) => `${p.name}: +${p.xp} XP, +${p.essence} essence`,
  // @desc: The results line for the player's gold; {amount} is a whole number. A sign, the number
  // and the currency word.
  'tactics.results.currency': (p) => `+${p.amount} gold`,
  // @desc: The results line for a wild recruited during the battle; {name} is its species name. One
  // short exclamation.
  'tactics.results.recruited': (p) => `${p.name} joined your team!`,
  // @desc: The results line shown when the server whited the player out at the battle's end: the
  // whole party fainted, so the server healed it and put the player at a healer; {place} is the
  // name of the zone that healer is in. One sentence, no full stop.
  'tactics.results.whiteout': (p) => `You whited out — your party was healed at ${p.place}`,
  // @desc: Accessible name of the strip under the turn bar that names both PvP players with their
  // strike pips. One word.
  'tactics.players.label': 'Players',
  // @desc: Root menu row that gives up the PvP match (a confirm follows). One word.
  'tactics.menu.forfeit': 'Forfeit',
  // @desc: Confirmation row that forfeits the PvP match: the player loses it at once. One short
  // sentence.
  'tactics.menu.forfeitYes': 'Yes, forfeit the match',
  // @desc: Confirmation row that keeps the PvP match going and closes the menu. One short phrase.
  'tactics.menu.forfeitNo': 'Keep fighting',
  // @desc: Results line: the battle was adjudicated on the sides' remaining HP share. One short
  // phrase.
  'tactics.results.endHow.adjudicatedHpPercent': 'Decided on remaining HP',
  // @desc: Results line: the battle was adjudicated on the number of conscious monsters. One short
  // phrase.
  'tactics.results.endHow.adjudicatedConscious': 'Decided on conscious monsters',
  // @desc: Results line: the battle was adjudicated on the attack damage dealt over the match. One
  // short phrase.
  'tactics.results.endHow.adjudicatedDamageDealt': 'Decided on damage dealt',
  // @desc: Results line: the battle was adjudicated by the deterministic coin (every other step
  // tied). One short phrase.
  'tactics.results.endHow.adjudicatedCoin': 'Decided by the coin',
  // @desc: Results line: the battle ended because a player forfeited (the menu row or a
  // disconnect). One short phrase.
  'tactics.results.endHow.forfeit': 'Ended by forfeit',
  // @desc: Accessible name of the clock ring on the waiting unit's turn-bar chip; {s} is the whole
  // seconds left in the window. The number, the unit symbol and one word.
  'tactics.clock.ring': (p) => `${p.s} s left`,
  // @desc: Accessible name of a player's strike pips; {name} is the player's name, {n} the strikes
  // taken so far and {max} the strikes that forfeit. The name, a colon, then the count.
  'tactics.clock.strikes': (p) => `${p.name}: ${p.n} of ${p.max} strikes`,
  // @desc: Results line for the PvP rating change; {before} and {after} are whole ratings, {delta}
  // is the signed difference (a sign is always printed). An arrow between the two ratings.
  'tactics.results.rating': (p) => `Rating ${p.before} → ${p.after} (${p.delta})`,
  // @desc: Results line for a first rated game (no rating stood before it); {after} is the new whole
  // rating. One word and the number.
  'tactics.results.ratingNew': (p) => `Rating ${p.after}`,
  // @desc: Last row of a context sheet (the bordered mini-menu of a frame); choosing it closes the
  // sheet, as the Back button does. One word.
  // boxView.ts (the Monsters sheet)
  'kit.sheet.close': 'Close',
  // @desc: Last row of a sub-list inside a context sheet (for example the food list); choosing it
  // returns to the sheet's own rows. One word.
  // boxView.ts (the Monsters Feed and Evolve lists)
  'kit.sheet.back': 'Back',
  // @desc: Accessible name a screen reader announces for the tactical battle frame when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.battleView.title': 'Battle',
  // @desc: Accessible name a screen reader announces for the Monsters frame (party and box) when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.boxView.title': 'Monsters',
  // @desc: Accessible name a screen reader announces for the Inventory (bag) frame when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.raisingView.title': 'Inventory',
  // @desc: Accessible name a screen reader announces for the evolution screen when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.evolutionView.title': 'Evolution',
  // @desc: Accessible name a screen reader announces for a conversation with a character in the world when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.dialogueView.title': 'Conversation',
  // @desc: Accessible name a screen reader announces for the quest journal when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.questLogView.title': 'Journal (Quests)',
  // @desc: Accessible name a screen reader announces for the healing station screen when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.healView.title': 'Heal',
  // @desc: Accessible name a screen reader announces for a shop when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.shopView.title': 'Shop',
  // @desc: Accessible name a screen reader announces for an incoming trade offer when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.tradeView.title': 'Incoming Trade',
  // @desc: Accessible name a screen reader announces for a player-versus-player challenge when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.pvpView.title': 'PvP Challenge',
  // @desc: Accessible name a screen reader announces for the rankings board when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.leaderboardView.title': 'Leaderboard',
  // @desc: Accessible name a screen reader announces for the player's profile frame when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.profileView.title': 'Profile',
  // @desc: Accessible name a screen reader announces for a live trade with another player when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.tradeSessionView.title': 'Trade',
  // @desc: Accessible name a screen reader announces for the help screen when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.helpView.title': 'How to Play',
  // @desc: Accessible name a screen reader announces for the main menu when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.menuView.title': 'Menu',
  // @desc: Accessible name a screen reader announces for the key-binding settings screen when it opens; a short
  // dialog title, no trailing punctuation. overlayA11y.ts (aria-label) and announcements.ts
  'a11y.overlay.controlsView.title': 'Controls',
  // @desc: Accessible name of the game world canvas (the map the player walks on), announced
  // when the last open frame closes. render/world.ts (aria-label) and main.ts
  'a11y.world.region': 'World map',
} satisfies Catalog);
