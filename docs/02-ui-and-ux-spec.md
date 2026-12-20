# 02 — UI & UX Specification

## Plain-Language Overview

### How the interface works for a reader
Opening Riffle feels like picking up an endless stack of crisp indie zines. Instead of menus, sidebars, or unread lists, the entire screen is dedicated to **one blog post at a time** on a two-dimensional canvas:

- **Vertical movement (swipe up / down):** Jump to the **next** or **previous** blog post in your stream.
- **Horizontal movement (swipe left / right):** Flip **inside** the current post, page by page, like a carousel.

Every post begins on **Slide 0 — the Hero Card**. It acts as the trailer: big title, who wrote it, why it's in your feed, how long it takes to read, and a sharp visual or opening hook. From that single card, you decide effortlessly in two seconds:
1. **Not interested?** Flick up to the next post.
2. **Curious?** Flick left to read it in clean, bite-sized **Carousel slides** without ever fighting vertical scroll.
3. **Hooked on a long essay?** Tap **Read Full** to drop into a calm, continuous long-form reader—and tap back to land right where you were in the stream.

---

## The Unified 2D Canvas (Hero Card + Carousel + Full Reader)

```text
                        ▲  Swipe Down (Previous Post)
                        │
   ┌──────────────────────────────────────────┐
   │             POST #1 (Previous)           │
   └──────────────────────────────────────────┘
                        ▲
                        │
   ┌────────────────────┴─────────────────────┐    ┌─────────────────────────┐    ┌─────────────────────────┐
   │  SLIDE 0: HERO CARD (Current Post)       │◄──►│  SLIDE 1: CAROUSEL PAGE │◄──►│  SLIDE N: OUTTRO / CTA  │
   │  • Blog badge + topic pill               │    │  • ~90–140 clean words  │    │  • "Finished in 2 min"  │
   │  • Hero image OR typographic poster      │    │  • Paragraph-safe split │    │  • More from this blog  │
   │  • Headline + 2–3 sentence hook          │    │  • Inline images/quotes │    │  • Save / Like / Open   │
   │  • "4 slides · 2 min" + [Read Full]      │    │  • Thin top progress    │    │  • "Swipe up for next"  │
   └────────────────────┬─────────────────────┘    └─────────────────────────┘    └─────────────────────────┘
                        │   (Tap "Read Full")
                        ▼
   ┌──────────────────────────────────────────┐
   │        FULL READER OVERLAY (Modal)       │
   │  Continuous scroll · Typography controls │
   │  TOC for long essays · Open original URL │
   └──────────────────────────────────────────┘
                        │
                        ▼  Swipe Up (Next Post)
   ┌──────────────────────────────────────────┐
   │               POST #3 (Next)             │
   └──────────────────────────────────────────┘
```

### Why combining Hero Card + Carousel solves the "blog swipe" paradox
- **Zero scroll-direction conflict:** Because Carousel slides fit neatly inside the viewport height without internal vertical scrolling, a vertical swipe *always* cleanly advances to the next post, and a horizontal swipe *always* advances to the next page of the current post.
- **Adaptive to post length:** Blogs vary wildly from 180-word link-blog notes to 4,500-word essays. Riffle handles three tiers gracefully:

| Post Length | Carousel Behavior | Full Reader Role |
| :--- | :--- | :--- |
| **Short (≤ 700 words / 2–6 slides)** | **Complete Carousel.** Every word fits comfortably into 2–6 pocket-zine slides plus an outtro card. | Optional 1-tap toggle for people who always want continuous scroll. |
| **Medium (700–1,600 words / 7–13 slides)** | **Full Carousel available**, with a subtle *"Read full (5 min)"* button always reachable on Slide 0 and in the top bar. | Ideal if the post contains long diagrams, footnotes, or code blocks. |
| **Deep Dive (> 1,600 words or heavy tables/code)** | **Highlight Trailer Carousel (locked default):** Slide 0 (Hero) + **3–4 curated highlight slides** (opening paragraphs + key pull-quotes/section hooks) ending in a crisp **"Continue in Full Reader (11 min)"** handoff slide. | Primary reading surface for the whole piece, seamlessly resuming at the exact paragraph where the preview slides left off. |

---

## Hero Card Archetypes (Handling Real-World RSS Gracefully)

Half of the best independent blogs on the web have **no cover images at all**—just brilliant text. If every Hero Card expects a glossy photo, text-only blogs look broken. Riffle classifies each post during ingestion and picks one of four intentional editorial templates:

### 1. Editorial Photo Hero (When a good image ≥ 600px wide exists)
- **Top 45%:** Clean framed photo (subtle rounded corners inside card padding, never distorted; object-fit cover with focal-point safety).
- **Bottom 55%:** Blog identity chip, bold headline (max 3 lines), 2–3 sentence opening hook, metadata strip (`4 slides · 3 min · Indie Tech`), and clear primary affordance (`Swipe left to read →` / `Read Full`).

### 2. Typographic Zine Poster (Text-only blogs — ~50% of the indie web)
- **Full card editorial canvas** tinted gently with a calm, high-contrast paper tone derived from the blog's brand hue (clamped for readability).
- Oversized expressive headline + subtle decorative rule + **highlighted pull-quote or opening paragraph** with a drop-cap or left accent bar.
- Feels like a literary magazine cover rather than a "missing image placeholder."

### 3. Technical / Code Card (Engineering & dev blogs containing code blocks)
- Monospace accent metadata (`kieran.dev · 6 min · Systems`).
- Crisp headline + a compact, syntax-highlighted **4–6 line code excerpt** or diagram thumbnail inside a recessed card frame, followed by the plain-language problem statement.

### 4. Visual / Photo-Essay Card (Photography, art, architecture, cooking)
- Image takes **65–70%** of the Hero Card with a clean dark/light scrim only behind minimal bottom caption metadata.
- Swiping horizontally turns the Carousel into a crisp gallery with concise captions beneath each photo.

---

## Screen-by-Screen Wireframes

### Screen 1: First-Run Account Setup & Onboarding (< 15 Seconds)

```text
┌────────────────────────────────────┐
│  RIFFLE                            │
│                                    │
│  What are you curious about        │
│  right now?                        │
│  Pick 3 or more. Change anytime.   │
│                                    │
│  [ Indie Tech ✓ ] [ Urbanism ✓ ]   │
│  [ Personal Essays ] [ Cooking ✓ ] │
│  [ Film & Music ] [ Weird History ]│
│  [ Design & Type ] [ Science ]     │
│  [ Books & Lit ] [ Indie Games ]   │
│  [ Photography ] [ Philosophy ]    │
│                                    │
│  Already have blogs?               │
│  ( Import OPML file )              │
│                                    │
│  ┌──────────────────────────────┐  │
│  │     Start Reading (3)  →     │  │
│  └──────────────────────────────┘  │
└────────────────────────────────────┘
```

- **Closed registration:** First run creates the self-hosted admin account; onboarding follows immediately and state is saved to server taste plus local storage caches (no third-party sign-up wall).
- Tapping **Start Reading** drops the user straight onto a high-confidence, pre-warmed Hero Card—never a loading spinner wall.

---

### Screen 2: Mobile Stream — Slide 0 (Hero Card)

```text
┌────────────────────────────────────┐
│ ━━━  ───  ───  ───  ───   [≡ Tune] │  ◄── Subtle slide indicator + Tune drawer
│                                    │
│  ● lowtechmagazine.com · 3 days  › │  ◄── Tap chip → "More from this blog" sheet
│  ┌──────────────────────────────┐  │
│  │                              │  │
│  │    [ Editorial Hero Image ]  │  │
│  │                              │  │
│  └──────────────────────────────┘  │
│                                    │
│  How to Build a Small Solar-       │
│  Powered Web Server at Home        │
│                                    │
│  "Most websites run on oversized   │
│  data centers. Here is what        │
│  happens when a blog runs off a    │
│  single balcony solar panel..."    │
│                                    │
│  🏷 Sustainable Tech · 5 slides    │  ◄── Why it's here + length cue
│  ✨ From your Indie Tech pack      │
│                                    │
│  ┌──────────────┐  ┌────────────┐  │
│  │ Read Full    │  │ Flip  ──►  │  │  ◄── ≥44px touch targets
│  └──────────────┘  └────────────┘  │
│                                    │
│   [♥ Like]  [🔖 Save]  [⊘ Less] [↗]│  ◄── Calm bottom utility dock (plus double-tap anywhere to Like!)
└────────────────────────────────────┘
```

Notice what is **intentionally absent**:
- No unread counters.
- No comment count, view count, or follower count.
- No chaotic TikTok right-rail clutter overlapping the text. Actions live cleanly in a grounded, reachable bottom dock with ≥ 44px touch targets.

---

### Screen 3: Mobile Stream — Slide 2 (Carousel Reading Page)

```text
┌────────────────────────────────────┐
│ ───  ───  ━━━  ───  ───   [⤢ Full] │  ◄── Slide 3 of 5 · One tap to Full Reader
│                                    │
│  lowtechmagazine.com · Page 2/4    │
│                                    │
│  During cloudy November weeks,     │
│  the battery drops to 15% and the  │
│  site switches automatically to a  │
│  ultra-lightweight text mode.      │
│                                    │
│  Instead of pretending power is    │
│  infinite, the website shows a     │
│  live battery gauge right in the   │
│  background of the page—turning    │
│  weather into part of the reading  │
│  experience.                       │
│                                    │
│  ┌──────────────────────────────┐  │
│  │ "Constraints don't ruin web  │  │  ◄── Callout / pull-quote block
│  │  design; they give it soul." │  │
│  └──────────────────────────────┘  │
│                                    │
│  ◄ Prev                     Next ► │  ◄── Subtle tap zones + swipe support
│   [♥ Like]  [🔖 Save]  [⊘ Less] [↗]│
└────────────────────────────────────┘
```

**Carousel Ergonomics Rules:**
- **Smart tap zones (like Instagram Stories + e-readers):** Tapping the far-right ~18% edge flips forward; far-left ~18% flips back; swiping horizontally works anywhere on the card.
- **Double-tap to Like:** Double-tapping anywhere on the card body toggles **Like** with a subtle terracotta/crimson heart burst animation.
- **End-of-carousel left swipe (TikTok/Reels flow):** Swiping left past the final slide (Outtro or Highlight Handoff) smoothly opens **"More from this blog"**, so falling in love with a writer leads straight into their archive.
- **Zero clipping:** Slide pagination is computed cleanly per device against the server's normalized Block AST so no line is ever sliced in half horizontally.
- **Swipe-up works from ANY slide:** If you're on Slide 3 and decide you've gotten the gist, flicking up immediately advances to the next blog post—you never have to rewind back to Slide 0.
- **Outtro Slide (Final Slide):** Summarizes the blog (*"Enjoyed Low-Tech Magazine?"*), offers one-tap **More from this blog**, **Follow Blog**, **Save**, **Visit Original Post**, plus a gentle *"Swipe left for more from this blog · Swipe up for next post"* cue.

---

### Screen 4: Full Reader Overlay

Triggered by tapping **Read Full**, tapping the `[⤢ Full]` button from any Carousel slide, or reaching the end of a Deep Dive preview carousel:

- Clean vertical scroll with comfortable measure (`62–68ch` max line width).
- Sticky minimal header (fades out gently while scrolling down, reappears on scroll up): `[← Back to Stream]`, blog name, reading progress hairline, `[Aa]` typography popover, `[🔖 Save]`, `[↗ Original]`.
- `[Aa]` popover lets readers pick font family (Newsreader, Charter, Inter, Atkinson system fallback, Plex Mono), seven-step font size (14–26px), line height, column width, paper tint (Default / Sepia / Espresso), and theme (Archival Paper / Espresso).
- Returning (`← Back` or swipe-down-from-top) restores the exact post card in the deck without losing your place.

---

### Screen 5: Desktop & Tablet Layout

Riffle shouldn't look like a stretched mobile screen on desktop. On screens `>= 900px`:
- A centered **editorial card stage** (max-width `560px`, aspect-balanced height) sits on a calm matte canvas with subtle left/right peek hints when adjacent carousel slides exist.
- Consistent top bar: **Riffle** brand, **Stream / Discover / Library / Settings** navigation, search, sync status, account, plus Stream mode tabs and a compact Tune trigger.
- Discreet keyboard shortcut hint in the bottom corner (`↑↓ Post · ←→ Slide · Enter Full · S Save · ? Help`), hideable once learned.
- Scroll wheel / trackpad gesture maps cleanly (with snap debounce so one trackpad flick = one post, never skipping 5 posts at once).

---

### Screen 6: The Tune Quick Sheet & Library

#### The Tune Quick Sheet (Transparent Control + Honest Background Status)
Opens as a compact sheet over the stream on desktop and mobile when tapping `[≡ Tune]` (never hijacking the full screen; Settings remains a full page):
1. **Stream Mood Dials:**
   - *Familiar* `●───○────` *Surprise Me* (adjusts exploration ratio from 10% to 50%)
   - *Quick Bites (< 4 min)* `────○───●` *Deep Dives* (shifts length preference)
2. **Active Topics:** Toggleable chips (add/remove genres at any time).
3. **Reading Style Default:** *Auto (recommended)* · *Always Carousel* · *Always Full Reader*.
4. **Your Feeds & Taste:**
   - View **Followed blogs** and **Muted blogs** (one-tap undo).
   - **Import / Export OPML** (bring your existing RSS feeds or take your newly discovered favorites anywhere).
5. **Feed & Sync Status (Transparent Background Work):**
   - Honest, calm readout—never hidden, never alarming:
     - `Feed deck: 42 ready offline · Last refreshed 6 min ago`
     - Live indicator when background feed polling or blogroll discovery is running (e.g., *"Refreshing 18 feeds… 12/18"* with elapsed time and a manual *Refresh now* button).
     - Clear recovery action if offline or a source failed (*"Offline — reading cached deck"*).

#### The Library (`/library`; aliases `/saved*`, `/profile`)
Accessible from the top navigation or the persistent mobile bottom tabs:
- **No unread badge.** One calm editorial surface combines identity, a pinned Continue strip, and `Saved | Highlights | Liked | History` tabs.
- Filterable by *All* / *Quick (< 5 min)* / *Long reads (5m+)* or search; the query persists across tabs.
- Tap any saved item to open directly in **Full Reader** or **Carousel** and return to the same tab.
- One-tap *Remove* (with Undo) or *Open original URL*.

---

### Screen 7: Blog Page (`/blogs/:id`)

When a writer hooks you, you shouldn't have to leave the app and hunt through their archives manually. Tapping the **blog header chip** (on Slide 0, any Carousel slide, or inside Full Reader) or the **Outtro CTA** opens a calm, first-class routed **Blog page** (`/blogs/:id`; `/feeds/:id` aliases it) with `Posts` and `Blogroll` tabs—without turning Riffle into a foldered inbox:

```text
┌────────────────────────────────────┐
│  ────  (pull handle)        [✕]    │
│                                    │
│  ● Low-Tech Magazine               │
│  lowtechmagazine.com · Indie Tech  │
│  "Doubts on progress and           │
│   technology — solar-powered web." │
│                                    │
│  [ ♥ Follow ]   [ ⊘ Mute ]   [ ↗ ] │  ◄── ≥44px touch targets
│  [ Read latest ] [ Read stream ]  │  ◄── Read stream enters scoped blog stream
│                                    │
│  RECENT & ARCHIVE PICKS            │  ◄── No unread counts or badges!
│  ┌──────────────────────────────┐  │
│  │ How to Build a Small Solar   │  │
│  │ Web Server  ·  Current post  │  │
│  ├──────────────────────────────┤  │
│  │ Fruit Walls: Urban Farming   │  │
│  │ in the 1600s · 7 min · Gem   │  │
│  ├──────────────────────────────┤  │
│  │ The Revenge of the Aeroplane │  │
│  │ · 9 min · 2 weeks ago        │  │
│  └──────────────────────────────┘  │
│                                    │
│  LINKED BY THIS BLOG               │  ◄── Optional Blogroll neighbors
│  [ solarprotocol.net ] [ branching ]│
└────────────────────────────────────┘
```

**Design Guardrails for the Blog Page (`/blogs/:id`):**
- **Zero unread badges or "3 unread" counts.** Posts are simply listed as calm titles + read time + subtle `Gem` / relative date label.
- **Blog Page (`/blogs/:id`; alias `/feeds/:id`):** A first-class routed page (not a floating sheet) with one masthead, Follow / Mute / Visit / Read latest / Read stream controls, and compact `Posts` (featured latest plus archive with excerpts and thumbnails) and `Blogroll` tabs. There is no redundant About tab or duplicate "More from this blog" modal.
- **Scoped Blog Stream (`/feeds/:id?stream=1`):** The blog page's *Read stream* action (and deep links) enters a vertical swipeable stream scoped to that blog (`← Back to … · [Blog Title] · 1 of N`). Its header keeps Back, the blog page action and Follow, without global Tune/Saved controls. Dismissing returns to the previous stream; inside Full Reader, `Next from [Blog Title]` and `More from [Blog Title]` remain available.
- **Organic rabbit holes:** The `Blogroll` tab lists related blogs from the Blogroll Graph so falling in love with one writer can lead naturally to their peers.

---

---

## Amber Tide Surfaces (Stream, Discover, Library, Settings & Reader Prefs)

### Primary navigation
- Four permanent destinations: **Stream** (`/`, `For You | Following`), **Discover** (`/discover`, alias `/browse`), **Library** (`/library`, aliases `/saved/*` and `/profile`), and **Settings** (`/settings/:section`).
- Desktop uses one consistent top bar with the Riffle brand, the four destinations, search, sync status, and the account button. Stream keeps the For You / Following tabs, the Following/topics pill, and a compact Tune quick-sheet trigger; the account button opens Settings → Profile & Security directly (no intermediate Account sheet).
- Mobile keeps a persistent 4-tab bottom bar (`Stream`, `Discover`, `Library`, `Settings`) on Stream and all top-level/hub pages, including Settings and the Blog page, with an active state and no teleporting when returning to the stream. Stream's floating dock is tightened so chrome stays within roughly 30% of a 390×844 viewport without overlapping the bottom tabs.
- Tune opens a compact quick sheet on desktop and mobile; Settings is always a full page. Back buttons in Settings name their real origin (Stream, Discover, Library, or Profile).

### Settings (`/settings/:section`)
Section routes are deep-linkable and update the URL on navigation: `reading`, `feeds`, `appearance`, `profile`, `data`, `admin`. Mobile wraps the six section buttons so all remain visible.
- **Reading:** Familiar ↔ Surprise me exploration dial, article length preference, reader font, seven-step reader text size (14–26px), line height, column width, paper tint, card metadata and reduce-motion switches, active topic chips.
- **Feeds & OPML:** add feed by URL / find feed, imported feed health with pause, remove and backfill progress, followed/muted blogs, OPML import/export, and admin catalog backfill.
- **Appearance:** Archival Paper / Espresso theme cards with preview.
- **Profile & Security:** shared profile form (`displayName`, `bio`, `website`, `publicProfile`, `showSaved`, `showHighlights`, `showFollowing`) with live preview, one-click Share profile, `/u/:username` public preview link, password change, and logout controls.
- **Data & Export:** server JSON export of feeds, saved items, highlights, likes and history with accurate copy that device-local reading positions are not included; privacy summary and honest About notes.
- **Admin:** household account creation and management for admins (non-admins see an explanatory card).
- Background feed/user/status refreshes must not wipe unsaved inputs: dirty fields are captured/restored across re-renders while preserving keyboard focus.
- **Topics (optional)** in Add a feed renders 12 labeled checkbox chips (44px hit targets), not bare 18px inputs.
- Background stream/reader layers are marked `inert` + `aria-hidden` under overlays (settings, library, public profile, discover/packs/deck, search, tune, blog page, more sheet, reader, lightbox); the active overlay is never inert.
- **Stream health** "N feeds need attention" is a button that opens Settings → Feeds & OPML. The exploration slider fill tracks the 10–50% value range with its thumb.
- Optimistic Save/Like/Follow actions roll back on 4xx; failed requests never silently diverge from UI state; undo restores only the affected item/feed; async bootstrap refreshes preserve newer local edits.

### Library, Public Profile & Social (`/library`, `/u/:username`)
- `/library` merges Saved and Profile into one calm surface (aliases `/saved`, `/saved/*`, `/profile` route/restore into the matching tab). It has a compact identity header (monogram, name, bio, topics, Edit profile / Share profile / public preview links), a pinned Continue strip, underline tabs `Saved | Highlights | Liked | History` (Continue positions stay in the pin and `/saved/continue` aliases restore History), and one search plus `All / Quick (<5m) / Long reads (5m+)` filter whose query persists across tabs with a clearable `Filtered by “…”` chip.
- **Share profile** from Library (or Settings → Profile & Security) is one-click: enabling visibility shares only the profile card (`publicProfile: true` with saved shelf, highlights, and following off until explicitly enabled in Edit profile). The toast explains that shelves/following remain private; on insecure HTTP a persistent selectable share URL and Copy link control stays visible.
- **Edit profile** lives in Settings → Profile & Security and exposes explicit toggles for Public profile, Show saved shelf, Show highlights & notes, and Show followed blogs; the live preview mirrors all four visibility choices.
- **View public profile** is hidden while the profile is private. Opening your own `/u/:username` shows an **Owner preview** badge and note because the self API includes private shelves/details; the owner preview links to Settings with a truthful Back to Profile label.
- Public profiles show the Saved shelf, Highlights, and (only when allowed and non-empty) Following tab with no follower counts. Missing/private profiles return 404 with no retry; offline or server failures show Try again.
- Reader origin restoration returns to the exact Library tab/query/filter, search query, public profile tab, or blog page it came from.

### Discover Hub, Packs & Daily Deck (`/discover`, `/discover/packs/:id`, `/discover/deck`; legacy `/browse/*` aliases)
- **Discover hub:** searchable blog directory with topic chips, curated pack cards, an algorithmic daily story card, Pick of the day, starter library, and Readers on this server. No follower counts. "Add a blog" opens Settings → Feeds & OPML with a truthful Back to Discover origin.
- **Pack detail:** pack theme, feed list with Follow pack (union follows / clears mutes) and Export pack OPML.
- **Discovery deck:** one blog suggestion at a time with progress, topic/new/independent controls (persisted locally), Follow and Dismiss with Undo, keyboard shortcuts (`F` follow, `N` dismiss, `Enter` open blog), and a queue preview. Dismissals are private and undoable.
- Mobile **Primary navigation** bottom tabs (`Stream`, `Discover`, `Library`, `Settings`) persist across Stream, Discover (including pack/deck subroutes), Library, Settings, and the Blog page.

### Stream Health & Why This Post
- The For You rail's **Stream Health** card reads live `/api/status` plus the local deck count (never the server's stale cached article count) and offers Refresh now.
- Each stream card shows a compact **why this post** note on the cover slide (`reasonLabel`, e.g. topic/follow/exploration reason) and hides it on subsequent slides; mobile topic chips live in the Tune drawer instead of a permanent strip; no article-format/category badges are shown.

### Reader preferences
`readerPrefs` persist locally and server-side via `PUT /api/taste` and apply to both card pagination and the Full Reader:
- `fontFamily`: `serif` (Newsreader, bundled) | `book` (Charter / Georgia system stack) | `sans` (Inter Tight, bundled) | `hyperlegible` (Atkinson Hyperlegible when installed, system fallback) | `mono` (IBM Plex Mono, bundled)
- `fontSize`: `xs` (14px) | `sm` (16px) | `md` (18px) | `lg` (20px) | `xl` (22px) | `2xl` (24px) | `3xl` (26px); same seven-step stepper in Settings and the reader Aa popover
- `lineHeight`: `1.52` | `1.72` | `1.92`
- `columnWidth`: `58ch` | `66ch` | `76ch`
- `paperTint`: `paper` (Default) | `sepia` | `espresso`
- `showCardMeta`: boolean (hero meta chips)
- `reduceMotion`: boolean (root `data-reduce-motion`; also honors OS `prefers-reduced-motion`, mirroring motion tokens and static progress states)
- Reader Aa popover and More menu/lightbox stay above the reader layer; browser Back closes the top reader submodal and restores the canonical `/articles/:id` layer.

---

## Visual System, Color & Accessibility

### Color Palette (Calm, High-Contrast, Zero Pure `#000`)

| Token | Light Mode (*Warm Paper*) | Dark Mode (*Warm Charcoal*) | Contrast / Role |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#F4EEE3` | `#17130F` | Outer app backdrop |
| `--bg-card` | `#FBF8F1` | `#211B16` | Primary card & reader surface |
| `--bg-elevated` | `#EFE7D9` | `#2B241D` | Code blocks, quote callouts, drawers |
| `--ink-primary` | `#211C16` | `#F1EAE0` | Headlines & body prose |
| `--ink-secondary` | `#6B6052` | `#B3A797` | Metadata, domain, reading time |
| `--border-subtle` | `rgba(62,44,24,.12)` | `rgba(244,233,220,.11)` | Hairline card frames & dividers |
| `--accent` | `#A9502A` | `#E8956C` | Primary buttons, active slide bar, focus highlights |
| `--accent-ink` | `#FFF9F0` | `#1A1410` | Text on accent fills |
| `--accent-strong` | `#7A3618` | `#F2B08D` | Accent text on soft accent surfaces (AA contrast) |
| `--state-saved` | `#2B6A4F` | `#6FC29B` | Saved confirmation & healthy sync badge |

- **Per-blog accent tinting:** Each blog may supply a subtle accent color (from favicon palette or genre defaults), automatically clamped in HSL/OKLCH so foreground text always meets WCAG AA (`>= 4.5:1`).
- **No illegible fading:** Completed slides, visited pills, or secondary buttons never rely on faint `opacity: 0.3`; they use clear contrast shifts, checkmarks, and border/weight changes.

### Genre-Adaptive Typography
Cards subtly echo the character of the blog they come from:
- **Essays, Literature, History, Culture:** Editorial Serif headline + warm readable serif/sans body (e.g., *Newsreader / Literata* + *Inter*).
- **Tech, Systems, Devlogs, Science:** Crisp geometric sans headline + clean sans body + legible monospace code (*Plus Jakarta Sans* + *JetBrains Mono*).
- **Design, Photography, Food:** High-contrast display sans + airy generous whitespace.

### Accessibility & Motion Standards
- **Keyboard-first parity:**
  - `↓` / `j` — Next post · `↑` / `k` — Previous post
  - `→` / `l` — Next carousel slide · `←` / `h` — Previous carousel slide
  - `Enter` / `Space` — Open Full Reader · `Esc` — Close Reader / Drawer
  - `s` — Save post · `b`/`f` — Like post · `m` — Mute blog · `t` — Open Tune Drawer
- **Focus visibility:** Clear 2px offset `:focus-visible` ring on every interactive control—including search inputs in normal and Forced Colors modes—never stripped with `outline: none`. The reader breadcrumb blog link keeps a 44px hit height.
- **Touch target floor:** All buttons, chips, and dock controls sized at `>= 44×44px` with generous spacing to prevent accidental taps.
- **Reduced motion (`prefers-reduced-motion`):** Replaces spring slide physics with crisp, fast crossfades (`120ms`).
- **Narrow mobile resilience (`320px–390px`):** Single-column card layout, responsive `clamp()` font sizing, zero horizontal page overflow outside the intentional carousel container.
- **Image resilience:** Failed `/api/image` loads hide/collapse the broken figure/cover (reader body/hero/lightbox, stream slides, deck covers) with no broken-image icon and no empty placeholder box.
