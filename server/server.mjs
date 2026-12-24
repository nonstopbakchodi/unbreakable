// UNBREAKABLE — authoritative multiplayer + voice-signaling server.
// A HANI STUDIOS GAME · Created by Hani Kesharwani
//
// Zero dependencies: Node.js >= 20 standard library only (http + crypto).
// WebSocket (RFC 6455) is implemented here so `node server.mjs` just runs —
// no npm install, no paid service. Voice AUDIO never passes through this
// server: it only relays WebRTC signaling (offer/answer/ICE) between
// teammates in the same private room. See docs/VOICE_CHAT.md.
//
// Honest scope: this is a real server for real connected clients, tested
// with independent WebSocket clients (tests/server.test.mjs). It is NOT
// deployed anywhere yet, and static hosting (itch.io / GitHub Pages)
// cannot run it — see docs/SERVER_SETUP.md before claiming "online".

import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  PROTOCOL_VERSION, GAME_VERSION, MODES, WEAPONS, LIMITS,
  sanitizeName, isValidMode, isValidMap, isValidWeapon,
  makeRoomCode, normalizeRoomCode,
} from "./protocol.mjs";

const SPAWNS = [
  [-36, -36], [36, 36], [-36, 36], [36, -36], [0, -38], [0, 38],
  [-38, 0], [38, 0], [-20, -20], [20, 20], [-20, 20], [20, -20],
];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const now = () => Date.now();

// ---------------------------------------------------------------- rooms
export class GameServer {
  constructor() {
    this.rooms = new Map();   // code -> room
    this.clients = new Set(); // connection objects
    this.nextPlayerId = 1;
    this.nextBotId = -1;
  }

  createRoom(host, opts = {}) {
    const mode = isValidMode(opts.mode) ? opts.mode : "squad";
    const spec = MODES[mode];
    let code;
    do { code = makeRoomCode((n) => crypto.randomInt(n)); } while (this.rooms.has(code));
    const room = {
      code, mode,
      map: isValidMap(opts.map) ? opts.map : "iron-district",
      isPrivate: opts.isPrivate !== false, // private by default
      maxPlayers: clamp(Math.floor(opts.maxPlayers) || spec.maxPlayers, 2, spec.maxPlayers),
      scoreLimit: clamp(Math.floor(opts.scoreLimit) || spec.defaultScoreLimit, 1, 200),
      durationSec: clamp(Math.floor(opts.durationSec) || spec.defaultDurationSec, 30, 1800),
      hostId: host.id,
      botsEnabled: false,
      countdownSec: clamp(Math.floor(opts.countdownSec ?? 3), 0, 5),
      matchId: 0, startsAt: 0,
      state: "lobby",
      players: new Map(), // playerId -> player (includes disconnected-in-grace)
      teamScore: [0, 0],
      endsAt: 0,
      createdAt: now(), lastActivityAt: now(),
      tickTimer: null,
    };
    this.rooms.set(code, room);
    this.#addPlayer(room, host);
    return room;
  }

  #addPlayer(room, client) {
    const spec = MODES[room.mode];
    let team = 0;
    if (spec.teams === 2) {
      const counts = [0, 0];
      for (const p of room.players.values()) if (!p.spectator) counts[p.team]++;
      team = counts[0] <= counts[1] ? 0 : 1; // auto-balance
    }
    const spawn = SPAWNS[(room.players.size) % SPAWNS.length];
    const player = {
      id: client.id, name: client.name, team, spectator: false, isBot: false,
      ready: false, connected: true,
      pos: { x: spawn[0], y: 0, z: spawn[1] }, yaw: 0, pitch: 0,
      hp: 100, kills: 0, deaths: 0, score: 0,
      weapon: "vortex", ammo: WEAPONS.vortex.mag,
      lastShotAt: 0, lastInputAt: now(), lastSeq: -1, deadUntil: 0,
      reconnectToken: crypto.randomBytes(18).toString("base64url"),
      disconnectedAt: 0, startedAckMatchId: 0, lastStartResendAt: 0,
    };
    room.players.set(player.id, player);
    client.roomCode = room.code;
    client.player = player;
    return player;
  }

  joinRoom(client, rawCode, { spectate = false } = {}) {
    const room = this.rooms.get(normalizeRoomCode(rawCode));
    if (!room) return { error: "Room not found. Check the code." };
    const active = [...room.players.values()].filter((p) => !p.spectator && !p.isBot).length;
    if (!spectate && active >= room.maxPlayers) return { error: "Room is full." };
    if (!spectate && room.state === "playing" && MODES[room.mode].teams === 2) {
      // Late join into a team match is allowed only if a team slot is free.
      const spec = MODES[room.mode];
      const counts = [0, 0];
      for (const p of room.players.values()) if (!p.spectator && !p.isBot) counts[p.team]++;
      if (counts[0] >= spec.teamSize && counts[1] >= spec.teamSize)
        return { error: "Match is full. You can spectate instead." };
    }
    const player = this.#addPlayer(room, client);
    if (spectate) { player.spectator = true; player.hp = 0; }
    room.lastActivityAt = now();
    return { room, player };
  }

  quickplay(client, mode) {
    const wanted = isValidMode(mode) ? mode : "squad";
    for (const room of this.rooms.values()) {
      if (room.isPrivate || room.mode !== wanted || room.state !== "lobby") continue;
      const active = [...room.players.values()].filter((p) => !p.spectator && !p.isBot).length;
      if (active < room.maxPlayers) return this.joinRoom(client, room.code);
    }
    const room = this.createRoom(client, { mode: wanted, isPrivate: false });
    return { room, player: client.player };
  }

  leaveRoom(client, { keepSlot = false } = {}) {
    const room = this.rooms.get(client.roomCode);
    client.roomCode = null;
    const player = client.player;
    client.player = null;
    if (!room || !player) return;
    if (keepSlot && room.state === "playing") {
      player.connected = false;
      player.disconnectedAt = now();
      player.ready = false;
    } else {
      room.players.delete(player.id);
    }
    if (room.hostId === player.id) {
      const next = [...room.players.values()].find((p) => p.connected && !p.spectator && !p.isBot);
      if (next) room.hostId = next.id;
    }
    room.lastActivityAt = now();
    if ([...room.players.values()].every((p) => p.isBot || !p.connected)) this.#closeRoom(room);
    else this.broadcastRoom(room);
  }

  #closeRoom(room) {
    if (room.tickTimer) clearInterval(room.tickTimer);
    this.rooms.delete(room.code);
  }

  reconnect(client, rawCode, token) {
    const room = this.rooms.get(normalizeRoomCode(rawCode));
    if (!room) return { error: "Room no longer exists." };
    const player = [...room.players.values()].find(
      (p) => !p.connected && token && crypto.timingSafeEqual(
        Buffer.from(p.reconnectToken.padEnd(32).slice(0, 32)),
        Buffer.from(String(token).padEnd(32).slice(0, 32))) && p.reconnectToken === token);
    if (!player) return { error: "Reconnect token invalid or slot expired." };
    if (now() - player.disconnectedAt > LIMITS.reconnectGraceMs) {
      room.players.delete(player.id);
      return { error: "Reconnect window expired. Join again with the room code." };
    }
    player.connected = true;
    player.disconnectedAt = 0;
    // Identity follows the slot, not the socket: adopt the old player id.
    client.id = player.id;
    client.name = player.name;
    client.roomCode = room.code;
    client.player = player;
    room.lastActivityAt = now();
    return { room, player };
  }


  // Host-only lobby control: move ANY fighter (friend or bot) to Alpha/Omega.
  // Team-size cap is intentionally not applied here: the host may put a friend
  // on his own team (co-op vs bots) or opposite (versus), Non Stop style.
  assignTeam(client, playerId, team) {
    const room = this.rooms.get(client.roomCode);
    if (!room) return { error: "Not in a room." };
    if (room.hostId !== client.id) return { error: "Only the host can change teams." };
    if (room.state === "playing") return { error: "Cannot switch team during a match." };
    if (MODES[room.mode].teams !== 2) return { error: "This mode has no teams." };
    const target = room.players.get(Number(playerId));
    if (!target || target.spectator) return { error: "Player not found." };
    target.team = team === 1 ? 1 : 0;
    room.lastActivityAt = now();
    this.broadcastRoom(room);
    return { room };
  }

  addBot(client, team) {
    const room = this.rooms.get(client.roomCode);
    if (!room) return { error: "Not in a room." };
    if (room.hostId !== client.id) return { error: "Only the host can add bots." };
    if (room.state === "playing") return { error: "Bots can only be added in the lobby." };
    const bots = [...room.players.values()].filter((p) => p.isBot);
    if (bots.length >= 10) return { error: "Bot limit reached (10)." };
    let botTeam = team === 0 || team === 1 ? team : null;
    if (botTeam === null) {
      const counts = [0, 0];
      for (const p of room.players.values()) if (!p.spectator) counts[p.team]++;
      botTeam = counts[0] <= counts[1] ? 0 : 1; // smaller team gets the bot
    }
    if (MODES[room.mode].teams !== 2) botTeam = 0;
    const names = ["RAVEN","BLAZE","FROST","NOVA","VIPER","SHADOW","PHOENIX","TITAN","ECHO","ONYX"];
    const used = new Set([...room.players.values()].map((p) => p.name));
    const name = "BOT " + (names.find((n) => !used.has("BOT " + n)) || ("X" + bots.length));
    const spawn = SPAWNS[room.players.size % SPAWNS.length];
    const bot = {
      id: this.nextBotId--, name, team: botTeam, spectator: false, isBot: true,
      ready: true, connected: true,
      pos: { x: spawn[0], y: 0, z: spawn[1] }, yaw: 0, pitch: 0,
      hp: 100, kills: 0, deaths: 0, score: 0,
      weapon: "vortex", ammo: WEAPONS.vortex.mag,
      lastShotAt: 0, lastInputAt: now(), lastSeq: -1, deadUntil: 0,
      reconnectToken: "", disconnectedAt: 0, startedAckMatchId: 0, lastStartResendAt: 0, botShootAt: 0, botStrafe: 1, botThinkAt: 0,
    };
    room.players.set(bot.id, bot);
    room.botsEnabled = true;
    room.lastActivityAt = now();
    this.broadcastRoom(room);
    return { room, bot };
  }

  removeBot(client, playerId) {
    const room = this.rooms.get(client.roomCode);
    if (!room) return { error: "Not in a room." };
    if (room.hostId !== client.id) return { error: "Only the host can remove bots." };
    if (room.state === "playing") return { error: "Bots can only be removed in the lobby." };
    let bot = playerId !== undefined ? room.players.get(Number(playerId)) : null;
    if (!bot || !bot.isBot) bot = [...room.players.values()].reverse().find((p) => p.isBot);
    if (!bot) return { error: "No bots in the room." };
    room.players.delete(bot.id);
    room.botsEnabled = [...room.players.values()].some((p) => p.isBot);
    room.lastActivityAt = now();
    this.broadcastRoom(room);
    return { room };
  }

  startMatch(client) {
    const room = this.rooms.get(client.roomCode);
    if (!room) return { error: "Not in a room." };
    if (room.hostId !== client.id) return { error: "Only the host can start the match." };
    const fighters = [...room.players.values()].filter((p) => !p.spectator && p.connected);
    if (fighters.length < 2) return { error: "Dost ko join karwao ya ADD BOT dabao, fir START hoga." };
    if (MODES[room.mode].teams === 2) {
      const counts = [0, 0];
      for (const p of fighters) counts[p.team]++;
      if (!counts[0] || !counts[1])
        return { error: "Dono team me koi hona chahiye. Dost ko dusri team me karo ya ADD BOT dabao." };
    }
    if (room.state === "playing") return { error: "Match already running." };
    this.#resetMatch(room);
    room.state = "playing";
    room.matchId++;
    room.startsAt = now() + room.countdownSec * 1000;
    room.endsAt = room.startsAt + room.durationSec * 1000;
    if (room.tickTimer) clearInterval(room.tickTimer);
    room.tickTimer = setInterval(() => this.#tick(room), 1000 / LIMITS.snapshotHz);
    room.tickTimer.unref?.();
    // Room state first (state:"playing"), then match-start, then 20Hz
    // snapshots also carry state:"playing" — a guest that misses one
    // message still starts from the next. All three are idempotent client-side.
    this.broadcastRoom(room);
    this.broadcast(room, this.matchStart(room));
    return { room };
  }

  matchStart(room) {
    return { type: "event", kind: "match-start", matchId: room.matchId,
      startsAt: room.startsAt, endsAt: room.endsAt, serverTime: now(),
      mode: room.mode, map: room.map, code: room.code, hostId: room.hostId,
      scoreLimit: room.scoreLimit, durationSec: room.durationSec,
      players: [...room.players.values()].map((p) => this.publicPlayer(p)) };
  }
  #resetMatch(room) {
    room.teamScore = [0, 0];
    const sideIdx = [0, 0];
    for (const p of room.players.values()) {
      // Alpha spawns south, Omega north, spread out — no stacked spawns.
      const spots = p.team === 1
        ? [[-30,-36],[-10,-38],[10,-38],[30,-36],[-20,-28],[20,-28]]
        : [[-30,36],[-10,38],[10,38],[30,36],[-20,28],[20,28]];
      const spawn = MODES[room.mode].teams === 2
        ? spots[sideIdx[p.team]++ % spots.length]
        : SPAWNS[(sideIdx[0]++) % SPAWNS.length];
      p.pos = { x: spawn[0], y: 0, z: spawn[1] };
      p.hp = p.spectator ? 0 : 100;
      p.kills = 0; p.deaths = 0; p.score = 0; p.deadUntil = 0;
      p.lastSeq = -1; p.lastInputAt = now(); p.startedAckMatchId = 0; p.lastStartResendAt = 0;
      p.weapon = "vortex"; p.ammo = WEAPONS.vortex.mag;
    }
  }

  #tick(room) {
    const t = now();
    for (const p of room.players.values()) {
      if (p.deadUntil && t >= p.deadUntil && room.state === "playing") {
        const spots = MODES[room.mode].teams === 2
          ? (p.team === 1 ? [[-30,-36],[-10,-38],[10,-38],[30,-36]] : [[-30,36],[-10,38],[10,38],[30,36]]) : SPAWNS;
        const spawn = spots[crypto.randomInt(spots.length)];
        p.pos = { x: spawn[0], y: 0, z: spawn[1] };
        p.hp = 100; p.deadUntil = 0; p.ammo = WEAPONS[p.weapon].mag;
        p.lastSeq = -1; p.lastInputAt = t;
        this.broadcast(room, { type: "event", kind: "respawn", playerId: p.id });
      }
      if (!p.connected && p.disconnectedAt && t - p.disconnectedAt > LIMITS.reconnectGraceMs)
        room.players.delete(p.id);
    }
    if (room.state === "playing" && t >= room.endsAt) this.#endMatch(room, "time");
    if (t - room.lastActivityAt > LIMITS.roomIdleMs && room.state !== "playing") {
      this.#closeRoom(room);
      return;
    }
    if (room.state === "playing") {
      for (const client of this.clients) {
        const p = client.player;
        if (client.roomCode !== room.code || !p || p.isBot || p.spectator) continue;
        if (p.startedAckMatchId === room.matchId) continue;
        if (t - p.lastStartResendAt < 1000) continue;
        p.lastStartResendAt = t;
        client.send(this.matchStart(room));
      }
      if (t >= room.startsAt) this.#tickBots(room, t);
    }
    this.broadcast(room, this.snapshot(room));
  }


  #tickBots(room, t) {
    const dt = 1 / LIMITS.snapshotHz;
    for (const bot of room.players.values()) {
      if (!bot.isBot || bot.spectator || bot.hp <= 0) continue;
      const enemies = [...room.players.values()].filter((p) =>
        p.id !== bot.id && !p.spectator && p.hp > 0 && p.connected &&
        (MODES[room.mode].teams !== 2 || p.team !== bot.team));
      if (!enemies.length) continue;
      enemies.sort((a, b) =>
        Math.hypot(a.pos.x - bot.pos.x, a.pos.z - bot.pos.z) -
        Math.hypot(b.pos.x - bot.pos.x, b.pos.z - bot.pos.z));
      const target = enemies[0];
      const dx = target.pos.x - bot.pos.x, dz = target.pos.z - bot.pos.z;
      const dist = Math.hypot(dx, dz) || 1;
      bot.yaw = Math.atan2(-dx, -dz);
      if (t >= bot.botThinkAt) { bot.botThinkAt = t + 700 + Math.random() * 900; if (Math.random() < .4) bot.botStrafe *= -1; }
      let mx = 0, mz = 0;
      if (dist > 14) { mx += dx / dist; mz += dz / dist; }
      else if (dist < 7) { mx -= dx / dist * .7; mz -= dz / dist * .7; }
      mx += (-dz / dist) * bot.botStrafe * .55;
      mz += (dx / dist) * bot.botStrafe * .55;
      const ml = Math.hypot(mx, mz) || 1, speed = 4.6;
      bot.pos.x = clamp(bot.pos.x + mx / ml * speed * dt, -44, 44);
      bot.pos.z = clamp(bot.pos.z + mz / ml * speed * dt, -44, 44);
      if (dist < 42 && t >= bot.botShootAt) {
        bot.botShootAt = t + 750 + Math.random() * 650;
        this.broadcast(room, { type: "event", kind: "shot", playerId: bot.id, weapon: "vortex" });
        const hitChance = clamp(.58 - dist * .01, .12, .5);
        if (Math.random() < hitChance)
          this.#damage(room, bot, target, 6 + Math.floor(Math.random() * 7));
      }
    }
  }

  #damage(room, shooter, target, amount) {
    if (room.state !== "playing" || target.hp <= 0) return;
    target.hp -= amount;
    if (target.hp > 0) {
      this.broadcast(room, { type: "event", kind: "hit", shooterId: shooter.id, targetId: target.id, hp: target.hp });
      return;
    }
    target.hp = 0;
    target.deaths++;
    target.deadUntil = now() + LIMITS.respawnMs;
    shooter.kills++;
    shooter.score++;
    if (MODES[room.mode].teams === 2) room.teamScore[shooter.team]++;
    this.broadcast(room, {
      type: "event", kind: "kill", shooterId: shooter.id, targetId: target.id,
      shooterName: shooter.name, targetName: target.name, teamScore: room.teamScore,
    });
    const reached = MODES[room.mode].teams === 2
      ? Math.max(...room.teamScore) >= room.scoreLimit
      : shooter.score >= room.scoreLimit;
    if (reached) this.#endMatch(room, "score-limit");
  }

  #endMatch(room, reason) {
    if (room.state !== "playing") return;
    room.state = "ended";
    if (room.tickTimer) { clearInterval(room.tickTimer); room.tickTimer = null; }
    for (const p of room.players.values()) p.ready = false;
    const standings = [...room.players.values()].filter((p) => !p.spectator)
      .map((p) => ({ id: p.id, name: p.name, team: p.team, isBot: !!p.isBot, kills: p.kills, deaths: p.deaths, score: p.score }))
      .sort((a, b) => b.score - a.score || b.kills - a.kills || a.deaths - b.deaths);
    const winningTeam = MODES[room.mode].teams === 2
      ? (room.teamScore[0] === room.teamScore[1] ? -1 : room.teamScore[0] > room.teamScore[1] ? 0 : 1)
      : -1;
    const winner = winningTeam >= 0
      ? standings.filter((p) => p.team === winningTeam)[0] || standings[0]
      : standings[0];
    this.broadcast(room, {
      type: "event", kind: "match-end", reason,
      teamScore: room.teamScore, winningTeam, winner, standings,
    });
    this.broadcastRoom(room);
  }

  applyInput(client, msg) {
    const room = this.rooms.get(client.roomCode);
    const p = client.player;
    if (!room || !p || p.spectator || room.state !== "playing" || p.hp <= 0) return;
    const seq = Number(msg.seq);
    if (!Number.isFinite(seq) || seq <= p.lastSeq) return; // drop stale/replayed input
    p.lastSeq = seq;
    const t = now();
    if (t < room.startsAt) { p.lastInputAt = t; p.yaw = Number(msg.yaw) || p.yaw; return; }
    const dt = clamp((t - p.lastInputAt) / 1000, 0, 0.25);
    p.lastInputAt = t;
    const target = msg.pos ?? {};
    const nx = clamp(Number(target.x) || 0, -LIMITS.mapHalfExtent, LIMITS.mapHalfExtent);
    const nz = clamp(Number(target.z) || 0, -LIMITS.mapHalfExtent, LIMITS.mapHalfExtent);
    const ny = clamp(Number(target.y) || 0, 0, LIMITS.maxHeight);
    // Anti-teleport: movement per input is capped by elapsed time.
    // First input after spawn/respawn gets a small grace step.
    const maxStep = LIMITS.maxSpeed * Math.max(dt, 1 / LIMITS.inputHz) + 0.35;
    const dx = nx - p.pos.x, dz = nz - p.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist > maxStep && dist > 0) {
      p.pos.x += (dx / dist) * maxStep;
      p.pos.z += (dz / dist) * maxStep;
    } else { p.pos.x = nx; p.pos.z = nz; }
    p.pos.y = ny;
    p.yaw = Number(msg.yaw) || 0;
    p.pitch = clamp(Number(msg.pitch) || 0, -1.55, 1.55);
    if (isValidWeapon(msg.weapon) && msg.weapon !== p.weapon) {
      p.weapon = msg.weapon;
      p.ammo = WEAPONS[msg.weapon].mag;
    }
    room.lastActivityAt = t;
  }

  applyShoot(client, msg) {
    const room = this.rooms.get(client.roomCode);
    const shooter = client.player;
    if (!room || !shooter || shooter.spectator || room.state !== "playing" || shooter.hp <= 0) return;
    if (now() < room.startsAt) return;
    const weapon = isValidWeapon(msg.weapon) ? msg.weapon : shooter.weapon;
    const spec = WEAPONS[weapon];
    const t = now();
    if (t - shooter.lastShotAt < spec.cooldownMs) return; // fire-rate enforced server-side
    if (shooter.ammo <= 0) return;
    shooter.lastShotAt = t;
    shooter.weapon = weapon;
    if (Number.isFinite(spec.mag)) shooter.ammo--;
    this.broadcast(room, { type: "event", kind: "shot", playerId: shooter.id, weapon,
      pos: { ...shooter.pos }, yaw: shooter.yaw, pitch: shooter.pitch, targetId: Number(msg.targetId) || null });

    const target = room.players.get(Number(msg.targetId));
    if (!target || target.id === shooter.id || target.spectator || target.hp <= 0) return;
    const specMode = MODES[room.mode];
    if (specMode.teams === 2 && target.team === shooter.team) return; // no friendly fire
    const dist = Math.hypot(target.pos.x - shooter.pos.x, target.pos.z - shooter.pos.z);
    if (dist > spec.range) return;
    // NOTE: line-of-sight / hitbox raycast against map geometry is not yet
    // simulated server-side (Phase 3 maps are client-built). Damage, range,
    // cooldown, ammo, team and score are authoritative; LOS is the known
    // gap documented in docs/MULTIPLAYER.md — do not claim full anti-cheat.
    const pellets = spec.pellets ?? 1;
    const hitPellets = pellets === 1 ? 1 : clamp(Math.floor(Number(msg.pelletsHit) || 1), 1, pellets);
    this.#damage(room, shooter, target, spec.damage * hitPellets);
  }

  publicPlayer(p) {
    return {
      id: p.id, name: p.name, team: p.team, spectator: p.spectator, isBot: !!p.isBot,
      ready: p.ready, connected: p.connected,
      pos: p.pos, yaw: p.yaw, pitch: p.pitch, hp: p.hp,
      kills: p.kills, deaths: p.deaths, score: p.score, weapon: p.weapon,
    };
  }

  roomState(room, forClient = null) {
    return {
      type: "room", code: room.code, mode: room.mode, map: room.map,
      isPrivate: room.isPrivate, maxPlayers: room.maxPlayers,
      scoreLimit: room.scoreLimit, durationSec: room.durationSec,
      hostId: room.hostId, state: room.state, endsAt: room.endsAt,
      matchId: room.matchId, startsAt: room.startsAt, serverTime: now(),
      botsEnabled: !!room.botsEnabled,
      botCount: [...room.players.values()].filter((p) => p.isBot).length,
      teamScore: room.teamScore,
      players: [...room.players.values()].map((p) => this.publicPlayer(p)),
      // The reconnect token is sent ONLY to its owner, never broadcast.
      ...(forClient?.player && forClient.roomCode === room.code
        ? { you: { id: forClient.player.id, reconnectToken: forClient.player.reconnectToken } }
        : {}),
    };
  }

  snapshot(room) {
    return {
      type: "snapshot", code: room.code, state: room.state,
      serverTime: now(), matchId: room.matchId, startsAt: room.startsAt,
      endsAt: room.endsAt, teamScore: room.teamScore,
      mode: room.mode, map: room.map, hostId: room.hostId, scoreLimit: room.scoreLimit,
      players: [...room.players.values()].map((p) => this.publicPlayer(p)),
    };
  }

  broadcast(room, msg) {
    for (const client of this.clients)
      if (client.roomCode === room.code) client.send(msg);
  }
  broadcastRoom(room) {
    for (const client of this.clients)
      if (client.roomCode === room.code) client.send(this.roomState(room, client));
  }
}

// ------------------------------------------------------- message routing
export function handleMessage(game, client, msg) {
  const sendError = (message) => client.send({ type: "error", message });
  if (!msg || typeof msg.type !== "string") return sendError("Bad message.");
  switch (msg.type) {
    case "hello": {
      if (msg.protocol !== undefined && msg.protocol !== PROTOCOL_VERSION)
        return sendError("Game purana hai bhai - page refresh karo, dono ko naya version chahiye.");
      client.name = sanitizeName(msg.name);
      client.send({ type: "welcome", playerId: client.id, protocol: PROTOCOL_VERSION, version: GAME_VERSION });
      return;
    }
    case "create": {
      if (client.roomCode) game.leaveRoom(client);
      const room = game.createRoom(client, msg);
      client.send(game.roomState(room, client));
      return;
    }
    case "join": case "spectate": {
      if (client.roomCode) game.leaveRoom(client);
      const res = game.joinRoom(client, msg.code, { spectate: msg.type === "spectate" });
      if (res.error) return sendError(res.error);
      game.broadcastRoom(res.room);
      return;
    }
    case "quickplay": {
      if (client.roomCode) game.leaveRoom(client);
      const res = game.quickplay(client, msg.mode);
      if (res.error) return sendError(res.error);
      game.broadcastRoom(res.room);
      return;
    }
    case "reconnect": {
      const res = game.reconnect(client, msg.code, msg.token);
      if (res.error) return sendError(res.error);
      client.send(game.roomState(res.room, client));
      game.broadcastRoom(res.room);
      return;
    }
    case "ready": {
      if (!client.player) return sendError("Not in a room.");
      client.player.ready = msg.ready !== false;
      const room = game.rooms.get(client.roomCode);
      if (room) game.broadcastRoom(room);
      return;
    }
    case "team": {
      const room = game.rooms.get(client.roomCode);
      if (!room || !client.player || client.player.spectator) return sendError("Not in a room.");
      if (room.hostId !== client.id) return sendError("Only the host can change teams.");
      if (room.state === "playing") return sendError("Cannot switch team during a match.");
      const spec = MODES[room.mode];
      if (spec.teams !== 2) return sendError("This mode has no teams.");
      const wanted = msg.team === 1 ? 1 : 0;
      const count = [...room.players.values()].filter((p) => !p.spectator && p.team === wanted && p.id !== client.id).length;
      if (count >= spec.teamSize) return sendError("That team is full.");
      client.player.team = wanted;
      game.broadcastRoom(room);
      return;
    }
    case "settings": {
      const room = game.rooms.get(client.roomCode);
      if (!room) return sendError("Not in a room.");
      if (room.hostId !== client.id) return sendError("Only the host can change settings.");
      if (room.state === "playing") return sendError("Settings are locked during a match.");
      if (isValidMode(msg.mode) && msg.mode !== room.mode) {
        room.mode = msg.mode;
        const spec = MODES[room.mode];
        room.maxPlayers = spec.maxPlayers;
        room.scoreLimit = spec.defaultScoreLimit;
        room.durationSec = spec.defaultDurationSec;
      }
      if (isValidMap(msg.map)) room.map = msg.map;
      if (msg.scoreLimit) room.scoreLimit = clamp(Math.floor(msg.scoreLimit), 1, 200);
      if (msg.durationSec) room.durationSec = clamp(Math.floor(msg.durationSec), 30, 1800);
      game.broadcastRoom(room);
      return;
    }
    case "assign-team": {
      const res = game.assignTeam(client, msg.playerId, msg.team);
      if (res.error) return sendError(res.error);
      return;
    }
    case "add-bot": {
      const res = game.addBot(client, msg.team);
      if (res.error) return sendError(res.error);
      return;
    }
    case "remove-bot": {
      const res = game.removeBot(client, msg.playerId);
      if (res.error) return sendError(res.error);
      return;
    }
    case "bots": { // toggle: {enabled:true,count:2} adds, {enabled:false} removes all
      const room = game.rooms.get(client.roomCode);
      if (!room) return sendError("Not in a room.");
      if (room.hostId !== client.id) return sendError("Only the host can change bots.");
      if (msg.enabled) {
        const want = clamp(Math.floor(msg.count) || 1, 1, 10);
        let have = [...room.players.values()].filter((p) => p.isBot).length;
        while (have < want) { const r = game.addBot(client); if (r.error) return sendError(r.error); have++; }
      } else {
        while ([...room.players.values()].some((p) => p.isBot)) {
          const r = game.removeBot(client); if (r.error) return sendError(r.error);
        }
      }
      return;
    }
    case "started-ack": {
      const room = game.rooms.get(client.roomCode);
      if (room && client.player) client.player.startedAckMatchId = room.matchId;
      return;
    }
    case "start": case "rematch": {
      const res = game.startMatch(client);
      if (res.error) return sendError(res.error);
      return;
    }
    case "input": game.applyInput(client, msg); return;
    case "shoot": game.applyShoot(client, msg); return;
    case "reload": {
      if (client.player) client.player.ammo = WEAPONS[client.player.weapon].mag;
      return;
    }
    case "chat": case "ping-marker": {
      const room = game.rooms.get(client.roomCode);
      if (!room || !client.player) return;
      const text = String(msg.text ?? "").slice(0, 120);
      game.broadcast(room, {
        type: "event", kind: msg.type, playerId: client.id,
        name: client.player.name, team: client.player.team, text,
        pos: msg.pos ? { x: clamp(Number(msg.pos.x) || 0, -46, 46), z: clamp(Number(msg.pos.z) || 0, -46, 46) } : undefined,
      });
      return;
    }
    case "voice-signal": {
      // Relay WebRTC signaling ONLY inside the same room, and in team modes
      // only to teammates. Audio itself flows peer-to-peer (or via TURN).
      const room = game.rooms.get(client.roomCode);
      if (!room || !client.player || client.player.spectator) return;
      const target = room.players.get(Number(msg.to));
      if (!target || target.id === client.id || target.spectator) return;
      if (MODES[room.mode].teams !== 2) return; // FFA: no teammates, no voice relay
      if (target.team !== client.player.team) return;
      for (const other of game.clients) {
        if (other.roomCode === room.code && other.id === target.id) {
          other.send({ type: "voice-signal", from: client.id, data: msg.data });
          break;
        }
      }
      return;
    }
    case "leave": game.leaveRoom(client); client.send({ type: "event", kind: "left" }); return;
    case "ping-app": client.send({ type: "pong-app", t: msg.t, serverTime: now() }); return;
    default: return sendError(`Unknown message: ${msg.type}`);
  }
}

// ------------------------------------------------------------- WebSocket
// Minimal RFC 6455: text frames, fragmentation, ping/pong, close.
// Client frames must be masked (browsers always mask); unmasked = drop.
export function encodeFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

export class FrameParser {
  constructor(onMessage, onControl, maxPayload = LIMITS.maxPayloadBytes) {
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.onMessage = onMessage;
    this.onControl = onControl;
    this.maxPayload = maxPayload;
  }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0], b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2); offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) throw new Error("payload too large");
        len = Number(big); offset = 10;
      }
      if (len > this.maxPayload) throw new Error("payload too large");
      if (!masked) throw new Error("unmasked client frame");
      if (this.buffer.length < offset + 4 + len) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      const raw = this.buffer.subarray(offset + 4, offset + 4 + len);
      const data = Buffer.alloc(len);
      for (let i = 0; i < len; i++) data[i] = raw[i] ^ mask[i % 4];
      this.buffer = this.buffer.subarray(offset + 4 + len);
      if (opcode === 0x8 || opcode === 0x9 || opcode === 0xa) { this.onControl(opcode, data); continue; }
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        this.fragments.push(data);
        this.fragmentBytes += len;
        if (this.fragmentBytes > this.maxPayload) throw new Error("payload too large");
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = []; this.fragmentBytes = 0;
          this.onMessage(full.toString("utf8"));
        }
        continue;
      }
      throw new Error(`bad opcode ${opcode}`);
    }
  }
}

export function createHttpServer(game = new GameServer()) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        ok: true, game: "UNBREAKABLE", studio: "HANI STUDIOS",
        version: GAME_VERSION, protocol: PROTOCOL_VERSION,
        rooms: game.rooms.size, clients: game.clients.size,
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("UNBREAKABLE multiplayer server — connect via WebSocket. A HANI STUDIOS GAME.\n");
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto.createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);

    const client = {
      id: game.nextPlayerId++, name: "PLAYER", roomCode: null, player: null,
      msgWindowStart: now(), msgCount: 0, alive: true, socket,
      send(msg) {
        if (socket.destroyed) return;
        try { socket.write(encodeFrame(JSON.stringify(msg))); } catch { /* socket closing */ }
      },
    };
    game.clients.add(client);

    const parser = new FrameParser(
      (text) => {
        const t = now();
        if (t - client.msgWindowStart >= 1000) { client.msgWindowStart = t; client.msgCount = 0; }
        if (++client.msgCount > LIMITS.maxMessagesPerSecond) {
          client.send({ type: "error", message: "Rate limit exceeded." });
          socket.destroy();
          return;
        }
        let msg;
        try { msg = JSON.parse(text); } catch { client.send({ type: "error", message: "Invalid JSON." }); return; }
        try { handleMessage(game, client, msg); }
        catch (err) { client.send({ type: "error", message: "Server error handling message." }); }
      },
      (opcode, data) => {
        if (opcode === 0x9) { try { socket.write(encodeFrame(data, 0xa)); } catch {} }
        if (opcode === 0xa) client.alive = true;
        if (opcode === 0x8) socket.end();
      },
    );
    socket.on("data", (chunk) => {
      try { parser.push(chunk); } catch { socket.destroy(); }
    });
    const cleanup = () => {
      if (!game.clients.has(client)) return;
      game.clients.delete(client);
      // Mid-match disconnect keeps the slot for the reconnect grace window.
      game.leaveRoom(client, { keepSlot: true });
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });
  // Railway free services sleep after 5-10 min without OUTBOUND traffic.
  // A 25s protocol ping keeps an occupied lobby/match awake (and drops dead
  // sockets); with zero clients nothing is sent, so an empty server sleeps
  // and does not burn the free monthly credit.
  const heartbeat = setInterval(() => {
    for (const client of [...game.clients]) {
      if (!client.alive) { client.socket.destroy(); continue; }
      client.alive = false;
      try { client.socket.write(encodeFrame(Buffer.alloc(0), 0x9)); } catch { client.socket.destroy(); }
    }
  }, 25000);
  heartbeat.unref?.();
  server.on("close", () => clearInterval(heartbeat));
  return { server, game };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8080;
  const { server } = createHttpServer();
  server.listen(port, () => {
    console.log(`UNBREAKABLE server listening on :${port} (health: /health) — A HANI STUDIOS GAME`);
  });
  for (const sig of ["SIGINT", "SIGTERM"])
    process.on(sig, () => server.close(() => process.exit(0)));
}
