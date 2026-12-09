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

CREATE TABLE IF NOT EXISTS editorial_daily_slots (
  edition_day TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  article_url TEXT NOT NULL,
  PRIMARY KEY (edition_day, chat_id, article_url)
);
