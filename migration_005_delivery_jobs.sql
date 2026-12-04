CREATE TABLE IF NOT EXISTS bulletin_audio (
  edition_day TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  part_index INTEGER NOT NULL,
  pcm BLOB NOT NULL,
  PRIMARY KEY (edition_day, chunk_index, part_index)
);

CREATE TABLE IF NOT EXISTS bulletin_deliveries (
  edition_day TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (edition_day, chat_id)
);

CREATE TABLE IF NOT EXISTS article_translations (
  url TEXT PRIMARY KEY,
  sections TEXT,
  next_section INTEGER NOT NULL DEFAULT 0,
  translated TEXT NOT NULL DEFAULT '',
  document TEXT,
  error_count INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  failed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS translation_requests (
  url TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  PRIMARY KEY (url, chat_id)
);
