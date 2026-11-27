# PRD: KAI Ticket Watcher (`kai-ticket-watcher`)

A personal **Telegram Bot** + **Playwright** worker that checks train ticket availability on [m.tiketkai.com](https://m.tiketkai.com/) every **~5 minutes** for **KA Bukit Serelo** along the `LLG ↔ KPT` corridor—including **2-ticket split routes ("tiket sambung / ketengan")** when direct tickets are sold out.

---

## 1. The Problem

On the South Sumatra morning train (**KA Bukit Serelo**), tickets sell out fast, and seats reopen randomly when people cancel or fail to pay.

Often, searching a full route like **`LLG → KPT`** shows **Sold Out (`Habis`)** because no single seat is empty for the entire trip—even though seats **are** available if split across two segments on that **exact same train**:
- **`LLG → KPT` (Direct):** ❌ Sold Out
- **`LLG → ME` (Seat A) + `ME → KPT` (Seat B):** ✅ **Available!** *(Ride the same morning train, just switch seats when the train stops at Muara Enim).*

Checking all combinations manually every few minutes is tedious. This tool automates it and sends an instant Telegram alert when a route opens up.

---

## 2. Scope

### What It Does
- Checks [m.tiketkai.com](https://m.tiketkai.com/) every **~5 minutes** using Playwright.
- Controlled completely via a private **Telegram Bot** (only your Telegram account can use it).
- Checks **direct tickets** first; if sold out, automatically checks **2-ticket split routes** (1 seat-swap station).
- Sends instant **Telegram notifications** when a full route becomes available.
- Supports a manual **`/check`** command that also shows **partial available segments** when a full trip isn't open yet.

### What It Does NOT Do
- **No auto-booking or payment:** You still buy the ticket manually on [m.tiketkai.com](https://m.tiketkai.com/) or the **Access by KAI** app.
- **No CAPTCHA bypassing:** Never attempts to solve or bypass Cloudflare/CAPTCHAs.
- **No 3+ ticket splits:** Capped at **max 2 tickets** (1 transit station) so you don't buy too many separate tickets.
- **No other trains or stations:** Strictly **KA Bukit Serelo (morning train)** across the **5 stations** below.

---

## 3. Fixed Rules (Stations, Train, Passengers)

### Station Route (Both Directions)
```text
LLG (Lubuk Linggau) ↔ LT (Lahat) ↔ ME (Muara Enim) ↔ PBM (Prabumulih) ↔ KPT (Kertapati)
```

| Code | Station Name | Position |
| :--- | :--- | :---: |
| **`LLG`** | Lubuk Linggau | 1 |
| **`LT`** | Lahat | 2 |
| **`ME`** | Muara Enim | 3 |
| **`PBM`** | Prabumulih | 4 |
| **`KPT`** | Kertapati | 5 |

### Hardcoded Constraints
- **Stations:** Only `LLG`, `LT`, `ME`, `PBM`, `KPT` (either `LLG → KPT` direction or `KPT → LLG` reverse).
- **Train:** Strictly **KA Bukit Serelo** (morning train, 1 departure per direction per day). Night trains (e.g., KA Sindang Marga) are ignored.
- **Passengers:** Always **1 Adult (`1 Dewasa`)**.
- **Watch Input:** Just **Origin**, **Destination**, and **1 Departure Date** (`YYYY-MM-DD`). *(Create multiple watches if you want to monitor multiple dates).*
- **Same Train Guarantee:** Since KA Bukit Serelo only runs once each morning per direction, both legs of a 2-ticket split on the same date are always on the **same train** (different seats are fine).

---

## 4. How Route Checking Works

Using **`LLG → KPT`** as an example (intermediate stops: `LT`, `ME`, `PBM`):

### A. Background Watch (Every ~5 Minutes)
Goal: Find a **complete trip** from Origin to Destination using **as few page searches as possible**.

```mermaid
flowchart TD
    A["1. Check Direct: LLG → KPT"] --> B{"Available?"}
    B -- Yes --> C["Alert Direct Ticket! (Done in 1 search)"]
    B -- No --> D["2. Check 2-Ticket Splits (via PBM, ME, LT)"]
    D --> E["Check Leg 1 (e.g. LLG → ME)"]
    E -- "Sold Out" --> F["Skip ME → KPT (Save requests)"]
    E -- "Available" --> G["Check Leg 2 (ME → KPT)"]
    G -- "Available" --> H["Save Valid Split Route"]
    F --> I{"Any valid split found?"}
    H --> I
    I -- Yes --> J["Alert Best 2-Ticket Split!"]
    I -- No --> K["Stay Quiet & Retry in ~5 Mins"]
```

- **Step 1 — Direct (`LLG → KPT`):** If available, alert right away and stop searching (**1 search**).
- **Step 2 — 2-Ticket Splits:** Only checked if Direct is sold out. For each stop in between (`PBM`, `ME`, `LT`):
  - Check **Leg 1** (`Origin → Stop`) first.
  - **Smart skip:** If Leg 1 is sold out, do **not** bother checking `Stop → Destination`.
  - Only if Leg 1 is available, check **Leg 2** (`Stop → Destination`).
- **Search count per cycle:**
  - Direct available: **1 search**
  - Origin completely sold out: **4 searches**
  - Worst case (`LLG → KPT`): **max 7 searches**
- **Ranking multiple splits:** If more than one 2-ticket split is open (e.g., both via `PBM` and via `ME`), show the **cheapest total price** first, then the **longest first leg** (so you switch seats closer to the end).

### B. Manual `/check` Command
Goal: Give you the full picture right now, **including partial segments**.
- Checks Direct (`LLG → KPT`) first.
- If sold out, checks both `Origin → Stop` and `Stop → Destination` for intermediate stops.
- **Result:**
  - Shows Direct or 2-Ticket Split routes if a complete trip exists.
  - If **no complete trip** exists, still lists **partial available segments** (for example: `LLG → PBM: ✅ Available`, `PBM → KPT: ❌ Sold Out`) so you can decide whether to take the train partway.

---

## 5. Telegram Bot Experience

### Commands
| Command | What It Does |
| :--- | :--- |
| `/start` | Opens main menu with tap-to-use buttons. |
| `/watch` | Add a ~5-minute ticket watch (via station/date buttons or `/watch LLG KPT 2026-12-05`). |
| `/check` | Run a one-time instant check (includes partial segments if full trip is sold out). |
| `/list` | Show all active watches with `[Check Now]` and `[Stop]` buttons. |
| `/stop` | Stop a watch (`/stop <id>` or tap `[Stop Watch]`). |
| `/status` | Show bot health, active watches, and next check time. |
| `/resume` | Unpause polling if paused after 3 errors/blocks. |

### Anti-Spam Alert Rules
Once a watch finds tickets and alerts you, it **will not spam** the same message every 5 minutes:
1. **First match found (Direct or Split):** Sends Telegram alert immediately with a `[🛑 Stop Watch]` button.
2. **Same status next check:** Stays silent (no duplicate spam).
3. **Upgrade (`Split → Direct`):** If you only got a 2-ticket split alert earlier and a **Direct** ticket opens up later, it sends a **new upgrade alert**!
4. **Sold out, then reopens:** If all routes sell out and later become available again, it alerts again.
5. **Auto-expire:** Automatically stops watching once the morning departure time passes on travel day.

### Example Telegram Messages

**1. Direct Ticket Found**
```text
🎉 TIKET LANGSUNG TERSEDIA! (Watch #12)

🚆 KA Bukit Serelo | 1 Dewasa
📍 LLG (Lubuk Linggau) → KPT (Kertapati)
📅 Sabtu, 05 Des 2026

✅ Langsung (Tanpa Pindah Kursi):
• LLG (10:15) → KPT (16:55) | Sisa 4 kursi | Rp 32.000

🔗 https://m.tiketkai.com/
[🛑 Stop Watch #12]  [🔄 Cek Ulang]
```

**2. 2-Ticket Split ("Tiket Sambung") Found**
```text
🔔 TIKET SAMBUNG (2 TIKET) TERSEDIA! (Watch #12)

🚆 KA Bukit Serelo | 1 Dewasa (Kereta sama, pindah kursi)
📍 Target: LLG → KPT | 📅 Sabtu, 05 Des 2026
❌ Langsung (LLG → KPT): Habis

✅ Opsi Sambung via Muara Enim (ME):
1️⃣ Tiket 1: LLG (10:15) → ME (13:35) | Sisa 6 | Rp 32.000
2️⃣ Tiket 2: ME (13:40) → KPT (16:55) | Sisa 2 | Rp 29.000
💰 Total: Rp 61.000 (beli 2 tiket, dahulukan yang sisa kursinya sedikit)

🔗 https://m.tiketkai.com/
ℹ️ Watch tetap berjalan jika tiket langsung terbuka.
[🛑 Stop Watch #12]  [🔄 Cek Ulang]
```

**3. Manual `/check` (Partial Segments Only)**
```text
🔍 CEK MANUAL: LLG → KPT (05 Des 2026)

❌ Langsung (LLG → KPT): Habis
❌ Tiket Sambung Penuh: Belum tersedia

📊 Segmen Parsial yang Tersedia:
• LLG → PBM: ✅ Tersedia (Sisa 3) — Rp 32.000
• LLG → ME: ✅ Tersedia — Rp 32.000
• LLG → LT: ✅ Tersedia — Rp 29.000
• PBM → KPT: ❌ Habis
• ME → KPT: ❌ Habis
• LT → KPT: ❌ Habis

[➕ Pantau Tiap 5 Menit]
```

---

## 6. Playwright Scraper & Safety Rules

- **Persistent Browser Profile:** Uses a saved Chromium session (`Asia/Jakarta` timezone, `id-ID` locale) so cookies persist across checks like a normal browser.
- **Natural Timing:**
  - Polls every **5 minutes ± 30 seconds** (random jitter between `4m30s` and `5m30s`).
  - Waits **2 – 4.5 seconds** between searches inside a cycle.
- **Same-Cycle Cache:** If two active watches check the same segment on the same date (e.g., `LLG → PBM`), it scrapes once and reuses the result for that cycle.
- **3-Strike Pause (Cloudflare / CAPTCHA / Maintenance):**
  - Never tries to bypass CAPTCHAs.
  - Brief 1–2 cycle hiccups (like KAI's short midnight reconciliation window around `00:00 WIB`, when unpaid tickets also tend to drop!) are retried normally on the next 5-minute cycle.
  - If **3 checks fail in a row** due to Cloudflare/CAPTCHA or errors, the bot **pauses polling** and sends a **Telegram warning with a page screenshot** + `[▶️ Resume]` button.

---

## 7. Tech Stack & Deployment

| Component | Choice | Why |
| :--- | :--- | :--- |
| **Runtime** | **Node.js v26.13.1 (Active LTS)** | Runs `.ts` natively, built-in `node:sqlite`, `--env-file`, `node:test`, and `Temporal` (`Asia/Jakarta` dates) with fewer packages. |
| **Language** | TypeScript | Clean types for stations, routes, and bot state—executed directly by Node 26 without a build step. |
| **Scraper** | `playwright` (Chromium) | Handles `m.tiketkai.com` dynamic SPA forms & schedule cards reliably. |
| **Telegram Bot** | `grammY` | Simple inline buttons, uses long-polling (no domain/webhook needed). |
| **Database** | Built-in `node:sqlite` | Single local file (`./data/sqlite.db`), zero native `node-gyp` build issues or external DB server. |
| **Deployment** | **Direct on VPS (`systemd`)** | Zero Docker RAM/disk overhead—runs natively via `systemd` (`Restart=always`) on Ubuntu/Debian VPS & locally on Mac. |

> **Hosting Tip:** Use an **Indonesian VPS** or local Indonesian home server for fast, reliable access to `m.tiketkai.com`.

### Data Stored (SQLite)
1. **`watches`:** `id`, `chat_id`, `origin_code`, `dest_code`, `departure_date`, `status` (`ACTIVE` / `STOPPED` / `EXPIRED`), `last_alert_tier` (`NONE` / `SPLIT_2LEG` / `DIRECT`), `last_checked_at`.
2. **`system_state`:** Tracks whether polling is `RUNNING` or `PAUSED` and `consecutive_failures` count.

### Configuration (`.env`)
```ini
TELEGRAM_BOT_TOKEN=123456789:ABCDEF...
POLL_INTERVAL_SECONDS=300
POLL_JITTER_SECONDS=30
PLAYWRIGHT_HEADLESS=true   # set to false on Mac for visual debugging
TZ=Asia/Jakarta
```

---

## 8. Implementation Plan

1. **Step 1 — Route Logic & Database:** Set up TypeScript project (`Node.js v26.13.1`), `node:sqlite` (`watches` table), 5-station route solver (Direct + 2-ticket split pruning + partial check), and alert deduplication tests.
2. **Step 2 — Playwright Scraper:** Build `m.tiketkai.com` search automation for `KA Bukit Serelo` (`1 Dewasa`), human-like delays, Cloudflare/maintenance detection, and screenshot-on-error. Test visually on Mac (`PLAYWRIGHT_HEADLESS=false`).
3. **Step 3 — Telegram Bot & Scheduler:** Build `/watch`, `/check`, `/list`, `/stop`, `/status`, `/resume` commands with inline station/date buttons, connect the ~5-minute jittered scheduler, and wire up the 3-strike pause alert.
4. **Step 4 — Lightweight VPS Setup (`systemd`):** Add a ready-to-use `kai-ticket-watcher.service` (`systemd` unit file) and simple setup steps (`npm ci`, `npx playwright install --with-deps chromium`, `systemctl enable --now`) in `README.md`.
