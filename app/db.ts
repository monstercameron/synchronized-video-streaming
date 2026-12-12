import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

const runtime = globalThis as typeof globalThis & { screeningDatabase?: DatabaseSync };

/** The single SQLite database, opened once per server process. */
export function database() {
  if (runtime.screeningDatabase) return runtime.screeningDatabase;

  const file = resolve(/* turbopackIgnore: true */ process.env.SCREENING_DB_PATH ?? ".data/screening.sqlite");
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // Compiling a statement costs more than running it, and the same few statements run on every request and event. Keep the
  // compiled ones. (The limit stops queries built with a varying number of "?" from filling the cache.)
  const prepare = db.prepare.bind(db);
  const compiled = new Map<string, StatementSync>();
  db.prepare = (sql: string) => {
    let statement = compiled.get(sql);
    if (!statement) {
      if (compiled.size >= 120) compiled.clear();
      statement = prepare(sql);
      compiled.set(sql, statement);
    }
    return statement;
  };
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      -- In WAL mode NORMAL cannot corrupt the database; at worst the last moments before a power cut are lost. It avoids a
      -- disk flush after every chat message and playback command.
      PRAGMA synchronous = NORMAL;
      PRAGMA journal_size_limit = 8388608;
      PRAGMA cache_size = -16000;
      PRAGMA temp_store = MEMORY;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 2500;
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY, host_id TEXT NOT NULL,
        playing INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0,
        anchor_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS members (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id),
        session_hash TEXT NOT NULL, name TEXT NOT NULL,
        UNIQUE(room_id, session_hash)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id),
        author_id TEXT NOT NULL REFERENCES members(id), text TEXT NOT NULL, sent_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id, id);
      CREATE TABLE IF NOT EXISTS media (
        id TEXT PRIMARY KEY, rel_path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT NOT NULL,
        duration REAL NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
        container TEXT NOT NULL, vcodec TEXT NOT NULL, acodec TEXT NOT NULL,
        size INTEGER NOT NULL, bitrate INTEGER NOT NULL,
        compat TEXT NOT NULL, note TEXT NOT NULL, faststart INTEGER NOT NULL,
        sig TEXT NOT NULL, captions TEXT NOT NULL, poster TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revoked_admin_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS media_meta (
        media_id TEXT PRIMARY KEY, data TEXT NOT NULL, fetched_at INTEGER NOT NULL, model TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_progress (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL,
        position REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, media_id)
      );
      CREATE INDEX IF NOT EXISTS room_progress_media ON room_progress(media_id);
      CREATE TABLE IF NOT EXISTS youtube_videos (
        id TEXT PRIMARY KEY,
        youtube_id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        duration REAL NOT NULL DEFAULT 0,
        added_at INTEGER NOT NULL
      );
    `);
    const now = Date.now();
    const columns = db.prepare("PRAGMA table_info(rooms)").all() as { name: string }[];
    if (!columns.some(column => column.name === "media_id")) db.exec("ALTER TABLE rooms ADD COLUMN media_id TEXT");
    if (!columns.some(column => column.name === "owner_session_hash")) {
      db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE rooms ADD COLUMN owner_session_hash TEXT;
        UPDATE rooms SET owner_session_hash = (
          SELECT session_hash FROM members WHERE members.id = rooms.host_id AND members.room_id = rooms.id
        );
        COMMIT;
      `);
    }
    if (!columns.some(column => column.name === "last_active_at")) {
      db.exec(`
        BEGIN IMMEDIATE;
        ALTER TABLE rooms ADD COLUMN last_active_at INTEGER NOT NULL DEFAULT 0;
        UPDATE rooms SET last_active_at = CASE WHEN anchor_at > 0 THEN anchor_at ELSE ${now} END;
        COMMIT;
      `);
    }
    const mediaColumns = db.prepare("PRAGMA table_info(media)").all() as { name: string }[];
    if (!mediaColumns.some(column => column.name === "added_at")) {
      db.exec(`ALTER TABLE media ADD COLUMN added_at INTEGER NOT NULL DEFAULT ${now}`);
    }
    if (!mediaColumns.some(column => column.name === "last_watched_at")) {
      db.exec(`ALTER TABLE media ADD COLUMN last_watched_at INTEGER NOT NULL DEFAULT ${now}`);
    }
    db.exec("CREATE INDEX IF NOT EXISTS rooms_owner ON rooms(owner_session_hash)");
    // On restart, preserve where playing rooms had reached instead of rewinding them to the previous play anchor.
    const playingRooms = db.prepare(`
      SELECT r.id, r.media_id AS mediaId, r.position, r.anchor_at AS anchorAt, COALESCE(m.duration, y.duration) AS duration
      FROM rooms r
      LEFT JOIN media m ON m.id = r.media_id
      LEFT JOIN youtube_videos y ON y.id = r.media_id
      WHERE r.playing = 1
    `).all() as { id: string; mediaId: string | null; position: number; anchorAt: number; duration: number | null }[];
    if (playingRooms.length) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const updateRoom = db.prepare("UPDATE rooms SET playing = 0, position = ?, anchor_at = ?, revision = revision + 1 WHERE id = ?");
        const saveBookmark = db.prepare(`
          INSERT INTO room_progress (room_id, media_id, position, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(room_id, media_id) DO UPDATE SET position = excluded.position, updated_at = excluded.updated_at
        `);
        for (const room of playingRooms) {
          const elapsed = Math.max(0, now - room.anchorAt) / 1000;
          const raw = room.position + elapsed;
          const duration = room.duration && room.duration > 0 ? room.duration : undefined;
          const clamped = duration !== undefined ? Math.min(duration, raw) : raw;
          const position = duration !== undefined && clamped >= Math.max(0, duration - 5) ? 0 : clamped;
          updateRoom.run(position, now, room.id);
          if (room.mediaId && position >= 1) saveBookmark.run(room.id, room.mediaId, position, now);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
  runtime.screeningDatabase = db;
  return db;
}
