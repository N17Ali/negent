INSERT OR IGNORE INTO sources (url, name, fetch_order) VALUES
  ('https://techcrunch.com/feed/', 'TechCrunch', 1),
  ('https://www.theverge.com/rss/index.xml', 'The Verge', 2),
  ('https://feeds.arstechnica.com/arstechnica/index', 'Ars Technica', 3),
  ('https://hnrss.org/frontpage', 'Hacker News', 4),
  ('https://openai.com/blog/rss.xml', 'OpenAI Blog', 5),
  ('https://feeds.feedburner.com/ign/news', 'IGN', 7),
  ('https://www.eurogamer.net/feed', 'Eurogamer', 8),
  ('https://www.rockpapershotgun.com/feed', 'Rock Paper Shotgun', 9);

-- First cohort is enabled on seed application. The remaining verified feeds
-- are catalogued for later activation without expanding the initial rotation.
INSERT OR IGNORE INTO sources (url, name, fetch_order, active) VALUES
  ('https://laravel.com/feed', 'Laravel Blog', 10, 1),
  ('https://lobste.rs/rss', 'Lobsters', 11, 1),
  ('https://blog.rust-lang.org/feed.xml', 'Rust Blog', 12, 1),
  ('https://go.dev/blog/feed.atom', 'Go Blog', 13, 1),
  ('https://react.dev/rss.xml', 'React Blog', 14, 0),
  ('https://nextjs.org/feed.xml', 'Next.js Blog', 15, 0),
  ('https://nodejs.org/en/feed/blog.xml', 'Node.js Blog', 16, 0),
  ('https://www.djangoproject.com/rss/weblog/', 'Django Weblog', 17, 0),
  ('https://rubyonrails.org/feed.xml', 'Ruby on Rails Blog', 18, 0),
  ('https://devblogs.microsoft.com/dotnet/feed/', '.NET Blog', 19, 0);
