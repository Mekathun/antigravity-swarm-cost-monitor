# Swarm Cost Monitor

> **Zero-dependency Antigravity UI plugin** for real-time per-Swarm & per-Worker cost attribution, multi-model token breakdown, active conversation Context Window telemetry, and live Gemini / Claude account quota gauges.

[English](README.md) · [简体中文](README.zh-CN.md)

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-0ea5e9)
![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Auxiliary%20Pane-6366f1)
![License: MIT](https://img.shields.io/badge/License-MIT-amber)

---

## Why Swarm Cost Monitor?

Account-level quota tools only show overall pool percentages. When running multi-agent **Swarms** or long conversations, you need to know **which Swarm, which Worker, and which Model** is burning your tokens and budget — plus how close your **current conversation** is to its context window limit.

**Swarm Cost Monitor** reads local Antigravity transcripts (`~/.gemini/antigravity/brain/`) directly in read-only mode, using **exact** `input_tokens`, `cache_read_tokens`, `output_tokens`, and per-step `model` records whenever available, and renders an Antigravity-native Auxiliary Pane dashboard with zero external dependencies or CDNs.

---

## Features

### 1. General Cost Home Tab (`General Cost` Tab)
- **Unified Local Spend & Prominent Weekly Quota**: Combines regular chats and Swarms without double-counting, displaying **current session estimated weekly quota %** and **official weekly quota burned %** right beside spend KPIs.
- **Quota Burn History Chart**: Switch across `5h`, `24h`, `7d`, and non-linear `5h Cycles` views combining live `RetrieveUserQuotaSummary` snapshots with calibrated local transcripts.

### 2. Swarm Cost & Multi-Model Attribution (`Swarm Cost` Tab)
- **Defaults to This Round + Quota %**: Opens directly on the live round in Quota % mode (with a scrollable selector for historical rounds and per-round share %); in **All** mode, keeps the top 10 Workers upfront and folds the rest into an expandable **"Others"** summary row.
- **Cross-Swarm & Per-Worker Breakdown**: Interactive SVG Donut Chart, sortable Worker cards (`coordinator`, workers, `monitor`, `narrator`), optional **Include Leader** toggle, and a quick **Low cache `<50%`** filter pill.
- **Per-Worker Cache Hit Rate & Multi-Model Bars**: Every Worker card, multi-model row, round option, and model distribution row shows color-coded `Cache Read / (Input + Cache Read)` hit rates alongside stacked model segments.
- **Weighted Quota Formula & Gemini 4 Calibration**: Uses `Σ[(I−C)·P_in + C·P_in·α + (O+R)·P_out]` (`α = 0.1`) aligned with public Gemini 4 pricing (`Carbon`, `Neon`, `Argon`, `Hydrogen`), plateau-locked snapshots, Bayesian prior smoothing, and tight account-switch isolation.
- **Metric Switcher, JSON Export & Claude/GPT Toggle**: Switch uniformly across **Quota %**, **Cost `$`**, **Tokens**, and **Steps & Tools**, export the current dashboard snapshot as JSON, and optionally check **Include Claude & GPT** (off by default).

### 2. Current-Conversation Context Window (`Context Window` Tab)
- **Strictly Scoped to Active Conversation**: Tracks only the conversation open in the current pane (never mixes other threads).
- **Exact Fill Meter & Thresholds**: Displays `used / limit`, remaining headroom, 60% / 80% markers, cache-hit rate, and proactive `/compact` advice above 75%.
- **Composition Breakdown**: Breaks down active context into **System Prompt & Tool Schemas**, **Tool Calls & Outputs**, **Assistant Responses**, **Thinking / Reasoning**, **User Messages**, and **System Notices**.
- **Turn-by-Turn Growth Chart & Tool Definitions Inspector**: Visualizes context growth + compaction markers across turns, ranks which **built-in tools, skills, rules, and MCP servers** consume the most definition tokens, and includes a **View All** drawer with category filters, By-Plugin grouping, and live search.

### 3. Docked Live Quota Monitor & Settings
- **Bottom-Left Dock (Directly Above Settings)**:
  - **Mini**: Twin 3/4-circle (270°) SVG arc gauges for **Gemini 5h** (`G`) and **Claude 5h** (`C`) with color-coded health & reset countdown tooltips.
  - **Compact**: Two-column horizontal progress bars with live countdowns.
  - **Expanded**: Full multi-bar panel with plan tier, AI Prompt/Flow credits, collapsible 27-model list, and optional **Weekly Quota / 7-Day Local Usage** (`Show Weekly Quota` toggle).
- **Smart Adaptive Polling**: Refreshes every 5s while any Swarm/session is active, automatically backs off to 30s when idle, and skips redundant DOM updates so gauges never flicker.
- **Bilingual UI (`中文` / `English`)**: Instant switch inside Settings, persisted atomically across sessions.

---

## Architecture

```mermaid
flowchart LR
  A["~/.gemini/antigravity/brain/"] -->|Read-only stat + mtime cache| B["scanner.mjs & pricing.mjs"]
  LS["Local Antigravity LS (GetUserStatus)"] -.->|Optional 1.5s RPC| B
  B --> C["main.mjs (SidecarApp / node:http)"]
  C --> D["Auxiliary Pane Web UI (public/)"]
```

---

## Installation

### Quick Install (Recommended)

**Windows (PowerShell):**
```powershell
git clone https://github.com/Mekathun/antigravity-swarm-cost-monitor.git
cd antigravity-swarm-cost-monitor
.\install.ps1
```

**macOS / Linux:**
```bash
git clone https://github.com/Mekathun/antigravity-swarm-cost-monitor.git
cd antigravity-swarm-cost-monitor
chmod +x install.sh && ./install.sh
```

Then open **Customizations → Plugins** in Antigravity, enable **Swarm Cost Monitor**, and open the panel via:
```markdown
[Swarm Cost Monitor](sidecar://swarm-cost-monitor/swarm_cost/)
```

### Standalone Mode (Browser Preview)
```bash
cd sidecars/swarm_cost
PORT=43123 node main.mjs
# Open http://127.0.0.1:43123/?conversationId=<your-conversation-id>
```

---

## REST API

| Endpoint | Description |
| :--- | :--- |
| `GET /api/health` | Sidecar status, runtime mode (`sidecar_sdk` \| `standalone`), discovered Swarm count |
| `GET /api/general[?conversationId=<id>&sessionId=<id>&includeClaudeGpt=1&force=1]` | Cross-conversation General spend summary, active session breakdown, weekly quota calibration, live `quotas` |
| `GET /api/overview[?conversationId=<id>&includeClaudeGpt=1&force=1]` | Cross-Swarm totals, Swarm list with shares, active conversation hint, live `quotas` |
| `GET /api/swarm?id=<swarmId>[&round=all\|latest\|round-<n>&includeClaudeGpt=1&force=1]` | Detailed per-Worker & Leader breakdown, historical rounds summary, cache hit rate, model distribution, timeline |
| `GET /api/context[?conversationId=<id>&force=1]` | Current conversation's active Context Window fill, composition, growth history, top tool/prompt consumers |
| `GET /api/quota-history[?pool=gemini\|claude&range=24h\|7d\|30d&force=1]` | Quota snapshot history, depletion projections, and pool burn statistics |
| `GET /api/pricing` | Reference USD per 1M token pricing weights, model context limits, estimation rules |
| `GET /api/settings` / `POST /api/settings` | Persistent UI settings (`quotaWidgetSize`, `showWeeklyQuota`, `language`) |

### Automated Tests

Run the zero-dependency `node:test` calibration and round accounting suite:

```bash
cd sidecars/swarm_cost
npm test
```

---

## Privacy & Resource Footprint

- **100% Local & Read-Only**: Reads only your local `~/.gemini/antigravity/brain/` logs and optional local Language Server status (`127.0.0.1`). Zero external network requests, zero telemetry, zero CDNs.
- **Minimal Overhead**: Incremental `mtime + size` caching keeps cached scans under `0.1 ms` (~50–80 MB RSS, `< 0.1%` CPU).

---

## License

[MIT](LICENSE)
