// Unit tests for the release-module checker (just playtest-verify-release): a broken parser or
// matcher would let the dev_reducers-only reducers ship in a published module.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ALLOWED_PROCEDURES,
  ALLOWED_SCHEDULES,
  FORBIDDEN_HOST_IMPORTS,
  FORBIDDEN_REDUCERS,
  findDefinitionViolations,
  findForbiddenReducers,
  findImportViolations,
  findModuleImportViolations,
  parseReducerNames,
} from './verify-release-reducers.mjs';

test('the forbidden set is exactly the four dev-only reducer names (sr-9b.3)', () => {
  // `start_wild_battle` (no source defines it), `grant_bait`, `dev_expire_tactical_window` and
  // `dev_place_in_load_zone` (the `load_test_zones` build only): a published module exporting any
  // of them was built with `--features dev_reducers` or `--features load_test_zones`.
  assert.deepEqual([...FORBIDDEN_REDUCERS].sort(), [
    'dev_expire_tactical_window',
    'dev_place_in_load_zone',
    'grant_bait',
    'start_wild_battle',
  ]);
});

test('parseReducerNames fails loud on empty, malformed, reducer-less and zero-reducer output', () => {
  for (const bad of ['', 'not json{', '{"tables":[]}', '{"reducers":[]}']) {
    assert.throws(() => parseReducerNames(bad), `expected a throw for ${JSON.stringify(bad)}`);
  }
});

test('parseReducerNames reads the 2.6.0 flat describe shape', () => {
  const out =
    '{"typespace":{},"tables":[],"reducers":[{"name":"join_game","params":{"elements":[]},"lifecycle":{"none":[]}},{"name":"sync_content","params":{"elements":[]},"lifecycle":{"none":[]}}],"types":[],"misc_exports":[],"row_level_security":[]}';
  const names = parseReducerNames(out);
  assert.ok(names.includes('join_game') && names.includes('sync_content'), JSON.stringify(names));
});

test('parseReducerNames reads the 2.8.1 V10 sections shape (source_name)', () => {
  const out =
    '{"sections":[{"Typespace":{"types":[]}},{"Tables":[]},{"Reducers":[{"source_name":"join_game","params":{"elements":[]},"visibility":{"Public":[]}},{"source_name":"sync_content","params":{"elements":[]},"visibility":{"Public":[]}}]}]}';
  const names = parseReducerNames(out);
  assert.ok(names.includes('join_game') && names.includes('sync_content'), JSON.stringify(names));
});

test('findForbiddenReducers flags each forbidden reducer by exact name only', () => {
  assert.deepEqual(
    findForbiddenReducers(['join_game', 'sync_content', 'buy'], FORBIDDEN_REDUCERS),
    [],
  );
  assert.ok(
    findForbiddenReducers(['join_game', 'start_wild_battle'], FORBIDDEN_REDUCERS).includes(
      'start_wild_battle',
    ),
  );
  assert.ok(
    findForbiddenReducers(['grant_bait', 'buy'], FORBIDDEN_REDUCERS).includes('grant_bait'),
  );
  assert.deepEqual(
    findForbiddenReducers(
      ['sync_content', 'grant_item_helper_log', 'grant_bait_v2'],
      FORBIDDEN_REDUCERS,
    ),
    [],
  );
});

test('th-4.7: a published V10 module exporting dev_expire_tactical_window is refused like grant_bait', () => {
  // A published-module describe payload (V10 sections shape) as `spacetime describe --json`
  // prints it, parsed and checked exactly as the main-guarded driver does.
  const describe = (reducerNames) =>
    JSON.stringify({
      sections: [
        { Typespace: { types: [] } },
        { Tables: [] },
        {
          Reducers: reducerNames.map((name) => ({
            source_name: name,
            params: { elements: [] },
            visibility: { Public: [] },
          })),
        },
      ],
    });
  const check = (reducerNames) =>
    findForbiddenReducers(parseReducerNames(describe(reducerNames)), FORBIDDEN_REDUCERS);

  assert.deepEqual(check(['join_game', 'dev_expire_tactical_window', 'sync_content']), [
    'dev_expire_tactical_window',
  ]);
  assert.deepEqual(check(['join_game', 'grant_bait', 'sync_content']), ['grant_bait']);
  // Exact name only: a near-miss is a different reducer and is not flagged.
  assert.deepEqual(check(['join_game', 'dev_expire_tactical_window_v2', 'sync_content']), []);
  assert.deepEqual(check(['join_game', 'sync_content']), []);
});

test('a published V10 module exporting dev_place_in_load_zone is refused, a near-miss is not (sr-9b.3)', () => {
  // The load build's placement reducer (`--features load_test_zones`) in a published-module
  // describe payload (V10 sections shape), parsed and checked exactly as the driver does.
  const describe = (reducerNames) =>
    JSON.stringify({
      sections: [
        { Typespace: { types: [] } },
        { Tables: [] },
        {
          Reducers: reducerNames.map((name) => ({
            source_name: name,
            params: { elements: [] },
            visibility: { Public: [] },
          })),
        },
      ],
    });
  const check = (reducerNames) =>
    findForbiddenReducers(parseReducerNames(describe(reducerNames)), FORBIDDEN_REDUCERS);

  assert.deepEqual(check(['join_game', 'dev_place_in_load_zone', 'sync_content']), [
    'dev_place_in_load_zone',
  ]);
  // Both dev builds' reducers in one module: each is reported, in the module's order.
  assert.deepEqual(
    check(['dev_place_in_load_zone', 'join_game', 'dev_expire_tactical_window', 'sync_content']),
    ['dev_place_in_load_zone', 'dev_expire_tactical_window'],
  );
  // Exact name only: near-misses are different reducers and are not flagged.
  assert.deepEqual(
    check(['join_game', 'dev_place_in_load_zone_v2', 'place_in_load_zone', 'sync_content']),
    [],
  );
  assert.deepEqual(check(['join_game', 'sync_content']), []);
});

// ---------------------------------------------------------------------------
// findDefinitionViolations over the stdout of `spacetimedb-standalone extract-schema <wasm>`: one
// JSON object `{"V10":{"sections":[...]}}`, each section an object whose one key is its kind.
// ---------------------------------------------------------------------------

const reducer = (name) => ({
  source_name: name,
  params: { elements: [] },
  visibility: { ClientCallable: [] },
  ok_return_type: { Product: { elements: [] } },
  err_return_type: { String: [] },
});

// The kinds a clean module's definition holds, in the order the extractor prints them.
const CLEAN = [
  { Typespace: { types: [{ Product: { elements: [] } }] } },
  { Types: [] },
  { Tables: [] },
  { Reducers: [reducer('join_game'), reducer('sync_content')] },
  { Views: [] },
  { Schedules: [] },
  { LifeCycleReducers: [] },
  { ExplicitNames: { entries: [] } },
];

const extracted = (sections) => JSON.stringify({ V10: { sections } });
const withClean = (...extra) => extracted([...CLEAN, ...extra]);
// The clean sections, then one section written as raw JSON text.
const withCleanText = (sectionText) =>
  `{"V10":{"sections":[${CLEAN.map((s) => JSON.stringify(s)).join(',')},${sectionText}]}}`;
const handlers = (...names) => ({ HttpHandlers: names.map((name) => ({ source_name: name })) });
const route = (handler, path, method = { Any: [] }) => ({
  handler_function: handler,
  method,
  path,
});
const routes = (...entries) => ({ HttpRoutes: entries });
const filters = (...sql) => ({ RowLevelSecurity: sql.map((text) => ({ sql: text })) });
const submodule = (namespace, sections) => ({ namespace, module: { sections } });
const submodules = (...entries) => ({ Submodules: entries });

test('findDefinitionViolations passes a clean V10 definition, empty HTTP sections included (lpw-34.6)', () => {
  assert.deepEqual(findDefinitionViolations(extracted(CLEAN)), []);
  // The extractor ends its output with a newline, and may indent it.
  assert.deepEqual(findDefinitionViolations(`${extracted(CLEAN)}\n`), []);
  assert.deepEqual(
    findDefinitionViolations(`${JSON.stringify({ V10: { sections: CLEAN } }, null, 2)}\n`),
    [],
  );
  // Empty HTTP sections, which a build may carry (the 2.16.1 build carries none, with the
  // crate's `unstable` feature on or off), and the other kinds this check names, empty.
  assert.deepEqual(
    findDefinitionViolations(withClean({ HttpHandlers: [] }, { HttpRoutes: [] })),
    [],
  );
  assert.deepEqual(
    findDefinitionViolations(withClean({ RowLevelSecurity: [] }, { Submodules: [] })),
    [],
  );
  // Every other kind a definition holds, entries included.
  const everyKind = extracted([
    { Typespace: { types: [{ Product: { elements: [] } }] } },
    {
      Types: [{ source_name: { scope: [], source_name: 'Player' }, ty: 0, custom_ordering: false }],
    },
    {
      Tables: [
        {
          source_name: 'player',
          product_type_ref: 0,
          primary_key: [0],
          indexes: [],
          constraints: [],
          sequences: [],
          table_type: { User: [] },
          table_access: { Private: [] },
          default_values: [],
          is_event: false,
        },
      ],
    },
    { Reducers: [reducer('join_game')] },
    {
      Procedures: [
        {
          source_name: 'check_account',
          params: { elements: [] },
          return_type: { Product: { elements: [] } },
          visibility: { Private: [] },
        },
      ],
    },
    {
      Views: [
        {
          source_name: 'my_rows',
          index: 0,
          is_public: true,
          is_anonymous: false,
          params: { elements: [] },
          return_type: { Array: { Ref: 0 } },
        },
      ],
    },
    {
      Schedules: [
        {
          source_name: { none: [] },
          table_name: 'recheck_schedule',
          schedule_at_col: 1,
          function_name: 'recheck_account',
        },
      ],
    },
    { LifeCycleReducers: [{ lifecycle_spec: { Init: [] }, function_name: 'init' }] },
    { CaseConversionPolicy: { SnakeCase: [] } },
    {
      ExplicitNames: {
        entries: [{ Function: { source_name: 'join_game', canonical_name: 'join_game' } }],
      },
    },
    { ViewPrimaryKeys: [{ view_source_name: 'my_rows', columns: ['id'] }] },
    { Environment: [{ name: 'WORLD_NAME', ty: { String: [] }, optional: true }] },
    {
      Outboxes: [
        {
          table_name: 'mail_out',
          remote_reducer: 'deliver',
          target_column: 1,
          arg_columns: [2],
          on_result_reducer: { none: [] },
          signature_hash: '0f',
        },
      ],
    },
    { TableCachePolicies: [{ table_name: 'player', policy: { NoRequirement: [] } }] },
    { HttpHandlers: [] },
    { HttpRoutes: [] },
    { RowLevelSecurity: [] },
    { Submodules: [] },
  ]);
  assert.deepEqual(findDefinitionViolations(everyKind), []);
});

test('findDefinitionViolations names each HTTP handler, HTTP route and row filter (lpw-34.6)', () => {
  // Each kind, one entry: its exact line.
  assert.deepEqual(findDefinitionViolations(withClean(handlers('on_webhook'))), [
    'HTTP handler `on_webhook`',
  ]);
  assert.deepEqual(
    findDefinitionViolations(withClean(routes(route('on_webhook', '/hooks/payment')))),
    ['HTTP route `/hooks/payment` to handler `on_webhook`'],
  );
  assert.deepEqual(
    findDefinitionViolations(withClean(filters('SELECT * FROM player WHERE identity = :sender'))),
    ['row filter `SELECT * FROM player WHERE identity = :sender`'],
  );
  // Several entries in one section: a line each, in order.
  assert.deepEqual(
    findDefinitionViolations(withClean(handlers('on_alpha', 'on_beta', 'on_gamma'))),
    ['HTTP handler `on_alpha`', 'HTTP handler `on_beta`', 'HTTP handler `on_gamma`'],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        routes(route('on_alpha', '/alpha'), route('on_beta', '/beta', { Method: { Post: [] } })),
      ),
    ),
    ['HTTP route `/alpha` to handler `on_alpha`', 'HTTP route `/beta` to handler `on_beta`'],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        filters(
          'SELECT * FROM monster WHERE owner = :sender',
          'SELECT * FROM item WHERE owner = :sender',
        ),
      ),
    ),
    [
      'row filter `SELECT * FROM monster WHERE owner = :sender`',
      'row filter `SELECT * FROM item WHERE owner = :sender`',
    ],
  );
  // All three kinds among clean sections: exactly three lines, in section order; a non-empty
  // section after an empty one of the same kind still counts.
  const mixed = extracted([
    { Typespace: { types: [] } },
    filters('SELECT * FROM config'),
    { Tables: [] },
    { HttpHandlers: [] },
    routes(route('on_ping', '/ping', { Method: { Get: [] } })),
    { Reducers: [reducer('join_game')] },
    handlers('on_ping'),
    { Views: [] },
    { HttpRoutes: [] },
  ]);
  assert.deepEqual(findDefinitionViolations(mixed), [
    'row filter `SELECT * FROM config`',
    'HTTP route `/ping` to handler `on_ping`',
    'HTTP handler `on_ping`',
  ]);
  // Two sections of each kind: every section is read.
  const twice = extracted([
    filters('SELECT * FROM config'),
    routes(route('on_first', '/first')),
    handlers('on_first'),
    { Reducers: [reducer('join_game')] },
    filters('SELECT * FROM world_access'),
    routes(route('on_second', '/second')),
    handlers('on_second'),
  ]);
  assert.deepEqual(findDefinitionViolations(twice), [
    'row filter `SELECT * FROM config`',
    'HTTP route `/first` to handler `on_first`',
    'HTTP handler `on_first`',
    'row filter `SELECT * FROM world_access`',
    'HTTP route `/second` to handler `on_second`',
    'HTTP handler `on_second`',
  ]);
});

const procedure = (name) => ({
  source_name: name,
  params: { elements: [] },
  return_type: { Product: { elements: [] } },
  visibility: { ClientCallable: [] },
});
const procedures = (...names) => ({ Procedures: names.map(procedure) });
const schedule = (table, fn) => ({
  source_name: { none: [] },
  table_name: table,
  schedule_at_col: 1,
  function_name: fn,
});
const schedules = (...pairs) => ({ Schedules: pairs.map(([table, fn]) => schedule(table, fn)) });

// The module's schedules, `table_name -> function_name`.
const MODULE_SCHEDULES = [
  ['guest_claim_reaper_schedule', 'guest_claim_reaper'],
  ['account_deletion_reaper_schedule', 'account_deletion_reaper'],
  ['trade_session_reaper_schedule', 'trade_session_reaper'],
  ['playtest_reaper_schedule', 'playtest_reaper'],
  ['export_bundle_reaper_schedule', 'export_bundle_reaper'],
  ['battle_summary_reaper_schedule', 'battle_summary_reaper'],
  ['tactical_deadline_sched', 'tactical_deadline_fire'],
  ['tactical_advance_sched', 'tactical_advance'],
  ['battle_gc_sched', 'battle_gc'],
  ['movement_tick_schedule', 'movement_tick'],
  ['mr_heartbeat_schedule', 'mr_heartbeat'],
  ['battle_challenge_reaper_schedule', 'battle_challenge_reaper'],
  ['trade_offer_reaper_schedule', 'trade_offer_reaper'],
  ['recheck_schedule', 'recheck_account'],
  ['host_check_schedule', 'host_account_check'],
];

// The module's procedures.
const MODULE_PROCEDURES = [
  'check_account',
  'check_account_for',
  'recheck_account',
  'host_account_check',
];

test('findDefinitionViolations passes the four procedures and every schedule of the module (lpw-23.9)', () => {
  assert.equal(
    MODULE_SCHEDULES.length,
    15,
    "fixture: the 13 reapers and ticks, the re-check and the host's check",
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(procedures(...MODULE_PROCEDURES), schedules(...MODULE_SCHEDULES)),
    ),
    [],
  );
  // Each one alone, and in a submodule.
  for (const name of MODULE_PROCEDURES) {
    assert.deepEqual(findDefinitionViolations(withClean(procedures(name))), [], name);
    assert.deepEqual(
      findDefinitionViolations(withClean(submodules(submodule('inner', [procedures(name)])))),
      [],
      `${name} in a submodule`,
    );
  }
  for (const pair of MODULE_SCHEDULES) {
    assert.deepEqual(findDefinitionViolations(withClean(schedules(pair))), [], pair.join(' -> '));
  }
});

test('findDefinitionViolations does not ask for an allowed procedure or schedule (lpw-23.9)', () => {
  // CLEAN carries no Procedures section and an empty Schedules section.
  assert.deepEqual(findDefinitionViolations(extracted(CLEAN)), []);
  assert.deepEqual(findDefinitionViolations(withClean(procedures('check_account'))), []);
  assert.deepEqual(findDefinitionViolations(withClean(procedures())), []);
  assert.deepEqual(
    findDefinitionViolations(withClean(schedules(['recheck_schedule', 'recheck_account']))),
    [],
  );
});

test('findDefinitionViolations names a procedure the module does not declare (lpw-23.9)', () => {
  assert.deepEqual(findDefinitionViolations(withClean(procedures('fetch_rates'))), [
    'procedure `fetch_rates`',
  ]);
  // Near misses of an allowed name are refused too.
  for (const name of [
    'check_accounts',
    'Check_account',
    'recheck_account_now',
    'check_account_fo',
  ]) {
    assert.deepEqual(
      findDefinitionViolations(withClean(procedures(name))),
      [`procedure \`${name}\``],
      name,
    );
  }
  // Among the allowed ones: only the extra is named.
  assert.deepEqual(
    findDefinitionViolations(
      withClean(procedures('check_account', 'fetch_rates', 'recheck_account', 'sync_remote')),
    ),
    ['procedure `fetch_rates`', 'procedure `sync_remote`'],
  );
  assert.deepEqual(
    findDefinitionViolations(withClean(submodules(submodule('payments', [procedures('charge')])))),
    ['submodule `payments`: procedure `charge`'],
  );
});

test('findDefinitionViolations names a schedule the module does not declare, or one re-pointed (lpw-23.9)', () => {
  assert.deepEqual(
    findDefinitionViolations(withClean(schedules(['battle_timer', 'tick_battle']))),
    ['schedule `battle_timer` to `tick_battle`'],
  );
  // A known table pointed at another function, an allowed function behind another table.
  assert.deepEqual(
    findDefinitionViolations(withClean(schedules(['recheck_schedule', 'check_account']))),
    ['schedule `recheck_schedule` to `check_account`'],
  );
  assert.deepEqual(
    findDefinitionViolations(withClean(schedules(['movement_tick_schedule', 'mr_heartbeat']))),
    ['schedule `movement_tick_schedule` to `mr_heartbeat`'],
  );
  assert.deepEqual(
    findDefinitionViolations(withClean(schedules(['extra_schedule', 'recheck_account']))),
    ['schedule `extra_schedule` to `recheck_account`'],
  );
  // Among the module's: only the extra and the re-pointed are named.
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        schedules(
          ...MODULE_SCHEDULES,
          ['battle_timer', 'tick_battle'],
          ['battle_gc_sched', 'movement_tick'],
        ),
      ),
    ),
    ['schedule `battle_timer` to `tick_battle`', 'schedule `battle_gc_sched` to `movement_tick`'],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(submodules(submodule('timers', [schedules(['recheck_schedule', 'tick_battle'])]))),
    ),
    ['submodule `timers`: schedule `recheck_schedule` to `tick_battle`'],
  );
});

test('the definition check allows exactly the four procedures (lpw-43.2)', () => {
  assert.deepEqual([...ALLOWED_PROCEDURES].sort(), [
    'check_account',
    'check_account_for',
    'host_account_check',
    'recheck_account',
  ]);
});

test('the definition check allows exactly the module schedules, the host check among them (lpw-43.2) (rb-142)', () => {
  assert.deepEqual(ALLOWED_SCHEDULES, {
    guest_claim_reaper_schedule: 'guest_claim_reaper',
    account_deletion_reaper_schedule: 'account_deletion_reaper',
    trade_session_reaper_schedule: 'trade_session_reaper',
    playtest_reaper_schedule: 'playtest_reaper',
    export_bundle_reaper_schedule: 'export_bundle_reaper',
    battle_summary_reaper_schedule: 'battle_summary_reaper',
    tactical_deadline_sched: 'tactical_deadline_fire',
    tactical_advance_sched: 'tactical_advance',
    battle_gc_sched: 'battle_gc',
    movement_tick_schedule: 'movement_tick',
    mr_heartbeat_schedule: 'mr_heartbeat',
    battle_challenge_reaper_schedule: 'battle_challenge_reaper',
    trade_offer_reaper_schedule: 'trade_offer_reaper',
    recheck_schedule: 'recheck_account',
    host_check_schedule: 'host_account_check',
  });
});

test('rb-142 C1.2 refuses a module definition that still schedules pvp_deadline_schedule', () => {
  const pair = ['pvp_deadline_schedule', 'pvp_deadline_reaper'];
  assert.deepEqual(findDefinitionViolations(withClean(schedules(pair))), [
    'schedule `pvp_deadline_schedule` to `pvp_deadline_reaper`',
  ]);
  assert.deepEqual(
    findDefinitionViolations(withClean(submodules(submodule('inner', [schedules(pair)])))),
    ['submodule `inner`: schedule `pvp_deadline_schedule` to `pvp_deadline_reaper`'],
  );
  // Positive control: the module's own schedules beside it pass, only the pvp pair is named.
  assert.deepEqual(findDefinitionViolations(withClean(schedules(...MODULE_SCHEDULES, pair))), [
    'schedule `pvp_deadline_schedule` to `pvp_deadline_reaper`',
  ]);
});

// The gated schema baseline (kept equal to the module source by the battle-schema-snapshot eval).
test('rb-142 C1.2 ALLOWED_SCHEDULES is exactly the scheduled tables of the module schema baseline', () => {
  const baseline = JSON.parse(
    readFileSync(new URL('../evals/baselines/table-schemas.json', import.meta.url), 'utf8'),
  );
  const found = Object.fromEntries(
    Object.entries(baseline)
      .filter(([, table]) => typeof table?.scheduled === 'string')
      .map(([accessor, table]) => [accessor, table.scheduled]),
  );
  assert.equal(Object.keys(found).length, 15, JSON.stringify(found));
  assert.deepEqual(found, ALLOWED_SCHEDULES);
});

test('findDefinitionViolations passes the procedure host_account_check, alone and in a submodule (lpw-43.2)', () => {
  assert.deepEqual(findDefinitionViolations(withClean(procedures('host_account_check'))), []);
  assert.deepEqual(
    findDefinitionViolations(
      withClean(submodules(submodule('inner', [procedures('host_account_check')]))),
    ),
    [],
  );
});

test('findDefinitionViolations names a near miss of host_account_check, beside the allowed name (lpw-43.2)', () => {
  // The allowed name passes in the same section; each near miss is named alone.
  for (const name of [
    'host_account_check_for',
    'host_account_checks',
    'Host_account_check',
    'host_check_account',
    'host_account_chec',
  ]) {
    assert.deepEqual(
      findDefinitionViolations(withClean(procedures('host_account_check', name))),
      [`procedure \`${name}\``],
      name,
    );
  }
});

test('findDefinitionViolations passes host_check_schedule to host_account_check, alone and in a submodule (lpw-43.2)', () => {
  assert.deepEqual(
    findDefinitionViolations(withClean(schedules(['host_check_schedule', 'host_account_check']))),
    [],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        submodules(submodule('timers', [schedules(['host_check_schedule', 'host_account_check'])])),
      ),
    ),
    [],
  );
});

test('findDefinitionViolations names host_check_schedule re-pointed, or host_account_check behind another table (lpw-43.2)', () => {
  // The allowed pair passes in the same section; each re-pointed pair is its one line.
  for (const [table, fn] of [
    ['host_check_schedule', 'recheck_account'],
    ['recheck_schedule', 'host_account_check'],
    ['host_check_schedule', 'host_account_check_for'],
    ['host_check_schedules', 'host_account_check'],
  ]) {
    assert.deepEqual(
      findDefinitionViolations(
        withClean(schedules(['host_check_schedule', 'host_account_check'], [table, fn])),
      ),
      [`schedule \`${table}\` to \`${fn}\``],
      `${table} -> ${fn}`,
    );
    assert.deepEqual(
      findDefinitionViolations(
        withClean(
          submodules(
            submodule('timers', [
              schedules(['host_check_schedule', 'host_account_check'], [table, fn]),
            ]),
          ),
        ),
      ),
      [`submodule \`timers\`: schedule \`${table}\` to \`${fn}\``],
      `${table} -> ${fn} in a submodule`,
    );
  }
});

test('findDefinitionViolations finds a handler, route or filter inside a submodule (lpw-34.6)', () => {
  assert.deepEqual(
    findDefinitionViolations(
      withClean(submodules(submodule('payments', [handlers('on_callback')]))),
    ),
    ['submodule `payments`: HTTP handler `on_callback`'],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(submodules(submodule('payments', [routes(route('on_callback', '/callback'))]))),
    ),
    ['submodule `payments`: HTTP route `/callback` to handler `on_callback`'],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        submodules(submodule('ledger', [filters('SELECT * FROM entry WHERE owner = :sender')])),
      ),
    ),
    ['submodule `ledger`: row filter `SELECT * FROM entry WHERE owner = :sender`'],
  );
  // Nested: every namespace, outermost first, at any depth.
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        submodules(
          submodule('outer', [
            submodules(submodule('inner', [filters('SELECT * FROM secret_note')])),
          ]),
        ),
      ),
    ),
    ['submodule `outer`: submodule `inner`: row filter `SELECT * FROM secret_note`'],
  );
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        submodules(
          submodule('a', [
            submodules(submodule('b', [submodules(submodule('c', [handlers('on_deep')]))])),
          ]),
        ),
      ),
    ),
    ['submodule `a`: submodule `b`: submodule `c`: HTTP handler `on_deep`'],
  );
  // A clean submodule names nothing, whether or not it declares reducers of its own.
  assert.deepEqual(findDefinitionViolations(withClean(submodules(submodule('tools', CLEAN)))), []);
  assert.deepEqual(
    findDefinitionViolations(
      withClean(submodules(submodule('tools', [{ Tables: [] }, { HttpHandlers: [] }]))),
    ),
    [],
  );
  // A submodule's lines sit in place between the outer sections' lines.
  assert.deepEqual(
    findDefinitionViolations(
      extracted([
        handlers('on_before'),
        submodules(submodule('payments', [handlers('on_inside')])),
        ...CLEAN,
        handlers('on_after'),
      ]),
    ),
    [
      'HTTP handler `on_before`',
      'submodule `payments`: HTTP handler `on_inside`',
      'HTTP handler `on_after`',
    ],
  );
  // Two submodules in one section, the first with its own lines around a nested one.
  assert.deepEqual(
    findDefinitionViolations(
      withClean(
        submodules(
          submodule('one', [
            handlers('on_one'),
            submodules(submodule('two', [routes(route('on_two', '/two'))])),
            filters('SELECT * FROM one_row'),
          ]),
          submodule('three', [filters('SELECT * FROM three_row')]),
        ),
      ),
    ),
    [
      'submodule `one`: HTTP handler `on_one`',
      'submodule `one`: submodule `two`: HTTP route `/two` to handler `on_two`',
      'submodule `one`: row filter `SELECT * FROM one_row`',
      'submodule `three`: row filter `SELECT * FROM three_row`',
    ],
  );
});

test('findDefinitionViolations refuses a section kind it does not know (lpw-34.6)', () => {
  assert.deepEqual(findDefinitionViolations(withClean({ SomethingNew: [] })), [
    'unknown section kind `SomethingNew`',
  ]);
  // Whatever its payload.
  assert.deepEqual(findDefinitionViolations(withClean({ Webhooks: { routes: ['/hook'] } })), [
    'unknown section kind `Webhooks`',
  ]);
  // In section order among the other lines.
  assert.deepEqual(
    findDefinitionViolations(
      extracted([
        handlers('on_first'),
        ...CLEAN,
        { SomethingNew: [] },
        filters('SELECT * FROM config'),
      ]),
    ),
    [
      'HTTP handler `on_first`',
      'unknown section kind `SomethingNew`',
      'row filter `SELECT * FROM config`',
    ],
  );
  // Inside a submodule, under its namespace.
  assert.deepEqual(
    findDefinitionViolations(withClean(submodules(submodule('payments', [{ SomethingNew: [] }])))),
    ['submodule `payments`: unknown section kind `SomethingNew`'],
  );
  // A kind is known by its exact spelling, never by a name every object inherits.
  for (const kind of [
    'httpHandlers',
    'HTTPHandlers',
    'Http_Handlers',
    'Reducer',
    'tables',
    'constructor',
    'toString',
    'hasOwnProperty',
    '__proto__',
  ]) {
    assert.deepEqual(
      findDefinitionViolations(withCleanText(`{${JSON.stringify(kind)}:[]}`)),
      [`unknown section kind \`${kind}\``],
      kind,
    );
  }
});

test('findDefinitionViolations throws on output it cannot use (lpw-34.6)', () => {
  const withoutReducers = CLEAN.filter((s) => !Object.hasOwn(s, 'Reducers'));
  const noSections = (namespace) => ({ namespace, module: { sections: [] } });
  const cases = [
    // Not a definition at all.
    ['empty output', ''],
    ['whitespace only', ' \n\t\n'],
    ['not JSON', 'error: the module did not load'],
    ['truncated JSON', extracted(CLEAN).slice(0, -2)],
    ['a JSON array', JSON.stringify([{ V10: { sections: CLEAN } }])],
    ['JSON null', 'null'],
    ['a JSON number', '10'],
    ['a JSON string holding a definition', JSON.stringify(extracted(CLEAN))],
    // An object, but not one whose only key is V10.
    ['an empty object', '{}'],
    ['a V9 definition', JSON.stringify({ V9: { sections: CLEAN } })],
    ['V10 beside another key', JSON.stringify({ V10: { sections: CLEAN }, V9: {} })],
    // V10.sections not an array.
    ['V10 null', '{"V10":null}'],
    ['V10 with no sections', '{"V10":{}}'],
    [
      'sections an object',
      JSON.stringify({ V10: { sections: { Reducers: [reducer('join_game')] } } }),
    ],
    ['sections a string', JSON.stringify({ V10: { sections: 'Reducers' } })],
    ['sections null', '{"V10":{"sections":null}}'],
    // A section that is not an object with exactly one key.
    ['a null section', extracted([...CLEAN, null])],
    ['a string section', extracted([...CLEAN, 'HttpHandlers'])],
    ['a number section', extracted([...CLEAN, 7])],
    ['an empty array section', extracted([...CLEAN, []])],
    ['a one-element array section', extracted([...CLEAN, [handlers('on_webhook')]])],
    ['a section with no key', extracted([...CLEAN, {}])],
    [
      'a section with two keys, one a handler',
      extracted([...CLEAN, { Tables: [], HttpHandlers: [{ source_name: 'on_webhook' }] }]),
    ],
    // An HTTP handler, HTTP route, row filter or submodule payload that is not an array.
    ['an HttpHandlers object', withClean({ HttpHandlers: { source_name: 'on_webhook' } })],
    ['an HttpHandlers null', withClean({ HttpHandlers: null })],
    ['an HttpRoutes object', withClean({ HttpRoutes: route('on_webhook', '/hook') })],
    ['an HttpRoutes string', withClean({ HttpRoutes: '/hook' })],
    ['a RowLevelSecurity object', withClean({ RowLevelSecurity: { sql: 'SELECT * FROM player' } })],
    ['a RowLevelSecurity string', withClean({ RowLevelSecurity: 'SELECT * FROM player' })],
    ['a Submodules object', withClean({ Submodules: submodule('payments', []) })],
    ['a Submodules null', withClean({ Submodules: null })],
    // A submodule entry without a string namespace or an array of sections.
    ['a null submodule entry', withClean(submodules(null))],
    ['a submodule with no namespace', withClean(submodules({ module: { sections: [] } }))],
    ['a submodule with a numeric namespace', withClean(submodules(noSections(7)))],
    ['a submodule with a null namespace', withClean(submodules(noSections(null)))],
    ['a submodule with no module', withClean(submodules({ namespace: 'payments' }))],
    [
      'a submodule with a null module',
      withClean(submodules({ namespace: 'payments', module: null })),
    ],
    [
      'a submodule whose module has no sections',
      withClean(submodules({ namespace: 'payments', module: {} })),
    ],
    [
      'a submodule whose sections are an object',
      withClean(submodules({ namespace: 'payments', module: { sections: { HttpHandlers: [] } } })),
    ],
    // The same faults inside a submodule.
    [
      'a section with two keys in a submodule',
      withClean(submodules(submodule('payments', [{ Tables: [], HttpHandlers: [] }]))),
    ],
    [
      'an HttpHandlers object in a submodule',
      withClean(submodules(submodule('payments', [{ HttpHandlers: {} }]))),
    ],
    [
      'a submodule with no namespace in a submodule',
      withClean(submodules(submodule('payments', [submodules({ module: { sections: [] } })]))),
    ],
    // No reducer at the top level: the extraction did not read the module.
    ['no sections', extracted([])],
    ['no Reducers section', extracted(withoutReducers)],
    ['an empty Reducers section', extracted([...withoutReducers, { Reducers: [] }])],
    [
      'a Reducers section that is not an array',
      extracted([...withoutReducers, { Reducers: { source_name: 'join_game' } }]),
    ],
    [
      'reducers only inside a submodule',
      extracted([
        ...withoutReducers,
        submodules(submodule('payments', [{ Reducers: [reducer('join_game')] }])),
      ]),
    ],
  ];
  for (const [label, output] of cases) {
    assert.throws(() => findDefinitionViolations(output), Error, label);
  }
});

// ---------------------------------------------------------------------------
// The host calls a built module imports, as `WebAssembly.Module.imports` lists them.
// ---------------------------------------------------------------------------

const SCHEDULE_IMMEDIATE = 'volatile_nonatomic_schedule_immediate';
const importOf = (module, name, kind = 'function') => ({ module, name, kind });
const refusalLine = (module, name) => `host call \`${name}\` from \`${module}\``;

// The imports of the shipped module's default build, in its order.
const SHIPPED_IMPORTS = [
  importOf('spacetime_10.0', 'index_id_from_name'),
  importOf('spacetime_10.0', 'bytes_sink_write'),
  importOf('spacetime_10.1', 'bytes_source_remaining_length'),
  importOf('spacetime_10.0', 'bytes_source_read'),
  importOf('spacetime_10.2', 'get_jwt'),
  importOf('spacetime_10.0', 'table_id_from_name'),
  importOf('spacetime_10.0', 'identity'),
  importOf('spacetime_10.0', 'datastore_insert_bsatn'),
  importOf('spacetime_10.0', 'datastore_update_bsatn'),
  importOf('spacetime_10.0', 'datastore_table_row_count'),
  importOf('spacetime_10.0', 'console_log'),
  importOf('spacetime_10.0', 'datastore_table_scan_bsatn'),
  importOf('spacetime_10.4', 'datastore_index_scan_point_bsatn'),
  importOf('spacetime_10.0', 'datastore_index_scan_range_bsatn'),
  importOf('spacetime_10.4', 'datastore_delete_by_index_scan_point_bsatn'),
  importOf('spacetime_10.0', 'row_iter_bsatn_advance'),
  importOf('spacetime_10.0', 'row_iter_bsatn_close'),
];

test('the forbidden host imports are exactly volatile_nonatomic_schedule_immediate rb-161', () => {
  assert.deepEqual(FORBIDDEN_HOST_IMPORTS, ['volatile_nonatomic_schedule_immediate']);
});

test('findImportViolations passes no imports and the shipped module imports rb-161', () => {
  assert.equal(SHIPPED_IMPORTS.length, 17, 'fixture: the shipped build imports 17 host calls');
  assert.deepEqual(findImportViolations([]), []);
  assert.deepEqual(findImportViolations(SHIPPED_IMPORTS), []);
});

test('findImportViolations names the forbidden import from any module and of any kind rb-161', () => {
  for (const module of ['spacetime_10.0', 'spacetime_10.99', 'env', '']) {
    assert.deepEqual(
      findImportViolations([importOf(module, SCHEDULE_IMMEDIATE)]),
      [refusalLine(module, SCHEDULE_IMMEDIATE)],
      `module ${JSON.stringify(module)}`,
    );
  }
  for (const kind of ['function', 'memory', 'table', 'global']) {
    assert.deepEqual(
      findImportViolations([importOf('spacetime_10.0', SCHEDULE_IMMEDIATE, kind)]),
      [refusalLine('spacetime_10.0', SCHEDULE_IMMEDIATE)],
      `kind ${kind}`,
    );
  }
});

test('findImportViolations names the forbidden import among the shipped ones in the exact line rb-161', () => {
  const mixed = [
    ...SHIPPED_IMPORTS.slice(0, 9),
    importOf('spacetime_10.0', SCHEDULE_IMMEDIATE),
    ...SHIPPED_IMPORTS.slice(9),
  ];
  const lines = findImportViolations(mixed);
  assert.deepEqual(lines, [
    'host call `volatile_nonatomic_schedule_immediate` from `spacetime_10.0`',
  ]);
  assert.ok(lines[0].includes(SCHEDULE_IMMEDIATE) && lines[0].includes('spacetime_10.0'));
});

test('findImportViolations gives one line per forbidden import, in input order rb-161', () => {
  assert.deepEqual(
    findImportViolations([
      importOf('spacetime_10.0', SCHEDULE_IMMEDIATE),
      importOf('spacetime_10.0', 'console_log'),
      importOf('spacetime_10.3', SCHEDULE_IMMEDIATE),
    ]),
    [
      refusalLine('spacetime_10.0', SCHEDULE_IMMEDIATE),
      refusalLine('spacetime_10.3', SCHEDULE_IMMEDIATE),
    ],
  );
});

test('findImportViolations matches the forbidden name exactly, never a near miss rb-161', () => {
  const nul = String.fromCharCode(0);
  const nearMisses = [
    importOf('spacetime_10.0', `${SCHEDULE_IMMEDIATE}_v2`),
    importOf('spacetime_10.0', `x${SCHEDULE_IMMEDIATE}`),
    importOf('spacetime_10.0', SCHEDULE_IMMEDIATE.toUpperCase()),
    importOf('spacetime_10.0', `${SCHEDULE_IMMEDIATE}${nul}`),
    importOf('spacetime_10.0', 'schedule_immediate'),
    importOf(SCHEDULE_IMMEDIATE, 'console_log'),
    importOf('spacetime_10.0', 'toString'),
    importOf('spacetime_10.0', '__proto__'),
    importOf('spacetime_10.0', 'constructor'),
  ];
  for (const entry of nearMisses) {
    assert.deepEqual(findImportViolations([entry]), [], JSON.stringify(entry));
  }
  assert.deepEqual(findImportViolations(nearMisses), [], 'all near misses together');
});

test('findImportViolations throws when the imports are not an array rb-161', () => {
  for (const bad of [null, undefined, {}, SCHEDULE_IMMEDIATE]) {
    assert.throws(() => findImportViolations(bad), Error, JSON.stringify(bad) ?? 'undefined');
  }
});

// --- hand-assembled wasm: the 8-byte header, then sections (id byte, LEB128 size, payload).

function uleb(n) {
  const out = [];
  let rest = n;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    out.push(byte);
  } while (rest !== 0);
  return Buffer.from(out);
}

const nameField = (text) => {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([uleb(bytes.length), bytes]);
};

const section = (id, payload) => {
  const body = Buffer.from(payload);
  return Buffer.concat([Buffer.from([id]), uleb(body.length), body]);
};

const HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const moduleOf = (...sections) => new WebAssembly.Module(Buffer.concat([HEADER, ...sections]));
// One `() -> ()` function type.
const VOID_TYPE = section(1, [0x01, 0x60, 0x00, 0x00]);
// One function import of that type per `[module, name]` pair.
const importsSection = (...pairs) =>
  section(
    2,
    Buffer.concat([
      uleb(pairs.length),
      ...pairs.map(([module, name]) =>
        Buffer.concat([nameField(module), nameField(name), Buffer.from([0x00, 0x00])]),
      ),
    ]),
  );

test('findModuleImportViolations names the forbidden import a compiled module declares rb-161', () => {
  const module = moduleOf(VOID_TYPE, importsSection(['spacetime_10.0', SCHEDULE_IMMEDIATE]));
  assert.deepEqual(findModuleImportViolations(module), [
    'host call `volatile_nonatomic_schedule_immediate` from `spacetime_10.0`',
  ]);
});

test('findModuleImportViolations passes a compiled module importing only console_log rb-161', () => {
  const module = moduleOf(VOID_TYPE, importsSection(['spacetime_10.0', 'console_log']));
  assert.deepEqual(findModuleImportViolations(module), []);
});

test('findModuleImportViolations passes a header-only module rb-161', () => {
  assert.deepEqual(findModuleImportViolations(moduleOf()), []);
});

test('findModuleImportViolations passes a module that exports a function of the forbidden name rb-161', () => {
  const module = moduleOf(
    VOID_TYPE,
    section(3, [0x01, 0x00]),
    section(7, Buffer.concat([uleb(1), nameField(SCHEDULE_IMMEDIATE), Buffer.from([0x00, 0x00])])),
    section(10, [0x01, 0x02, 0x00, 0x0b]),
  );
  assert.deepEqual(WebAssembly.Module.exports(module), [
    { name: SCHEDULE_IMMEDIATE, kind: 'function' },
  ]);
  assert.deepEqual(findModuleImportViolations(module), []);
});

test('findModuleImportViolations passes a module whose custom section holds the forbidden name rb-161', () => {
  const module = moduleOf(
    section(0, Buffer.concat([nameField('fixture.note'), Buffer.from(SCHEDULE_IMMEDIATE, 'utf8')])),
  );
  assert.deepEqual(findModuleImportViolations(module), []);
});
