# Dealbots — AI Deal of the Day

A Chrome extension that shows one picked "deal of the day," found
automatically from public deal posts, plus a "see other deals" page with
the rest of the day's picks. The short blurb is written by the Gemini API
free tier when `GEMINI_API_KEY` is set, and by a plain template when it is
not. Live at:

- Extension: load unpacked from `extension/` (not yet published to the
  Chrome Web Store)
- Deals page: https://xeonproc.github.io/dealbots-extension/
- Public feed: https://xeonproc.github.io/dealbots-extension/extension/deals.json

## How it works

```
pipeline/  (run daily, e.g. via GitHub Actions)
  1. Fetch candidate posts        -> sources/slickdeals.js (Slickdeals' public RSS feed)
  2. Parse price in code          -> parseDealText.js
  3. Re-check before publishing   -> verifyDeal.js (thread still open; product-page price within 10%)
  4. Blurb                        -> rankWithClaude.js (Gemini free tier, or a template)
  5. Write feed                   -> buildFeed.js -> extension/deals.json
  6. Write archive + sitemap      -> archive.js -> deals/<date>.html, sitemap.xml, robots.txt
  7. Post to socials (optional)   -> notify.js -> Telegram / Mastodon, if configured
  8. `git push`                   -> GitHub Pages republishes everything

extension/  (Chrome Manifest V3 extension)
  popup.js fetches the live GitHub Pages feed (falls back to the bundled
  extension/deals.json if that's unreachable) and renders only deals[0] —
  the featured pick — plus a "See other deals" link to the deals page.
  "Buy Now" links already have ?tag=<AFFILIATE_TAG> appended.

index.html  (GitHub Pages root, .nojekyll — served directly, not via Jekyll)
  Reads the same deals.json and renders every pick from today's run as a
  card grid, with deals[0] called out as "Today's Pick". Shares its styling
  with deals/*.html via assets/deals.css.

deals/<date>.html  (one permanent page per day, e.g. deals/2026-09-30.html)
  Same design as index.html, but with that day's data embedded directly in
  the HTML (not fetched via JS) so search crawlers see real content without
  executing JavaScript, and old pages keep showing their own day's picks
  forever. This is the SEO acquisition channel — see "Traffic strategy".
```

The pipeline never runs inside the browser. A Gemini API key, if you add
one, never ships in the extension — only your machine or GitHub Actions
sees it. With no key, the daily run still publishes and fills each blurb
from the parsed price and price claim. The extension itself just fetches
a static JSON feed.

### Why Slickdeals' RSS feed instead of Keepa or Amazon PA-API?

The original plan was Amazon's own Product Advertising API, but that's
gated behind 3 qualifying sales through your Associates link in the last
180 days — not available on day one. Keepa (a paid alternative) has no free
tier (cheapest plan is €49/month). Scraping amazon.com directly isn't an
option — it violates Amazon's Conditions of Use.

Slickdeals publishes an **official public RSS feed** of their Hot Deals
forum — RSS is a syndication format meant for exactly this kind of
programmatic consumption, so it's not a scrape. Posts that link to Amazon
carry the ASIN directly, and the community's "Thumb Score" is a real,
human-validated "this is a genuinely good deal" signal — arguably better
for this purpose than Google Trends, since it's shopping-specific.

One thing worth knowing: those Amazon links in the RSS feed carry
Slickdeals' own affiliate tag. The pipeline extracts only the ASIN and
rebuilds the URL with `AFFILIATE_TAG` instead of reusing their link — so
the commission that click would've earned Slickdeals goes to you instead.
That's a deliberate tradeoff accepted for now; switch `DATA_SOURCE=live`
(Amazon PA-API) once you qualify, and this goes away entirely.

Because Slickdeals posts are free text ("$45.99 after promo code X", "was
$80 now $45", etc.), `parseDealText.js` reads the current price, the was
price, and whether a code is required with fixed patterns. `discountPct`
is always `round((list − price) / list)`, never a number the model
produced. A deal whose price, list price, and discount don't agree — or
whose price is not below the list price — is dropped before the feed is
written. The model only writes the blurb under "Why this made the cut",
and a dollar amount or "N% off" that doesn't match the parsed price fields
is dropped. If no key is set, or the call fails or is rate-limited, the
blurb is a plain sentence from those same fields: the price, a was-price
and percent when both were parsed, and a price claim only when it is
exactly "On sale", "Lowest price", or "Coupon deal" (the only labels
`parseDealText.js` emits). It does not name a store. The "checked against
price history" flag is set only by the Keepa/fixture path, which compares
the price to the product's own 90-day average. `sources/keepaLive.js` is
still an unimplemented stub and needs a paid key; the daily path does not
call it.

Before the blurb is written, the pipeline re-fetches the source thread and
drops the post when that thread is marked expired or sold out. Posts from
the last 24 hours rank higher. It also fetches the product page and drops
the pick when the price on that page is more than 10% above the parsed
price. A coupon counts only when the page shows one: a percent off, a
dollar amount, or a coupon price. A checkout code that appears only in the
post is not applied, so the price printed on the page is the one compared.
If the product page is blocked or the price cannot be read, the pick stays
with `priceVerified: false` and ranks behind any pick whose price did
verify, so an unverified pick is not first when a verified one exists.
`verifiedAt` is set only when `priceVerified` is true. The check reads the
price the product link itself shows, which can be a default variation, and
it gives up when the page is a challenge or the markup has no single
buy-box price.

## Status

- ✅ Extension UI (popup) — confirmed working, loaded unpacked in Chrome
- ✅ Fully automated pipeline (`DATA_SOURCE=slickdeals`, the default) — ranks in code and returns up to 8 picks per run. The blurb step does not choose the picks.
- ✅ Blurbs default to Gemini `gemini-3.5-flash-lite` on the free tier (no billing account). Transient errors are retried, then `gemini-3.1-flash-lite` is tried. No key, or a failure of both models, publishes a template blurb instead of skipping the day. See "Free blurb writer".
- ✅ "See other deals" page (`index.html`, GitHub Pages root) — colorful card grid of every pick, confirmed working including product images (needed `referrerpolicy="no-referrer"` — Slickdeals' image CDN blocks cross-origin embeds by Referer header otherwise)
- ✅ Repo pushed to GitHub: https://github.com/xeonproc/dealbots-extension
- ✅ GitHub Pages serving both the feed and the deals page publicly
- ✅ Daily workflow reads `GEMINI_API_KEY` (optional). `ANTHROPIC_API_KEY` is no longer used by Actions and can be deleted from repository secrets.
- ⏳ Amazon PA-API integration (`pipeline/src/sources/keepaLive.js`) — stubbed, throws until implemented (blocked on 3 qualifying sales)
- ✅ GitHub Actions daily workflow (`.github/workflows/daily-deals.yml`) updated for `DATA_SOURCE=slickdeals`, ready to test via manual `workflow_dispatch`
- ✅ Chrome Web Store submission — submitted, pending review
- ✅ Privacy policy page (`privacy.html`) — live, linked from the submission
- ✅ SEO archive (`deals/<date>.html`) + `sitemap.xml` + `robots.txt` — wired into the daily pipeline run, confirmed working locally
- ✅ Telegram (@dealbotsai) and Mastodon (@xeonproc) auto-posting — confirmed live, real posts going out daily via GitHub Actions
- ✅ Cross-links from the extension popup and deals page to both channels, plus hashtags on social posts
- ✅ Featured pick now requires real discount evidence (`discountPct >= MIN_DISCOUNT_PCT` or an explicit `priceClaim`) — fixes picks like a full-price chair or a $6.66 item with no discount ending up featured

**Gotcha worth knowing if defaults ever seem ignored:** `pipeline/.env` overrides
`pipeline/src/config.js` defaults for anything it sets, even a var the code
no longer expects you to set. This bit us once — `.env` had `ANTHROPIC_MODEL`
and `MAX_DEALS_PER_DAY` hardcoded from early setup, which silently overrode
later default changes in `config.js` for both. The same applies to
`GEMINI_MODEL`: leave it unset unless you mean to override, and only point
it at a model whose free-tier price is "Free of charge". If a code default
change doesn't seem to take effect, check `.env` first.

## Running the pipeline

Requires [Node.js](https://nodejs.org) 20+.

**Day to day (fully automatic):**

```sh
cd pipeline
npm run build
git add -A && git commit -m "deal: <date>" && git push
```

That's it — no candidate list to edit. GitHub Pages picks up the push within a few minutes.

**Testing the pipeline logic itself (fake data, no API key, no network calls):**

```sh
cd pipeline
npm run build:mock
```

**Hearing the blurb voice without publishing** (does not rewrite the feed, archive, or post). With `GEMINI_API_KEY` set, this calls Gemini. With no key, it prints the template:

```sh
cd pipeline
npm run blurbs:sample
```

That writes blurbs for the first few deals already in `extension/deals.json`. A path and a count override it: `node src/sampleBlurbs.js ../extension/deals.json 3`. The same script is the manual "Sample deal blurbs" Action, which also does not publish.

## Free blurb writer

GitHub Models was retired on July 30, 2026. The playground, catalog, and inference API are gone, so the workflow's `GITHUB_TOKEN` cannot call a model. The daily job uses the Gemini Developer API free tier instead. That tier does not need a billing account. The model is `gemini-3.5-flash-lite` (stable Flash-Lite). Google's pricing page lists its free-tier input and output, including thinking tokens, as **free of charge**. The job sends one `generateContent` prompt per run, for every pick together. It does not turn on grounding, search, or maps. Those are not on this model's free tier, and the paid tier bills them.

If that call hits a transient error — HTTP 429, 500, 502, 503, 504, a network error, or a timeout — the same model is tried again, four attempts in all, with waits near 10s, 30s, and 60s (plus or minus 20% jitter). A `Retry-After` header replaces the scheduled wait for that step and is capped at 60s. Client errors 400, 401, 403, and 404 are not retried. If the primary model still fails, the job tries `gemini-3.1-flash-lite` (override with `GEMINI_FALLBACK_MODEL`; `off` skips it) with the same waits and only two attempts. Added waiting is capped at 140 seconds, so a bad day stays under about five minutes even when requests also hit the 25s timeout. Only when both models fail does the run publish template blurbs. The day's feed is still published.

`gemini-3.1-flash-lite` is the other current Flash-Lite on the [models page](https://ai.google.dev/gemini-api/docs/models). The [pricing page](https://ai.google.dev/gemini-api/docs/pricing) lists its free-tier input and output, including thinking tokens, as **free of charge** (checked 2026-12-07). Grounding is not on its free tier either, and the pipeline does not turn it on. The shut-down preview id `gemini-3.1-flash-lite-preview` is a different model and is not used.

Leave billing unset. Linking a billing account moves the project to a paid tier. Paid usage can require prepay, and a zero balance then fails calls until you add credits. `GEMINI_MODEL` is optional. Point it only at a model whose free-tier price is "Free of charge". `gemini-2.5-flash-lite` is still served, but Google limits new projects to people who have already used the 2.5 models and points new work at a current Flash-Lite, so it is not the fallback.

If `GEMINI_API_KEY` is missing, or both models fail, time out, or come back rate-limited (`429` / `RESOURCE_EXHAUSTED`), the run still publishes. Each blurb is then a template sentence from data the parser already stored. It can include the current price, the was-price and integer percent when both exist, "On sale", "Posted as the lowest price", or "Coupon deal", plus a checkout-code sentence only when `requiresCode` is true and a history sentence only when `priceHistoryChecked` is true. It does not name a retailer and does not invent a spec, a percent, or a claim. The day's picks are not dropped because the blurb step failed.

Anthropic is off unless you set `BLURB_PROVIDER=anthropic` yourself, and the Actions workflow does not set that. A leftover `ANTHROPIC_API_KEY` is not read. You can delete that secret. `BLURB_PROVIDER=template` forces the template even when a Gemini key is present.

### Documented free-tier limits

Checked against Google's [pricing](https://ai.google.dev/gemini-api/docs/pricing), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), and [billing](https://ai.google.dev/gemini-api/docs/billing) pages:

- Free tier means an active project or free trial, with no billing account. Some projects need verification before the free tier works. The free tier has no spend cap because it is not billed.
- Limits are requests per minute (RPM), input tokens per minute (TPM), and requests per day (RPD). They apply per project, not per key. RPD resets at midnight Pacific time. Going over any one of them is a rate-limit error.
- Google does not publish a fixed RPM, TPM, or RPD number for `gemini-3.5-flash-lite`. The live figures are on the project's AI Studio rate-limit page, and Google says specified limits are not guaranteed and capacity can vary. A normal day is one request. A transient failure can add a few more (up to four on the primary model and two on the fallback), then stops.
- Context caching is not available on the free tier for this model. Grounding with Google Search and Grounding with Google Maps are not available on its free tier. The pipeline does not call them.
- Tier 1 starts when you link an active billing account. Do not do that for this job.

### Data-use terms

The free quota is an Unpaid Service under the [Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms) (effective March 23, 2026). Google uses the prompt and the generated response to provide, improve, and develop Google products, services, and machine learning technologies. Human reviewers may read, annotate, and process that input and output. Google says it disconnects the data from your Google Account, API key, and Cloud project before review. Do not send sensitive, confidential, or personal information. The pricing page marks "Used to improve our products" as **Yes** on the free tier and **No** on the paid tier.

What this job sends is the public deal fields already on the card: a title with the store name and the price stripped out, the numeric price, list price, discount, price claim, and the code and price-history flags. It does not send an account, an email, or the API key as prompt text.

Two further clauses from those terms, for the record. If you are in the EEA, Switzerland, or the UK, Google applies the paid-service data terms to unpaid quota as well. Separately, the terms say you may use only Paid Services when making API clients available to users in those regions. This pipeline calls Gemini from GitHub Actions and does not put a Gemini client or the key in the extension. The extension only reads the static feed.

### Add the key

1. Open [Google AI Studio API keys](https://aistudio.google.com/apikey) and sign in with a Google account. Accept the Gemini API terms. You must be 18 or older.
2. A new user gets a default project and key. Otherwise choose **Create API key**. Keys created in AI Studio since May 28, 2026 are authorization keys restricted to the Generative Language API. That is what this client sends in the `x-goog-api-key` header.
3. Do not choose **Set up billing**. On the keys page the project's plan should stay **Free**. A brand-new AI Studio project avoids the verification step some imported Cloud projects need.
4. Add the repository secret `GEMINI_API_KEY`:

```sh
gh secret set GEMINI_API_KEY --repo xeonproc/dealbots-extension
```

Or use Settings → Secrets and variables → Actions → New repository secret, with that exact name. The next "Update daily deal feed" run picks it up. Until then, the scheduled run still publishes, using the template.

**Manual-candidate mode** (`pipeline/candidates.json`, `DATA_SOURCE=manual`)
still exists as a fallback if the Slickdeals feed is ever down or you want
to hand-pick a specific deal for a day — see git history for how it worked.

**Testing the extension UI:**

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select `extension/`
2. Click the extension icon — it fetches the live GitHub Pages feed (or the bundled `deals.json` if offline)
3. After changing `manifest.json`, click the reload icon on the extension card

## Next steps

1. Test the daily workflow via its manual `workflow_dispatch` trigger (Actions tab → "Update daily deal feed" → Run workflow) before trusting the scheduled cron
2. Use the product for real for a while — get to 3 Associates sales
3. Once eligible, implement Amazon PA-API in `pipeline/src/sources/keepaLive.js`, set `DATA_SOURCE=live`, and the Slickdeals-affiliate-tag tradeoff above goes away
4. Prep the Chrome Web Store listing (icons, screenshots, privacy policy, store description) — see "Compliance notes" below first

## Traffic strategy

The honest starting point: nothing here is a guaranteed traffic engine.
Autonomous posting solves "produce content reliably," not "get anyone to
see it" — those are two different problems, and only one of the pieces
below actually solves the second one. The plan has two halves:

**Acquisition (bring in people who've never heard of Dealbots) — the
archive + sitemap.** Every pipeline run writes a permanent, dated page
(`deals/<date>.html`) with that day's picks embedded directly in the HTML,
and regenerates `sitemap.xml` from every archive page that's ever existed.
Google's own crawler — not anything we run — periodically reads the
sitemap and indexes new pages on its own schedule. Over months this
accumulates into hundreds of unique, genuinely-different pages, each a
long-tail shot at showing up in search. This is slow (months, not weeks)
and each page's odds are low, but it's the only piece here that can reach
someone who's never installed the extension, and it costs nothing beyond
what already runs daily.

**Retention (keep people who did find it, let them compound it) — Telegram
and Mastodon auto-posting.** `notify.js` posts the featured pick to both
once a day, if configured — but a bot posting into an empty channel reaches
nobody. The actual sequence that matters:
1. Someone finds the extension (Chrome Web Store search, or eventually an
   archive page ranking somewhere)
2. The extension popup / deals page links to the Telegram channel — this
   is what turns a one-time visitor into someone who'll see tomorrow's
   deal too, instead of having to rediscover the extension daily
3. The daily auto-post keeps that channel alive without any ongoing effort
4. If the deals are good, subscribers forward/share them — the only
   genuinely free acquisition channel here, but it only starts once there
   are subscribers to do the sharing

So: archive/sitemap brings people in (slowly), Telegram/Mastodon keep them
and let word-of-mouth compound (also slowly). Neither is fast; both are
free and low-risk, which is why they're worth having running regardless.

**Explicitly not doing:** autonomous posting to Reddit or into other
people's Discord servers. Both have a much higher ban/removal rate for
automated accounts than Telegram or Mastodon, and inauthentic engagement
automation (auto-follow/unfollow, auto-DM, mass-commenting) violates
every major platform's ToS regardless of the marketing tool selling it —
skip any paid "AI marketing" product whose pitch is autonomous engagement
at scale, not just content generation.

### Setting up the optional social channels

Both are free and independent — set up either, both, or neither. Neither
blocks the pipeline; `notify.js` just logs "not configured" and skips a
channel with no token.

**Telegram:**
1. Message [@BotFather](https://t.me/BotFather) on Telegram, `/newbot`, follow the prompts — you get a bot token
2. Create a channel (or use an existing one), add the bot as an admin
3. Set repo secrets: `TELEGRAM_BOT_TOKEN` (from BotFather), `TELEGRAM_CHAT_ID` (`@yourchannelusername` for a public channel)

**Mastodon:**
1. Create an account on any instance (e.g. mastodon.social, or a bot-friendly one like botsin.space)
2. Settings → Development → New Application → grant `write:statuses` → copy the access token
3. Set repo secrets: `MASTODON_INSTANCE_URL` (e.g. `https://botsin.space`), `MASTODON_ACCESS_TOKEN`

Add secrets via `gh secret set TELEGRAM_BOT_TOKEN --repo xeonproc/dealbots-extension` (or the repo's Settings → Secrets and variables → Actions in the GitHub UI). Once set, the next daily run picks them up automatically — no code or workflow changes needed.

**Live channels:** Telegram [@dealbotsai](https://t.me/dealbotsai), Mastodon [@xeonproc@mastodon.social](https://mastodon.social/@xeonproc) (posting as "Dealbots AI", marked as an automated account). Both are cross-linked from the extension popup and the deals page ("Get tomorrow's deal") so a one-time visitor has somewhere to follow, and the daily social posts include `#AmazonDeals #Deals #DealOfTheDay` for a small amount of free hashtag-search discoverability on Mastodon.

## Kill switch

Publish an empty feed to stop showing a pick. No extension update required.

The daily job overwrites `extension/deals.json`, so a one-off edit comes
back the next morning unless the job itself is told to stay quiet. Set the
Actions repository variable `FEED_PAUSED` to `true`
(Settings → Secrets and variables → Actions → Variables), then run
"Update daily deal feed" (or wait for the schedule). The pipeline writes:

```json
{
  "generatedAt": "2026-10-13T15:00:00.000Z",
  "paused": true,
  "deals": []
}
```

and skips that run's archive page and social posts. Delete the variable,
or set it to `false`, and re-run the workflow to resume.

`deals: []` is what the extension already in the store understands. It
shows "No deal found for today. Check back tomorrow." The `paused` flag
is additive: the next store build also treats `paused: true` as no pick
even if `deals` is left filled in. Keep the list empty either way, so the
current build, the next build, and the deals page all go quiet together.

To clear the live feed immediately without waiting for Actions, commit
that same JSON to `extension/deals.json` and push. Set `FEED_PAUSED` as
well if you don't want the next scheduled run to fill it back in.

## Compliance notes (read before submitting to the Chrome Web Store)

- **Amazon Associates**: appending `?tag=dealbots00-20` to a product URL
  needs no approval and is fine from day one.
- **Slickdeals RSS reuse**: see "Why Slickdeals' RSS feed" above — using
  their official RSS feed isn't scraping, but rebuilding the affiliate link
  with a different tag is a deliberate, accepted tradeoff, not something
  verified against Slickdeals' Terms of Service. Worth revisiting before
  treating this as permanent rather than a bootstrap step.
- **Price accuracy**: the Associates Operating Agreement requires displayed
  prices to be accurate/current. The daily run drops a pick whose product
  page is more than 10% above the feed price, and otherwise re-runs at
  least daily so the feed does not sit stale. A blocked product page can
  still leave `priceVerified` false.
- **Chrome Web Store review**: this extension intentionally uses no
  `host_permissions` beyond the feed URL and never modifies pages the user
  visits, which keeps the review surface small. You'll still need a privacy
  policy page and a store listing description before submitting.
