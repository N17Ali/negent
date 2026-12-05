export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  GEMINI_API_KEY: string;
}

export interface Source {
  id: number;
  url: string;
  name: string;
  active: number;
  last_fetched_at: string | null;
  fetch_order: number;
  added_by: number | null;
  created_at: string;
}

/** Article in `raw` state — fetched, not yet selected. */
export interface RawArticle {
  id: number;
  source_id: number;
  url: string;
  url_hash: string;
  title: string;
  content_snippet: string | null;
  published_at: string | null;
  fetched_at: string;
  source_name?: string;
}

/** Article in `selected` state — chosen by LLM, awaiting summarization. */
export interface SelectedArticle {
  id: number;
  source_id: number;
  url: string;
  title: string;
  content_snippet: string | null;
  published_at: string | null;
  fetched_at: string;
  source_name?: string;
}

export interface Subscriber {
  id: number;
  chat_id: number;
  username: string | null;
  first_name: string | null;
  is_active: number;
  is_admin: number;
  created_at: string;
  stopped_at: string | null;
}

export interface FeedItem {
  title: string;
  link: string;
  description: string;
  pubDate: string | null;
}

export interface GeminiResult {
  summary: string;
  full_fa: string;
  category: string;
  relevance_score: number;
}
