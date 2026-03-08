CREATE TABLE IF NOT EXISTS rooms (
  id VARCHAR(6) PRIMARY KEY,
  players_x JSONB,
  players_o JSONB,
  board JSONB NOT NULL,
  current VARCHAR(1) NOT NULL,
  status VARCHAR(16) NOT NULL,
  winner VARCHAR(1),
  round INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  turn_started_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

ALTER TABLE rooms ADD COLUMN IF NOT EXISTS players_x JSONB;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS players_o JSONB;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS board JSONB NOT NULL DEFAULT '["","","","","","","","",""]'::jsonb;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS current VARCHAR(1) NOT NULL DEFAULT 'X';
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'waiting';
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS winner VARCHAR(1);
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS round INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS turn_started_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS updated_at BIGINT NOT NULL DEFAULT 0;

UPDATE rooms
SET board = '["","","","","","","","",""]'::jsonb
WHERE board IS NULL OR jsonb_typeof(board) <> 'array' OR jsonb_array_length(board) <> 9;

UPDATE rooms
SET turn_started_at = COALESCE(NULLIF(turn_started_at, 0), updated_at, (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT)
WHERE turn_started_at IS NULL OR turn_started_at = 0;

UPDATE rooms
SET updated_at = COALESCE(NULLIF(updated_at, 0), (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT)
WHERE updated_at IS NULL OR updated_at = 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rooms_status_check') THEN
    ALTER TABLE rooms
      ADD CONSTRAINT rooms_status_check
      CHECK (status IN ('waiting', 'playing', 'won', 'draw'));
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rooms_current_check') THEN
    ALTER TABLE rooms
      ADD CONSTRAINT rooms_current_check
      CHECK (current IN ('X', 'O'));
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rooms_winner_check') THEN
    ALTER TABLE rooms
      ADD CONSTRAINT rooms_winner_check
      CHECK (winner IS NULL OR winner IN ('X', 'O'));
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rooms_round_check') THEN
    ALTER TABLE rooms
      ADD CONSTRAINT rooms_round_check
      CHECK (round >= 1);
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rooms_version_check') THEN
    ALTER TABLE rooms
      ADD CONSTRAINT rooms_version_check
      CHECK (version >= 1);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS game_records (
  id TEXT PRIMARY KEY,
  room_id VARCHAR(6) NOT NULL,
  status VARCHAR(16) NOT NULL,
  winner VARCHAR(1),
  board JSONB NOT NULL,
  players JSONB NOT NULL,
  round INTEGER NOT NULL,
  finished_at BIGINT NOT NULL
);

ALTER TABLE game_records ADD COLUMN IF NOT EXISTS room_id VARCHAR(6) NOT NULL DEFAULT '';
ALTER TABLE game_records ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'draw';
ALTER TABLE game_records ADD COLUMN IF NOT EXISTS winner VARCHAR(1);
ALTER TABLE game_records ADD COLUMN IF NOT EXISTS board JSONB NOT NULL DEFAULT '["","","","","","","","",""]'::jsonb;
ALTER TABLE game_records ADD COLUMN IF NOT EXISTS players JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE game_records ADD COLUMN IF NOT EXISTS round INTEGER NOT NULL DEFAULT 1;
ALTER TABLE game_records ADD COLUMN IF NOT EXISTS finished_at BIGINT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'game_records_status_check') THEN
    ALTER TABLE game_records
      ADD CONSTRAINT game_records_status_check
      CHECK (status IN ('won', 'draw'));
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'game_records_winner_check') THEN
    ALTER TABLE game_records
      ADD CONSTRAINT game_records_winner_check
      CHECK (winner IS NULL OR winner IN ('X', 'O'));
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS room_action_logs (
  room_id VARCHAR(6) NOT NULL,
  user_id TEXT NOT NULL,
  action_type VARCHAR(16) NOT NULL,
  action_id TEXT NOT NULL,
  response JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (room_id, user_id, action_type, action_id)
);

CREATE TABLE IF NOT EXISTS player_ratings (
  user_id TEXT PRIMARY KEY,
  nickname TEXT NOT NULL,
  rating INTEGER NOT NULL DEFAULT 1000,
  games_played INTEGER NOT NULL DEFAULT 0,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS nickname TEXT NOT NULL DEFAULT '';
ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS rating INTEGER NOT NULL DEFAULT 1000;
ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS games_played INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS wins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS losses INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS draws INTEGER NOT NULL DEFAULT 0;
ALTER TABLE player_ratings ADD COLUMN IF NOT EXISTS updated_at BIGINT NOT NULL DEFAULT 0;

UPDATE player_ratings
SET updated_at = COALESCE(NULLIF(updated_at, 0), (EXTRACT(EPOCH FROM now()) * 1000)::BIGINT)
WHERE updated_at IS NULL OR updated_at = 0;

CREATE INDEX IF NOT EXISTS idx_rooms_updated_at
  ON rooms(updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_rooms_status
  ON rooms(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_game_records_finished_at
  ON game_records(finished_at DESC);

CREATE INDEX IF NOT EXISTS idx_game_records_players_x
  ON game_records((players->'X'->>'id'));

CREATE INDEX IF NOT EXISTS idx_game_records_players_o
  ON game_records((players->'O'->>'id'));

CREATE INDEX IF NOT EXISTS idx_action_logs_created_at
  ON room_action_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_player_ratings_order
  ON player_ratings(rating DESC, games_played DESC, updated_at ASC);
