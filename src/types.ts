export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  OPERATIONS_TOKEN?: string;
  GEMINI_API_KEY: string;
  GEMINI_SELECTION_QUOTAS?: string;
  GEMINI_TRANSLATION_QUOTAS?: string;
  GEMINI_EXTRACTION_QUOTAS?: string;
  GEMINI_ARTICLE_LINK_QUOTAS?: string;
  AGENTIC_CONTEXT_AUTO_APPROVE?: string;
  AGENTIC_TRANSLATION_QA?: string;
  NEGENT_SHADOW_MODE?: string;
  AGENTIC_READING_BRIEF?: string;
  AGENTIC_CONTEXT_SOURCES?: string;
  AGENTIC_PUBLICATION_HOSTS?: string;
  GEMINI_BACKGROUND_TEXT_QUOTAS?: string;
  GEMINI_LIVE_QUOTAS?: string;
  EDITORIAL_V2?: string;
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
