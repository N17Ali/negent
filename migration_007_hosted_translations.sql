ALTER TABLE article_translations ADD COLUMN public_id TEXT;
ALTER TABLE article_translations ADD COLUMN completed_at TEXT;

-- Legacy entries have no completion timestamp. Use insertion order for their tie-break.
UPDATE article_translations
SET public_id = lower(hex(randomblob(16))), completed_at = '1970-01-01 00:00:00.000'
WHERE document IS NOT NULL;

DELETE FROM article_translations WHERE rowid IN (
  SELECT rowid FROM article_translations WHERE document IS NOT NULL
  ORDER BY completed_at DESC, rowid DESC LIMIT -1 OFFSET 1000
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_translation_public_id ON article_translations(public_id);
CREATE INDEX IF NOT EXISTS idx_translation_retention ON article_translations(completed_at DESC) WHERE document IS NOT NULL;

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
