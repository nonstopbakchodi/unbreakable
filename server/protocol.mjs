// UNBREAKABLE — shared multiplayer protocol constants.
// A HANI STUDIOS GAME. Original code, no third-party assets.
// Both the server and (a copy of) the client use these exact values.
// Bump PROTOCOL_VERSION whenever a message shape changes incompatibly;
// the server rejects mismatched clients instead of desyncing silently.

export const PROTOCOL_VERSION = 2;
export const GAME_VERSION = "2.1.0-same-match";

export const MODES = Object.freeze({
  duel:  { label: "1v1 Duel",          teams: 2, teamSize: 1, maxPlayers: 2,  defaultScoreLimit: 7,  defaultDurationSec: 300 },
  duo:   { label: "2v2 Duo Battle",    teams: 2, teamSize: 2, maxPlayers: 4,  defaultScoreLimit: 15, defaultDurationSec: 420 },
  trio:  { label: "3v3 Trio Battle",   teams: 2, teamSize: 3, maxPlayers: 6,  defaultScoreLimit: 20, defaultDurationSec: 480 },
  squad: { label: "4v4 Squad Battle",  teams: 2, teamSize: 4, maxPlayers: 8,  defaultScoreLimit: 25, defaultDurationSec: 540 },
  comp:  { label: "5v5 Competitive",   teams: 2, teamSize: 5, maxPlayers: 10, defaultScoreLimit: 30, defaultDurationSec: 600 },
  tdm:   { label: "6v6 Team Deathmatch", teams: 2, teamSize: 6, maxPlayers: 12, defaultScoreLimit: 40, defaultDurationSec: 600 },
  ffa:   { label: "Free For All",      teams: 0, teamSize: 0, maxPlayers: 12, defaultScoreLimit: 20, defaultDurationSec: 480 },
  custom:{ label: "Custom Private Room", teams: 2, teamSize: 6, maxPlayers: 12, defaultScoreLimit: 25, defaultDurationSec: 540 },
});

export const MAPS = Object.freeze(["iron-district", "neon-city", "frost-station", "sunstone", "crimson-dojo", "sky-terminal", "abandoned-metro", "phoenix-island"]);

// Server-authoritative weapon table. The client may *request* a shot;
// only the server decides damage, cooldown, range and score.
// Names/stats are original fictional equipment (see master prompt §10).
export const WEAPONS = Object.freeze({
  vortex:  { label: "Vortex Rifle",  damage: 16, cooldownMs: 115, range: 90, mag: 30 },
  phantom: { label: "Phantom SMG",   damage: 11, cooldownMs: 68,  range: 55, mag: 36 },
  nova:    { label: "Nova Scatter",  damage: 9,  cooldownMs: 780, range: 26, mag: 6, pellets: 7 },
  melee:   { label: "Pulse Blade",   damage: 55, cooldownMs: 450, range: 2.6, mag: Infinity },
});

export const LIMITS = Object.freeze({
  maxPayloadBytes: 64 * 1024,      // voice SDP offers are the biggest legit message
  maxMessagesPerSecond: 90,        // input at 30 Hz + shots + voice signals fits easily
  inputHz: 30,                     // client sends movement input at most this often
  snapshotHz: 20,                  // server broadcasts world snapshots this often
  maxSpeed: 9.5,                   // m/s, sprint + slide margin; server clamps beyond this
  mapHalfExtent: 46,               // playable square is [-46, 46] on x/z (Iron District)
  maxHeight: 14,
  respawnMs: 3000,
  reconnectGraceMs: 60_000,
  roomIdleMs: 10 * 60_000,         // empty/idle rooms are reaped
  nameMaxLength: 14,
});

export const CLIENT_MESSAGES = Object.freeze([
  "hello", "create", "join", "quickplay", "ready", "team", "settings",
  "start", "rematch", "input", "shoot", "reload", "chat", "ping-marker",
  "assign-team", "add-bot", "remove-bot", "bots", "started-ack",
  "voice-signal", "leave", "reconnect", "spectate",
]);

export const SERVER_MESSAGES = Object.freeze([
  "welcome", "room", "snapshot", "event", "error", "voice-signal", "pong-app",
]);

export function sanitizeName(raw) {
  const cleaned = String(raw ?? "").replace(/[^\p{L}\p{N} _.-]/gu, "").trim().slice(0, LIMITS.nameMaxLength);
  return cleaned || "PLAYER";
}

export function isValidMode(mode) { return Object.hasOwn(MODES, mode); }
export function isValidMap(map) { return MAPS.includes(map); }
export function isValidWeapon(w) { return Object.hasOwn(WEAPONS, w); }

// 5-digit numeric room code, Non Stop Bakchodi style: easy to tell a friend.
export function makeRoomCode(randomInt) {
  return String(10000 + randomInt(90000)); // 10000-99999, always 5 digits
}
export function normalizeRoomCode(raw) {
  return String(raw ?? "").replace(/[^0-9]/g, "").slice(0, 5);
}
