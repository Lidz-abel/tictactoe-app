const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const crypto = require("crypto");
const { Pool } = require("pg");

const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_PORT = 8000;

const APPS_DIR = path.resolve(__dirname, "..");
const PROJECT_DIR = path.resolve(APPS_DIR, "..");
const CLIENT_DIR = path.join(APPS_DIR, "client");
const MIGRATIONS_DIR = path.join(__dirname, "migrations");

const WECHAT_AUTHORIZE_URL = "https://open.weixin.qq.com/connect/qrconnect";
const WECHAT_ACCESS_TOKEN_URL = "https://api.weixin.qq.com/sns/oauth2/access_token";
const WECHAT_USERINFO_URL = "https://api.weixin.qq.com/sns/userinfo";
const WECHAT_SCOPE = "snsapi_login";
let LOGIN_STATE_TTL_MS = 10 * 60 * 1000;
let ROOM_IDLE_TTL_MS = 2 * 60 * 60 * 1000;
let ROOM_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
let TURN_TIMEOUT_CHECK_INTERVAL_MS = 2000;
let MOVE_TURN_TIMEOUT_MS = 45 * 1000;
let SESSION_TTL_MS = 24 * 60 * 60 * 1000;
let SESSION_PRUNE_INTERVAL_MS = 30 * 1000;
let RATE_LIMIT_WINDOW_MS = 60 * 1000;
let RATE_LIMIT_MAX = 180;
let RATE_LIMIT_PRUNE_INTERVAL_MS = 30 * 1000;
let WS_HEARTBEAT_INTERVAL_MS = 15 * 1000;
let WS_CLIENT_IDLE_TIMEOUT_MS = 45 * 1000;
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const QUICK_MATCH_LOCK_ID = "__quick_match__";
let ELO_DEFAULT_RATING = 1000;
let ELO_K_FACTOR = 24;

const sessions = new Map();
const rooms = new Map();
const loginStates = new Map();
const roomLocks = new Map();
const roomSockets = new Map();
const activeSockets = new Set();
const rateLimitBuckets = new Map();

const metrics = {
  httpRequestsTotal: 0,
  http4xxTotal: 0,
  http5xxTotal: 0,
  httpDurationMsSum: 0,
  httpDurationMsCount: 0,
  wsConnectionsCurrent: 0,
  wsConnectionsAcceptedTotal: 0,
  wsMessagesOutTotal: 0,
  wsMessagesInTotal: 0
};

let dbPool = null;

const WIN_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6]
];

function parseEnvAssignment(line) {
  let text = line.trim();
  if (!text || text.startsWith("#")) {
    return null;
  }
  if (text.startsWith("export ")) {
    text = text.slice(7).trim();
  }
  const eq = text.indexOf("=");
  if (eq <= 0) {
    return null;
  }
  const key = text.slice(0, eq).trim();
  let value = text.slice(eq + 1).trim();
  if (!key) {
    return null;
  }
  if (value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith("\"") && value.endsWith("\"")))) {
    const quote = value[0];
    value = value.slice(1, -1);
    if (quote === "\"") {
      value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t");
    }
    return [key, value];
  }
  const inlineComment = value.indexOf(" #");
  if (inlineComment >= 0) {
    value = value.slice(0, inlineComment).trimEnd();
  }
  return [key, value];
}

function loadEnvFiles() {
  const shellDefined = new Set(Object.keys(process.env));
  const envPaths = [path.join(PROJECT_DIR, ".env"), path.join(PROJECT_DIR, ".env.local")];
  for (const envPath of envPaths) {
    if (!fs.existsSync(envPath) || !fs.statSync(envPath).isFile()) {
      continue;
    }
    const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const parsed = parseEnvAssignment(line);
      if (!parsed) {
        continue;
      }
      const [key, value] = parsed;
      if (shellDefined.has(key)) {
        continue;
      }
      process.env[key] = value;
    }
  }
}

function envInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (Number.isNaN(n)) {
    console.warn(`Warning: invalid integer for ${name}=${raw}, fallback to ${fallback}`);
    return fallback;
  }
  return n;
}

function dbSslEnabled() {
  const value = String(process.env.PGSSL || "").trim().toLowerCase();
  return ["1", "true", "yes", "on", "require"].includes(value);
}

function buildDbConfig() {
  const databaseUrl = String(process.env.DATABASE_URL || "").trim();
  if (databaseUrl) {
    return {
      connectionString: databaseUrl,
      ssl: dbSslEnabled() ? { rejectUnauthorized: false } : undefined
    };
  }
  return {
    host: String(process.env.PGHOST || "127.0.0.1").trim() || "127.0.0.1",
    port: envInt("PGPORT", 5432),
    database: String(process.env.PGDATABASE || "tictactoe").trim() || "tictactoe",
    user: String(process.env.PGUSER || "postgres").trim() || "postgres",
    password: String(process.env.PGPASSWORD || "postgres"),
    ssl: dbSslEnabled() ? { rejectUnauthorized: false } : undefined
  };
}

function assertDbReady() {
  if (!dbPool) {
    throw new Error("Database pool is not initialized");
  }
  return dbPool;
}

async function dbQuery(text, params = []) {
  const pool = assertDbReady();
  return pool.query(text, params);
}

async function withDbTransaction(run) {
  const pool = assertDbReady();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function applyMigrations() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at BIGINT NOT NULL
    );
  `);
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    return;
  }
  const migrationFiles = fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();

  for (const name of migrationFiles) {
    const already = await dbQuery("SELECT 1 FROM schema_migrations WHERE id = $1 LIMIT 1", [name]);
    if (already.rowCount > 0) {
      continue;
    }
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, name), "utf8").trim();
    await withDbTransaction(async (client) => {
      if (sql) {
        await client.query(sql);
      }
      await client.query("INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)", [name, nowMs()]);
    });
  }
}

loadEnvFiles();

LOGIN_STATE_TTL_MS = envInt("LOGIN_STATE_TTL_MS", LOGIN_STATE_TTL_MS);
ROOM_IDLE_TTL_MS = envInt("ROOM_IDLE_TTL_MS", ROOM_IDLE_TTL_MS);
ROOM_CLEANUP_INTERVAL_MS = envInt("ROOM_CLEANUP_INTERVAL_MS", ROOM_CLEANUP_INTERVAL_MS);
TURN_TIMEOUT_CHECK_INTERVAL_MS = envInt("TURN_TIMEOUT_CHECK_INTERVAL_MS", TURN_TIMEOUT_CHECK_INTERVAL_MS);
MOVE_TURN_TIMEOUT_MS = envInt("MOVE_TURN_TIMEOUT_MS", MOVE_TURN_TIMEOUT_MS);
SESSION_TTL_MS = envInt("SESSION_TTL_MS", SESSION_TTL_MS);
SESSION_PRUNE_INTERVAL_MS = envInt("SESSION_PRUNE_INTERVAL_MS", SESSION_PRUNE_INTERVAL_MS);
RATE_LIMIT_WINDOW_MS = envInt("RATE_LIMIT_WINDOW_MS", RATE_LIMIT_WINDOW_MS);
RATE_LIMIT_MAX = envInt("RATE_LIMIT_MAX", RATE_LIMIT_MAX);
RATE_LIMIT_PRUNE_INTERVAL_MS = envInt("RATE_LIMIT_PRUNE_INTERVAL_MS", RATE_LIMIT_PRUNE_INTERVAL_MS);
WS_HEARTBEAT_INTERVAL_MS = envInt("WS_HEARTBEAT_INTERVAL_MS", WS_HEARTBEAT_INTERVAL_MS);
WS_CLIENT_IDLE_TIMEOUT_MS = envInt("WS_CLIENT_IDLE_TIMEOUT_MS", WS_CLIENT_IDLE_TIMEOUT_MS);
ELO_DEFAULT_RATING = envInt("ELO_DEFAULT_RATING", ELO_DEFAULT_RATING);
ELO_K_FACTOR = envInt("ELO_K_FACTOR", ELO_K_FACTOR);

const HOST = (process.env.SERVER_HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
const PORT = envInt("SERVER_PORT", DEFAULT_PORT);

function roomFromRow(row) {
  const board = Array.isArray(row.board) ? row.board : [];
  const safeBoard = Array.from({ length: 9 }, (_unused, i) => {
    const value = board[i];
    return value === "X" || value === "O" ? value : "";
  });
  const room = {
    id: row.id,
    players: {
      X: row.players_x || null,
      O: row.players_o || null
    },
    board: safeBoard,
    current: row.current === "O" ? "O" : "X",
    status: ["waiting", "playing", "won", "draw"].includes(row.status) ? row.status : "waiting",
    winner: row.winner === "X" || row.winner === "O" ? row.winner : null,
    round: Number(row.round) > 0 ? Number(row.round) : 1,
    version: Number(row.version) > 0 ? Number(row.version) : 1,
    turnStartedAt: Number(row.turn_started_at) || Number(row.updated_at) || nowMs(),
    updatedAt: Number(row.updated_at) || nowMs()
  };
  if (room.status === "waiting" && room.players.X && room.players.O) {
    room.status = "playing";
  }
  if (room.status === "playing" && (!room.players.X || !room.players.O)) {
    room.status = "waiting";
    room.current = "X";
  }
  return room;
}

async function loadRoomsFromDatabase() {
  rooms.clear();
  const result = await dbQuery(`
    SELECT id, players_x, players_o, board, current, status, winner, round, version, turn_started_at, updated_at
    FROM rooms
    ORDER BY updated_at DESC
    LIMIT 1000
  `);
  for (const row of result.rows) {
    const room = roomFromRow(row);
    rooms.set(room.id, room);
  }
}

async function getRoomById(roomId) {
  if (rooms.has(roomId)) {
    return rooms.get(roomId);
  }
  const result = await dbQuery(
    `
      SELECT id, players_x, players_o, board, current, status, winner, round, version, turn_started_at, updated_at
      FROM rooms
      WHERE id = $1
      LIMIT 1
    `,
    [roomId]
  );
  if (result.rowCount === 0) {
    return null;
  }
  const room = roomFromRow(result.rows[0]);
  rooms.set(room.id, room);
  return room;
}

async function roomExistsInDatabase(roomId) {
  const result = await dbQuery("SELECT 1 FROM rooms WHERE id = $1 LIMIT 1", [roomId]);
  return result.rowCount > 0;
}

async function upsertRoomToDatabase(room) {
  await dbQuery(
    `
      INSERT INTO rooms (id, players_x, players_o, board, current, status, winner, round, version, turn_started_at, updated_at)
      VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (id)
      DO UPDATE SET
        players_x = EXCLUDED.players_x,
        players_o = EXCLUDED.players_o,
        board = EXCLUDED.board,
        current = EXCLUDED.current,
        status = EXCLUDED.status,
        winner = EXCLUDED.winner,
        round = EXCLUDED.round,
        version = EXCLUDED.version,
        turn_started_at = EXCLUDED.turn_started_at,
        updated_at = EXCLUDED.updated_at
    `,
    [
      room.id,
      JSON.stringify(room.players.X || null),
      JSON.stringify(room.players.O || null),
      JSON.stringify(room.board),
      room.current,
      room.status,
      room.winner,
      room.round,
      room.version,
      room.turnStartedAt || room.updatedAt,
      room.updatedAt
    ]
  );
}

async function deleteRoomFromDatabase(roomId) {
  await dbQuery("DELETE FROM rooms WHERE id = $1", [roomId]);
}

async function countRecordsInDatabase() {
  const result = await dbQuery("SELECT COUNT(*)::bigint AS c FROM game_records");
  const row = result.rows[0];
  return Number(row ? row.c : 0);
}

async function insertRecordToDatabase(record) {
  await dbQuery(
    `
      INSERT INTO game_records (id, room_id, status, winner, board, players, round, finished_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
    `,
    [
      record.id,
      record.roomId,
      record.status,
      record.winner,
      JSON.stringify(record.board),
      JSON.stringify(record.players),
      record.round,
      record.finishedAt
    ]
  );
}

async function findActionResult(roomId, userId, actionType, actionId) {
  const result = await dbQuery(
    `
      SELECT response
      FROM room_action_logs
      WHERE room_id = $1 AND user_id = $2 AND action_type = $3 AND action_id = $4
      LIMIT 1
    `,
    [roomId, userId, actionType, actionId]
  );
  if (result.rowCount === 0) {
    return null;
  }
  return result.rows[0].response || null;
}

async function saveActionResult(roomId, userId, actionType, actionId, response) {
  await dbQuery(
    `
      INSERT INTO room_action_logs (room_id, user_id, action_type, action_id, response, created_at)
      VALUES ($1, $2, $3, $4, $5::jsonb, $6)
      ON CONFLICT (room_id, user_id, action_type, action_id)
      DO NOTHING
    `,
    [roomId, userId, actionType, actionId, JSON.stringify(response), nowMs()]
  );
}

async function upsertAndGetRating(client, user) {
  const result = await client.query(
    `
      INSERT INTO player_ratings (
        user_id, nickname, rating, games_played, wins, losses, draws, updated_at
      )
      VALUES ($1, $2, $3, 0, 0, 0, 0, $4)
      ON CONFLICT (user_id)
      DO UPDATE SET nickname = EXCLUDED.nickname, updated_at = EXCLUDED.updated_at
      RETURNING user_id, nickname, rating, games_played, wins, losses, draws
    `,
    [user.id, user.nickname || "", ELO_DEFAULT_RATING, nowMs()]
  );
  return result.rows[0];
}

function eloExpected(ratingA, ratingB) {
  return 1 / (1 + 10 ** ((ratingB - ratingA) / 400));
}

function ratingDelta(currentRating, opponentRating, score) {
  return Math.round(currentRating + ELO_K_FACTOR * (score - eloExpected(currentRating, opponentRating)));
}

function resultScoreForSymbol(room, symbol) {
  if (room.status === "draw") {
    return 0.5;
  }
  if (room.status !== "won") {
    return null;
  }
  return room.winner === symbol ? 1 : 0;
}

async function updateRatingsForFinishedRoom(room) {
  if (!room.players.X || !room.players.O) {
    return;
  }
  if (!(room.status === "won" || room.status === "draw")) {
    return;
  }
  const xUser = summarizeUser(room.players.X);
  const oUser = summarizeUser(room.players.O);
  if (!xUser || !oUser) {
    return;
  }
  const scoreX = resultScoreForSymbol(room, "X");
  const scoreO = resultScoreForSymbol(room, "O");
  if (scoreX === null || scoreO === null) {
    return;
  }
  await withDbTransaction(async (client) => {
    const ratingX = await upsertAndGetRating(client, xUser);
    const ratingO = await upsertAndGetRating(client, oUser);

    const nextRatingX = ratingDelta(ratingX.rating, ratingO.rating, scoreX);
    const nextRatingO = ratingDelta(ratingO.rating, ratingX.rating, scoreO);

    const nextGamesX = ratingX.games_played + 1;
    const nextGamesO = ratingO.games_played + 1;
    const nextWinsX = ratingX.wins + (scoreX === 1 ? 1 : 0);
    const nextWinsO = ratingO.wins + (scoreO === 1 ? 1 : 0);
    const nextLossesX = ratingX.losses + (scoreX === 0 ? 1 : 0);
    const nextLossesO = ratingO.losses + (scoreO === 0 ? 1 : 0);
    const nextDrawsX = ratingX.draws + (scoreX === 0.5 ? 1 : 0);
    const nextDrawsO = ratingO.draws + (scoreO === 0.5 ? 1 : 0);
    const updatedAt = nowMs();

    await client.query(
      `
        UPDATE player_ratings
        SET rating = $2, games_played = $3, wins = $4, losses = $5, draws = $6, updated_at = $7
        WHERE user_id = $1
      `,
      [xUser.id, nextRatingX, nextGamesX, nextWinsX, nextLossesX, nextDrawsX, updatedAt]
    );
    await client.query(
      `
        UPDATE player_ratings
        SET rating = $2, games_played = $3, wins = $4, losses = $5, draws = $6, updated_at = $7
        WHERE user_id = $1
      `,
      [oUser.id, nextRatingO, nextGamesO, nextWinsO, nextLossesO, nextDrawsO, updatedAt]
    );
  });
}

async function leaderboardTop(limit = 20) {
  const safeLimit = Math.max(1, Math.min(limit, 100));
  const result = await dbQuery(
    `
      SELECT user_id, nickname, rating, games_played, wins, losses, draws, updated_at
      FROM player_ratings
      ORDER BY rating DESC, games_played DESC, updated_at ASC
      LIMIT $1
    `,
    [safeLimit]
  );
  return result.rows.map((row) => ({
    userId: row.user_id,
    nickname: row.nickname,
    rating: row.rating,
    gamesPlayed: row.games_played,
    wins: row.wins,
    losses: row.losses,
    draws: row.draws,
    updatedAt: Number(row.updated_at) || 0
  }));
}

async function playerRating(userId) {
  const result = await dbQuery(
    `
      SELECT user_id, nickname, rating, games_played, wins, losses, draws, updated_at
      FROM player_ratings
      WHERE user_id = $1
      LIMIT 1
    `,
    [userId]
  );
  if (result.rowCount === 0) {
    return null;
  }
  const row = result.rows[0];
  return {
    userId: row.user_id,
    nickname: row.nickname,
    rating: row.rating,
    gamesPlayed: row.games_played,
    wins: row.wins,
    losses: row.losses,
    draws: row.draws,
    updatedAt: Number(row.updated_at) || 0
  };
}

async function ensureRatingForUser(user) {
  await dbQuery(
    `
      INSERT INTO player_ratings (
        user_id, nickname, rating, games_played, wins, losses, draws, updated_at
      )
      VALUES ($1, $2, $3, 0, 0, 0, 0, $4)
      ON CONFLICT (user_id)
      DO UPDATE SET nickname = EXCLUDED.nickname, updated_at = EXCLUDED.updated_at
    `,
    [user.id, user.nickname || "", ELO_DEFAULT_RATING, nowMs()]
  );
}

function withOutcome(record, userId) {
  const x = record.players && record.players.X;
  const o = record.players && record.players.O;
  let symbol = null;
  if (x && x.id === userId) {
    symbol = "X";
  } else if (o && o.id === userId) {
    symbol = "O";
  }
  if (!symbol) {
    return null;
  }
  let outcome = "draw";
  if (record.status === "won") {
    outcome = record.winner === symbol ? "win" : "lose";
  }
  return {
    id: record.id,
    roomId: record.room_id,
    status: record.status,
    outcome,
    winner: record.winner,
    round: record.round,
    finishedAt: Number(record.finished_at),
    board: record.board,
    players: record.players
  };
}

async function getRecordsForUserFromDatabase(userId) {
  const result = await dbQuery(
    `
      SELECT id, room_id, status, winner, board, players, round, finished_at
      FROM game_records
      WHERE players->'X'->>'id' = $1 OR players->'O'->>'id' = $1
      ORDER BY finished_at DESC
      LIMIT 50
    `,
    [userId]
  );
  return result.rows
    .map((row) => withOutcome(row, userId))
    .filter((row) => row !== null);
}

function nowMs() {
  return Date.now();
}

function wechatAppId() {
  return (process.env.WECHAT_APP_ID || "").trim();
}

function wechatAppSecret() {
  return (process.env.WECHAT_APP_SECRET || "").trim();
}

function wechatRedirectUri() {
  const configured = (process.env.WECHAT_REDIRECT_URI || "").trim();
  if (configured) {
    return configured;
  }
  return `http://127.0.0.1:${PORT}/api/auth/wechat/callback`;
}

function loginSuccessUrl() {
  const configured = (process.env.APP_LOGIN_SUCCESS_URL || "").trim();
  return configured || "/index.html";
}

function allowMockLogin() {
  const v = (process.env.ALLOW_MOCK_LOGIN || "1").trim().toLowerCase();
  return ["1", "true", "yes", "on"].includes(v);
}

function isWechatConfigured() {
  return Boolean(wechatAppId() && wechatAppSecret());
}

function pruneLoginStates() {
  const expiredBefore = nowMs() - LOGIN_STATE_TTL_MS;
  for (const [state, createdAt] of loginStates.entries()) {
    if (createdAt < expiredBefore) {
      loginStates.delete(state);
    }
  }
}

function createLoginState() {
  pruneLoginStates();
  const state = crypto.randomUUID().replace(/-/g, "");
  loginStates.set(state, nowMs());
  return state;
}

function consumeLoginState(state) {
  pruneLoginStates();
  const createdAt = loginStates.get(state);
  loginStates.delete(state);
  if (!createdAt) {
    return false;
  }
  return nowMs() - createdAt <= LOGIN_STATE_TTL_MS;
}

function buildWechatLoginUrl(state) {
  const params = new URLSearchParams({
    appid: wechatAppId(),
    redirect_uri: wechatRedirectUri(),
    response_type: "code",
    scope: WECHAT_SCOPE,
    state
  });
  return `${WECHAT_AUTHORIZE_URL}?${params.toString()}#wechat_redirect`;
}

function callbackRedirect({ token, error }) {
  const base = loginSuccessUrl();
  const separator = base.includes("?") ? "&" : "?";
  if (token) {
    return `${base}${separator}auth_token=${encodeURIComponent(token)}`;
  }
  const safeError = encodeURIComponent(error || "wechat_auth_failed");
  return `${base}${separator}auth_error=${safeError}`;
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", (err) => reject(err));
  });
}

function sendJson(res, code, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  res.statusCode = code;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Length", data.length);
  res.end(data);
}

function sendText(res, code, text) {
  const data = Buffer.from(text, "utf8");
  res.statusCode = code;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Length", data.length);
  res.end(data);
}

function sendRedirect(res, location) {
  res.statusCode = 302;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Location", location);
  res.setHeader("Content-Length", "0");
  res.end();
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js") return "application/javascript; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".webmanifest") return "application/manifest+json; charset=utf-8";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".png") return "image/png";
  return "application/octet-stream";
}

function serveStatic(res, pathname) {
  let filePath;
  if (pathname === "/" || pathname === "/index.html") {
    filePath = path.join(CLIENT_DIR, "index.html");
  } else {
    const rel = pathname.replace(/^\/+/, "");
    filePath = path.resolve(CLIENT_DIR, rel);
    if (!filePath.startsWith(path.resolve(CLIENT_DIR))) {
      sendText(res, 403, "Forbidden");
      return;
    }
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendText(res, 404, "Not Found");
    return;
  }
  const data = fs.readFileSync(filePath);
  res.statusCode = 200;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Content-Type", mimeType(filePath));
  res.setHeader("Content-Length", data.length);
  res.end(data);
}

function parseBearerToken(req) {
  const auth = (req.headers.authorization || "").trim();
  if (!auth.startsWith("Bearer ")) {
    return "";
  }
  return auth.slice(7).trim();
}

function readSession(token) {
  if (!token) {
    return null;
  }
  const session = sessions.get(token);
  if (!session) {
    return null;
  }
  if (session.expiresAt <= nowMs()) {
    sessions.delete(token);
    return null;
  }
  return session;
}

function createSession(user) {
  const token = crypto.randomUUID().replace(/-/g, "");
  const createdAt = nowMs();
  const expiresAt = createdAt + SESSION_TTL_MS;
  sessions.set(token, {
    user,
    createdAt,
    updatedAt: createdAt,
    expiresAt
  });
  return { token, expiresAt };
}

function getAuthUser(req) {
  const token = parseBearerToken(req);
  const session = readSession(token);
  if (!session) {
    return null;
  }
  session.updatedAt = nowMs();
  return session.user;
}

function getAuthContext(req) {
  const token = parseBearerToken(req);
  const session = readSession(token);
  if (!session) {
    return null;
  }
  session.updatedAt = nowMs();
  return { token, user: session.user, expiresAt: session.expiresAt };
}

function pruneExpiredSessions() {
  const now = nowMs();
  for (const [token, session] of sessions.entries()) {
    if (session.expiresAt <= now) {
      sessions.delete(token);
    }
  }
}

function matchRoomPath(pathname, action) {
  const parts = pathname.replace(/^\/+/, "").split("/");
  if (parts.length < 3 || parts[0] !== "api" || parts[1] !== "rooms") {
    return null;
  }
  const roomId = parts[2];
  if (!action && parts.length === 3) {
    return roomId;
  }
  if (action && parts.length === 4 && parts[3] === action) {
    return roomId;
  }
  return null;
}

function normalizeActionId(raw) {
  const text = String(raw || "").trim();
  if (!text) {
    return "";
  }
  if (text.length > 64) {
    return "";
  }
  if (!/^[A-Za-z0-9_-]+$/.test(text)) {
    return "";
  }
  return text;
}

async function withRoomLock(roomId, fn) {
  const previous = roomLocks.get(roomId) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  roomLocks.set(roomId, previous.then(() => current));
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (roomLocks.get(roomId) === current) {
      roomLocks.delete(roomId);
    }
  }
}

function normalizeApiRoute(pathname) {
  const parts = pathname.replace(/^\/+/, "").split("/");
  if (parts[0] !== "api") {
    return pathname;
  }
  if (parts[1] === "rooms" && parts.length >= 3) {
    parts[2] = ":roomId";
  }
  return `/${parts.join("/")}`;
}

function clientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").trim();
  if (xff) {
    return xff.split(",")[0].trim();
  }
  return String(req.socket.remoteAddress || "unknown");
}

function checkRateLimit(req, pathname) {
  const route = normalizeApiRoute(pathname);
  const key = `${clientIp(req)}|${req.method}|${route}`;
  const now = nowMs();
  let bucket = rateLimitBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateLimitBuckets.set(key, bucket);
  }
  if (bucket.count >= RATE_LIMIT_MAX) {
    return {
      ok: false,
      retryAfterMs: Math.max(0, bucket.resetAt - now)
    };
  }
  bucket.count += 1;
  return {
    ok: true,
    retryAfterMs: Math.max(0, bucket.resetAt - now),
    remaining: Math.max(0, RATE_LIMIT_MAX - bucket.count)
  };
}

function pruneRateLimitBuckets() {
  const now = nowMs();
  for (const [key, bucket] of rateLimitBuckets.entries()) {
    if (bucket.resetAt <= now) {
      rateLimitBuckets.delete(key);
    }
  }
}

function recordHttpMetrics(statusCode, durationMs) {
  metrics.httpRequestsTotal += 1;
  metrics.httpDurationMsCount += 1;
  metrics.httpDurationMsSum += durationMs;
  if (statusCode >= 400 && statusCode < 500) {
    metrics.http4xxTotal += 1;
  }
  if (statusCode >= 500) {
    metrics.http5xxTotal += 1;
  }
}

function metricsPayload() {
  const avgMs = metrics.httpDurationMsCount
    ? metrics.httpDurationMsSum / metrics.httpDurationMsCount
    : 0;
  return [
    "# TYPE tictactoe_http_requests_total counter",
    `tictactoe_http_requests_total ${metrics.httpRequestsTotal}`,
    "# TYPE tictactoe_http_4xx_total counter",
    `tictactoe_http_4xx_total ${metrics.http4xxTotal}`,
    "# TYPE tictactoe_http_5xx_total counter",
    `tictactoe_http_5xx_total ${metrics.http5xxTotal}`,
    "# TYPE tictactoe_http_duration_ms_sum counter",
    `tictactoe_http_duration_ms_sum ${metrics.httpDurationMsSum.toFixed(3)}`,
    "# TYPE tictactoe_http_duration_ms_count counter",
    `tictactoe_http_duration_ms_count ${metrics.httpDurationMsCount}`,
    "# TYPE tictactoe_http_duration_ms_avg gauge",
    `tictactoe_http_duration_ms_avg ${avgMs.toFixed(3)}`,
    "# TYPE tictactoe_ws_connections_current gauge",
    `tictactoe_ws_connections_current ${metrics.wsConnectionsCurrent}`,
    "# TYPE tictactoe_ws_connections_accepted_total counter",
    `tictactoe_ws_connections_accepted_total ${metrics.wsConnectionsAcceptedTotal}`,
    "# TYPE tictactoe_ws_messages_out_total counter",
    `tictactoe_ws_messages_out_total ${metrics.wsMessagesOutTotal}`,
    "# TYPE tictactoe_ws_messages_in_total counter",
    `tictactoe_ws_messages_in_total ${metrics.wsMessagesInTotal}`,
    "# TYPE tictactoe_rooms_cached gauge",
    `tictactoe_rooms_cached ${rooms.size}`,
    "# TYPE tictactoe_sessions_active gauge",
    `tictactoe_sessions_active ${sessions.size}`
  ].join("\n");
}

function socketSetForRoom(roomId) {
  let set = roomSockets.get(roomId);
  if (!set) {
    set = new Set();
    roomSockets.set(roomId, set);
  }
  return set;
}

function buildWsFrame(opcode, payload) {
  const data = payload || Buffer.alloc(0);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function sendWsFrame(client, opcode, payload) {
  if (!client || client.closed || client.socket.destroyed) {
    return;
  }
  try {
    client.socket.write(buildWsFrame(opcode, payload));
  } catch (_err) {
    // Ignore write errors and let close handlers clean up.
  }
}

function sendWsJson(client, payload) {
  const data = Buffer.from(JSON.stringify(payload), "utf8");
  sendWsFrame(client, 0x1, data);
  metrics.wsMessagesOutTotal += 1;
}

function closeWsClient(client, code = 1000, reason = "") {
  if (!client || client.closed) {
    return;
  }
  client.closed = true;
  try {
    const reasonData = Buffer.from(String(reason || ""), "utf8");
    const trimmedReason = reasonData.length > 123 ? reasonData.subarray(0, 123) : reasonData;
    const payload = Buffer.alloc(2 + trimmedReason.length);
    payload.writeUInt16BE(code, 0);
    trimmedReason.copy(payload, 2);
    sendWsFrame(client, 0x8, payload);
  } catch (_err) {
    // Ignore close frame errors.
  }
  try {
    client.socket.end();
  } catch (_err) {
    // Ignore.
  }
}

function removeWsClient(client) {
  if (!client) {
    return;
  }
  if (activeSockets.delete(client)) {
    metrics.wsConnectionsCurrent = Math.max(0, metrics.wsConnectionsCurrent - 1);
  }
  const set = roomSockets.get(client.roomId);
  if (set) {
    set.delete(client);
    if (set.size === 0) {
      roomSockets.delete(client.roomId);
    }
  }
}

function parseWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b1 = buffer[offset];
    const b2 = buffer[offset + 1];
    const opcode = b1 & 0x0f;
    const masked = (b2 & 0x80) === 0x80;
    let len = b2 & 0x7f;
    let cursor = offset + 2;

    if (len === 126) {
      if (cursor + 2 > buffer.length) {
        break;
      }
      len = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buffer.length) {
        break;
      }
      const bigLen = buffer.readBigUInt64BE(cursor);
      if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("WebSocket payload too large");
      }
      len = Number(bigLen);
      cursor += 8;
    }

    let mask;
    if (masked) {
      if (cursor + 4 > buffer.length) {
        break;
      }
      mask = buffer.subarray(cursor, cursor + 4);
      cursor += 4;
    }

    if (cursor + len > buffer.length) {
      break;
    }

    let payload = buffer.subarray(cursor, cursor + len);
    if (masked && mask) {
      const unmasked = Buffer.alloc(len);
      for (let i = 0; i < len; i += 1) {
        unmasked[i] = payload[i] ^ mask[i % 4];
      }
      payload = unmasked;
    }
    frames.push({ opcode, payload });
    offset = cursor + len;
  }

  return {
    frames,
    remaining: buffer.subarray(offset)
  };
}

function broadcastRoomUpdate(room) {
  const set = roomSockets.get(room.id);
  if (!set || set.size === 0) {
    return;
  }
  const payload = { type: "room:update", room: roomSnapshot(room), ts: nowMs() };
  for (const client of set) {
    sendWsJson(client, payload);
  }
}

function broadcastRoomRemoved(roomId) {
  const set = roomSockets.get(roomId);
  if (!set || set.size === 0) {
    return;
  }
  const payload = { type: "room:removed", roomId, ts: nowMs() };
  for (const client of set) {
    sendWsJson(client, payload);
    closeWsClient(client, 1001, "room_removed");
  }
}

function setupSocketHandlers(client, head) {
  client.buffer = Buffer.alloc(0);
  client.socket.setNoDelay(true);
  client.socket.on("data", (chunk) => {
    client.lastActivityAt = nowMs();
    client.buffer = Buffer.concat([client.buffer, chunk]);
    try {
      const parsed = parseWsFrames(client.buffer);
      client.buffer = parsed.remaining;
      for (const frame of parsed.frames) {
        metrics.wsMessagesInTotal += 1;
        if (frame.opcode === 0x8) {
          closeWsClient(client, 1000, "client_close");
          removeWsClient(client);
          return;
        }
        if (frame.opcode === 0x9) {
          sendWsFrame(client, 0xA, frame.payload);
          continue;
        }
        if (frame.opcode === 0xA) {
          client.lastActivityAt = nowMs();
          continue;
        }
      }
    } catch (_err) {
      closeWsClient(client, 1002, "protocol_error");
      removeWsClient(client);
    }
  });
  client.socket.on("end", () => {
    client.closed = true;
    removeWsClient(client);
  });
  client.socket.on("close", () => {
    client.closed = true;
    removeWsClient(client);
  });
  client.socket.on("error", () => {
    client.closed = true;
    removeWsClient(client);
  });

  if (head && head.length > 0) {
    client.socket.emit("data", head);
  }
}

function rejectUpgrade(socket, statusCode, statusText) {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
    );
  } catch (_err) {
    // Ignore write errors.
  }
  socket.destroy();
}

async function handleWsUpgrade(req, socket, head) {
  const parsed = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (parsed.pathname !== "/ws") {
    rejectUpgrade(socket, 404, "Not Found");
    return;
  }
  const token = (parsed.searchParams.get("token") || "").trim();
  const roomId = (parsed.searchParams.get("roomId") || "").trim().toUpperCase();
  if (!token || !roomId) {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }
  const session = readSession(token);
  if (!session) {
    rejectUpgrade(socket, 401, "Unauthorized");
    return;
  }
  const room = await getRoomById(roomId);
  if (!room) {
    rejectUpgrade(socket, 404, "Not Found");
    return;
  }
  const wsKey = String(req.headers["sec-websocket-key"] || "").trim();
  const upgradeHeader = String(req.headers.upgrade || "").trim().toLowerCase();
  if (!wsKey || upgradeHeader !== "websocket") {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }

  const acceptKey = crypto
    .createHash("sha1")
    .update(wsKey + WEBSOCKET_GUID, "utf8")
    .digest("base64");
  const headers = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${acceptKey}`,
    "\r\n"
  ];
  socket.write(headers.join("\r\n"));

  const client = {
    socket,
    roomId,
    userId: session.user.id,
    lastActivityAt: nowMs(),
    closed: false,
    buffer: Buffer.alloc(0)
  };
  activeSockets.add(client);
  metrics.wsConnectionsCurrent += 1;
  metrics.wsConnectionsAcceptedTotal += 1;
  socketSetForRoom(roomId).add(client);
  setupSocketHandlers(client, head);
  sendWsJson(client, { type: "ws:ready", roomId, userId: session.user.id, ts: nowMs() });
  sendWsJson(client, { type: "room:update", room: roomSnapshot(room), ts: nowMs() });
}

function heartbeatSockets() {
  const now = nowMs();
  for (const client of activeSockets) {
    if (client.closed || client.socket.destroyed) {
      removeWsClient(client);
      continue;
    }
    if (now - client.lastActivityAt > WS_CLIENT_IDLE_TIMEOUT_MS) {
      closeWsClient(client, 1001, "idle_timeout");
      removeWsClient(client);
      continue;
    }
    sendWsFrame(client, 0x9, Buffer.from("hb", "utf8"));
  }
}

async function newRoomId() {
  for (;;) {
    const roomId = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    if (rooms.has(roomId)) {
      continue;
    }
    // Extra guard against collisions after restart.
    // Rarely hit but keeps room id uniqueness robust.
    // eslint-disable-next-line no-await-in-loop
    const exists = await roomExistsInDatabase(roomId);
    if (!exists) {
      return roomId;
    }
  }
}

function buildRoomForCreator(roomId, user) {
  const ts = nowMs();
  return {
    id: roomId,
    players: { X: user, O: null },
    board: Array(9).fill(""),
    current: "X",
    status: "waiting",
    winner: null,
    round: 1,
    version: 1,
    turnStartedAt: ts,
    updatedAt: ts
  };
}

async function createRoomForUser(user) {
  const roomId = await newRoomId();
  const room = buildRoomForCreator(roomId, user);
  rooms.set(roomId, room);
  await upsertRoomToDatabase(room);
  return room;
}

function roomSnapshot(room) {
  return {
    roomId: room.id,
    players: room.players,
    board: room.board,
    current: room.current,
    status: room.status,
    winner: room.winner,
    round: room.round || 1,
    version: room.version,
    turnStartedAt: room.turnStartedAt,
    updatedAt: room.updatedAt
  };
}

function summarizeUser(user) {
  if (!user) {
    return null;
  }
  return {
    id: user.id,
    nickname: user.nickname || ""
  };
}

function roomListItem(room) {
  const watchers = roomSockets.get(room.id);
  return {
    roomId: room.id,
    status: room.status,
    hasX: Boolean(room.players.X),
    hasO: Boolean(room.players.O),
    round: room.round,
    turnStartedAt: room.turnStartedAt,
    watchers: watchers ? watchers.size : 0,
    updatedAt: room.updatedAt
  };
}

function touchRoom(room) {
  room.version += 1;
  room.updatedAt = nowMs();
}

function nextStarterForRoom(room) {
  const round = room.round && room.round > 0 ? room.round : 1;
  return round % 2 === 1 ? "X" : "O";
}

function resetRoomForNextRound(room, increaseRound) {
  if (!room.round || room.round < 1) {
    room.round = 1;
  }
  if (increaseRound) {
    room.round += 1;
  }
  room.board = Array(9).fill("");
  room.status = room.players.X && room.players.O ? "playing" : "waiting";
  room.winner = null;
  room.current = room.status === "waiting" ? "X" : nextStarterForRoom(room);
  room.turnStartedAt = nowMs();
  touchRoom(room);
}

async function appendGameRecord(room) {
  const xPlayer = summarizeUser(room.players.X);
  const oPlayer = summarizeUser(room.players.O);
  const record = {
    id: crypto.randomUUID().replace(/-/g, ""),
    roomId: room.id,
    status: room.status,
    winner: room.winner,
    board: [...room.board],
    players: { X: xPlayer, O: oPlayer },
    round: room.round,
    finishedAt: nowMs()
  };
  await insertRecordToDatabase(record);
}

async function recordsForUser(user) {
  return getRecordsForUserFromDatabase(user.id);
}

async function cleanupRooms() {
  const now = nowMs();
  for (const roomId of [...rooms.keys()]) {
    await withRoomLock(roomId, async () => {
      const room = rooms.get(roomId);
      if (!room) {
        return;
      }
      if (now - room.updatedAt > ROOM_IDLE_TTL_MS) {
        rooms.delete(roomId);
        await deleteRoomFromDatabase(roomId);
        broadcastRoomRemoved(roomId);
      }
    });
  }
}

async function checkTurnTimeouts() {
  const now = nowMs();
  for (const roomId of [...rooms.keys()]) {
    await withRoomLock(roomId, async () => {
      const room = rooms.get(roomId);
      if (!room) {
        return;
      }
      if (room.status !== "playing" || !room.players.X || !room.players.O) {
        return;
      }
      if (!room.turnStartedAt) {
        room.turnStartedAt = room.updatedAt || now;
      }
      if (now - room.turnStartedAt < MOVE_TURN_TIMEOUT_MS) {
        return;
      }
      room.status = "won";
      room.winner = room.current === "X" ? "O" : "X";
      touchRoom(room);
      await upsertRoomToDatabase(room);
      await appendGameRecord(room);
      await updateRatingsForFinishedRoom(room);
      broadcastRoomUpdate(room);
    });
  }
}

function checkWinner(board) {
  for (const [a, b, c] of WIN_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return board[a];
    }
  }
  return null;
}

function boardFull(board) {
  return board.every((cell) => cell === "X" || cell === "O");
}

function fetchJson(urlText) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(urlText);
    const lib = urlObj.protocol === "https:" ? https : http;
    const req = lib.get(urlObj, { timeout: 8000 }, (resp) => {
      const chunks = [];
      resp.on("data", (chunk) => chunks.push(chunk));
      resp.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (resp.statusCode && resp.statusCode >= 400) {
          reject(new Error(`WeChat HTTP error ${resp.statusCode}: ${raw}`));
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (err) {
          reject(new Error(`Invalid JSON from WeChat API: ${err.message}`));
        }
      });
    });
    req.on("error", (err) => reject(new Error(`Unable to reach WeChat API: ${err.message}`)));
    req.on("timeout", () => req.destroy(new Error("WeChat API request timeout")));
  });
}

async function exchangeWechatUser(code) {
  const tokenParams = new URLSearchParams({
    appid: wechatAppId(),
    secret: wechatAppSecret(),
    code,
    grant_type: "authorization_code"
  });
  const tokenUrl = `${WECHAT_ACCESS_TOKEN_URL}?${tokenParams.toString()}`;
  const tokenData = await fetchJson(tokenUrl);
  if (tokenData.errcode) {
    throw new Error(`WeChat token exchange failed: ${JSON.stringify(tokenData)}`);
  }
  const accessToken = tokenData.access_token;
  const openid = tokenData.openid;
  if (!accessToken || !openid) {
    throw new Error(`Missing access_token/openid in response: ${JSON.stringify(tokenData)}`);
  }

  const infoParams = new URLSearchParams({ access_token: accessToken, openid, lang: "zh_CN" });
  const infoUrl = `${WECHAT_USERINFO_URL}?${infoParams.toString()}`;

  let userData = {};
  try {
    userData = await fetchJson(infoUrl);
    if (userData.errcode) {
      userData = {};
    }
  } catch (_err) {
    userData = {};
  }

  const unionid = userData.unionid || tokenData.unionid || null;
  const uid = unionid || openid;
  const nickname = userData.nickname || `微信用户-${openid.slice(-6)}`;
  const avatar = userData.headimgurl || "";
  return {
    id: `wx_${uid}`,
    nickname,
    provider: "wechat",
    avatar,
    openid,
    unionid
  };
}

function parseRoomUserSymbol(room, user) {
  if (room.players.X && room.players.X.id === user.id) return "X";
  if (room.players.O && room.players.O.id === user.id) return "O";
  return null;
}

async function handleRequest(req, res) {
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Content-Length", "0");
    res.end();
    return;
  }

  const parsed = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = parsed.pathname;
  const query = parsed.searchParams;

  if (pathname.startsWith("/api/") && pathname !== "/api/health") {
    const rate = checkRateLimit(req, pathname);
    if (!rate.ok) {
      res.setHeader("Retry-After", String(Math.ceil(rate.retryAfterMs / 1000)));
      sendJson(res, 429, {
        error: "Too many requests",
        retryAfterMs: rate.retryAfterMs
      });
      return;
    }
  }

  if (req.method === "GET" && pathname === "/api/health") {
    const recordCount = await countRecordsInDatabase();
    sendJson(res, 200, {
      ok: true,
      ts: nowMs(),
      runtime: "node",
      storage: "postgresql",
      rooms: rooms.size,
      records: recordCount,
      sessions: sessions.size,
      wsConnections: metrics.wsConnectionsCurrent
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/metrics") {
    sendText(res, 200, metricsPayload());
    return;
  }

  if (req.method === "GET" && pathname === "/api/auth/wechat/status") {
    const appId = wechatAppId();
    const appIdTail = appId.length > 4 ? appId.slice(-4) : appId;
    sendJson(res, 200, {
      configured: isWechatConfigured(),
      allowMockLogin: allowMockLogin(),
      appIdTail,
      redirectUri: wechatRedirectUri(),
      backend: "node"
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/auth/wechat/start") {
    if (!isWechatConfigured()) {
      sendJson(res, 500, { error: "Missing WECHAT_APP_ID or WECHAT_APP_SECRET" });
      return;
    }
    const state = createLoginState();
    sendRedirect(res, buildWechatLoginUrl(state));
    return;
  }

  if (req.method === "GET" && pathname === "/api/auth/wechat/callback") {
    if (!isWechatConfigured()) {
      sendRedirect(res, callbackRedirect({ error: "server_wechat_not_configured" }));
      return;
    }
    const state = (query.get("state") || "").trim();
    const code = (query.get("code") || "").trim();
    if (!state || !consumeLoginState(state)) {
      sendRedirect(res, callbackRedirect({ error: "invalid_or_expired_state" }));
      return;
    }
    if (!code || code === "authdeny") {
      sendRedirect(res, callbackRedirect({ error: "user_denied_or_missing_code" }));
      return;
    }
    try {
      const user = await exchangeWechatUser(code);
      await ensureRatingForUser(user);
      const session = createSession(user);
      sendRedirect(res, callbackRedirect({ token: session.token }));
    } catch (err) {
      console.error("WeChat auth error:", err.message);
      sendRedirect(res, callbackRedirect({ error: "wechat_exchange_failed" }));
    }
    return;
  }

  if (req.method === "GET" && pathname === "/api/auth/me") {
    const auth = getAuthContext(req);
    if (!auth) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    sendJson(res, 200, { user: auth.user, expiresAt: auth.expiresAt });
    return;
  }

  if (req.method === "POST" && pathname === "/api/auth/refresh") {
    const auth = getAuthContext(req);
    if (!auth) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    sessions.delete(auth.token);
    const refreshed = createSession(auth.user);
    sendJson(res, 200, {
      token: refreshed.token,
      user: auth.user,
      expiresAt: refreshed.expiresAt
    });
    return;
  }

  if (req.method === "POST" && pathname === "/api/auth/logout") {
    const auth = getAuthContext(req);
    if (auth) {
      sessions.delete(auth.token);
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === "GET" && pathname === "/api/records/me") {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    sendJson(res, 200, { records: await recordsForUser(user) });
    return;
  }

  if (req.method === "GET" && pathname === "/api/profile/me") {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    await ensureRatingForUser(user);
    const rating = await playerRating(user.id);
    sendJson(res, 200, { user, rating });
    return;
  }

  if (req.method === "GET" && pathname === "/api/leaderboard") {
    sendJson(res, 200, { leaderboard: await leaderboardTop(50) });
    return;
  }

  if (req.method === "POST" && pathname === "/api/auth/wechat/mock") {
    if (!allowMockLogin()) {
      sendJson(res, 404, { error: "Not Found" });
      return;
    }
    try {
      const body = await parseBody(req);
      const nickname = String(body.nickname || "").trim() || `玩家-${crypto.randomUUID().slice(0, 4)}`;
      const user = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 8), nickname };
      await ensureRatingForUser(user);
      const session = createSession(user);
      sendJson(res, 200, {
        token: session.token,
        user,
        expiresAt: session.expiresAt,
        provider: "wechat-mock",
        message: "开发调试使用 mock 登录。",
        backend: "node"
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message || "Invalid JSON" });
    }
    return;
  }

  if (req.method === "GET" && pathname === "/api/rooms") {
    const list = [...rooms.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 100)
      .map(roomListItem);
    sendJson(res, 200, { rooms: list });
    return;
  }

  if (req.method === "POST" && pathname === "/api/matchmaking/quick") {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const result = await withRoomLock(QUICK_MATCH_LOCK_ID, async () => {
      const candidates = [...rooms.values()]
        .filter((room) => room.status === "waiting" && room.players.X && !room.players.O)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      for (const candidate of candidates) {
        if (candidate.players.X && candidate.players.X.id === user.id) {
          continue;
        }
        candidate.players.O = user;
        candidate.status = "playing";
        candidate.current = nextStarterForRoom(candidate);
        candidate.turnStartedAt = nowMs();
        touchRoom(candidate);
        await upsertRoomToDatabase(candidate);
        broadcastRoomUpdate(candidate);
        return { mode: "joined", room: candidate };
      }
      const room = await createRoomForUser(user);
      broadcastRoomUpdate(room);
      return { mode: "created", room };
    });
    sendJson(res, 200, { mode: result.mode, room: roomSnapshot(result.room) });
    return;
  }

  if (req.method === "POST" && pathname === "/api/rooms") {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const room = await createRoomForUser(user);
    broadcastRoomUpdate(room);
    sendJson(res, 201, { room: roomSnapshot(room) });
    return;
  }

  const roomGetId = req.method === "GET" ? matchRoomPath(pathname, null) : null;
  if (roomGetId) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const room = await getRoomById(roomGetId);
    if (!room) {
      sendJson(res, 404, { error: "Room not found" });
      return;
    }
    sendJson(res, 200, { room: roomSnapshot(room) });
    return;
  }

  const watchId = req.method === "POST" ? matchRoomPath(pathname, "watch") : null;
  if (watchId) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const room = await getRoomById(watchId);
    if (!room) {
      sendJson(res, 404, { error: "Room not found" });
      return;
    }
    sendJson(res, 200, { room: roomSnapshot(room), role: "spectator" });
    return;
  }

  const joinId = req.method === "POST" ? matchRoomPath(pathname, "join") : null;
  if (joinId) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const result = await withRoomLock(joinId, async () => {
      const room = await getRoomById(joinId);
      if (!room) {
        return { code: 404, body: { error: "Room not found" } };
      }
      if (room.players.X && room.players.X.id === user.id) {
        return { code: 200, body: { room: roomSnapshot(room) } };
      }
      if (!room.players.O) {
        room.players.O = user;
        room.status = "playing";
        room.current = nextStarterForRoom(room);
        room.turnStartedAt = nowMs();
        touchRoom(room);
        await upsertRoomToDatabase(room);
        broadcastRoomUpdate(room);
        return { code: 200, body: { room: roomSnapshot(room) } };
      }
      if (room.players.O && room.players.O.id === user.id) {
        return { code: 200, body: { room: roomSnapshot(room) } };
      }
      return { code: 409, body: { error: "Room is full" } };
    });
    sendJson(res, result.code, result.body);
    return;
  }

  const leaveId = req.method === "POST" ? matchRoomPath(pathname, "leave") : null;
  if (leaveId) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const result = await withRoomLock(leaveId, async () => {
      const room = await getRoomById(leaveId);
      if (!room) {
        return { code: 404, body: { error: "Room not found" } };
      }
      const symbol = parseRoomUserSymbol(room, user);
      if (!symbol) {
        return { code: 403, body: { error: "You are not in this room" } };
      }

      if (symbol === "X" && room.players.O) {
        room.players.X = room.players.O;
        room.players.O = null;
      } else {
        room.players[symbol] = null;
      }

      if (!room.players.X && !room.players.O) {
        rooms.delete(leaveId);
        await deleteRoomFromDatabase(leaveId);
        broadcastRoomRemoved(leaveId);
        return { code: 200, body: { removed: true } };
      }

      resetRoomForNextRound(room, false);
      await upsertRoomToDatabase(room);
      broadcastRoomUpdate(room);
      return { code: 200, body: { removed: false, room: roomSnapshot(room) } };
    });
    sendJson(res, result.code, result.body);
    return;
  }

  const rematchId = req.method === "POST" ? matchRoomPath(pathname, "rematch") : null;
  if (rematchId) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    const result = await withRoomLock(rematchId, async () => {
      const room = await getRoomById(rematchId);
      if (!room) {
        return { code: 404, body: { error: "Room not found" } };
      }
      const symbol = parseRoomUserSymbol(room, user);
      if (!symbol) {
        return { code: 403, body: { error: "You are not in this room" } };
      }
      if (!room.players.X || !room.players.O) {
        return { code: 409, body: { error: "Need 2 players for rematch" } };
      }
      if (!(room.status === "won" || room.status === "draw")) {
        return { code: 409, body: { error: "Rematch is available only after game end" } };
      }
      resetRoomForNextRound(room, true);
      await upsertRoomToDatabase(room);
      broadcastRoomUpdate(room);
      return { code: 200, body: { room: roomSnapshot(room) } };
    });
    sendJson(res, result.code, result.body);
    return;
  }

  const moveId = req.method === "POST" ? matchRoomPath(pathname, "move") : null;
  if (moveId) {
    const user = getAuthUser(req);
    if (!user) {
      sendJson(res, 401, { error: "Missing or invalid token" });
      return;
    }
    let body;
    try {
      body = await parseBody(req);
    } catch (err) {
      sendJson(res, 400, { error: err.message || "Invalid JSON" });
      return;
    }
    const result = await withRoomLock(moveId, async () => {
      const room = await getRoomById(moveId);
      if (!room) {
        return { code: 404, body: { error: "Room not found" } };
      }
      if (room.status !== "playing") {
        return { code: 409, body: { error: "Game is not in playing state" } };
      }
      if (!room.players.O) {
        return { code: 409, body: { error: "Need 2 players before move" } };
      }
      const symbol = parseRoomUserSymbol(room, user);
      if (!symbol) {
        return { code: 403, body: { error: "You are not in this room" } };
      }
      if (room.current !== symbol) {
        return { code: 409, body: { error: "Not your turn" } };
      }

      const actionId = normalizeActionId(body.actionId);
      if (actionId) {
        const previous = await findActionResult(moveId, user.id, "move", actionId);
        if (previous) {
          return { code: 200, body: previous };
        }
      }

      const expectedVersion = body.expectedVersion;
      if (Number.isInteger(expectedVersion) && expectedVersion !== room.version) {
        return {
          code: 409,
          body: {
            error: "Room version mismatch",
            currentVersion: room.version
          }
        };
      }

      const position = body.position;
      if (!Number.isInteger(position)) {
        return { code: 400, body: { error: "position must be an integer" } };
      }
      if (position < 0 || position > 8) {
        return { code: 400, body: { error: "position out of range" } };
      }
      if (room.board[position]) {
        return { code: 409, body: { error: "Cell already occupied" } };
      }

      room.board[position] = symbol;
      let gameEnded = false;
      const winner = checkWinner(room.board);
      if (winner) {
        room.status = "won";
        room.winner = winner;
        gameEnded = true;
      } else if (boardFull(room.board)) {
        room.status = "draw";
        room.winner = null;
        gameEnded = true;
      } else {
        room.current = room.current === "X" ? "O" : "X";
        room.turnStartedAt = nowMs();
      }
      touchRoom(room);
      await upsertRoomToDatabase(room);
      if (gameEnded) {
        await appendGameRecord(room);
        await updateRatingsForFinishedRoom(room);
      }
      const responsePayload = { room: roomSnapshot(room) };
      if (actionId) {
        await saveActionResult(moveId, user.id, "move", actionId, responsePayload);
      }
      broadcastRoomUpdate(room);
      return { code: 200, body: responsePayload };
    });
    sendJson(res, result.code, result.body);
    return;
  }

  if (pathname.startsWith("/api/")) {
    sendJson(res, 404, { error: "Unknown endpoint" });
    return;
  }

  serveStatic(res, pathname);
}

async function main() {
  if (!fs.existsSync(CLIENT_DIR)) {
    throw new Error(`Client directory not found: ${CLIENT_DIR}`);
  }
  dbPool = new Pool(buildDbConfig());
  await applyMigrations();
  await loadRoomsFromDatabase();

  const cleanupTimer = setInterval(() => {
    cleanupRooms().catch((err) => {
      console.error("Room cleanup failed:", err.message);
    });
  }, ROOM_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref();

  const timeoutTimer = setInterval(() => {
    checkTurnTimeouts().catch((err) => {
      console.error("Turn timeout check failed:", err.message);
    });
  }, TURN_TIMEOUT_CHECK_INTERVAL_MS);
  timeoutTimer.unref();

  const sessionTimer = setInterval(() => {
    pruneExpiredSessions();
  }, SESSION_PRUNE_INTERVAL_MS);
  sessionTimer.unref();

  const rateLimitTimer = setInterval(() => {
    pruneRateLimitBuckets();
  }, RATE_LIMIT_PRUNE_INTERVAL_MS);
  rateLimitTimer.unref();

  const wsHeartbeatTimer = setInterval(() => {
    heartbeatSockets();
  }, WS_HEARTBEAT_INTERVAL_MS);
  wsHeartbeatTimer.unref();

  const server = http.createServer((req, res) => {
    const startedAt = process.hrtime.bigint();
    res.on("finish", () => {
      const elapsedNs = process.hrtime.bigint() - startedAt;
      const elapsedMs = Number(elapsedNs) / 1_000_000;
      recordHttpMetrics(res.statusCode || 0, elapsedMs);
    });
    handleRequest(req, res).catch((err) => {
      console.error("Unhandled server error:", err);
      sendJson(res, 500, { error: "Internal Server Error" });
    });
  });

  server.on("upgrade", (req, socket, head) => {
    handleWsUpgrade(req, socket, head).catch((err) => {
      console.error("WebSocket upgrade failed:", err.message);
      rejectUpgrade(socket, 500, "Internal Server Error");
    });
  });

  server.listen(PORT, HOST, () => {
    console.log(`Node server running at http://127.0.0.1:${PORT}`);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error("Failed to start Node server:", err);
    process.exit(1);
  });
}
