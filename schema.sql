CREATE TABLE IF NOT EXISTS telegram_webhook_updates (
  update_id INTEGER PRIMARY KEY,
  lease TEXT NOT NULL,
  touched_at TEXT NOT NULL DEFAULT (datetime('now')),
  done INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_webhook_updates_age ON telegram_webhook_updates(touched_at);

CREATE TABLE IF NOT EXISTS editorial_inspection_retry (
  article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  retry_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS editorial_news_fanout (
  event_key TEXT PRIMARY KEY NOT NULL REFERENCES editorial_news(event_key) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS editorial_news_cooldown (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  retry_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bulletin_audio_dispatches (
  edition_day TEXT NOT NULL REFERENCES bulletin_editions(edition_day) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  part INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent')),
  PRIMARY KEY (edition_day, chat_id, part)
);

CREATE TABLE IF NOT EXISTS model_call_reservations (
  id TEXT PRIMARY KEY NOT NULL,
  pool TEXT NOT NULL,
  reserved_at INTEGER NOT NULL,
  quota_day TEXT NOT NULL,
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0)
);

CREATE INDEX IF NOT EXISTS idx_model_call_pool_time ON model_call_reservations(pool, reserved_at);
CREATE INDEX IF NOT EXISTS idx_model_call_pool_day ON model_call_reservations(pool, quota_day);

CREATE TABLE IF NOT EXISTS model_quota_cooldowns (
  pool TEXT PRIMARY KEY NOT NULL,
  blocked_until INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  url             TEXT    NOT NULL UNIQUE,
  name            TEXT    NOT NULL,
  active          INTEGER NOT NULL DEFAULT 1,
  last_fetched_at TEXT,
  fetch_order     INTEGER NOT NULL DEFAULT 0,
  added_by        INTEGER,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS source_poll_state (
  source_id INTEGER PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
  next_at TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS articles (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id       INTEGER NOT NULL REFERENCES sources(id),
  url             TEXT    NOT NULL,
  url_hash        TEXT    NOT NULL,
  title           TEXT    NOT NULL,
  content_snippet TEXT,
  media_url       TEXT,
  media_type      TEXT,
  published_at    TEXT,
  fetched_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  status          TEXT    NOT NULL DEFAULT 'raw',
  summary_fa      TEXT,
  full_fa         TEXT,
  category        TEXT,
  relevance_score INTEGER,
  processed_at    TEXT,
  error_message   TEXT,
  retry_count     INTEGER NOT NULL DEFAULT 0,
  delivered       INTEGER NOT NULL DEFAULT 0,
  delivered_at    TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_articles_url_hash ON articles(url_hash);
CREATE INDEX IF NOT EXISTS idx_articles_status ON articles(status, fetched_at);
CREATE INDEX IF NOT EXISTS idx_articles_delivery ON articles(status, delivered, relevance_score DESC, published_at DESC);

CREATE TABLE IF NOT EXISTS subscribers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    INTEGER NOT NULL UNIQUE,
  username   TEXT,
  first_name TEXT,
  is_active  INTEGER NOT NULL DEFAULT 1,
  is_admin   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now')),
  stopped_at TEXT
);

CREATE TABLE IF NOT EXISTS delivery_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER NOT NULL REFERENCES articles(id),
  chat_id    INTEGER NOT NULL,
  sent_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  success    INTEGER NOT NULL DEFAULT 1,
  error      TEXT
);

CREATE INDEX IF NOT EXISTS idx_delivery_log_article ON delivery_log(article_id, chat_id);
CREATE INDEX IF NOT EXISTS idx_delivery_log_chat_hour ON delivery_log(chat_id, sent_at) WHERE success = 1;

CREATE TABLE IF NOT EXISTS article_audit (
  id INTEGER PRIMARY KEY,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  stage TEXT NOT NULL,
  observed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_article_audit_url ON article_audit(url, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_article_audit_age ON article_audit(observed_at);

CREATE TRIGGER IF NOT EXISTS audit_article_insert AFTER INSERT ON articles
BEGIN
  INSERT INTO article_audit (url, title, stage) VALUES (NEW.url, NEW.title, NEW.status);
END;

CREATE TRIGGER IF NOT EXISTS audit_article_transition AFTER UPDATE OF status, delivered ON articles
WHEN NEW.status <> OLD.status OR NEW.delivered <> OLD.delivered
BEGIN
  INSERT INTO article_audit (url, title, stage)
  VALUES (NEW.url, NEW.title, CASE WHEN NEW.delivered > OLD.delivered THEN 'delivered' ELSE NEW.status END);
END;

CREATE TABLE IF NOT EXISTS bulletin_stories (
  article_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  summary_fa TEXT NOT NULL,
  source_excerpt TEXT,
  selected_at TEXT NOT NULL,
  relevance_score INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bulletin_stories_selected ON bulletin_stories(selected_at);

CREATE TRIGGER IF NOT EXISTS snapshot_bulletin_story AFTER UPDATE OF status ON articles
WHEN NEW.status = 'done' AND OLD.status <> 'done' AND NEW.summary_fa IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO bulletin_stories
    (article_id, title, url, summary_fa, source_excerpt, selected_at, relevance_score)
  VALUES (NEW.id, NEW.title, NEW.url, NEW.summary_fa, NEW.content_snippet,
          COALESCE(OLD.processed_at, NEW.processed_at, datetime('now')), COALESCE(NEW.relevance_score, 0));
END;

CREATE TABLE IF NOT EXISTS bulletin_editions (
  edition_day TEXT PRIMARY KEY,
  cutoff_at TEXT NOT NULL,
  story_ids TEXT NOT NULL,
  script TEXT,
  claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
  attempts INTEGER NOT NULL DEFAULT 1
);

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
  public_id TEXT,
  completed_at TEXT,
  error_count INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  failed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS translation_requests (
  url TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  message_id INTEGER,
  PRIMARY KEY (url, chat_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_translation_public_id ON article_translations(public_id);
CREATE INDEX IF NOT EXISTS idx_translation_retention ON article_translations(completed_at DESC) WHERE document IS NOT NULL;

CREATE TABLE IF NOT EXISTS rich_article_translations (
  url TEXT PRIMARY KEY,
  title TEXT,
  source_name TEXT,
  feed_url TEXT,
  template TEXT,
  translated TEXT NOT NULL DEFAULT '[]',
  parts TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  failure TEXT,
  lease_id TEXT,
  lease_at TEXT,
  retry_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rich_translation_metadata (
  url TEXT NOT NULL REFERENCES rich_article_translations(url) ON DELETE CASCADE,
  first_unit_id INTEGER NOT NULL,
  metadata TEXT NOT NULL,
  PRIMARY KEY (url, first_unit_id)
);

CREATE TABLE IF NOT EXISTS rich_translation_note_reviews (
  url TEXT NOT NULL,
  first_unit_id INTEGER NOT NULL,
  note_index INTEGER NOT NULL CHECK (note_index BETWEEN 1 AND 3),
  decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')),
  reviewed_by INTEGER NOT NULL,
  note TEXT NOT NULL,
  reviewed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (url, first_unit_id, note_index),
  FOREIGN KEY (url, first_unit_id)
    REFERENCES rich_translation_metadata(url, first_unit_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS rich_article_links (
  article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  url TEXT NOT NULL REFERENCES rich_article_translations(url) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rich_article_links_url ON rich_article_links(url);

CREATE TABLE IF NOT EXISTS rich_article_deliveries (
  url TEXT NOT NULL REFERENCES rich_article_translations(url) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  request_id INTEGER NOT NULL,
  next_part INTEGER NOT NULL DEFAULT 0,
  first_message_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  lease_id TEXT,
  lease_at TEXT,
  retry_at TEXT,
  error TEXT,
  PRIMARY KEY (url, chat_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_rich_article_deliveries_chat ON rich_article_deliveries(chat_id, request_id, status);


CREATE TRIGGER IF NOT EXISTS cap_translations_after_insert
AFTER INSERT ON article_translations
WHEN NEW.document IS NOT NULL
BEGIN
  DELETE FROM article_translations WHERE rowid IN (
    SELECT rowid FROM article_translations WHERE document IS NOT NULL
    ORDER BY completed_at DESC, rowid DESC LIMIT -1 OFFSET 1000
  );
END;

CREATE TRIGGER IF NOT EXISTS cap_translations_after_completion
AFTER UPDATE OF document ON article_translations
WHEN NEW.document IS NOT NULL
BEGIN
  DELETE FROM article_translations WHERE rowid IN (
    SELECT rowid FROM article_translations WHERE document IS NOT NULL
    ORDER BY completed_at DESC, rowid DESC LIMIT -1 OFFSET 1000
  );
END;

CREATE TABLE IF NOT EXISTS editorial_decisions (
  article_id INTEGER PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  route TEXT NOT NULL CHECK (route IN ('urgent_news', 'bulletin_news', 'feature', 'reject')),
  reason TEXT NOT NULL,
  evidence TEXT,
  rank INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS editorial_news (
  event_key TEXT PRIMARY KEY NOT NULL,
  route TEXT NOT NULL CHECK (route IN ('urgent_news', 'bulletin_news')),
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  published_at TEXT,
  discovered_at TEXT NOT NULL,
  summary_fa TEXT,
  ready_at TEXT,
  translation_lease TEXT,
  translation_retry_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_editorial_news_ready ON editorial_news(ready_at);

CREATE TABLE IF NOT EXISTS editorial_news_deliveries (
  event_key TEXT NOT NULL REFERENCES editorial_news(event_key) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('sending', 'sent', 'pending', 'unknown', 'blocked', 'rejected')),
  claim TEXT,
  retry_at TEXT,
  sent_at TEXT,
  PRIMARY KEY (event_key, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_news_deliveries_pending ON editorial_news_deliveries(state, retry_at);
CREATE INDEX IF NOT EXISTS idx_news_deliveries_chat ON editorial_news_deliveries(chat_id, state, retry_at);

CREATE TABLE IF NOT EXISTS editorial_daily_slots (
  edition_day TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  article_url TEXT NOT NULL,
  PRIMARY KEY (edition_day, chat_id, article_url)
);
