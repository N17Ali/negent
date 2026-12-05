INSERT OR IGNORE INTO rich_article_translations (url) SELECT url FROM translation_requests;
INSERT OR IGNORE INTO rich_article_deliveries (url, chat_id, request_id)
  SELECT url, chat_id, COALESCE(message_id, -1) FROM translation_requests;
DELETE FROM translation_requests
WHERE EXISTS (SELECT 1 FROM rich_article_deliveries d WHERE d.url = translation_requests.url
  AND d.chat_id = translation_requests.chat_id AND d.request_id = COALESCE(translation_requests.message_id, -1));
