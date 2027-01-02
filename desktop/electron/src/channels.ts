// The IPC channels between the preloads and the main process: one per bridge function the main
// process answers, one it only listens on, and two it sends on.

export const OPEN_WORLD_CHANNEL = 'mr:open-world';
export const OPEN_EXTERNAL_CHANNEL = 'mr:open-external';
export const SAVE_FILE_CHANNEL = 'mr:save-file';
export const WORLDS_LIST_CHANNEL = 'mr:worlds-list';
export const WORLDS_CREATE_CHANNEL = 'mr:worlds-create';
export const WORLDS_OPEN_CHANNEL = 'mr:worlds-open';
export const WORLDS_REMOVE_CHANNEL = 'mr:worlds-remove';
export const WORLDS_TELEMETRY_CHANNEL = 'mr:worlds-telemetry';
export const FRIENDS_HOSTED_CHANNEL = 'mr:friends-hosted';
export const FRIENDS_STATUS_CHANNEL = 'mr:friends-status';
export const FRIENDS_OPEN_CHANNEL = 'mr:friends-open';
export const FRIENDS_CLOSE_CHANNEL = 'mr:friends-close';
export const FRIENDS_COPY_CHANNEL = 'mr:friends-copy-invite';
export const FRIENDS_SHOW_GAME_CHANNEL = 'mr:friends-show-game';
export const OFFICIAL_OFFERED_CHANNEL = 'mr:official-offered';
export const OFFICIAL_OPEN_CHANNEL = 'mr:official-open';
export const MESSAGE_NEXT_CHANNEL = 'mr:message-next';
export const ACCOUNT_TOKEN_CHANNEL = 'mr:account-token';
export const WORLD_TICKET_CHANNEL = 'mr:world-ticket';
/** The game page's alone: Steam's on-screen keyboard over one of its fields. */
export const SHOW_KEYBOARD_CHANNEL = 'mr:show-keyboard';
/** The same for the launcher page alone. */
export const LAUNCHER_KEYBOARD_CHANNEL = 'mr:launcher-keyboard';
/** The game page's preload to the main process: the player's settings (./settings). Nothing answers
 *  on it. */
export const PLAYER_SETTINGS_CHANNEL = 'mr:player-settings';
/** Main process to launcher page: another message is held for the player. Nothing answers on it. */
export const MESSAGE_HELD_CHANNEL = 'mr:message-held';
/** Main process to page: Steam's overlay opened (`true`) or closed. Nothing answers on it. */
export const OVERLAY_CHANNEL = 'mr:overlay';
