# 04 — Discovery & Ranking Engine

> **Implementation status:** This document describes both the shipped deterministic ranking model and planned extensions. Shipped today: the 114-feed curated catalog across 12 topics (not 250–350), local topic/blog weight updates, exploration dial, per-feed caps/cooldowns, blogroll boosts/labels from seeded blogrolls, evergreen time floor, highlight-trailer previews, static curated packs (`backend/seed_packs.json`), an algorithmic daily hub story/pick-of-day, and a deterministic per-user daily discovery deck with private undoable dismissals (no admin/editorial curation). Planned/not yet implemented: 15–25 feeds per topic, automatic citation/blogroll crawling, weekly weight decay, NoveltyBonus/10-card chapter composer, frequency dampers beyond the simple >4/week score penalty, session breather cards, and local-model polish.

## Plain-Language Overview

### How Riffle figures out what you'll enjoy (without being creepy)
Most recommendation engines need millions of users and invasive tracking profiles to guess what you want. Riffle doesn't. Because independent blogs are already organized around **clear topics**, **distinct author voices**, and **human-curated links to other blogs**, a surprisingly simple, transparent scoring model running mostly on your own device can deliver an uncannily good stream.

Think of it like a smart bookshop clerk who:
1. Starts by asking what 3–5 shelves you gravitate toward today.
2. Quietly notices which books you flip past in two seconds versus which ones you read three pages into or tuck under your arm.
3. Makes sure no single loud author hogs the table.
4. Every few books, slips in a handpicked gem from a writer that *your* favorite writers admire—and tells you why they handed it to you.

---

## Cold-Start Strategy (Making Minute 1 Feel Magical)

A new reader has zero interaction history. If their first 10 swipes are dry announcements or broken summaries, they will close the app forever. Riffle avoids cold-start disappointment with two curated foundations:

### 1. Genre Starter Packs (Human-Curated Seed Directory)
The current seed catalog provides **12 topic packs with 114 vetted independent blogs** (the original 15–25/topic ~250–350 target remains a future expansion goal):
- *Indie Tech & Computing* · *Urbanism & Cities* · *Personal Essays* · *Food & Cooking* · *Design & Typography* · *Film, TV & Music* · *Weird History* · *Science & Nature* · *Books & Literature* · *Indie Games* · *Photography & Visual Art* · *Philosophy & Culture* · *Craft, Making & DIY* · *Travel & Field Notes*.
- Every starter blog is checked for: clean full-text RSS (or clean Readability), human voice, zero SEO content-farm fluff, and steady craft.

### 2. The Evergreen Gems Vault
Fresh RSS posts on a random Tuesday afternoon can be hit-or-miss. Alongside recent posts, the directory indexes a small curated archive of **timeless essays** (e.g., 2–5 classic pieces per starter blog). On a reader's first session, **30–40% of the initial deck** blends recent posts with proven evergreen gems from their chosen genres, guaranteeing an immediate "whoa, this app gets me" first impression.

---

## Local Signal Weights (Learning Gently From Behavior)

Every time you interact with a card, your local `UserTasteProfile` updates `topicWeights` and `blogWeights` slightly, with bounded clamping so one accidental swipe never wrecks your feed:

| User Behavior | Signal Type | Topic Weight Δ | Blog Weight Δ | Intuition |
| :--- | :--- | :---: | :---: | :--- |
| **Quick skip** (`< 2.5s` on Hero, no horizontal swipe) | Implicit negative | `-0.03` | `-0.06` | Mild "not in the mood" nudge—never harsh. |
| **Hero linger** (`3–10s`, then swipe up) | Neutral / mild interest | `+0.02` | `+0.02` | Headline hooked them, even if they moved on. |
| **Carousel flip** (read `>= 2` slides) | Positive | `+0.08` | `+0.15` | Real reading engagement. |
| **Carousel complete** (reached Outtro) | Strong positive | `+0.14` | `+0.25` | Finished the whole piece. |
| **Full Reader open + deep scroll (`>= 65%`)** | Very strong positive | `+0.18` | `+0.35` | Invested real attention in this writer. |
| **Save to Shelf** | Explicit strong positive | `+0.20` | `+0.40` | Worth keeping. |
| **Follow Blog** | Explicit direct control | `+0.22` | `+0.80` | Clear request to see this blog & its neighbors. |
| **Like post** | Explicit positive | `+0.16` | `+0.35` | Small direct signal for an individual post. |
| **Tap "Less like this"** | Explicit negative | `-0.18` | `-0.60` | Cool down this angle quickly. |
| **Mute Blog** | Hard filter | `0.00` | `-∞` (excluded) | Never show this blog again (undoable in Tune). |
| **Unlike / Unsave / Unfollow** | Reverses explicit prior signal | mirrored negative | mirrored negative | Correct accidental taps. |
| **Reader open / Original open** | Positive | `+0.10` | `+0.20` | Opened the full reading surface or source. |
| **Undo less-like-this** | Reverses negative + seen exclusion | `+0.18` | `+0.60` | Restores the card to recommendations. |

Weights are bounded/clamped per topic and blog and stored per user; periodic decay is **planned, not yet implemented**.

---

## The Transparent Scoring Equation

When assembling the next batch of candidate articles (filtering out `seenArticleIds` and `mutedFeedIds`), each candidate post gets a deterministic, inspectable score:

```text
Score(article) =
    (0.32 × TopicAffinity)
  + (0.26 × BlogAffinity)
  + (0.16 × ContentQuality)
  + (0.12 × TimeScore)
  + lengthWeight × LengthFit
  + (0.14 if blogroll hit)
  - (0.08 if blog postsPerWeekAvg > 4)
```
`lengthWeight` is 0.07 for balanced and 0.16 for quick/deep dials. Diversity is enforced during deck assembly (per-feed cap 2, 3-card feed cooldown, max two consecutive identical hero archetypes, exploration ratio credit).

### What each term means
1. **`TopicAffinity` (0..1):** Average of the user's weights across the article's topics, normalized to `0..1`.
2. **`BlogAffinity` (0..1):** Normalized affinity for this specific blog (new/unseen blogs start at a healthy neutral `0.45`, followed blogs approach `1.0`).
3. **`ContentQuality` (0..1):** Precomputed during ingestion—rewards full-text readability, well-formed paragraphs, clean images or code blocks, and penalizes ultra-short link-stub posts (`< 80 words`) or noisy boilerplate.
4. **`TimeScore` (0..1):** Uses two curves instead of pure reverse-chronological sorting:
   - *Timely posts:* Gentle half-life decay over ~10 days (`1 / (1 + ageDays / 10)`).
   - *Evergreen posts (`isEvergreen = true`):* High floor (`>= 0.55`) regardless of publication date so great essays from last year can still surface naturally.
5. **`LengthFit` (0..1):** Matches `estimatedReadMinutes` against the user's Tune Drawer dial (*Quick Bites* favors 1–4 min; *Balanced* favors 2–8 min; *Deep Dives* favors 7–20 min).
6. **`NoveltyBonus` / per-card cooldown penalties:** planned; current diversity comes from the composer rules below and a modest prolific-poster score penalty (>4 posts/week).

---

## Deck Composer (Implemented Rhythm & Pacing)

Ranking alone creates boring streaks, so the current composer splits candidates into core and wildcard pools and spends exploration credit per card from the *Familiar ↔ Surprise me* ratio (default 25%):

- **Per-feed cap:** at most 2 cards per feed per 24-card deck.
- **Empty-topic imported/owned feeds:** articles without topic metadata are treated as neutral core candidates (not wildcards), so imported feeds are not trapped in the limited exploration pool or permanently starved by topic-matched decks.
- **Feed cooldown:** avoid a feed seen in the last 3 selected cards when alternatives exist.
- **Following balance:** `following` decks apply the same per-feed cap (2) and 3-card feed cooldown across multiple followed blogs, while a single followed blog can fill the full deck limit.
- **Archetype variety:** avoid more than two consecutive identical hero archetypes when possible.
- **Blogroll lift:** +0.14 score for blogs linked by followed/read blogs.
- **Evergreen floor:** time decay uses a 10-day half-life with an evergreen floor.

The 10-card chapter template, novelty bonus, stronger prolific damper, and gentle session-breather cards remain future design ideas.

---

## Curated Packs, Algorithmic Hub & Daily Discovery Deck

- **Curated packs** are static JSON categorizations of existing feeds (`backend/seed_packs.json`: `{id, title, description, topics, feedIds}`). Pack detail only exposes visible, non-removed feeds as safe blog summaries; following a pack atomically unions its feeds into `followedFeedIds`, removes them from `mutedFeedIds`, and OPML export stays portable. Missing or malformed pack files degrade to an empty pack list.
- **Discovery hub** (`GET /api/discovery`): the daily story is generated algorithmically from a pack chosen deterministically by UTC date and the reader's `selectedTopics` overlap; its title/dek come from pack metadata plus the lead feed/article, never an admin editorial queue. Pick of day is scored from active visible feeds that are not followed, muted, or privately dismissed.
- **Daily discovery deck** (`GET /api/discovery/deck`): a deterministic per-user daily queue (max 12) excludes followed, muted, and privately dismissed feeds. Scores combine selected-topic overlap, feed quality, blogroll-neighbor signals from followed blogs, latest-article freshness, an optional small-web boost (`boostIndependent`, default on), and a stable hash of `(user_id, date, feed_id)` for daily ordering. `boostIndependent=1` boosts only feeds in the curated `small-web-selfhost` pack; `boostIndependent=0` disables the boost. `topicsOnly` filters to selected-topic overlap; `includeNew=0` excludes feeds with no stored articles. Items expose only safe blog summaries, a `reasonLabel`, and a lean `latestArticle` summary (never `readerHtml`, never follower counts). Dismissals are private per-user rows and undoable.

## The Secret Weapon: The Blogroll Discovery Graph

Collaborative filtering ("users like you also read...") fails when an app is small or privacy-first. Independent blogs already solved discovery 20 years ago: **blogrolls and outbound links**.

### Current graph and planned automation
1. **Shipped:** curated seed feeds declare `blogrollIds`, which power related blogs on profiles and blogroll links in scoped streams; outbound article domains are extracted into metadata.
2. **Planned:** automatic citation harvesting, periodic `/blogroll`/`/links` crawling, three-vouch promotion, and genre inference for newly discovered blogs are not implemented yet.

---

## Explainability Tags ("Why am I seeing this?")

Every Hero Card carries a calm, single-line origin cue—building trust and turning discovery into a delight rather than a creepy black box:

- `Because you follow Low-Tech Magazine`
- `Linked by a blog you like`
- `Wildcard discovery · Indie Web`
- `Evergreen gem · Blog Name`
- `Evergreen pick · Topic` / `From your Topic pack`
- `Independent web pick`

---

## Safeguards Against Feed Failure Modes

| Failure Mode | How Riffle prevents it |
| :--- | :--- |
| **Newsfirehose takeover** (e.g., TechCrunch posting 40×/day) | Hard per-blog cooldown + weekly frequency damper + starter directory excludes high-volume wire/news mills. |
| **Filter bubble / echo chamber** | Guaranteed 15–30% exploration slots (Blogroll Neighbors + Adjacent Topics + Wildcard) plus slow weight decay. |
| **Truncated "click to read more" spam** | Ingestion requires full-body thresholds or fetches the canonical page once with polite timeouts, and downranks short stubs via `qualityScore`. |
| **Stale / dead blogs** | Adaptive polling backs off on dead feeds, while still allowing genuinely great archived evergreen essays to surface occasionally if the site remains online. |
| **Clickbait headline traps** | Quick-skips and immediate bounces after expanding Full Reader (`< 5s`) count negatively, so bait headlines that disappoint readers naturally sink. |
