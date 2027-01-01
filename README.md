<div align="center">

# RSSHub Cookie Sync

Sync your logged-in Zhihu, Weibo, and X/Twitter sessions from Microsoft Edge directly to a self-hosted RSSHub instance — with zero RSSHub source edits and zero CookieCloud.

[![CI][ci-badge]][ci-url]
[![Release][release-badge]][release-url]
[![License: MITNC-1.1][license-badge]][license-url]
[![Python 3.9+][python-badge]][python-url]
[![Platform: macOS + Linux][platform-badge]][platform-url]

**English** | [简体中文](./README.zh-CN.md)

[Quick Start](#installation--quick-start) · [AI Agent Setup](#setup-with-an-ai-agent-recommended) · [Architecture](#architecture) · [Security](#privacy-permissions--security) · [Docs](#documentation) · [Contributing](#contributing)

</div>

<table align="center">
  <tr>
    <td align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/popup-dark.png">
        <img src="docs/screenshots/popup-light.png" width="260" alt="RSSHub Cookie Sync extension popup showing synthetic demo states for Zhihu, Weibo, and X/Twitter">
      </picture><br>
      <sub><em>Extension popup (light/dark auto-switching)</em></sub>
    </td>
    <td align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/options-dark.png">
        <img src="docs/screenshots/options-light.png" width="420" alt="RSSHub Cookie Sync connection settings page using synthetic host rsshub.example.com and restricted user rsshub-sync">
      </picture><br>
      <sub><em>Connection settings (light/dark auto-switching)</em></sub>
    </td>
  </tr>
</table>

<p align="center">
  <em>Screenshots show the real extension UI rendered with synthetic demo state (no real cookies, keys, or server addresses). The extension interface is currently in Simplified Chinese.</em>
</p>

> [!WARNING]
> Cookies and Auth Tokens are equivalent to login credentials. Never post cookies, Bark Device Keys, SSH private keys, real server addresses, or unredacted Compose output in issues, chats, screenshots, or Git repositories.

---

## Why RSSHub Cookie Sync

- **Direct sync by default (`sync_mode: "direct"`):** Validates credential format and atomically updates RSSHub's raw `env_file` without blocking on fragile upstream login probes. Optional `sync_mode: "verified"` restores legacy upstream probes and standby candidates.
- **Minimal core cookies only:** Uploads only `d_c0; z_c0` for Zhihu, core session fields (`ALF`, `SCF`, `SUB`, `SUBP`, `SSOLoginState`) for Weibo, and a bare `auth_token` for X/Twitter — ignoring volatile tracking cookies that trigger unnecessary restarts.
- **Batched single-SSH sync:** Multi-provider manual or periodic sync runs in one Native Host / SSH call with at most one RSSHub container recreate. Close the popup immediately while progress shows on the extension icon badge (`…` / `✓` / `!`).
- **Background login keep-alive (v1.5.0):** Optional toggle (on by default) checks Zhihu/X every 12 h via silent `fetch`, and checks Weibo every 30 min silently — proactively renewing via Sina SSO in a non-active auto-closing background tab at day 5 (before the 7-day hard expiry) or immediately if logged out.
- **Route monitoring & quiet Bark alerts:** A `systemd` timer checks RSSHub health and configured feed routes (or `/api/<provider>/check-cookie`) every 15 minutes — zero false alarms just because an account hasn't posted recently. Supports Bark quiet hours, silent success/recovery, and direct login URLs.
- **Strict isolation & rollback:** Dedicated Ed25519 key, restricted `rsshub-sync` forced-command user, `StrictHostKeyChecking=yes`, Compose `format: raw` secret file (`0600`), health-check rollback, and zero persistent cookie storage in the browser extension.

> **Out of scope / non-goals:** No auto-typing passwords, no CAPTCHA/MFA bypass, no RSSHub source patching, no multi-account X token pool takeover (`twitter_token_pool_unsupported` preserves existing pools), and no Windows/non-Edge client support yet.

---

## Architecture

```mermaid
flowchart LR
    subgraph Mac["macOS (Client)"]
        Edge["Microsoft Edge Extension<br/>(MV3 · Default Profile)"]
        Host["Native Messaging Host<br/>(Python 3.9+ stdlib)"]
        Key["~/.ssh/rsshub-cookie-sync<br/>+ known_hosts"]
    end

    subgraph Server["Linux Server (RSSHub)"]
        SSH["SSHD forced command<br/>(restricted user: rsshub-sync)"]
        Apply["rsshub-cookie-sync-apply<br/>validate · lock · atomic write · rollback"]
        Env["./secrets/rsshub.env<br/>(0600 · format: raw)"]
        RSSHub["RSSHub container<br/>(/healthz + feed routes)"]
        Timer["systemd timer (15 min)<br/>monitor"]
        Bark["Bark HTTPS POST<br/>(key in body)"]
    end

    Edge -- "4-byte framed JSON<br/>(in-memory only)" --> Host
    Host -. "reads path only" .-> Key
    Host -- "SSH stdin<br/>(batched single call)" --> SSH
    SSH --> Apply
    Apply --> Env
    Env -- "recreate service<br/>on change" --> RSSHub
    Timer --> RSSHub
    Timer -- "on failure / alert" --> Bark
```

---

## Installation & Quick Start

### Setup with an AI Agent (Recommended)

Copy this prompt to Antigravity, Codex, Cursor, or another AI coding agent:

```text
Please read https://raw.githubusercontent.com/Jaaayden/rsshub-cookie-sync/main/docs/agent-setup.md and guide me through installing and verifying RSSHub Cookie Sync across my Mac and Linux RSSHub server. Never read, print, upload, or store my cookies, SSH private key, Bark Device Key, or real server address.
```

See [docs/agent-setup.md](./docs/agent-setup.md) for the complete executable agent playbook (preflight checks, upgrade ordering, two-phase key migration, read-only verification, and troubleshooting).

### Requirements & Compatibility

| Component | Minimum Requirement | Notes |
| --- | --- | --- |
| **Client** | macOS + Microsoft Edge (Chromium) | Default Profile; automatic sync pauses when Edge is closed or Mac sleeps |
| **Server** | Linux + `systemd` + `sudo` + Docker Engine | **Docker Compose v2.30+** required for `env_file` `format: raw` |
| **Runtime** | Python 3.9+ standard library | Zero third-party Python packages needed on macOS or Linux |
| **Dev / CI only** | Node.js 20+ & npm | Extension has no build step; Node is only for tests and ESLint |

### Manual 4-Step Quick Start

> [!IMPORTANT]
> **Upgrading from an older version?** Update in strict order: **Server → Mac Native Host → Edge Extension**. Since v1.4.0, the Native Host name changed to `io.github.jaaayden.rsshub_cookie_sync`. See [docs/upgrade.md](./docs/upgrade.md) (Chinese) and the collapsible **X/Twitter sync & upgrading** section below.

1. **Install the macOS Native Host and copy its public key** (run as your normal user, no `sudo`):

   ```sh
   curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-macos.sh | sh
   ```

   Creates (or reuses) `~/.ssh/rsshub-cookie-sync` (Ed25519) — never falls back to `id_ed25519`. Copy the final single stdout line (`ssh-ed25519 ...` public key, **not** the private key).

2. **SSH into your server once, then install the server in that same root shell:**

   ```sh
   ssh -p <SSH_PORT> root@<SERVER_ADDRESS>
   ```

   Verify the host fingerprint and type `yes` so OpenSSH records it in `~/.ssh/known_hosts`. Staying in that root shell, run:

   ```sh
   curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-server.sh | sh
   ```

   The installer verifies `SHA256SUMS`, locates your Compose file (default service `rsshub`, health endpoint `http://127.0.0.1:1200`), silently captures `ACCESS_KEY`, migrates the three credential env vars into `./secrets/rsshub.env`, creates the restricted `rsshub-sync` user, accepts the pasted `.pub` key, and optionally configures Bark.

3. **Install and verify the Edge extension:**

   Download `rsshub-cookie-sync-extension.zip` and `SHA256SUMS` from [GitHub Releases][release-url], then verify:

   ```sh
   grep ' rsshub-cookie-sync-extension.zip$' SHA256SUMS | shasum -a 256 -c -
   # Optional build provenance check via GitHub CLI:
   gh attestation verify rsshub-cookie-sync-extension.zip --repo Jaaayden/rsshub-cookie-sync
   ```

   Unzip to a permanent folder → open `edge://extensions` → enable **Developer mode** → **Load unpacked** → select the folder containing `manifest.json`. (Keeping `manifest.json`'s public `key` preserves the fixed extension ID across upgrades.)

4. **Confirm Native Host, save connection settings, and sync:**

   - Open the popup → **连接设置** (Connection Settings) → click **重新读取设置** (confirms Native Host works; unlike **刷新扩展状态**, which only reloads cached state).
   - Fill in server domain/IPv4, SSH port (usually `22`), keep key filename `rsshub-cookie-sync` (SSH user stays read-only `rsshub-sync`), and save.
   - Sign in to `https://www.zhihu.com`, `https://m.weibo.cn`, and `https://x.com` in the same Edge Default Profile.
   - Click **授权站点权限** (after upgrades too, to grant the HTTP host permissions needed for non-Secure cookies like `d_c0`), then click **立即同步**.

---

<details>
<summary><strong>Popup controls & automatic sync cadence</strong></summary>

- **立即同步 (Sync Now):** Reads current Edge sessions and uploads in one batched SSH call (in-memory only).
- **刷新扩展状态 (Refresh Status):** Re-reads locally cached redacted status only — no cookie access, no SSH.
- **重试此站点 (Retry Site):** Re-collects and uploads a single provider card (works even while auto-sync is paused).
- **后台登录保活 (Background Keep-Alive):** Enabled by default. Every 30 min checks due intervals (Zhihu 12 h / X 12 h silent `fetch`; Weibo silent config check every 30 min, renewing via Sina SSO in a non-active background tab when session age reaches 5 days or logout is detected, when a normal window exists).
- **诊断日志 (Diagnostic Log):** Last 200 entries with provider, timestamp, stage, duration, and fixed reason codes — no cookies, tokens, server addresses, or SSH stderr. Exportable as JSON.
- **复制 Cookie / 复制 Auth Token:** Explicit emergency exception requiring confirmation + optional `clipboardWrite` permission. Zhihu copy includes full browser cookies (unlike automatic sync which keeps only `d_c0; z_c0`); X/Twitter copies bare `auth_token`. Clear your clipboard afterward.
- **Auto-sync schedule:** On Edge startup, every **15 minutes**, and on relevant cookie changes (2 min trailing debounce, capped at 10 min wait). Unchanged byte-identical cookies skip SSH during periodic/change checks and refresh at least every **6 hours** (startup & manual sync always upload).

</details>

<details>
<summary><strong>Manual emergency Cookie update</strong></summary>

After copying a credential in the extension popup, SSH into your server as `root` and run the matching command (paste at the hidden prompt — never pass cookies as arguments):

```sh
/usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync manual-update --provider zhihu
/usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync manual-update --provider weibo
/usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync manual-update --provider twitter
```

This uses the exact same validation, atomic write, health check, and rollback path as automatic sync. Do not edit `secrets/rsshub.env` directly.

</details>

<details>
<summary><strong>X/Twitter sync & upgrading</strong></summary>

- Upgrade in order: **Server → Mac Native Host → Edge Extension**. Full v1.5.0 notes: [docs/upgrade.md](./docs/upgrade.md) (Chinese).
- Extension reads `auth_token` from `https://x.com/` first, falling back to `https://twitter.com/` only if absent (never mixes domains; stops on conflict).
- Single-account only: existing comma-separated `TWITTER_AUTH_TOKEN` pools are preserved untouched (`twitter_token_pool_unsupported`).
- Legacy `sync_mode: "verified"` accesses `x.com` and `api.x.com` directly without inheriting proxy env vars.
- After modifying `ACCESS_KEY` or the local RSSHub port in Compose and restarting RSSHub, run:
  ```sh
  /usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync refresh-rsshub-config --dry-run
  /usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync refresh-rsshub-config
  ```

</details>

<details>
<summary><strong>What Compose changes (one-time migration)</strong></summary>

Only on initial onboarding, the server installer moves these three variables out of the target RSSHub service into `./secrets/rsshub.env` (`0600`, dir `0700`) and tightens the Compose file to `0600`:

```text
ZHIHU_COOKIES
WEIBO_COOKIES
TWITTER_AUTH_TOKEN
```

```yaml
env_file:
  - path: ./secrets/rsshub.env
    format: raw
```

`format: raw` prevents Compose from interpolating `$` or `#` inside cookies. Other services, volumes, networks, ports, and images are left untouched, and ongoing sync only recreates the target RSSHub service (never `docker compose down`, Redis restarts, or image pulls). Non-standard layouts: [docs/advanced-compose.md](./docs/advanced-compose.md) (Chinese).

</details>

<details>
<summary><strong>Reinstall, two-phase legacy key migration & moving servers</strong></summary>

- **Normal reinstall/upgrade on the same server:** Re-run `install-macos.sh` / `install-server.sh` curl bootstraps; existing dedicated key, server address, `known_hosts`, Bark key, and `secrets/rsshub.env` are preserved.
- **Legacy/generic SSH key (`id_ed25519` etc.):** The installer refuses to overwrite it. Run the two-phase migration from a repo clone:
  ```sh
  python3 native-host/install.py --prepare-dedicated-key
  ssh -p <ADMIN_SSH_PORT> root@<SERVER_ADDRESS> \
    /usr/local/sbin/rsshub-cookie-sync-provision-key \
    < ~/.ssh/rsshub-cookie-sync.pub
  python3 native-host/install.py --activate-dedicated-key
  ```
  Provisioning immediately replaces the server's single authorized sync key, so run Phase 2 right afterward. It probes SSH with an empty (cookie-less) request and switches local config only if authentication and `known_hosts` pass.
- **Moving to a new server:** SSH in once to trust the new host key, run `install-server.sh` in that root shell with your existing `.pub` key, then update the host/port in **连接设置**.

</details>

<details>
<summary><strong>Uninstall order (Server → Edge → Mac)</strong></summary>

1. **Server:** Run `/usr/local/sbin/rsshub-cookie-sync-uninstall` (or `curl -fsSL .../install-server.sh | sh -s -- uninstall`). Removes sync binaries, timer, candidate cookies, `/var/lib/rsshub-cookie-sync`, and the `rsshub-sync` account (only if created by this installer). Keeps Compose, running RSSHub, and `secrets/rsshub.env` intact.
2. **Edge:** Remove **RSSHub Cookie Sync** from `edge://extensions`.
3. **Mac:** Run `"$HOME/Library/Application Support/rsshub-cookie-sync/uninstall.sh"` (or `curl -fsSL .../install-macos.sh | sh -s -- uninstall`). Removes Native Host, manifests, and host config; keeps `~/.ssh/rsshub-cookie-sync`, `.pub`, and `known_hosts`.

</details>

<details>
<summary><strong>Status inspection & quick troubleshooting</strong></summary>

Check redacted server status (never contains cookies, Bark key, or raw responses):

```sh
/usr/local/lib/rsshub-cookie-sync/rsshub_cookie_sync.py \
  --config /etc/rsshub-cookie-sync/config.json status --json
systemctl is-active rsshub-cookie-sync-monitor.timer
```

| Symptom | Platform | Resolution |
| --- | --- | --- |
| Stale status in popup | Edge | Click **刷新扩展状态** for cached state, or **立即同步** to re-read sessions. |
| `需授权` / Zhihu 403 | Edge | Reload extension, click **授权站点权限** (allows HTTP + HTTPS exact hosts for non-Secure `d_c0`), ensure `d_c0` and `z_c0` exist in Default Profile. |
| Native Host unavailable | macOS | Re-run `install-macos.sh` (registers `io.github.jaaayden.rsshub_cookie_sync`), then reload extension. |
| SSH connection failure | macOS / Server | Verify host, port, `rsshub-cookie-sync` key pairing, and `~/.ssh/known_hosts`. Never disable strict host checking. |
| `server_error` | Server | Run `refresh-rsshub-config --dry-run` then `refresh-rsshub-config` if RSSHub `ACCESS_KEY` or port changed. |
| No Bark alert | Server | Run `configure-bark` and `notify-test` (hidden input). |

Full guide: [docs/troubleshooting.md](./docs/troubleshooting.md) (Chinese).

</details>

---

## Privacy, Permissions & Security

| Data / Credential | Where Stored | Protection |
| --- | --- | --- |
| Server host, port, selected key filename | `~/Library/Application Support/RSSHub Cookie Sync/config.json` | Local Native Host only (`0600`); not in extension storage |
| SSH private key | `~/.ssh/rsshub-cookie-sync` | Stays on macOS; extension sees filenames only |
| RSSHub `ACCESS_KEY` & Bark Device Key | `/etc/rsshub-cookie-sync/config.json` | Root-only (`0600`); Bark key sent in HTTPS POST body, never in URL |
| Live cookies & `TWITTER_AUTH_TOKEN` | `<compose-dir>/secrets/rsshub.env` | Root-only (`0600`, dir `0700`); transmitted via SSH stdin only |
| Extension storage | `chrome.storage.local` | Switches, SHA-256 hashes, timestamps, and fixed reason codes only |

- **Extension permissions:** `cookies`, `alarms`, `nativeMessaging`, `storage`, optional `clipboardWrite` (only on explicit copy), and 10 optional exact host patterns across 6 domains (`zhihu.com`, `www.zhihu.com`, `weibo.cn`, `m.weibo.cn` over HTTP+HTTPS so Chromium allows reading non-Secure cookies like `d_c0`; `x.com` and `twitter.com` over HTTPS only). Collection itself always queries HTTPS URLs. No `<all_urls>`, no content script injection, no `clipboardRead`.
- **Telemetry:** Zero analytics or third-party telemetry. Network requests go only to your configured RSSHub SSH host, and (when enabled) directly from the extension to Zhihu/Weibo/X for keep-alive or from the server to RSSHub local loopback / Bark (`api.day.app`).
- **Trust boundary:** Anyone with local macOS user access can read files readable by that user; anyone with server `root` or Docker access can inspect RSSHub container env vars. The fixed extension ID (`ohpnejcdmchhchkamammonikfbmfpiam`) and Native Host name are identifiers, not signatures — always verify downloads with `SHA256SUMS` or `gh attestation verify`.

See [SECURITY.md](./SECURITY.md) (Chinese) for vulnerability reporting and full threat boundaries.

---

## Documentation

- [docs/agent-setup.md](./docs/agent-setup.md) — Executable AI Agent installation & verification playbook (English)
- [docs/upgrade.md](./docs/upgrade.md) — Upgrading from older versions to v1.5.0 (Chinese)
- [docs/route-monitoring.md](./docs/route-monitoring.md) — Sync modes & 15-minute subscription route monitoring (Chinese)
- [docs/troubleshooting.md](./docs/troubleshooting.md) — Error codes, diagnostics & safe recovery (Chinese)
- [docs/advanced-compose.md](./docs/advanced-compose.md) — Non-standard Compose layouts & `--replace-deployment` (Chinese)
- [docs/advanced-ssh.md](./docs/advanced-ssh.md) — Independent fingerprint verification, custom extension IDs & key migration (Chinese)
- Component docs: [extension/README.md](./extension/README.md) · [native-host/README.md](./native-host/README.md) · [server/README.md](./server/README.md) (Chinese)

---

## Contributing

Bug reports, suggestions, and focused PRs are welcome! Please open an issue before large changes. For security vulnerabilities, **do not** open a public issue — use GitHub Private Vulnerability Reporting as described in [SECURITY.md](./SECURITY.md) (Chinese).

Before opening a PR, run the local checks (see [CONTRIBUTING.md](./CONTRIBUTING.md) (Chinese) for synthetic-fixture rules):

```sh
python3 -m pip install -r requirements-dev.txt   # ruff
npm ci --prefix extension                         # eslint
make check
```

<details>
<summary><strong>Development, CI & Release packaging</strong></summary>

- `make check` runs Python bytecode compilation, `ruff`, `eslint`, extension tests (`node --test`), Native Host tests, server tests, and the Native Host ↔ server validation contract test (`tests/test_protocol_contract.py`).
- `make package-extension` builds the unpacked-ready Edge extension ZIP.
- CI runs on `ubuntu-24.04` (Python 3.9), `ubuntu-latest` (Python 3.13), and `macos-latest` (Python 3.13) with Node.js 20, plus `scripts/check-repo-hygiene.py` secret/IP scanning.
- Tagged Releases (`v*.*.*`) publish immutable assets with `SHA256SUMS` and GitHub build provenance attestations: `rsshub-cookie-sync-extension.zip`, `rsshub-cookie-sync-source.tar.gz`, `install-server.sh`, `install-macos.sh`, `uninstall-server.sh`, `uninstall-macos.sh`, and `SHA256SUMS`.
- All tests use synthetic credentials and never touch live browsers or production servers.

</details>

---

## Acknowledgements

- [RSSHub](https://github.com/DIYgod/RSSHub) (including [PR #22319](https://github.com/DIYgod/RSSHub/pull/22319) documenting Zhihu `z_c0` and dynamic `__zse_ck` generation)
- [Bark](https://github.com/Finb/Bark) for push notifications
- [Microsoft Edge Native Messaging](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging), [Chrome Cookies API](https://developer.chrome.com/docs/extensions/reference/api/cookies), and [Chrome Permissions API](https://developer.chrome.com/docs/extensions/reference/api/permissions)
- [Docker Compose `env_file`](https://docs.docker.com/reference/compose-file/services/#env_file) (`format: raw`)
- [Ruff](https://github.com/astral-sh/ruff) and [ESLint](https://github.com/eslint/eslint) for linting

---

## License

Licensed under the [**MIT + No Capture License (`MITNC-1.1`)**](./LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`, source-available — not OSI Open Source). Anyone except an Excluded Party may freely use, copy, modify, distribute, and use this software commercially, provided copyright, license notices, and Section 2 remain intact; AI labs that train on public works while applying asymmetric research restrictions or VIP gating are excluded from license rights and text-and-data-mining uses. Provided "as is", without warranty.

[ci-badge]: https://github.com/Jaaayden/rsshub-cookie-sync/actions/workflows/ci.yml/badge.svg
[ci-url]: https://github.com/Jaaayden/rsshub-cookie-sync/actions/workflows/ci.yml
[release-badge]: https://img.shields.io/github/v/release/Jaaayden/rsshub-cookie-sync
[release-url]: https://github.com/Jaaayden/rsshub-cookie-sync/releases
[license-badge]: https://img.shields.io/badge/License-MITNC--1.1-red.svg
[license-url]: ./LICENSE
[python-badge]: https://img.shields.io/badge/Python-3.9%2B-3776AB?logo=python&logoColor=white
[python-url]: #requirements--compatibility
[platform-badge]: https://img.shields.io/badge/Platform-macOS%20%2B%20Linux-555555
[platform-url]: #requirements--compatibility
