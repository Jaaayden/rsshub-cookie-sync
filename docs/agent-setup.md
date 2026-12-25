# AI Agent Setup Guide

This playbook is designed for AI coding agents (Antigravity, Codex, Cursor, etc.) helping a user install, upgrade, verify, or troubleshoot **RSSHub Cookie Sync** (`v1.5.0+`).

> [!CAUTION]
> **Hard security boundaries — never violate these:**
> - **Never** read, print, copy, echo, upload, commit, or log real browser cookies (`ZHIHU_COOKIES`, `WEIBO_COOKIES`, `TWITTER_AUTH_TOKEN`), SSH private keys (`~/.ssh/rsshub-cookie-sync`), Bark Device Keys, real server IPs/domains, or unredacted `docker compose config` output.
> - **Never** inspect or scrape a user's live Edge Profile database or `Cookies` SQLite file directly.
> - **Never** disable `StrictHostKeyChecking`, switch `rsshub-sync` to `root`, or fall back to `~/.ssh/id_ed25519` or another shared login key.
> - **Never** pass cookies or Bark Device Keys as CLI arguments or environment variables; interactive hidden prompts (`getpass`) or stdin only.
> - **Never** run `git push`, edit `secrets/rsshub.env` directly, or run `docker compose down` / delete volumes.
> - Always ask the user to perform sensitive actions directly in their own terminal/browser (SSH host fingerprint confirmation, pasting the `.pub` key if required, entering Bark key, logging in to Zhihu/Weibo/X, granting Edge permissions).

---

## 1. Detect environment and prerequisites

Run read-only checks first (no writes, no network requests to upstream sites):

### On macOS (client)

```sh
sw_vers
python3 --version          # Requires Python 3.9+
ssh -V                     # OpenSSH client
ls -la "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts/" 2>/dev/null || true
ls -la "$HOME/.ssh/rsshub-cookie-sync.pub" 2>/dev/null || true
```

Expected requirements:
- macOS with **Microsoft Edge** (Chromium) using the **Default Profile**.
- **Python 3.9+** (standard library only; no `pip install` required for runtime).
- Check whether `io.github.jaaayden.rsshub_cookie_sync.json` already exists (indicates v1.4.0+ Native Host) vs only legacy `com.jayden.rsshub_cookie_sync.json`.

### On Linux (RSSHub server, run inside user's root SSH session)

```sh
python3 --version          # Requires Python 3.9+
docker --version
docker compose version     # Requires Compose v2.30+ (for env_file format: raw)
systemctl --version
command -v sudo visudo
id rsshub-sync 2>/dev/null || echo "rsshub-sync not created yet"
```

Expected requirements:
- Linux + `root` privileges (for installation only; runtime sync uses restricted `rsshub-sync`) + `systemd`.
- Docker Engine + **Docker Compose v2.30+** (`format: raw` is mandatory).
- `sudo` package (`visudo` validates the restricted account rules).
- Existing working RSSHub Compose file (default service `rsshub`, local health endpoint `http://127.0.0.1:1200/healthz`).

If any prerequisite is missing, **stop and report what needs to be upgraded/installed** before running installers.

---

## 2. Check whether this is a fresh install or an upgrade

Always check before installing:
- **Upgrading an existing deployment**: follow **strict order: Server → Mac Native Host → Edge Extension**.
  - Since v1.4.0, the Native Host name changed from `com.jayden.rsshub_cookie_sync` to `io.github.jaaayden.rsshub_cookie_sync`. The macOS installer keeps the legacy manifest too, so updating the Mac Native Host *before* the extension avoids breakage.
  - Have the user pause auto-sync in the popup and wait for any in-flight sync to finish before upgrading the server.
- **Legacy / generic SSH key detected** (e.g. `id_ed25519` in old Native Host config):
  - The standard macOS installer stops without modifying files. Do **not** delete old configs to bypass the guard.
  - Follow the two-phase migration in Section 6 below.

---

## 3. Fresh installation (strict sequence)

### Step A — Install Mac Native Host (ordinary user, no `sudo`)

```sh
curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-macos.sh | sh
```

What happens:
- Downloads `rsshub-cookie-sync-source.tar.gz` and `SHA256SUMS` from the latest Release, verifies SHA-256 before extracting.
- Creates `~/.ssh/rsshub-cookie-sync` (Ed25519) **only** if absent; otherwise reuses that exact project key. Never falls back to `id_ed25519`.
- Installs the Native Messaging manifests under `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/` and writes status to stderr.
- Prints **one line of public key (`ssh-ed25519 ...`)** as its final stdout line.

Verify only the `.pub` file fingerprint (never print the private key):

```sh
ssh-keygen -lf ~/.ssh/rsshub-cookie-sync.pub -E sha256
```

Ask the user to copy that single `.pub` line (public key only, **never** the private key).

### Step B — Establish SSH host trust and install Server (root session)

1. Have the user connect once from macOS to the server as `root` and confirm the host fingerprint prompt (`yes`), recording the host key into `~/.ssh/known_hosts`:

   ```sh
   ssh -p <SSH_PORT> root@<SERVER_ADDRESS>
   ```

   Do **not** ask the user to run `ssh-keyscan` blindly or disable host-key checking.

2. In that **same root shell**, run:

   ```sh
   curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-server.sh | sh
   ```

   What the interactive installer does:
   - Verifies the release tarball against `SHA256SUMS` before extracting.
   - Auto-discovers common Compose files (asks for an absolute path if non-standard), defaults to service `rsshub` and `http://127.0.0.1:1200`.
   - Reads the selected service's expanded `ACCESS_KEY` silently (never printed) and stores it in `/etc/rsshub-cookie-sync/config.json` (`0600`).
   - Migrates only `ZHIHU_COOKIES`, `WEIBO_COOKIES`, and `TWITTER_AUTH_TOKEN` into `./secrets/rsshub.env` (`0600`, dir `0700`) with `format: raw`.
   - Prompts the user to paste the single `.pub` line from Step A and optionally configure Bark (hidden input).
   - Creates the restricted `rsshub-sync` account with forced command `/usr/local/sbin/rsshub-cookie-sync-apply` (no shell, no Docker group).

   For non-standard Compose layouts or multiple instances, refer to [docs/advanced-compose.md](advanced-compose.md) (Chinese).

### Step C — Install and verify the Edge extension (user browser action)

Download `rsshub-cookie-sync-extension.zip` and `SHA256SUMS` from [GitHub Releases](https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest), then verify integrity before asking the user to load it:

```sh
grep ' rsshub-cookie-sync-extension.zip$' SHA256SUMS | shasum -a 256 -c -
# Optional provenance check (if GitHub CLI is installed):
gh attestation verify rsshub-cookie-sync-extension.zip --repo Jaaayden/rsshub-cookie-sync
```

Guide the user to:
1. Unzip `rsshub-cookie-sync-extension.zip` into a permanent folder.
2. Open `edge://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json`.
   (Upgrading? Replace files inside the existing unpacked folder and click **Reload** instead of removing it.)
3. Confirm the version matches the Release (e.g. `1.5.0`).

### Step D — Configure connection and trigger first sync (user action)

Ask the user to:
1. Open the extension popup → **连接设置** (Connection Settings) → click **重新读取设置** (Reload Settings).
   - Success confirms the Native Host is reachable (unlike **刷新扩展状态**, which only reloads cached local status).
2. Enter:
   - Server host (domain or IPv4; IPv6 literals are not supported),
   - SSH port (usually `22`),
   - SSH key filename: `rsshub-cookie-sync`,
   - SSH username stays read-only as `rsshub-sync`.
3. Click **保存连接设置** (Save).
4. In the same Edge Default Profile, log in to `https://www.zhihu.com`, `https://m.weibo.cn`, and `https://x.com` as needed.
5. In the popup, click **授权站点权限** (Grant Site Permissions — includes the exact HTTP origins for Zhihu and Weibo so Chromium exposes non-Secure cookies such as `d_c0`, plus HTTPS origins for X/Twitter), then click **立即同步** (Sync Now).

---

## 4. Read-only verification

Run only **redacted** status checks (never read `secrets/rsshub.env`, `config.json`, or `state.json` raw contents):

### On Linux (root shell)

```sh
/usr/local/lib/rsshub-cookie-sync/rsshub_cookie_sync.py \
  --config /etc/rsshub-cookie-sync/config.json status --json
systemctl is-active rsshub-cookie-sync-monitor.timer
systemctl list-timers rsshub-cookie-sync-monitor.timer --no-pager
journalctl -u rsshub-cookie-sync-monitor.service -n 30 --no-pager
```

Confirm:
- `status --json` prints redacted JSON containing `providers.zhihu`, `providers.weibo`, `providers.twitter`, and `notifications.bark_configured` (boolean only).
- `rsshub-cookie-sync-monitor.timer` reports `active`.
- Recent `journalctl` lines contain only status codes / fixed reason codes / timestamps (no cookies, keys, or upstream bodies).

### On macOS (check installed files only; do not print `config.json` or private keys)

```sh
ls -la "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts/"
ls -la "$HOME/Library/Application Support/RSSHub Cookie Sync/"
```

Confirm `io.github.jaaayden.rsshub_cookie_sync.json` is present.

### Optional route monitoring (only if user wants Bark alerts for specific feeds)

Do **not** ask the user to paste their Bark key into chat. Instead, guide them to:
1. Run `configure-bark` interactively in their root shell (hidden prompt):
   ```sh
   /usr/local/lib/rsshub-cookie-sync/rsshub_cookie_sync.py \
     --config /etc/rsshub-cookie-sync/config.json configure-bark
   /usr/local/lib/rsshub-cookie-sync/rsshub_cookie_sync.py \
     --config /etc/rsshub-cookie-sync/config.json notify-test
   ```
2. Merge `providers.<name>.rsshub_route` (path only, e.g. `/zhihu/people/activities/example` or `/api/zhihu/check-cookie`) into `/etc/rsshub-cookie-sync/config.json` preserving mode `0600` (see [docs/route-monitoring.md](route-monitoring.md) (Chinese)), then verify with:
   ```sh
   /usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync monitor --json
   ```

---

## 5. Quick troubleshooting table

| Symptom | Where to check | Safe action |
| --- | --- | --- |
| `native_host_unavailable` | macOS | Re-run `install-macos.sh`, verify `io.github.jaaayden.rsshub_cookie_sync.json` exists, then reload extension in `edge://extensions`. |
| `permission_required` / `zhihu_missing_dc0` | Edge | Reload extension, click **授权站点权限** (allow HTTP + HTTPS exact hosts for Zhihu/Weibo), confirm login is in Edge Default Profile. |
| `ssh_auth_failed` | macOS ↔ Server | Verify `rsshub-cookie-sync` is selected in Connection Settings and `~/.ssh/rsshub-cookie-sync.pub` matches what was authorized for `rsshub-sync`. |
| `ssh_host_key_failed` | macOS | Re-verify server Ed25519 host fingerprint via an independent trusted channel; never disable `StrictHostKeyChecking`. |
| `server_error` after editing RSSHub Compose | Server | Run `refresh-rsshub-config --dry-run`; only if healthy, run `refresh-rsshub-config` (see [server/README.md](../server/README.md) (Chinese)). |
| `twitter_token_pool_unsupported` | Server | Existing comma-separated `TWITTER_AUTH_TOKEN` pool is preserved intentionally; automatic sync only manages single accounts. |
| `rejected_invalid` | Both | In default `direct` mode this means format validation failed (or unsupported token pool). Do not edit `secrets/rsshub.env` directly; re-login and retry or check [docs/troubleshooting.md](troubleshooting.md) (Chinese). |

---

## 6. Two-phase migration for legacy/generic SSH keys

Only when the macOS installer stops because the existing config points to `id_ed25519` or another non-dedicated key (requires a local clone of the repo):

```sh
# Phase 1: create/verify dedicated key without touching current Native Host config
python3 native-host/install.py --prepare-dedicated-key

# Authorize the new public key on the server (replaces the old sync key immediately!)
ssh -p <ADMIN_SSH_PORT> root@<SERVER_ADDRESS> \
  /usr/local/sbin/rsshub-cookie-sync-provision-key \
  < ~/.ssh/rsshub-cookie-sync.pub

# Phase 2: probe via SSH (empty request, no cookies) and switch config only on success
python3 native-host/install.py --activate-dedicated-key
```

Remind the user: provisioning replaces (does not append) the server's single authorized sync key, so run Phase 2 right after provisioning. Then select `rsshub-cookie-sync` in **连接设置**, save, and click **立即同步**.

---

## 7. Reporting back to the user

When finishing, report concisely:
- Which components were installed/verified (`server`, `native-host`, `extension`, `monitor.timer`).
- Whether any manual user step remains (e.g., logging into a provider, granting site permissions, configuring Bark, adding `rsshub_route`).
- Redacted check results only — **zero** cookies, tokens, keys, private IPs, or raw config dumps.
