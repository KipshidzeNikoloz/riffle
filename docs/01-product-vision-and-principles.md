# 01 — Product Vision & Principles

## Plain-Language Thesis

### What problem exists today
Reading on the internet is split into two broken extremes:
1. **Algorithmic social feeds (TikTok, X, Threads, Instagram):** Effortless to open, impossible to stop swiping, tuned for outrage and dopamine spikes, and full of disposable noise. You close the app feeling drained.
2. **Traditional RSS & newsletter apps (Feedly, NetNewsWire, Gmail):** Full of genuinely good writing, yet structured like an office inbox. Every time you open the app, it greets you with folders, bold counters, and a backlog of 300 unread titles. Reading becomes a chore you procrastinate on.

### What Riffle changes
Riffle takes the **zero-friction entry** of a swipe feed and connects it to the **calm, long-lived open web** (RSS, Atom, JSON Feed). Instead of asking you to manage subscriptions, organize folders, or reach Inbox Zero, Riffle acts like a curated magazine stand that adjusts quietly to your curiosity.

- You open it and are **immediately looking at a single blog post**, formatted like a sharp indie print card.
- You flick past what doesn't grab you in two seconds—**with zero guilt**.
- You flip sideways through a short post like a pocket zine, or tap straight into a distraction-free long-form reader when an essay pulls you in.
- You close the app feeling like you learned something, stumbled onto a new favorite writer, or read one memorable thing—not like you failed to clear a queue.

---

## Core Product Pillars

| Pillar | What it means in practice |
| :--- | :--- |
| **1. The River, Not the Inbox** | Never show unread counts, "mark all as read," folder trees, or chronological backlogs. Posts flow past; you catch the ones that resonate. |
| **2. Instant Entry, Zero Blank Slate** | Onboarding takes under 15 seconds (pick 3–5 interest vibes) after a quick local account sign-in. No external cloud account and no "paste your OPML file" gatekeeper. |
| **3. Respect the Medium of Text** | Don't force 3,000-word essays into a cramped video UI. Pair a magnetic **Hero Card** with a **Horizontal Carousel** for smooth chunked reading and a **Full Reader** for deep dives. |
| **4. Quiet, Transparent Curation** | Your taste profile starts local-only on your device. Every recommendation can be explained in one short phrase (e.g., *"From your Urbanism pack"* or *"Linked by a blog you saved"*), and you always hold the tuning dials. |
| **5. Independent Web First** | Prioritize personal blogs, small publications, essays, tutorials, and niche journals—explicitly resisting high-frequency corporate newsfirehoses and clickbait aggregators. |

---

## Target Reader Personas

### 1. The "Doomscroll Refugee" (Primary)
- **Context:** Reaches for their phone on the bus, in bed, or during a 5-minute coffee break. Wants to replace mindless social scrolling with real reading, but opening a Kindle or an RSS list feels like "too much commitment."
- **What Riffle gives them:** A muscle-memory-friendly swipe habit that rewards curiosity instead of anxiety. They can consume two short posts in Carousel mode during a 3-minute wait, or save a 12-minute essay for later.

### 2. The "Lapsed RSS Enthusiast"
- **Context:** Loves indie blogs and RSS in theory, has tried 4 readers, and abandoned all of them after a busy week left them with 900 unread items.
- **What Riffle gives them:** Their favorite blogs (via optional OPML import) reborn as a relaxed, guilt-free stream mixed with fresh discoveries they would never have found manually.

### 3. The "Curious Browser / Niche Explorer"
- **Context:** Enjoys falling down thoughtful rabbit holes (weird history, film criticism, home cooking, indie game dev, typography, architecture), but doesn't know *which* blogs exist anymore because search engines are clogged with SEO sludge.
- **What Riffle gives them:** A guided gateway into the living indie web through topic starter packs and blogroll-driven discovery.

---

## Intentional Non-Goals (What Riffle Refuses to Build)

Defining what the app will *never* include protects its soul:

- **No unread counters or badges** — Not on the app icon, not in tabs, not per blog.
- **No folder hierarchies or nested lists** — The feed is the primary surface; secondary surfaces stay intentionally minimal: a **Saved Shelf** (things you chose to keep), a **Tune Drawer** (stream controls), and a first-class routed **Blog page** (`/blogs/:id`) when you fall in love with a writer—never a tree of unread folders.
- **No social comment sections, follower counts, or public likes** — Reading should feel private and unhurried, not performative.
- **No infinite-scroll guilt or "streak" gamification** — No Duolingo-style streak anxiety. Optional gentle "caught a breather" cards after long sessions so the app respects your attention.
- **No clickbait optimization** — The ranking engine must never reward short dwell + immediate rage-bounces or high-frequency posting spam.
- **No lock-in & self-hosted first** — Built first as a personal, self-hosted PWA you own completely (on a homelab or small VPS). Readers can always open the original blog URL in one tap and import/export feeds as standard OPML at any time.

---

## The Reading Loop (Behavioral Model)

```text
  TRIGGER          ACTION                      REWARD                       LIGHTWEIGHT INVESTMENT
  ───────          ──────                      ──────                       ──────────────────────
  5-min break  ──► Open Riffle             ──► Instant Hero Card        ──► Swipe past (teaches "not now")
  or evening       (zero menu/inbox)           (visual + sharp hook)        OR Flick Carousel (reads smoothly)
  wind-down                                                                 OR Tap Full Reader (deep dive)
                                                                            OR Save / Follow Blog (refines stream)
```

Notice how **even a passive swipe teaches the system gently** without demanding thumbs-up/thumbs-down homework, while explicit actions (*Save*, *More like this*, *Mute site*) give immediate, predictable control.

---

## Non-Commercial Health & Quality Metrics

Since this is a product plan without a commercial/ad-revenue layer, success is measured by **reader satisfaction and discovery quality**, not raw time-on-screen:

1. **Time-to-First-Hook (TTFH):** A brand-new user should see their first relevant Hero Card within **15 seconds** of opening the app.
2. **Engagement Depth Ratio:** Share of swiped cards where the user either flips past Slide 1 in Carousel mode, opens Full Reader, or saves the post (healthy target: **18%–35%**—high enough that cards feel relevant, low enough that swiping freely feels natural).
3. **Completion / Return Calmness:** Average carousel completion on short posts (>60%) and full-reader scroll depth on opened essays (>70%).
4. **Discovery Hit Rate:** How often a user interacts positively (reads or saves) with a *newly introduced* blog they had never seen before (healthy target: **>15%** of discovery slots).
5. **Feed Diversity Health:** No single blog should account for more than **10%** of a user's last 30 cards unless the user explicitly filtered down to a tiny custom set.
6. **Zero-Guilt Retention:** Readers returning naturally several times a week *after multi-day gaps* without abandoning the app.
