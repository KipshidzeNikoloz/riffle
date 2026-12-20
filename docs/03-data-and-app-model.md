# 03 — Data & Application Model

## Plain-Language Overview

### How the app is split under the hood (Self-Hosted PWA Architecture)
Because Riffle is built **self-hosted first**, everything runs neatly out of **one lightweight container + a single SQLite data volume** (on a homelab box, NAS, or small VPS), served to your phone and desktop as an installable PWA:

1. **The Self-Hosted Feed & Sync Server (Single Container + SQLite):**
   Polite background workers fetch RSS/Atom/JSON feeds on a schedule, clean up broken HTML, extract readable text, normalized blocks, optional highlight trailers and safe hero images, and store your personal taste profile, saved snapshots, and reading history—giving you effortless **phone ↔ desktop sync** across your devices with zero third-party accounts. Curated seeds carry the current blogroll graph (automatic citation/blogroll crawling is future work).
2. **The Offline-Ready PWA Client (Phone & Desktop Browser):**
   Caches a lean rolling deck of cards, saved snapshots, and queued offline interactions (events, taste patches, highlights, notes) in localStorage so swiping is instantaneous even offline, then quietly syncs interactions back to your home server whenever you're online. Local data is scoped to the signed-in account and is cleared automatically on account switch or logout (with a cross-tab `storage` listener syncing sign-out/account changes); expired sessions stop background polling. Service-worker shell caching is bounded, protects precached app-shell assets from eviction, network-first for app code/styles and requires a secure context.

---

## Domain Entity Map

```mermaid
erDiagram
    TOPIC ||--o{ FEED_TOPIC : categorizes
    FEED ||--o{ FEED_TOPIC : belongs_to
    FEED ||--o{ ARTICLE : publishes
    ARTICLE ||--o{ CAROUSEL_SLIDE : paginated_into
    FEED ||--o{ BLOGROLL_EDGE : links_to
    USER_TASTE_PROFILE ||--o{ INTERACTION_EVENT : updated_by
    USER_TASTE_PROFILE ||--o{ SAVED_ITEM : keeps
    ARTICLE ||--o{ SAVED_ITEM : bookmarked_as
    ARTICLE ||--o{ INTERACTION_EVENT : observed_on
    SYNC_JOB_STATE ||--o{ FEED : tracks_health
```

---

## Core Data Models

### 1. Feed (A Blog / Source)
```ts
export interface Feed {
  id: string;                     // Stable hash of canonical feed URL
  feedUrl: string;                // RSS, Atom, or JSON Feed URL
  siteUrl: string;                // Homepage URL
  title: string;                  // e.g., "Low-Tech Magazine"
  author?: string;
  bio?: string;
  accentLight: string;            // Curated brand accent (light theme)
  accentDark: string;             // Curated brand accent (dark theme)
  typographyStyle: 'editorial' | 'technical' | 'visual' | 'clean';

  // Curation & quality metadata
  topics: string[];               // e.g., ["indie-tech", "urbanism"]
  sourceTier: 'curated' | 'imported';
  qualityScore: number;           // 0..1 (full-text reliability, low-spam, readability)
  postsPerWeekAvg: number;        // Used for adaptive polling & anti-firehose cap
  isFullTextFeed: boolean;

  // Polite polling state
  etag?: string;
  lastModified?: string;
  lastFetchedAt?: string;
  nextFetchAt?: string;
  consecutiveFailures: number;
  status: 'active' | 'paused' | 'degraded' | 'dead' | 'removed';

  // Favicon metadata (best-effort from feed/HTML discovery)
  iconUrl: string;                // Stored source icon URL, or "" when unknown
  iconFetchedAt?: string | null;
  iconEndpoint?: string;          // "/api/feeds/:id/icon" when an icon URL or public site URL is known
}
```

### 2. Article (Normalized Blog Post)
```ts
export interface Article {
  id: string;
  feedId: string;
  canonicalUrl: string;
  title: string;
  author?: string;
  publishedAt: string;
  ingestedAt: string;

  // Content & reading metadata
  wordCount: number;
  estimatedReadMinutes: number;
  isEvergreen: boolean;           // Essay/guide vs. dated news/announcement
  language: string;               // ISO 639-1, e.g., "en"
  topics: string[];               // Inherited from feed + lightweight keyword/tag refinement

  // Hero Card fields (Slide 0)
  heroArchetype: 'photo-hero' | 'typographic-poster' | 'code-card' | 'photo-essay';
  heroImage?: {
    url: string;
    proxiedUrl: string;           // Resized/cached safe image
    width: number;
    height: number;
    alt?: string;
    dominantHex?: string;
  };
  hookExcerpt: string;            // Clean 160–260 char opening hook or pull-quote
  codePreviewSnippet?: {
    language: string;
    code: string;                 // Max 6 crisp lines for 'code-card' archetype
  };

  // Carousel & Full Reader payloads
  carouselMode: 'complete' | 'highlight-trailer';
  totalCarouselSlides: number;    // Includes Slide 0 (Hero) + reading slides + outtro
  slides: CarouselSlide[];
  readerHtml: string;             // Sanitized semantic HTML for Full Reader overlay
  outboundBlogUrls: string[];     // Extracted links feeding the Blogroll Graph
}
```

### 3. CarouselSlide (Structured Reading Page)
```ts
export type SlideBlock =
  | { type: 'heading'; level: 2 | 3; text: string }
  | { type: 'paragraph'; text: string; hasDropCap?: boolean }
  | { type: 'blockquote'; text: string; attribution?: string }
  | { type: 'image'; url: string; alt?: string; caption?: string }
  | { type: 'code'; language?: string; code: string }
  | { type: 'list'; ordered: boolean; items: string[] };

export interface CarouselSlide {
  index: number;                  // 1..N (Slide 0 is the Hero Card)
  kind: 'content' | 'reader-handoff' | 'outtro';
  blocks: SlideBlock[];
  estimatedWords: number;
  resumeAnchorId?: string;        // Matches element ID inside readerHtml for seamless handoff
}
```

### 4. BlogrollEdge (Organic Discovery Graph)
```ts
export interface BlogrollEdge {
  fromFeedId: string;
  toFeedId: string;
  edgeType: 'blogroll-page' | 'in-post-citation' | 'opml-bundle';
  weight: number;                 // Increments when Blog A links to Blog B multiple times
  firstSeenAt: string;
  lastSeenAt: string;
}
```

### 5. User State (Server Taste Rows + Local Storage Caches)
```ts
export interface UserTasteProfile {
  selectedTopics: string[];
  topicWeights: Record<string, number>;     // -1.0 .. +2.0 dynamic affinity
  blogWeights: Record<string, number>;      // -1.0 .. +3.0 (followed / natural / downgraded)
  followedFeedIds: string[];
  likedIds: string[];
  savedIds: string[];
  mutedFeedIds: string[];
  mutedTopics: string[];
  importedFeeds: Array<{ title: string; feedUrl: string; siteUrl?: string }>;

  // Transparent user dials (Tune Drawer)
  dials: {
    explorationRatio: number;               // 0.10 (familiar) .. 0.50 (surprise me), default 0.25
    lengthPreference: 'quick' | 'balanced' | 'deep';
    readingModeDefault: 'auto' | 'always-carousel' | 'always-full';
  };

  readerPrefs: {
    fontFamily: 'serif' | 'book' | 'sans' | 'hyperlegible' | 'mono'; // legacy aliases: newsreader, charter, georgia, inter, inter-tight, system, plex, atkinson
    fontSize: 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl'; // 14, 16, 18, 20, 22, 24, 26px
    lineHeight: '1.52' | '1.72' | '1.92';
    columnWidth: '58ch' | '66ch' | '76ch';
    paperTint: 'paper' | 'sepia' | 'espresso';
    showCardMeta: boolean;                  // Default true
    reduceMotion: boolean;                  // Default false; root data-reduce-motion + OS preference
  };

  // Recent history for deduplication & anti-repetition (no unread counter!)
  seenArticleIds: string[];
  recentFeedAppearances: Record<string, string[]>;
}

export interface InteractionEvent {
  id: string;
  articleId: string;
  feedId: string;
  topics: string[];
  timestamp: string;
  signal:
    | 'quick-skip'          // Left Hero Card in < 2.5s without swiping horizontally
    | 'hero-linger'         // Spent 3–10s on Hero Card
    | 'carousel-progress'   // Reached >= 2 slides (carries progressRatio 0..1)
    | 'carousel-complete'   // Reached final slide
    | 'reader-open'         // Opened Full Reader
    | 'reader-deep-scroll'  // Scrolled >= 65% of Full Reader
    | 'save'
    | 'unsave'
    | 'like'
    | 'unlike'
    | 'follow-blog'
    | 'unfollow-blog'
    | 'mute-blog'
    | 'unmute-blog'
    | 'less-like-this'
    | 'undo-less'
    | 'open-original';
  meta?: {
    dwellMs?: number;
    maxSlideReached?: number;
    totalSlides?: number;
    scrollDepthRatio?: number;
  };
}

export interface SavedItem {
  articleId: string;
  savedAt: string;
  snapshot: Pick<Article, 'feedId' | 'title' | 'canonicalUrl' | 'estimatedReadMinutes' | 'hookExcerpt' | 'heroImage' | 'readerHtml' | 'blocks' | 'slides'> & {
    feedTitle: string;
    feedDomain: string;
  };
}

export interface ReaderProfile {
  id: number;
  username: string;
  displayName: string;
  bio: string;                    // Up to 500 chars, stored in users.bio
  website: string;                // Empty or public http(s) URL, up to 300 chars
  publicProfile: boolean;         // Opt-in; defaults private
  showSaved: boolean;             // Public shared shelf default on once public
  showHighlights: boolean;        // Public shared highlights default on once public
  showFollowing: boolean;         // Public followed-blog list toggle (on by default once public)
  createdAt: string;
  isSelf?: boolean;               // Present on GET /api/readers/:username
  isFollowing?: boolean;          // Reader-to-reader follow state (never follower counts)
}
// Public shared shelf responses only include saved/highlighted items whose
// feeds are visible to the viewer and omit saved article bodies/slides (snapshot-only
// items keep sanitized blocks so the saved reader can open); highlight rows are
// projected to display fields only. Private imported feeds are never exposed;
// private profiles return 404 to others.

// user_follows (follower_id, followed_id, created_at): simple reader-to-reader
// follow graph with no follower counts/badges exposed by the API.
// GET /api/readers/following returns the signed-in user's followed readers as
// {username, displayName, bio, createdAt}. Followed readers stay listed with
// those minimal fields even if their profile is later made private.
// discovery_dismissals (user_id, feed_id, dismissed_at): private, undoable
// daily discovery deck exclusions.
// Curated packs are static data in backend/seed_packs.json (id, title,
// description, topics, feedIds); a missing file degrades to an empty list.
```

### 6. Transparent Background Job State
```ts
export interface SyncJobState {
  status: 'idle' | 'syncing' | 'offline' | 'degraded';
  lastCompletedAt?: string;
  activeJob?: {
    kind: 'deck-refresh' | 'opml-import' | 'blogroll-discovery';
    startedAt: string;
    completedCount: number;
    totalCount: number;
  };
  cachedDeckCount: number;
  degradedFeedCount: number;      // Count only; never exposes internal paths/errors to readers
}
```

---

## The RSS-to-Card Transformation Pipeline

Raw RSS feeds on the open web are notoriously messy. Turning an arbitrary blog post into a calm, magazine-quality Hero Card + Carousel happens in **6 deterministic steps**:

```text
  [1. Polite Fetch] ──► [2. Clean Extract] ──► [3. Media & Theme] ──► [4. Hook & Archetype] ──► [5. Carousel Chunker] ──► [6. Graph Harvest]
```

### Step 1: Polite, Adaptive Feed Polling
- Always send `ETag` and `If-Modified-Since` headers; respect `304 Not Modified` and `Cache-Control`.
- **Adaptive cadence:** A personal essay blog that posts twice a month is polled every 12–24 hours; an active daily blog is polled every 1–2 hours. Exponential backoff on HTTP 429/5xx.
- Identifies itself honestly via a clean `User-Agent` string.

### Step 2: Clean Content Extraction (Trafilatura-First)
Every article—even from summary-only or messy RSS feeds—must be readable in full:
- If the RSS/Atom entry already includes complete body HTML (`content:encoded` or `<content>` with ≥ 150 words and no truncation marker like `[...]`), sanitize directly—no extra HTTP hit to the blog!
- Otherwise, fetch the canonical article URL once and run **Trafilatura** (primary extractor in the self-hosted Python worker for best-in-class precision/recall on personal blogs, essay sites, and native author/date metadata), falling back to a lightweight body-text extractor when Trafilatura returns too little, then sanitize strictly with an allowlist HTML sanitizer.
- Common ad/comment boilerplate lines ("Advertisement", "Subscribe to skip ads…", "No comments yet.") are stripped from both the Block AST and `readerHtml`; posts that fail extraction are heavily downranked.

### Step 3: Media Vetting & Brand Identity
- Filter out candidate images that are tracking pixels, tiny icons, social buttons, or repetitive site-wide author headshots.
- Reject explicit hero dimensions smaller than 240×160 and aspect ratios outside 0.25–4.0; hero image URLs are also checked against logo/icon/badge/share-card hints.
- Proxy accepted raster images through the SSRF-safe image cache (magic-byte sniffed, 8 MB per-image cap, bounded concurrency/cache) so mobile readers don't fetch origin images directly.
- Accent colors come from curated/tagged feed metadata so text contrast stays within the calm paper/ink palette.

### Step 4: Hook Selection & Hero Archetype Assignment
- Cleanly pick the opening hook (160–260 characters): skip weak meta-openers (*"Hi everyone, sorry I haven't posted in a while..."* or *"In this post I will discuss..."* where a stronger first real paragraph or `<blockquote>` exists).
- Choose `heroArchetype`:
  - Photo-essay (image-to-word ratio is high) → `photo-essay`
  - Technical post with a crisp short code block (`<= 8 lines`) and no strong hero photo → `code-card`
  - Qualified hero photo → `photo-hero`
  - Otherwise → `typographic-poster` (intentional, expressive text cover).

### Step 5: How Highlights Are Chosen & Server-AST vs. Per-Device Pagination

#### How Highlights Are Chosen (Strictly Extractive, Never Paraphrased)
For Deep Dives (`>= 1,400 words`), Riffle builds up to **3 verbatim highlight blocks** before handing off to Full Reader (complete mode plus a client cap of 12 content pages on small viewports also produces a highlight preview + handoff so mobile never becomes dozens of slides):
1. **Deterministic Editorial Heuristics (Default, Zero-LLM):**
   - *Slide 1 (The Opening Hook):* First substantive paragraph(s), automatically skipping meta-openers (*"Sorry I haven't posted in a month..."*).
   - *Slide 2 (Core Thesis / Pull-Quote):* Strongest author `<blockquote>` or `<figure>` if present; otherwise the highest-scoring central sentence via lightweight TextRank/TF-IDF centrality.
   - *Slide 3 (Mid-Essay Turning Point):* The first key `<h2>` section opener or substantive paragraph immediately preceding `resumeAnchor`—so clicking **Continue in Full Reader** feels like turning the page seamlessly.
2. **Optional Local-Model Polish (Homelab Ollama / `llama.cpp`) — planned, not implemented:**
   - Design intent is to select indices of 3 verbatim passages + a crisp hook from the extracted AST; never invent or paraphrase the author's prose.

#### Server-Side Block AST + Per-Device Pagination
Instead of baking fixed-size slides on the server (which either clip on a `375×640` phone or leave huge blank voids on a `1280×800` desktop):
- **Server parses once (at ingest):** Trafilatura + HTML parser emit a device-agnostic **Normalized Block AST** (`heading`, `paragraph`, `blockquote`, `code`, `image`, `list`, each tagged with `wordCount`, `highlightScore`, and `sectionIndex`).
- **Client packs per-device (in ~1ms):** Using the device's real card height and the user's `[Aa]` reader settings, the client packs AST blocks into viewport-safe slides—preserving sentence boundaries, keeping headings with their first paragraph, keeping images with captions, splitting blocks over 250 words (including oversized list items while preserving list numbering), and folding sub-30-word sparse text slides into a neighbor when it fits. Hero excerpts skip only the prefix already shown on the cover; a trimmed opening block keeps its unshown tail for Slide 1, and highlight-trailer/server slides drop leading hero repeats without dropping unique text. Highlight-trailer cards use their server highlight slides + handoff; complete cards that exceed 12 content pages at the current viewport build a bounded preview + handoff.
- **Graceful deep-dive handoff:** Deep Dives emit highlight slides followed by a crisp `reader-handoff` slide anchored to the exact next AST block (`data-resume-anchor`). Deck responses omit `readerHtml` (and complete-mode slides) and the client fetches full article HTML on reader open, with the Block AST as offline fallback.

### Step 6: Outbound Link & Blogroll Harvest
- Extract outbound `<a href>` domains from the article body (ignoring social giants like X/YouTube/Wikipedia/Amazon) into article metadata.
- The blogroll graph is currently seeded from curated `blogrollIds`; automatic citation probing, `/links` crawling, and RSS/Atom autodiscovery from outbound links are planned extensions (see [04-discovery-and-ranking-engine.md](04-discovery-and-ranking-engine.md)).

---

## Core Self-Hosted API Surface (Minimal & Clean)

Because there is no multi-tenant commercial bloat, the server API stays tiny and easy to audit:

| Endpoint | Purpose |
| :--- | :--- |
| `GET /api/deck` | Returns the next composed batch of cards (`for-you`, `following`, or `blog`) with Hero/Carousel data and `reasonLabel` (omits `readerHtml`; highlight-trailer cards include server slides). |
| `GET /api/bootstrap` | Returns topics, merged taste, scoped stats/sync status, and starter blogs. |
| `GET /api/articles/:id` | Returns full `readerHtml`, blocks, slides, and hero data for visible articles (authoritative article fetch when opening Full Reader). |
| `GET /api/search` | Searches visible cached articles via FTS5/search_text with bounded pagination. |
| `GET/POST /api/feeds` & `PATCH/DELETE /api/feeds/:id` | List/search with limit/offset pagination, probe/add (duplicate-safe), edit (title/topics/pause), and remove owned imported feeds; curated/shared feeds are read-only through this API. |
| `GET /api/feeds/:id/articles` | Paginated creator/archive stream for a blog. |
| `GET /api/feeds/:id/icon` | SSRF-safe, cached favicon proxy. Uses the feed's stored `iconUrl` (persisted from probe metadata/discovery, Atom `<icon>`, RSS `<image>`, JSON Feed `icon`, or HTML `<link rel="icon">`/`apple-touch-icon` discovery) and falls back to the site's `/favicon.ico`; sniffs ICO/PNG/JPEG/GIF/WebP with a 256 KB cap, negatively caches repeated missing/failed fetches briefly, and returns `404` with `Cache-Control: private, no-store` when unavailable. Feed summaries include `iconUrl` when a stored icon URL is known, and `iconEndpoint` when a stored icon URL or public site URL is known (so clients can lazy-load the `/favicon.ico` fallback). |
| `GET/POST /api/feeds/:id/backfill` | List and queue opt-in sitemap backfill runs for owned/admin feeds. |
| `POST /api/events` | Batch-ingests interaction signals (dwell, carousel depth, like, save, follow, mute, less-like-this, open-original) atomically into the user's taste. |
| `PUT /api/taste` | Update Tune Drawer dials, topics, followed/muted feeds, and reader prefs (`fontFamily`, `fontSize`, `lineHeight`, `columnWidth`, `paperTint`, `showCardMeta`, `reduceMotion`); current taste is returned by `/api/bootstrap`. |
| `GET /api/saved`, `GET /api/liked`, `GET/POST/PATCH/DELETE /api/highlights` | Saved shelf rows/snapshots (fallback includes feed/body data), liked shelf, and highlights with notes/block anchors. |
| `PATCH /api/auth/profile` | Update the signed-in reader's `displayName`, `bio`, `website`, `publicProfile`, `showSaved`, `showHighlights`, and `showFollowing`; returns `{user}` without credential fields. |
| `GET /api/readers`, `GET /api/readers/following`, `GET /api/readers/:username`, `POST/DELETE /api/readers/:username/follow` | Public reader directory, authenticated list of readers the current user follows (minimal `username`/`displayName`/`bio`/`createdAt`; no counts; followed private readers stay listed with only those fields), opt-in public profile (shared saved shelf with snapshot fallback, shared highlights, followed visible blogs; self can always view own profile), and reader-to-reader follow toggle. Private profiles return 404 to others. |
| `GET /api/packs`, `GET /api/packs/:id`, `POST /api/packs/:id/follow`, `GET /api/packs/:id/opml` | Static curated pack listing/detail (visible feeds only; each detail article summary includes its `feedId` in pack feed order so readers can map articles to feeds without per-feed requests), atomic pack-follow taste update (union follows, clear mutes), and portable OPML export for a pack. |
| `GET /api/discovery`, `GET /api/discovery/deck`, `POST /api/discovery/deck/dismiss`, `DELETE /api/discovery/deck/dismiss/:feedId` | Algorithmic discovery hub (daily pack story from selected-topic overlap, pick of day, pack summaries), deterministic per-user daily discovery deck (`includeNew`, `boostIndependent`, `topicsOnly`; excludes followed/muted/dismissed feeds; no `readerHtml`, no follower counts), and private undoable dismissals. `boostIndependent=1` boosts only feeds in the `small-web-selfhost` curated pack, and `0` disables the boost; feeds without topic metadata are treated as neutral ranking candidates rather than wildcards. |
| `GET/DELETE /api/history` | Recent per-user viewing/opening history and clear (also resets seen-for-recommendations state). |
| `GET /api/export` | Per-user JSON data export (taste, saved, highlights, reading history, imported feeds). |
| `POST /api/opml/import` & `GET /api/opml/export` | Import/export OPML subscriptions and blogrolls. |
| `GET /api/status` & `POST /api/sync/refresh` | Scoped sync state for the signed-in reader; manual refresh trigger is admin-only (`403` for non-admin accounts). |
| `GET /api/image` | SSRF-safe image proxy with magic-byte validation (AVIF `avif`/`avis`/`mif1`/`msf1` signatures, rejecting HEIC/HEIX/HEVC/HEVX brands), HTTPS→HTTP redirect downgrade blocking, wall-clock fetch deadlines, bounded concurrency, and private cache. |
| `/api/auth/*`, `GET/POST/DELETE /api/users*` | Login/setup/logout/password rotation, profile updates (`PATCH /api/auth/profile`), and admin account management; `/api/auth/status` reports `needsSetup` and `setupTokenRequired`. Setup attempts are IP rate-limited; login failures are throttled per IP+username and per IP (no global username lockout) and cleared on successful login. Passwords over 128 characters are rejected before `scrypt`, and session cookies get `Secure` when HTTPS is detected (including trusted `X-Forwarded-Proto`). |

API JSON responses are served with `Cache-Control: no-store` and `X-Frame-Options: DENY`; proxied media/icons opt into `private, max-age=86400` caching instead. Blocking SQLite work in request handlers runs in worker threads; WAL mode is initialized once per `Database` instance (connection-scoped `busy_timeout`, `synchronous=NORMAL`, and `foreign_keys=ON` are applied per connection). `sync_runs` history is bounded by `RIFFLE_SYNC_RUN_RETENTION` (default `200`). Optional `RIFFLE_ARTICLE_RETENTION_DAYS` pruning is disabled by default (`0`) and never deletes articles referenced by saved items, highlights, reading history, liked ids, or legacy saved snapshots.

SPA deep links `/articles/:id`, `/blogs/:id`, `/feeds/:id` (including `?stream=1`), `/discover`, `/discover/packs/:id`, `/discover/deck`, `/library`, `/library/:tab`, `/settings`, `/settings/:section`, `/saved/*`, `/profile`, `/browse`, `/browse/packs/:id`, `/browse/deck`, and `/u/:username` all serve `index.html`; legacy `/browse*`, `/saved*`, `/profile`, and `/feeds/:id` aliases remain supported. New social/pack/discovery API routes inherit the session-cookie authentication and same-origin/JSON CSRF guards under `/api/*`.
