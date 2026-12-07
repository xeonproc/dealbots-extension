export const config = {
  // "slickdeals" - fully automated (default): reads Slickdeals' public RSS
  //                feed, code parses prices, the blurb step only writes copy
  // "manual"     - read pipeline/candidates.json, which you fill in by hand
  // "mock"       - read pipeline/fixtures/*.json (for testing the pipeline
  //                itself, not real deals)
  // "live"       - call sources/keepaLive.js (not implemented yet, requires
  //                a paid Keepa plan or a PA-API-eligible Associates account)
  dataSource: process.env.DATA_SOURCE || "slickdeals",

  // Default blurb writer is the Gemini API free tier: no billing account,
  // one generateContent call per run. Unset BLURB_PROVIDER to keep that.
  // "template" skips the model. "anthropic" is optional and stays off
  // unless set explicitly — a leftover ANTHROPIC_API_KEY is not enough.
  blurbProvider: (process.env.BLURB_PROVIDER || "gemini").trim().toLowerCase() || "gemini",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  // Stable Flash-Lite. Free-tier input and output are free of charge.
  // Override with GEMINI_MODEL only to another free-tier model.
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  // Tried once the primary model has failed (including after retries).
  // gemini-3.1-flash-lite is the other current Flash-Lite on the Gemini
  // API models page. Its free-tier input and output, including thinking
  // tokens, are "Free of charge" on the pricing page (checked 2026-12-07).
  // Not gemini-2.5-flash-lite: new projects are pointed at a current
  // Flash-Lite. Override with GEMINI_FALLBACK_MODEL. "off" skips it.
  geminiFallbackModel: process.env.GEMINI_FALLBACK_MODEL || "gemini-3.1-flash-lite",

  anthropicApiKey: process.env.ANTHROPIC_API_KEY || "",
  // Used only when BLURB_PROVIDER=anthropic.
  anthropicModel: process.env.ANTHROPIC_MODEL || "claude-haiku-4-5",
  // Only needed if ANTHROPIC_API_KEY is an org-level key not scoped to a
  // workspace (Console error: "not scoped to a workspace"). Prefer creating
  // a workspace-scoped key instead, which needs no extra header.
  anthropicWorkspaceId: process.env.ANTHROPIC_WORKSPACE_ID || "",
  keepaApiKey: process.env.KEEPA_API_KEY || "",

  affiliateTag: process.env.AFFILIATE_TAG || "dealbots00-20",

  // A product counts as "trending" if its Best Sellers Rank improved
  // (got numerically lower = more popular) by at least this fraction
  // between the oldest and newest rankHistory samples.
  trendingRankImprovementPct: Number(process.env.TRENDING_RANK_IMPROVEMENT_PCT || 0.3),

  // A trending product only qualifies as a "deal" if it's discounted at
  // least this much vs. its own 90-day average price.
  minDiscountPct: Number(process.env.MIN_DISCOUNT_PCT || 20),

  // deals[0] is the extension's featured pick; the rest populate the "see
  // other deals" page — one blurb call per run covers both surfaces.
  maxDealsPerDay: Number(process.env.MAX_DEALS_PER_DAY || 8),

  moreDealsUrl: process.env.MORE_DEALS_URL || "https://xeonproc.github.io/dealbots-extension/",

  // Daily social posting — both optional. Unset either pair and that
  // channel is skipped (logged, not an error). See README for setup.
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || "",
  telegramChatId: process.env.TELEGRAM_CHAT_ID || "",
  mastodonInstanceUrl: process.env.MASTODON_INSTANCE_URL || "",
  mastodonAccessToken: process.env.MASTODON_ACCESS_TOKEN || "",

  // Kill switch. When set, the run writes an empty paused feed and does
  // not archive or post. See README "Kill switch".
  feedPaused: /^(1|true|yes)$/i.test(process.env.FEED_PAUSED || ""),
};
