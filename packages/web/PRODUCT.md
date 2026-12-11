# Product Context — `oh-my-omp-web`

## Overview

`oh-my-omp-web` (`packages/web`) is the self-hosted web and mobile PWA client for [`oh-my-pi` (`omp`)](https://github.com/can1357/oh-my-pi) and Antigravity (`agy acp`). It connects to one `gateway` daemon and any number of remote `env` daemons, giving developers a single interface across desktop, tablet, and phone to run coding agents, inspect diffs, answer approval prompts, browse files, and manage persistent terminals.

## Target Users & Core Workflows

- **Primary users:** Software engineers running `omp` or `agy` on workstations, remote servers, or multiple machines.
- **Key workflows:**
  1. **Session orchestration:** Start, resume, search, rename, and steer agent threads from desktop or mobile; switch models, thinking levels, and model roles (`smol` / `default` / `slow`) mid-thread.
  2. **Approval & input handling:** Respond to tool approvals, forms (`UiRequestDialog`, `FormRequest`), and inline `/btw` queries from anywhere.
  3. **Code & environment inspection:** Browse repository files with syntax highlighting and Markdown/HTML preview (`FilesView`), review staged/unstaged/HEAD diffs, and attach to persistent PTY terminals (`TerminalView`).
  4. **Cross-machine handoff:** Move idle threads—including uncommitted changes and session history—between worktrees or machines (`SwitchEnvironment`) with prompt-cache forecasts and rollback safety.
  5. **Accounts & quotas:** Monitor provider quotas and sign in once via the `omp auth-broker` (`AccountsPanel`, `UsageMenu`).
  6. **Offline & weak-network resilience:** Read cached transcripts when a remote machine is offline, install as a Home Screen PWA, and receive Web Push notifications.

## Application Architecture & Surfaces

- **Shell (`src/app.tsx`, `styles/shell.css`):**
  - **Sidebar (`SessionList`):** Machine/environment grouping, session search, pending/working/error status indicators, and `Accounts` entry with attention dot (`.acct-dot--*`).
  - **Main workspace (`SessionView`):** `SessionHeader`, scrollable transcript with Markdown/code/diff/thinking-sector rendering, `QueueList`, `Composer` (with slash-command autocomplete, image/file attachments, and send-mode toggle), and `StatusLine` chips.
  - **Right Dock (`Dock`):** Resizable panel hosting `FilesView`, `TerminalView` (`@xterm/xterm`), `AgentsPanel`, and `ContextPanel`, using `@container dock` queries for narrow widths.
- **Overlays & Secondary Views:**
  - `SwitchEnvironment` (handoff flow), `ModelHub` (model/role configuration), `AgentDrawer` (sub-agent inspection), `AccountsPanel` & `LoginFlowCard` (auth broker), `ImageViewer` (lightbox), `NotificationSettings` (`NotificationBell`), and `ChipMenu` (compact pickers).
- **Standalone Login (`login.html`, `src/login/`):** Minimal, self-contained token sign-in bundle isolated from the main app bundle.

## Design Principles

1. **Developer-grade density, zero fluff:** Prioritize scannable transcripts, diffs, and status signals over decorative chrome.
2. **Unified across desktop and phone:** Adapt layouts cleanly from multi-pane desktop to single-column mobile PWA with soft-keyboard (`visual-viewport.ts`) and safe-area support.
3. **Resilient by default:** Surface machine offline states, replica banners, and reconnectable terminals transparently without losing user context.
