<div align="center">

# MausBot

**Your local-first AI agent workspace — real coding & research agents, built-in Mini Apps, and seamless multi-device sync.**

[**MausBot**](https://github.com/MashellHan/MausBot) &nbsp;·&nbsp; [Releases](https://github.com/MashellHan/MausBot/releases) &nbsp;·&nbsp; [Mini Apps](docs/mini-apps.md) &nbsp;·&nbsp; [Multi-Device](docs/desktop-companion.md) &nbsp;·&nbsp; [Upstream OpenMausBot](https://github.com/milind-soni/OpenMausBot)

<sub>Built on <a href="https://github.com/milind-soni/OpenMausBot">OpenMausBot</a>, retaining its open-source licenses and attribution. Local-first, bring-your-own-agent, and runs on the models you already have.</sub>

Every bot in the sidebar is a real agent — Claude, Codex, Grok, or Freehand running locally under the hood — with its own
personality, model, computer, Mini Apps, and connected tools.
Talk to them like contacts. Monitor whole agent teams. Pick up on any device.

![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Electron](https://img.shields.io/badge/Electron-macOS%20%C2%B7%20Windows%20%C2%B7%20Ubuntu-2B2E3A?logo=electron&logoColor=9FEAF9)
![Agents](https://img.shields.io/badge/agents-Claude%20%C2%B7%20Codex%20%C2%B7%20Grok%20%C2%B7%20Freehand-111111)
[![Release](https://img.shields.io/github/v/release/MashellHan/MausBot?label=release&color=1084fe&cacheSeconds=300)](https://github.com/MashellHan/MausBot/releases/latest)
![License](https://img.shields.io/badge/license-Apache--2.0-38d591)

<br>

<a href="https://github.com/MashellHan/MausBot/releases/latest/download/MausBot.dmg">
  <img src="https://img.shields.io/github/v/release/MashellHan/MausBot?style=for-the-badge&label=%E2%AC%87%EF%B8%8F%20%20Download%20for%20Mac%20%28Apple%20silicon%29&labelColor=070707&color=1084fe&cacheSeconds=300" alt="Download the latest MausBot for Mac with Apple silicon (.dmg)" height="40">
</a>
&nbsp;
<a href="https://github.com/MashellHan/MausBot/releases/latest/download/MausBot-intel.dmg">
  <img src="https://img.shields.io/github/v/release/MashellHan/MausBot?style=for-the-badge&label=%E2%AC%87%EF%B8%8F%20%20Download%20for%20Mac%20%28Intel%29&labelColor=070707&color=2a9d8f&cacheSeconds=300" alt="Download the latest MausBot for Intel Macs (.dmg)" height="40">
</a>

<sub>[latest release](https://github.com/MashellHan/MausBot/releases/latest) &nbsp;·&nbsp; macOS: Apple silicon & Intel · .dmg &nbsp;·&nbsp; [all releases](https://github.com/MashellHan/MausBot/releases)</sub>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/hero-light.png">
  <img src="docs/screenshots/hero.png" alt="MausBot — minimalist high-contrast agent workspace with multi-device sidebar and built-in Agent Team Mini App" width="960">
</picture>

</div>

---

> ⚠️ **No affiliation with any cryptocurrency.** MausBot / OpenMausBot has no token. Any coin using the OpenMausBot, Maus, or SupaMaus name is not created, endorsed, or affiliated with this project or its maintainers.

## See it in action

A quick walkthrough of the minimalist workspace, multi-device sidebar, **Agent Team** tree & live trajectory viewer, **GitHub Rending**, **Daily X AI Digest**, and adaptive dark mode:

<div align="center">

<a href="docs/screenshots/mausbot-walkthrough.mp4" title="Open full HD walkthrough video (MP4)">
  <img src="docs/screenshots/mausbot-walkthrough.gif" alt="MausBot walkthrough showing minimalist chat, multi-device sidebar, Agent Team, GitHub Rending, Daily X, and dark mode" width="920">
</a>

<sub>▶ <a href="docs/screenshots/mausbot-walkthrough.mp4">Watch full-resolution walkthrough video (MP4, 1280×768)</a></sub>

</div>

## Why

One assistant in one box is the wrong shape for agents. MausBot treats AI as a **local-first messaging and workspace app** — a roster of specialized bots you chat with, each backed by real local engines, persistent Mini Apps, and optional cloud or local computers:

- **Bring your own agents.** Bots run on the `claude`, `codex`, `grok`, and `freehand` CLIs installed on your machine (plus any custom ACP or OpenAI-compatible provider) — your existing logins and subscriptions, no proxy in the middle.
- **Local first.** One lightweight harness server on `127.0.0.1` owns every agent process. Transcripts, keys, Mini App datasets, and events stay on your machine in `~/.openmausbot`.
- **Agents with hands.** Give each bot an isolated cloud Linux desktop, a Local VM, or opt-in control of your own desktop, plus 500+ connected apps through Composio.

---

## Core Highlights

### 🧩 Built-in & Local Mini Apps

Open **Computer → Mini Apps** to run persistent, zero-turn interactive applications right beside your conversation. Filtering, switching tabs, or refreshing a Mini App never triggers an AI turn — it reads directly from local retained DuckDB datasets, local team observers, or curated host views.

- **Agent Team** — Live visual workspace for your local multi-agent teams. Inspect every team's member hierarchy, active status (`Working` / `Needs input` / `Reply ready`), exact model, reasoning effort, context usage, 24h & 7d token/cost telemetry, role & skill docs, and a dedicated **Trajectory** timeline of prompts, replies, and tool calls.
- **GitHub Rending & Daily X AI Digest** — Built-in curated intelligence feeds embedded directly in your workspace, complete with offline saved editions and instant switching alongside your research bots.
- **Activities & Custom Data Apps** — Unified PR, commit, and per-agent/team token usage analytics, local Markdown vaults, and custom DuckDB-backed apps with strict zero-network CSP isolation, one-click pin-to-bot, dual-mode maximize/fullscreen, pop-out PiP windows, universal text copy/paste, and in-page **Ask Bot** Dev Mode.

<table>
<tr>
<td width="50%" valign="top">

#### Agent Team — Live Org Tree & Trajectories

Watch every local agent team in real time, drill into any member's prompts and tool-call timeline, and audit role definitions without leaving chat.

<img src="docs/screenshots/mini-apps-agent-trajectory.png" alt="Agent Team Mini App showing live member activity timeline and tool-call trajectory" width="100%">

</td>
<td width="50%" valign="top">

#### GitHub Rending — Open-Source Deep Dives

Track trending open-source repositories, verified benchmarks, and weekly star growth right next to your engineering bots.

<img src="docs/screenshots/mini-apps-github-rending.png" alt="GitHub Rending Mini App displaying curated open-source project cards" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

#### Daily X AI Digest — Curated Briefings

Stay on top of daily AI launches, research threads, and primary sources inside a distraction-free embedded reader with pop-out PiP support.

<img src="docs/screenshots/mini-apps-daily-x.png" alt="Daily X AI Digest Mini App rendered beside chat" width="100%">

</td>
<td width="50%" valign="top">

#### Adaptive Daylight & Midnight Themes

Switch seamlessly between crisp high-contrast Daylight and quiet Midnight dark mode — or pick from 13 built-in skins across desktop and mobile.

<img src="docs/screenshots/hero-dark.png" alt="MausBot in Midnight dark theme with Agent Team Mini App" width="100%">

</td>
</tr>
</table>

See [docs/mini-apps.md](docs/mini-apps.md) and [docs/mini-app-reports.md](docs/mini-app-reports.md) for the full Mini Apps architecture and data contract.

---

### ✨ Crisp, Focus-First Interface

MausBot introduces a **minimalist, high-contrast workspace** designed for long coding and research sessions without visual clutter:

- **Distraction-free conversation canvas** — Wide, clean reply bubbles, balanced typography, quiet hairline dividers, and flat high-contrast bot avatars with expressive rounded silhouettes.
- **Progressive interface density** — Start in the streamlined default mode, or switch anytime between **Minimalist (Raw)**, **Simple**, and **Advanced** in **Settings → Appearance**.
- **Actionable attention signals** — **Waiting for you** surfaces only active blocking turns with one-click jump, paired with smooth drag-to-department bot organization and instant HTML file preview.

<div align="center">
  <img src="docs/screenshots/minimal-ui-multidevice.png" alt="Minimalist high-contrast chat interface with unified multi-device sidebar" width="900">
</div>

---

### 🌐 Multi-Device Sync & Installable Mobile PWA

Work across every computer and phone you own while keeping every bot's files, credentials, and execution on its home machine:

<table>
<tr>
<td width="64%" valign="top">

#### Automatic Tailnet Peer Sync

- **Unified multi-machine sidebar** — Connect your macOS, Windows, and Ubuntu computers over your private Tailscale network (automatic HTTPS `:443` with seamless fallback to direct `:8799`).
- **One-click remote bots** — Bots running on your other computers (such as a home Mac Studio or Linux devbox) appear right in your local sidebar with live `Working` / `Unread` badges and clear host provenance. Click any remote bot to chat with it in place — no manual pairing codes needed.
- **Private by design** — Traffic stays strictly inside your tailnet; conversations, secrets, and local workspaces remain on each bot's host machine.

See [Open one computer's bots from another computer](docs/desktop-companion.md).

#### Installable Mobile PWA

- Add MausBot to your iOS or Android Home Screen directly from Safari or Chrome.
- Compact 4-tab bottom navigation (`Home`, `Mini Apps`, `Alerts`, `Profile`), camera/photo/file attachments, push notifications, and one-click Mini App updates on mobile.

See [Install the phone web app](docs/phone-web-app.md).

</td>
<td width="36%" valign="top" align="center">

<img src="docs/screenshots/mobile-pwa-chat.png" alt="MausBot mobile PWA chat view on a phone viewport" width="290">

</td>
</tr>
</table>

---

## Full Platform Capabilities

<table>
<tr>
<td width="50%" valign="top">

### 🧠 Pick a brain per bot

Switch each bot's model mid-conversation across **Claude**, **Codex**, **Grok**, **Freehand**, or custom ACP / OpenAI-compatible endpoints. Defaults are marked and unavailable providers explain why.

<img src="docs/screenshots/model-picker.png" alt="Model picker with provider rail" width="100%">

</td>
<td width="50%" valign="top">

### 🖥️ Every bot gets a computer

Open the Computer panel to spin up an isolated cloud Linux desktop, run a Local VM, or grant opt-in control of your own computer with live screen preview and browser takeover.

<img src="docs/screenshots/computer-panel.png" alt="Computer panel with live screen preview" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🙋 Bots ask before they act

Shell commands, file edits, and clarifying questions surface as inline cards — Allow, Deny, or answer right in chat across cloud and local computers alike.

<img src="docs/screenshots/approval-card.png" alt="Approval and question cards in chat" width="100%">

</td>
<td width="50%" valign="top">

### 🔌 500+ Connected apps

One-click OAuth marketplace over Composio Sessions: Gmail, Slack, GitHub, Notion, Linear, and hundreds more — plus background **App Events** that wake bots when work arrives.

<img src="docs/screenshots/marketplace.png" alt="Connected apps marketplace" width="100%">

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🗂 Manage bots & channels like chats

Right-click any bot to pin, mark unread, edit profile, duplicate, hide, or organize into departments and multi-bot **Channels** with shared instructions, working folders, and fast **Auto** routing.

<img src="docs/screenshots/context-menu.png" alt="Bot context menu" width="100%">

</td>
<td width="50%" valign="top">

### 🔑 Local keys, triggers & voice

Configure provider keys once in App Settings (write-only in UI), schedule recurring **Triggers** & local webhooks, and talk hands-free with ElevenLabs, Fish Audio, Grok TTS, or on-device macOS dictation.

<img src="docs/screenshots/app-settings.png" alt="App-level settings with API keys" width="100%">

</td>
</tr>
</table>

### Also built in

- **⏰ Triggers: schedules, webhooks & app events** — Tell any bot *"every weekday at 9, summarize my inbox"* or *"when our webhook fires, draft a reply"*. Runs execute on a queued task runner with calendar history and an isolated local webhook receiver (`127.0.0.1:8800`).
- **🎧 Voice replies & live calls** — Spoken replies and take-turns voice calls via ElevenLabs, Fish Audio, Grok (xAI), built-in macOS voices, or local Chatterbox. See [docs/voice-mode.md](docs/voice-mode.md).
- **📦 Portable teams & sharing** — Import complete agent teams from a single Markdown playbook or share a bot/department to GitHub without leaking chats, memory, or credentials. See [docs/team-sharing.md](docs/team-sharing.md).
- **🔌 MCP control plane & headless CLI** — Orchestrate MausBot from external clients via stdio MCP ([docs/mcp-server.md](docs/mcp-server.md)) or automate workflows from scripts and CI (`openmausbot team apply` / `openmausbot run`, [docs/headless-cli.md](docs/headless-cli.md)).

---

## How it works

Two local processes. The UI holds no direct agent transports — it sends typed HTTP commands and folds one canonical SSE event stream into state. The harness server owns every agent process, permission broker, retained DuckDB store, and Mini App host.

```mermaid
flowchart LR
    subgraph app ["App — Desktop & Mobile PWA"]
        UI[Minimalist Chat · Multi-Device Sidebar · Mini Apps]
    end
    subgraph server ["Harness Server (127.0.0.1:8799)"]
        REG[Driver Registry] --> BUS[Event Bus → SSE]
        BROKER[Permission Broker]
        MINI[Mini Apps & DuckDB Host]
        PEER[Tailnet Peer Sync]
    end
    subgraph agents ["Local Agents"]
        CL[claude CLI]
        CX[codex CLI]
        GR[grok / freehand / ACP]
    end
    UI -- "HTTP commands" --> server
    BUS -- "SSE stream" --> UI
    REG --> CL & CX & GR
    CL & CX & GR -- "approvals" --> BROKER
    server -- "Boat API" --> BOAT[("Cloud Computer")]
    server -- "Composio" --> APPS[("500+ Connected Apps")]
    PEER -. "Private Tailscale" .- OTHER[("Other Computers & PWA")]
```

| Layer | Location | Responsibility |
|---|---|---|
| Drivers | `server/drivers/` | Provider adapters for Claude, Codex, Grok, Freehand, custom ACP / OpenAI-compatible endpoints, and cloud computers. |
| Harness | `server/harness/` | Live instance registry and canonical NDJSON + SSE event bus. |
| Mini Apps | `server/mini-apps/` | Persistent local app registry, retained DuckDB named queries, dashboard observers, and strict sandboxed hosting. |
| API | `server/index.ts` & `server/routes/` | Bots, channels, turns, approvals, triggers, peer proxy, connectors, and config over HTTP + SSE. |
| App | `src/` | React 19 + Tailwind CSS UI for Desktop and installable Mobile PWA. |
| Desktop | `electron/` | Native macOS, Windows, and Ubuntu shells with embedded harness, frame guards, PiP windows, and Tailnet auto-sync. |

---

## Quick start

### Desktop builds

Download the latest **MausBot** macOS release from [MashellHan/MausBot/releases](https://github.com/MashellHan/MausBot/releases/latest) (the harness server is embedded — no separate server setup required).

For upstream cross-platform builds (Windows x64 & Ubuntu 24.04 `.deb` / `AppImage`), see [upstream OpenMausBot releases](https://github.com/milind-soni/OpenMausBot/releases/latest) and the [Ubuntu Desktop guide](docs/linux-desktop.md).

### Run from source

Requirements: **macOS, Windows, or Ubuntu 24.04 x64**, **Node 24+**, **pnpm**, and at least one agent CLI ([`claude`](https://claude.com/claude-code), [`codex`](https://github.com/openai/codex), or [`grok`](https://x.ai/cli)) installed and signed in.

```sh
git clone https://github.com/MashellHan/MausBot.git && cd MausBot
pnpm install

pnpm dev:server    # harness server → 127.0.0.1:8799
pnpm dev           # app → http://127.0.0.1:5199
pnpm dev:desktop   # Electron shell (keep the two commands above running)
```

Package desktop installers:

```sh
pnpm package:mac      # macOS: DMG + ZIP (requires Xcode tools)
pnpm package:win      # Windows: NSIS installer + ZIP
pnpm package:linux    # Ubuntu x64: .deb + AppImage + verified CUA runtime
```

### Run from a terminal or on a server

```sh
npm install -g openmausbot
openmausbot
```

Or use `npx openmausbot` without a global install (supports signing in, pasting an API key, or picking OpenCode for free models with no account needed). For an always-on VPS or home server, run `npx openmausbot serve` with `--tailscale`, `--domain`, `--public-url`, `--lan`, or `--tunnel`. See [docs/self-hosting.md](docs/self-hosting.md) and [docs/deploy-vps.md](docs/deploy-vps.md).

### Desktop capability status

| Capability | macOS | Windows x64 | Ubuntu 24.04 Xorg | Ubuntu 24.04 Wayland |
|---|---|---|---|---|
| Packaged app, embedded harness, local agent CLIs, Mini Apps | Supported | Supported | Beta | Beta |
| Multi-device Tailnet sync & Mobile PWA pairing | Supported | Supported | Beta | Beta |
| Composio & Cloud / Local VM computers | Supported | Supported | Beta | Beta |
| Bot control of this computer | Supported | Supported | Beta (explicit opt-in) | Disabled (Wayland safety gate) |
| Native on-device dictation | Supported | Via Fish Audio | Via Fish Audio | Via Fish Audio |

### Optional integrations

Local chat, Mini Apps, and Tailnet sync work with zero external accounts. Add optional keys in **App Settings** whenever needed:

| Credential | What it enables | Guide |
|---|---|---|
| Composio project key (`ak_…`) | Connect Gmail, GitHub, Slack, Notion, and 500+ apps | [Composio setup](docs/composio.md) |
| Boat API key | Isolated remote Linux cloud desktops for bots | [Boat API keys](https://docs.boat.dev/api-keys) |
| ElevenLabs / Fish Audio / xAI key | Spoken replies and live voice calls | [Voice mode](docs/voice-mode.md) |

---

## Documentation

| Topic | Guide |
|---|---|
| Local Mini Apps & built-in dashboards | [docs/mini-apps.md](docs/mini-apps.md) · [docs/mini-app-reports.md](docs/mini-app-reports.md) |
| Multi-device Tailnet desktop sync | [docs/desktop-companion.md](docs/desktop-companion.md) |
| Installable Mobile PWA | [docs/phone-web-app.md](docs/phone-web-app.md) |
| Custom engines & model providers | [docs/custom-engines.md](docs/custom-engines.md) · [Model providers](docs/site/content/docs/providers/model-providers.mdx) |
| Custom MCP servers & MCP control plane | [docs/custom-mcp-servers.md](docs/custom-mcp-servers.md) · [docs/mcp-server.md](docs/mcp-server.md) |
| Headless CLI & CI automation | [docs/headless-cli.md](docs/headless-cli.md) |
| Self-hosting & VPS deployment | [docs/self-hosting.md](docs/self-hosting.md) · [docs/deploy-vps.md](docs/deploy-vps.md) |
| Auto routing (Jev) & feature flags | [docs/decision-model.md](docs/decision-model.md) · [docs/feature-flags.md](docs/feature-flags.md) |
| Privacy & optional anonymous analytics | [docs/analytics.md](docs/analytics.md) |

---

## Powered By & Upstream Support

MausBot builds directly on upstream [OpenMausBot](https://github.com/milind-soni/OpenMausBot). If OpenMausBot does real work for you, please consider supporting upstream development:

<div align="center">

<a href="https://github.com/sponsors/milind-soni">
  <img src="https://img.shields.io/badge/%E2%9D%A4%EF%B8%8F%20%20Support%20OpenMausBot-GitHub%20Sponsors-38d591?style=for-the-badge&labelColor=070707" alt="Support OpenMausBot via GitHub Sponsors" height="36">
</a>

<br><br>

<sub>Cloud computers by <a href="https://boat.dev">boat.dev</a> &nbsp;·&nbsp; Inference sponsor <a href="https://modelgo.ai/?utm_source=openmausbot&utm_medium=sponsorship&utm_content=readme&campaign_id=openmausbot&ad_group_id=readme">modelgo.ai</a></sub>

</div>

## License

[Apache License 2.0](LICENSE) © 2026 Supamaus Software Private Limited and OpenMausBot contributors, except `enterprise/`, which is source-available under its [own license](enterprise/LICENSE); delete that folder and what remains is the open-source edition. See [docs/LICENSING.md](docs/LICENSING.md).

Packaged Cua Driver components retain their upstream MIT, SIL OFL 1.1, MPL-2.0, and other dependency terms; notices and SBOMs live in [`third_party/cua-driver/`](third_party/cua-driver/).

MausBot and OpenMausBot are independent open-source projects and are not affiliated with, endorsed by, or associated with xAI, Anthropic, OpenAI, Meta, or Manus.
