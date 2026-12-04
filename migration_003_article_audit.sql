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
