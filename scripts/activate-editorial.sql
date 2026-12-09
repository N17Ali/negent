UPDATE sources SET active = 0 WHERE url IN (
  'https://laravel.com/feed/', 'https://laravel.com/feed',
  'https://blog.rust-lang.org/feed.xml', 'https://go.dev/blog/feed.atom',
  'https://react.dev/rss.xml', 'https://nextjs.org/feed.xml',
  'https://nodejs.org/en/feed/blog.xml', 'https://www.djangoproject.com/rss/weblog/',
  'https://rubyonrails.org/feed.xml', 'https://devblogs.microsoft.com/dotnet/feed/'
);

INSERT OR IGNORE INTO sources (url, name, fetch_order)
VALUES ('https://www.cncf.io/feed/', 'CNCF', 43);

-- Reclassify unstarted articles after deploying the new worker. Preserve delivery history.
UPDATE articles SET status = 'raw', processed_at = NULL, retry_count = 0, error_message = NULL
WHERE delivered = 0 AND status IN ('selected', 'processing', 'done', 'failed')
  AND fetched_at >= datetime('now', '-72 hours')
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id = articles.source_id AND s.active = 1)
  AND NOT EXISTS (SELECT 1 FROM editorial_decisions e WHERE e.article_id = articles.id)
  AND NOT EXISTS (SELECT 1 FROM delivery_log log WHERE log.article_id = articles.id AND log.success = 1)
  AND NOT EXISTS (SELECT 1 FROM rich_article_links l
    JOIN rich_article_deliveries d ON d.url = l.url AND d.request_id = 0
    WHERE l.article_id = articles.id);
