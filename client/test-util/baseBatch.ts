// client/test-util/baseBatch.ts — shared TEST helper (never production code).
//
// The base batch `connect()` subscribes on a build of a target that is not a world, in issue
// order. Written by hand, and imports nothing from client/src: a list read from the product would
// compare the batch with itself. A slice that adds or drops a base subscription edits it here.
// The owner test is `net/connection.test.ts` › "ts-4.4 the subscription batch is exactly the
// hand-written base list".

/** The queries of that batch for the player whose identity hex is `hex`, in issue order. */
export function baseBatchQueries(hex: string): string[] {
  const whole = (tables: string[]): string[] => tables.map((table) => `SELECT * FROM ${table}`);
  return [
    ...whole([
      'player',
      'my_monster_pub',
      'species_row',
      'my_battle',
      'skill_row',
      'my_inventory',
      'item_row',
      'evolution_path',
      'my_conversation',
      'my_player_quest',
      'heal_location_row',
      'npc',
      'zone_def',
      'shop_row',
      'shop_item_row',
      'my_wallet',
      'battle_challenge',
    ]),
    // `profile` is read as the leaderboard_top members (a join) plus the own row.
    'SELECT profile.* FROM profile JOIN leaderboard_top ON profile.identity = leaderboard_top.identity',
    `SELECT * FROM profile WHERE identity = 0x${hex}`,
    ...whole([
      'my_account',
      'my_export_bundle',
      'my_pending_evolution_notices',
      'my_tactical_battle',
      'my_battle_units',
      'my_battle_queue',
      'my_battle_deploy',
      'my_battle_clock',
      'my_battle_events',
      'my_formation',
      'my_trade_session',
    ]),
  ];
}
