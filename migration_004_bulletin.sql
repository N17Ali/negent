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
