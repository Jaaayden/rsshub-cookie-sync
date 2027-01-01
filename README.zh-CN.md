<div align="center">

# RSSHub Cookie Sync

将 Microsoft Edge 中已登录的知乎、微博和 X/Twitter 登录态安全同步到自建 RSSHub——不修改 RSSHub 源码，不需要 CookieCloud。

[![CI][ci-badge]][ci-url]
[![Release][release-badge]][release-url]
[![License: MITNC-1.1][license-badge]][license-url]
[![Python 3.9+][python-badge]][python-url]
[![Platform: macOS + Linux][platform-badge]][platform-url]

[English](./README.md) | **简体中文**

[快速安装](#最简单的安装方式) · [AI Agent 安装](#使用-ai-agent-安装推荐) · [架构图](#架构与数据流) · [安全边界](#支持范围与安全边界) · [文档](#相关文档) · [参与贡献](#参与贡献)

</div>

<table align="center">
  <tr>
    <td align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/popup-dark.png">
        <img src="docs/screenshots/popup-light.png" width="260" alt="RSSHub Cookie Sync 扩展弹窗（合成演示状态），展示知乎、微博与 X/Twitter 同步状态与后台登录保活开关">
      </picture><br>
      <sub><em>扩展弹窗（自动适配深浅色主题）</em></sub>
    </td>
    <td align="center" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/options-dark.png">
        <img src="docs/screenshots/options-light.png" width="420" alt="RSSHub Cookie Sync 连接设置页（合成示例域名 rsshub.example.com 与受限账号 rsshub-sync）">
      </picture><br>
      <sub><em>连接设置页（自动适配深浅色主题）</em></sub>
    </td>
  </tr>
</table>

<p align="center">
  <em>截图由真实扩展页面配合纯合成演示状态渲染（不含任何真实 Cookie、密钥或服务器地址）。</em>
</p>

> [!WARNING]
> Cookie 和 Auth Token 等同于登录凭证。不要把 Cookie、Bark Device Key、SSH 私钥、真实服务器地址或完整 Compose 输出发到 Issue、聊天、截图或 Git 仓库。

---

## 核心特性

- **默认直接同步（`sync_mode: "direct"`）：** 仅检查凭证格式并原子更新 raw `env_file`，不以脆弱的独立上游探针阻断上传。需要旧版探针与候选切换时，可显式设置 `sync_mode: "verified"`。
- **只同步核心登录态（v1.5.0）：** 知乎仅保留 `d_c0; z_c0`、微博仅保留核心字段（`ALF`、`SCF`、`SUB`、`SUBP`、`SSOLoginState`）、X/Twitter 仅上传裸 `auth_token`，避免追踪 Cookie 变化触发无效重建。
- **单次 SSH 批量同步：** 多站点手动或定时同步合并为单次 Native Host / SSH 调用与最多一次 RSSHub 容器重建；点击后可立即关闭弹窗，通过扩展图标徽章（`…` / `✓` / `!`）查看进度与结果。
- **三站后台登录保活（v1.5.0）：** 默认开启，每 12 小时通过静默 `fetch` 保活知乎与 X/Twitter；微博每 30 分钟静默检测登录态，在会话满 5 天（7 天硬过期前）或失效时通过新浪 SSO 非激活后台标签页自动续签并关闭（仅在已有正常窗口时执行、不抢焦点）。
- **15 分钟路由巡检与 Bark 降噪告警：** systemd 定时器检查实际订阅路由（或 `/api/<provider>/check-cookie`），不因长期未发动态误报登录失效；支持 Bark 夜间免打扰、默认静默成功/恢复及登录态过期直达链接。详见 [同步模式与订阅监控](docs/route-monitoring.md)。
- **最小权限与原子回滚：** 项目专用 Ed25519 密钥、受限强制命令账号 `rsshub-sync`、严格主机指纹校验、`0600` 的 `format: raw` env 文件及健康检查失败自动回滚；扩展不持久化 Cookie。

> **非目标边界：** 不自动输入密码、不绕过验证码或 MFA、不修改 RSSHub 源码、不自动接管已有逗号分隔的 X 多账号令牌池（`twitter_token_pool_unsupported` 会保留原值），暂仅支持 macOS + Edge Default Profile 客户端。

---

## 架构与数据流

```mermaid
flowchart LR
    subgraph Mac["macOS（客户端）"]
        Edge["Microsoft Edge 扩展<br/>（MV3 · Default Profile）"]
        Host["本机 Native Host<br/>（Python 3.9+ 标准库）"]
        Key["~/.ssh/rsshub-cookie-sync<br/>+ known_hosts"]
    end

    subgraph Server["Linux 服务器（RSSHub）"]
        SSH["SSHD forced command<br/>（受限账号 rsshub-sync）"]
        Apply["rsshub-cookie-sync-apply<br/>格式校验 · 锁 · 原子写入 · 回滚"]
        Env["./secrets/rsshub.env<br/>（0600 · format: raw）"]
        RSSHub["RSSHub 容器<br/>（/healthz 与订阅路由）"]
        Timer["systemd 定时器（15 分钟）<br/>monitor"]
        Bark["Bark HTTPS POST<br/>（密钥在请求体）"]
    end

    Edge -- "4 字节帧 JSON<br/>（仅内存）" --> Host
    Host -. "仅传递私钥路径" .-> Key
    Host -- "SSH stdin<br/>（单次批量同步）" --> SSH
    SSH --> Apply
    Apply --> Env
    Env -- "变更时重建目标服务" --> RSSHub
    Timer --> RSSHub
    Timer -- "异常/告警" --> Bark
```

---

## 最简单的安装方式

### 使用 AI Agent 安装（推荐）

可将下面提示词直接发给 Antigravity、Codex、Cursor 等 AI Agent：

```text
请阅读 https://raw.githubusercontent.com/Jaaayden/rsshub-cookie-sync/main/docs/agent-setup.md，按步骤协助我在 Mac 与 Linux 服务器上安装和验证 RSSHub Cookie Sync。严禁读取、回显、上传或记录我的 Cookie、SSH 私钥、Bark Device Key 或真实服务器地址。
```

完整可执行剧本（环境检测、升级顺序、两阶段密钥迁移、只读验证与排错表）见 [docs/agent-setup.md](./docs/agent-setup.md)（英文）。

### 兼容性与前置要求

| 组件 | 最低要求 | 说明 |
| --- | --- | --- |
| **客户端** | macOS + Microsoft Edge (Chromium) | 使用 Default Profile；Edge 关闭或 Mac 睡眠时不采集 |
| **服务端** | Linux + `systemd` + `sudo` + Docker Engine | **Docker Compose v2.30+**（`env_file` `format: raw` 必需） |
| **运行时** | Python 3.9+ 标准库 | 无需安装任何第三方 Python 包 |
| **仅开发/CI** | Node.js 20+ 与 npm | 扩展无构建步骤，加载时不需要 `npm install` |

### 手动四步安装

普通情况下不需要填写 Compose project、Docker service 或 RSSHub 地址，也不需要手动编辑 Compose 文件。

1. **在 Mac 安装本机桥接程序并复制公钥**（以当前普通用户执行，不要加 `sudo`）：

   ```sh
   curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-macos.sh | sh
   ```

   全新安装只会在 `~/.ssh/rsshub-cookie-sync` 创建项目专用 Ed25519 密钥；若已存在则复用该精确文件，绝不回退或覆盖 `id_ed25519`。安装器将状态写入 stderr，最后一行 stdout 是公钥（`.pub`，**不是私钥**）——请复制这一整行。不要运行单独的 `provision-key` 命令。源码安装见 [Native Host 说明](native-host/README.md)。

2. **普通 SSH 登录一次，并在同一个 root 会话安装服务端：**

   ```sh
   ssh -p <服务器SSH端口> root@<服务器地址>
   ```

   确认主机指纹后输入 `yes`，让 SSH 将主机条目写入 `~/.ssh/known_hosts`（无需手工 `ssh-keyscan`；独立核对见[高级 SSH 说明](docs/advanced-ssh.md)）。保持该 root shell 不退出，继续执行：

   ```sh
   curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-server.sh | sh
   ```

   安装器自动校验 `SHA256SUMS` 与源码包，查找常见位置的 Compose 文件（默认 service `rsshub`、健康地址 `http://127.0.0.1:1200`），静默读取 `ACCESS_KEY` 写入 `0600` 配置，要求粘贴第 1 步复制的那一整行公钥，创建受限账号 `rsshub-sync`（非 `root`），并可选配置 Bark。它不会拉取或更新 RSSHub 镜像。

3. **安装并校验 Edge 扩展：**

   打开 [GitHub Releases][release-url] 下载 `rsshub-cookie-sync-extension.zip` 与 `SHA256SUMS`，在同一目录校验：

   ```sh
   grep ' rsshub-cookie-sync-extension.zip$' SHA256SUMS | shasum -a 256 -c -
   # 已安装 GitHub CLI 时，可进一步核对构建来源证明：
   gh attestation verify rsshub-cookie-sync-extension.zip --repo Jaaayden/rsshub-cookie-sync
   ```

   输出 `OK` 后解压到固定目录 → 打开 `edge://extensions` → 开启“开发人员模式” → 点击“加载解压缩的扩展” → 选择直接包含 `manifest.json` 的目录。只要保留 `manifest.json` 中的 `key`，升级时扩展 ID 不变。

4. **确认 Native Host、填写连接设置并同步：**

   - 打开扩展进入“连接设置”，点击“重新读取设置”（能显示设置才说明 Native Host 可用；弹窗的“刷新扩展状态”仅重读本地缓存，不检查 Host）。
   - 填写服务器域名或 IPv4、SSH 端口（通常 `22`）、密钥文件名选 `rsshub-cookie-sync`（SSH 用户名只读固定为 `rsshub-sync`），点击“保存连接设置”。
   - 在同一 Edge Default Profile 登录 `https://www.zhihu.com`、`https://m.weibo.cn`、`https://x.com`。
   - 点击“授权站点权限”（更新扩展后也需重新点击，以授予知乎和微博读取 `d_c0` 等非 Secure Cookie 所需的精确 HTTP host 权限；采集仍只查询 HTTPS URL），最后点击“立即同步”。

---

<details>
<summary><strong>扩展按钮说明与自动同步频率</strong></summary>

- **“立即同步”**：读取当前 Edge 登录态并合并为单次 SSH 上传。Cookie 仅在当前内存与 SSH stdin 中短暂存在。
- **“刷新扩展状态”**：只重读后台保存的脱敏状态并刷新界面，不读取 Cookie、不启动 SSH。
- **“重试此站点”**：仅重新采集并上传该卡片对应的站点（暂停自动同步时仍可用）。
- **“后台登录保活”开关**：默认开启；每 30 分钟检查各站间隔（知乎/X 每 12 小时静默 `fetch`，微博每 30 分钟静默检测登录态并在满 5 天或失效时通过新浪 SSO 后台非激活页自动续签并关闭）。
- **“诊断日志”**：最近 200 条记录（站点、时间、阶段、耗时、固定错误码），不含 Cookie、令牌、地址和 SSH 输出；可刷新、导出 JSON 或清空。
- **“复制 Cookie / 复制 Auth Token”**：需明确点击、确认警告并授权 `clipboardWrite` 后才会复制的应急例外。知乎“复制 Cookie”仍返回完整浏览器 Cookie（不裁剪为 `d_c0; z_c0`）；X/Twitter 复制裸 `auth_token`。完成后请及时清理剪贴板。
- **右上角开关**：暂停或恢复自动同步，不影响服务器上的监控。
- **自动触发**：Edge 启动、每 **15 分钟**，以及核心 Cookie 变化后（约 2 分钟合并等待，持续变化最多 10 分钟）。如果某站点 Cookie 与服务器最近确认的完全相同，周期与变化检查跳过 SSH 上传；启动、手动同步及超过 **6 小时**时仍会上传以自愈重装/恢复后的服务器。

</details>

### 手动应急更新 Cookie

在扩展中复制对应站点凭证后，以 root 登录服务器执行对应命令（在隐藏提示后粘贴，切勿把 Cookie 放进命令参数）：

<details>
<summary>展开手动应急更新命令</summary>

```sh
/usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync manual-update --provider zhihu
/usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync manual-update --provider weibo
/usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync manual-update --provider twitter
```

`twitter` 隐藏提示同时接受裸值或单个 `auth_token=值`。该入口复用自动同步的格式校验、原子写入、健康检查与失败回滚。不要直接编辑 `secrets/rsshub.env`。完成后按系统策略清理剪贴板。

</details>

<details>
<summary><strong>X/Twitter 同步与旧版本升级（必读）</strong></summary>

**升级严格顺序：服务端 → Mac Native Host → Edge 扩展**，完整说明见 [从旧版本升级到 v1.5.0](docs/upgrade.md)。v1.4.0 起 Native Host 注册名称改为 `io.github.jaaayden.rsshub_cookie_sync`（新版安装器会同时保留旧名 manifest），所以必须先更新 Mac Native Host 再更新扩展。

- 优先读取 `x.com` 的 `auth_token`，缺失时才回退 `twitter.com`；不混用两域，冲突时停止本次采集。目前仅支持单账号。
- 已有逗号分隔的多账号 `TWITTER_AUTH_TOKEN` 会原样保留，不自动接管，状态报告 `twitter_token_pool_unsupported`。
- 仅显式设置 `sync_mode: "verified"` 时，X 验证会直连 `x.com` 和 `api.x.com`（不继承环境代理）；详见 [X/Twitter 故障排查](docs/troubleshooting.md#xtwitter)。
- 若 RSSHub Compose 中的 `ACCESS_KEY` 或端口变更，先应用 Compose 并确认 RSSHub 运行，再执行配置刷新：
  ```sh
  /usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync refresh-rsshub-config --dry-run
  /usr/local/lib/rsshub-cookie-sync/rsshub-cookie-sync refresh-rsshub-config
  ```

</details>

<details>
<summary><strong>Compose 迁移范围（仅首次接入修改一次）</strong></summary>

首次接入时，安装器只把目标 RSSHub service 中的以下三项移至 Compose 目录旁的 `secrets/rsshub.env`（目录 `0700`、文件 `0600`、Compose 收紧为 `0600`）：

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

`format: raw` 避免 `$`、`#` 等字符被 Compose 重新解释。其他容器、端口、卷、网络、镜像版本不会被改写；日常更新只重建目标 RSSHub service（不会 `down`、重建 Redis/browserless、拉取镜像或删卷）。新装若无这三项会创建空文件等待首次同步。非标准布局详见 [Compose 高级说明](docs/advanced-compose.md) 与 [服务端安装说明](server/README.md)。

</details>

<details>
<summary><strong>重装、两阶段专用密钥迁移与更换服务器</strong></summary>

- **同一台服务器重装/升级**：直接重跑 `install-macos.sh` / `install-server.sh` bootstrap；保留专用密钥、地址、`known_hosts`、Bark 与 `secrets/rsshub.env`，不会无条件重建 RSSHub。
- **旧配置使用了 `id_ed25519` 或其他通用密钥**：普通重装会停止且不写配置。请使用两阶段迁移（需源码目录）：

  ```sh
  # 阶段 1：仅创建/检查项目专用密钥，不改当前 Native Host 配置
  python3 native-host/install.py --prepare-dedicated-key

  # 使用管理员 SSH 将公钥授权给服务器 rsshub-sync（会立即替换旧同步公钥）
  ssh -p <管理员SSH端口> root@<服务器地址> \
    /usr/local/sbin/rsshub-cookie-sync-provision-key \
    < ~/.ssh/rsshub-cookie-sync.pub

  # 阶段 2：用不含 Cookie 的空请求探测通过后，才切换本机配置
  python3 native-host/install.py --activate-dedicated-key
  ```

  授权后旧私钥立即失效，请紧接着执行阶段 2；探测失败时本机旧配置保持不变。完成后在“连接设置”选择 `rsshub-cookie-sync` 保存并同步。
- **更换服务器**：在新服务器先普通 SSH 登录接受主机指纹，再在同会话运行 `install-server.sh` 并粘贴公钥；最后在扩展“连接设置”更新地址和端口。

</details>

## 卸载顺序

请按 **服务端 → Edge → Mac** 的顺序卸载，避免服务端仍在运行而客户端链路已消失：

1. **服务端**：运行 `/usr/local/sbin/rsshub-cookie-sync-uninstall`（仅停用同步器并删除候选 Cookie 和 `/var/lib/rsshub-cookie-sync`，保留 Compose、运行中的 RSSHub 与 live `secrets/rsshub.env`）；
2. **Edge**：在 `edge://extensions` 移除 RSSHub Cookie Sync；
3. **Mac**：运行 `"$HOME/Library/Application Support/rsshub-cookie-sync/uninstall.sh"`（默认保留 `~/.ssh/rsshub-cookie-sync`、`.pub` 和 `known_hosts`）。

<details>
<summary>展开备用 curl 卸载入口与保留边界</summary>

- 服务端备用 bootstrap：
  ```sh
  curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-server.sh | sh -s -- uninstall
  ```
  Release 亦提供独立 `uninstall-server.sh`。仅删除确认由本项目创建的 `rsshub-sync` 账号；若安装前已存在同名账号，仅移除本项目添加的 SSH 授权和相关配置。确认不再需要后，再由管理员手工清理 `secrets/rsshub.env`。
- Mac 备用 bootstrap：
  ```sh
  curl -fsSL https://github.com/Jaaayden/rsshub-cookie-sync/releases/latest/download/install-macos.sh | sh -s -- uninstall
  ```
  Release 亦提供独立 `uninstall-macos.sh`。源码安装用户的兼容卸载见 [Native Host 说明](native-host/README.md)；切勿为卸载递归删除用户目录。

</details>

<details>
<summary><strong>查看状态与常见问题排错</strong></summary>

脱敏服务端状态（不含 Cookie、Bark Key 或完整响应）：

```sh
/usr/local/lib/rsshub-cookie-sync/rsshub_cookie_sync.py \
  --config /etc/rsshub-cookie-sync/config.json status --json
systemctl is-active rsshub-cookie-sync-monitor.timer
```

| 现象 | 平台 | 排查方案 |
| --- | --- | --- |
| 弹窗显示旧状态 | Edge | 点击“刷新扩展状态”刷新本地缓存；重新采集请点“立即同步”。 |
| `需授权` / 知乎动态 403 | Edge | 重载扩展并重新点击“授权站点权限”（允许 HTTP + HTTPS 精确主机），确认同一 Default Profile 存在 `d_c0` 与 `z_c0`；详查[故障排查](docs/troubleshooting.md#知乎动态仍返回-403)。 |
| Native Host 不可用 | macOS | 重跑 `install-macos.sh`（注册 `io.github.jaaayden.rsshub_cookie_sync`），再在 `edge://extensions` 重载扩展。 |
| SSH 连接失败 | macOS / Server | 核对地址、端口、`rsshub-cookie-sync` 公私钥配对与 `~/.ssh/known_hosts` 指纹；勿关闭主机校验。 |
| `server_error` | Server | 若 RSSHub Compose 的 `ACCESS_KEY` 或端口变更，按[服务端说明](server/README.md#刷新-rsshub-连接配置)先 `--dry-run` 再运行 `refresh-rsshub-config`。 |
| 没有 Bark 通知 | Server | 运行 `configure-bark`（隐藏输入）和 `notify-test`。 |

更多错误码与恢复步骤见 [故障排查](docs/troubleshooting.md)。

</details>

---

## 支持范围与安全边界

| 内容 | 保存位置 | 权限与保护方式 |
| --- | --- | --- |
| 服务器地址、端口、所选密钥文件名 | `~/Library/Application Support/RSSHub Cookie Sync/config.json` | 仅本机 Native Host（`0600`），不写入扩展存储 |
| SSH 私钥 | `~/.ssh/rsshub-cookie-sync` | 留在当前 Mac，扩展仅看到安全文件名 |
| RSSHub `ACCESS_KEY` 与 Bark Device Key | `/etc/rsshub-cookie-sync/config.json` | 仅 root 可读（`0600`）；Bark Key 仅放 HTTPS 请求体，不放 URL |
| live Cookie 与 `TWITTER_AUTH_TOKEN` | `<Compose目录>/secrets/rsshub.env` | 仅 root 可读（`0600`，目录 `0700`）；仅经 SSH stdin 传输 |
| 扩展本地状态 | `chrome.storage.local` | 仅开关、SHA-256 指纹、时间和固定结果码 |

- **扩展权限**：`cookies`、`alarms`、`nativeMessaging`、`storage`、可选 `clipboardWrite`（仅用户点击复制时申请），以及 6 个精确域名对应的 10 条可选 host 权限（知乎/微博四个主机含 HTTP+HTTPS 以读取 `d_c0` 等非 Secure Cookie；X/Twitter 仅 HTTPS）。采集始终只查询 HTTPS URL；无全站点权限、无脚本注入、无 `clipboardRead`。
- **遥测与联网**：零第三方统计/遥测。仅连接你配置的 RSSHub SSH 主机、保活时的知乎/微博/X 站点以及服务器侧的本机 RSSHub 回环地址与可选 Bark（`api.day.app`）。
- **信任边界**：拥有服务器 root 或 Docker 管理权限者可读取容器环境变量；拥有当前 Mac 用户权限者可读取该用户文件。固定扩展 ID（`ohpnejcdmchhchkamammonikfbmfpiam`）和 Native Host 名称仅是标识，不是签名——下载请务必核对 `SHA256SUMS` 或 `gh attestation verify`。详见 [安全策略](SECURITY.md)。

---

## 相关文档

- [docs/agent-setup.md](./docs/agent-setup.md) — AI Agent 可执行安装与验证剧本（英文）
- [docs/upgrade.md](./docs/upgrade.md) — 从旧版本升级到 v1.5.0
- [docs/route-monitoring.md](./docs/route-monitoring.md) — 同步模式与 15 分钟订阅路由监控
- [docs/troubleshooting.md](./docs/troubleshooting.md) — 诊断日志、错误码与安全恢复
- [docs/advanced-compose.md](./docs/advanced-compose.md) — 非标准 Compose 布局与 `--replace-deployment`
- [docs/advanced-ssh.md](./docs/advanced-ssh.md) — 独立指纹核对、自定义扩展 ID 与旧密钥迁移
- 组件说明：[extension/README.md](./extension/README.md) · [native-host/README.md](./native-host/README.md) · [server/README.md](./server/README.md)

---

## 参与贡献

欢迎提交 Issue 反馈 Bug 或改进建议，也欢迎专注单一主题的 Pull Request（较大改动建议先开 Issue 讨论）。疑似安全漏洞请**勿**在公开 Issue 披露，请按 [SECURITY.md](SECURITY.md) 通过 GitHub Private Vulnerability Reporting 私密提交。

提交前请运行本地校验（测试数据要求见 [CONTRIBUTING.md](CONTRIBUTING.md)）：

```sh
python3 -m pip install -r requirements-dev.txt   # ruff
npm ci --prefix extension                         # eslint
make check
```

<details>
<summary><strong>开发、测试、CI 与发布打包</strong></summary>

- `make check` 依次执行 Python 语法检查、`ruff`、`eslint`、扩展测试（`node --test`）、Native Host 测试、服务端测试及 Native Host ↔ 服务端校验一致性测试（`tests/test_protocol_contract.py`）。
- `make package-extension` 打包可直接加载的 Edge 扩展 ZIP。
- CI 覆盖 `ubuntu-24.04`（Python 3.9）、`ubuntu-latest`（Python 3.13）和 `macos-latest`（Python 3.13）+ Node.js 20，并执行 `scripts/check-repo-hygiene.py` 密钥/IP 扫描。
- 版本标签 `v*.*.*` Release 产物不可覆盖，均附 `SHA256SUMS` 与 GitHub 构建来源证明：`rsshub-cookie-sync-extension.zip`、`rsshub-cookie-sync-source.tar.gz`、`install-server.sh`、`install-macos.sh`、`uninstall-server.sh`、`uninstall-macos.sh`、`SHA256SUMS`。
- 所有测试使用合成凭证，不连接生产服务器、不读取真实浏览器登录态。

</details>

---

## 致谢

- [RSSHub](https://github.com/DIYgod/RSSHub)（含 [PR #22319](https://github.com/DIYgod/RSSHub/pull/22319) 对知乎 `z_c0` 与自动生成 `__zse_ck` 的说明）
- [Bark](https://github.com/Finb/Bark) 推送通知
- [Microsoft Edge Native Messaging](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging)、[Chrome Cookie API](https://developer.chrome.com/docs/extensions/reference/api/cookies)、[Chrome Permissions API](https://developer.chrome.com/docs/extensions/reference/api/permissions)
- [Docker Compose `env_file`](https://docs.docker.com/reference/compose-file/services/#env_file)（`format: raw`）
- [Ruff](https://github.com/astral-sh/ruff) 与 [ESLint](https://github.com/eslint/eslint)

---

## 许可证

本项目采用 [**MIT + No Capture License（`MITNC-1.1`）**](./LICENSE)（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`，源码可见协议，非 OSI 认证开源协议）。除被排除方外，个人与商业用户均可自由使用、复制、修改、分发和商用，只需保留版权声明、完整许可条款与第 2 条；在公开作品上训练通用模型同时实施不对称科研限制或 VIP 门控的 AI 实验室及其抓取/训练用途不在授权范围内。软件按“原样”提供，不附带任何担保。

[ci-badge]: https://github.com/Jaaayden/rsshub-cookie-sync/actions/workflows/ci.yml/badge.svg
[ci-url]: https://github.com/Jaaayden/rsshub-cookie-sync/actions/workflows/ci.yml
[release-badge]: https://img.shields.io/github/v/release/Jaaayden/rsshub-cookie-sync
[release-url]: https://github.com/Jaaayden/rsshub-cookie-sync/releases
[license-badge]: https://img.shields.io/badge/License-MITNC--1.1-red.svg
[license-url]: ./LICENSE
[python-badge]: https://img.shields.io/badge/Python-3.9%2B-3776AB?logo=python&logoColor=white
[python-url]: #兼容性与前置要求
[platform-badge]: https://img.shields.io/badge/Platform-macOS%20%2B%20Linux-555555
[platform-url]: #兼容性与前置要求
