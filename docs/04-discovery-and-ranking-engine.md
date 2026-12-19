# 04 — Discovery & Ranking Engine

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
At launch, maintain **12–15 distinct topic packs**, each containing **15–25 vetted independent blogs** (~250–350 total starter feeds):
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

*All weights slowly decay toward neutral (`× 0.97` per week of inactivity) so your tastes from six months ago don't trap your feed forever.*

---

## The Transparent Scoring Equation

When assembling the next batch of candidate articles (filtering out `seenArticleIds` and `mutedFeedIds`), each candidate post gets a deterministic, inspectable score:

```text
Score(article) =
    (0.32 × TopicAffinity)
  + (0.28 × BlogAffinity)
  + (0.16 × ContentQuality)
  + (0.12 × TimeScore)
  + (0.07 × LengthFit)
  + (0.05 × NoveltyBonus)
  - DiversityPenalty
```

### What each term means
1. **`TopicAffinity` (0..1):** Average of the user's weights across the article's topics, normalized to `0..1`.
2. **`BlogAffinity` (0..1):** Normalized affinity for this specific blog (new/unseen blogs start at a healthy neutral `0.45`, followed blogs approach `1.0`).
3. **`ContentQuality` (0..1):** Precomputed during ingestion—rewards full-text readability, well-formed paragraphs, clean images or code blocks, and penalizes ultra-short link-stub posts (`< 80 words`) or noisy boilerplate.
4. **`TimeScore` (0..1):** Uses two curves instead of pure reverse-chronological sorting:
   - *Timely posts:* Gentle half-life decay over ~10 days (`1 / (1 + ageDays / 10)`).
   - *Evergreen posts (`isEvergreen = true`):* High floor (`>= 0.55`) regardless of publication date so great essays from last year can still surface naturally.
5. **`LengthFit` (0..1):** Matches `estimatedReadMinutes` against the user's Tune Drawer dial (*Quick Bites* favors 1–4 min; *Balanced* favors 2–8 min; *Deep Dives* favors 7–20 min).
6. **`NoveltyBonus` (0..1):** Small lift for blogs the user has never seen before or hasn't seen in > 14 days.
7. **`DiversityPenalty` (0..0.9):**
   - **Per-blog cooldown:** If Blog X appeared in the last 8 cards, apply a steep penalty (`-0.85`).
   - **Prolific-poster damper:** Blogs that publish > 7 times/week get a soft frequency cap so a daily link-blogger never crowds out a brilliant monthly writer.

---

## The 10-Card Deck Composer (Rhythm & Pacing)

Ranking alone creates boring streaks (five dense 15-minute tech essays in a row feels exhausting). Instead of serving a raw sorted list, Riffle assembles cards in **10-card chapters** with deliberate pacing—controlled by the user's *Familiar ↔ Surprise Me* dial (default: 25% exploration):

```text
  Slot 1:  Core Affinity     (High-confidence hit from your favorite topics/blogs)
  Slot 2:  Core Affinity     (Different topic or visual archetype from Slot 1)
  Slot 3:  Quick Palate      (Short 1–3 min Carousel post or visual/photo card)
  Slot 4:  Blogroll Neighbor (New blog linked by a writer you previously read or saved!)
  Slot 5:  Core Affinity     (Fresh post from an active feed you like)
  Slot 6:  Evergreen Gem     (Timeless classic essay from your selected genres)
  Slot 7:  Core Affinity     (Different blog from Slots 1–6)
  Slot 8:  Adjacent Topic    (Cross-genre bridge, e.g., Urbanism × Photography)
  Slot 9:  Core Affinity     (Strong match tuned to your length dial)
  Slot 10: Pure Wildcard     (High-craft indie blog outside your usual bubble)
```

### Pacing Guardrails
- **No back-to-back same blog** (hard rule).
- **No 3 consecutive identical Hero Archetypes** (e.g., break up two text-only typographic posters with a photo hero or code card when available).
- **No 3 consecutive long Deep Dives** (interleave short Carousel reads so swiping always feels light).
- **Gentle Session Breather (optional, default subtle):** After ~25 cards in one sitting, an optional unintrusive interlude card (*"You've browsed 25 posts · Saved 3 · Keep going or call it a night?"*) reminds the user they're in control—never blocking, one flick past if they want to continue.

---

## The Secret Weapon: The Blogroll Discovery Graph

Collaborative filtering ("users like you also read...") fails when an app is small or privacy-first. Independent blogs already solved discovery 20 years ago: **blogrolls and outbound links**.

### How Riffle builds the graph automatically
1. **In-post citations:** Whenever Blog A links to a post on Blog B inside an essay, Riffle checks if Blog B has an RSS/Atom feed. If yes, it records an edge `A ──► B`.
2. **Blogroll & `/links` pages:** Periodically checks each seed blog's `/blogroll`, `/links`, `/reads`, or OPML `<link rel="outline">` to discover curated peer recommendations.
3. **Human-vouched quality:** If three vetted indie blogs independently link to an undiscovered blog C, Blog C earns automatic promotion into the **Discovery Pool**—zero click-tracking required.
4. **Genre inference for discovered blogs:** A newly discovered blog inherits provisional topic tags from the blogs that linked to it, refined with lightweight keyword/TF-IDF matching over its last 10 posts.

---

## Explainability Tags ("Why am I seeing this?")

Every Hero Card carries a calm, single-line origin cue—building trust and turning discovery into a delight rather than a creepy black box:

- `From your Urbanism pack`
- `Because you follow Low-Tech Magazine`
- `Linked by a blog you saved`
- `Evergreen pick · Personal Essays`
- `From your imported OPML`
- `Wildcard discovery · Indie Web`

---

## Safeguards Against Feed Failure Modes

| Failure Mode | How Riffle prevents it |
| :--- | :--- |
| **Newsfirehose takeover** (e.g., TechCrunch posting 40×/day) | Hard per-blog cooldown + weekly frequency damper + starter directory excludes high-volume wire/news mills. |
| **Filter bubble / echo chamber** | Guaranteed 15–30% exploration slots (Blogroll Neighbors + Adjacent Topics + Wildcard) plus slow weight decay. |
| **Truncated "click to read more" spam** | Ingestion detects stub feeds; Readability fetches full text when polite, or marks `qualityScore < 0.2` and keeps them out of discovery slots. |
| **Stale / dead blogs** | Adaptive polling backs off on dead feeds, while still allowing genuinely great archived evergreen essays to surface occasionally if the site remains online. |
| **Clickbait headline traps** | Quick-skips and immediate bounces after expanding Full Reader (`< 5s`) count negatively, so bait headlines that disappoint readers naturally sink. |
