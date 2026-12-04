---
name: douyin-open-cli
category: 社媒运营
description: 使用 douyin-open-cli（抖音开放 CLI）安装配置抖音开放平台命令行客户端：扫码授权登录、跨平台安装（macOS/Linux/Windows，含渠道版与手动安装）、版本检查与更新。安装后可继续完成作品投稿、评论互动、作品分析、AI 分身与自建 Agent 管理。用户提到安装/更新/登录抖音 CLI、douyin-open-cli 或抖音开放平台命令行时使用；不用于抖音内部研发平台或任意第三方 CLI。
---

# Douyin Open CLI（抖音开放 CLI）安装与登录

`douyin-open-cli` 是抖音开放接口的命令行客户端，支持 macOS、Linux 和 Windows 的 Intel/AMD 及 ARM64 平台。本技能指导 Agent 完成安装、扫码登录和更新；CLI 自带的配套 Skill 负责后续的业务操作（投稿、评论、分析、分身等）。

**动手前先检查**：运行 `douyin-open-cli --version`，有输出则说明 CLI 已装好，直接跳到「扫码登录」或按用户任务直接使用，不要重复安装。

## 安装（macOS / Linux）

```sh
tmp_dir="$(mktemp -d)"
curl --fail --location --proto '=https' --proto-redir '=https' \
  'https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/install.sh' \
  --output "$tmp_dir/install.sh" &&
sh "$tmp_dir/install.sh"
```

脚本自动选择版本并安装配套 Skill。命令找不到时执行 `export PATH="$HOME/.local/bin:$PATH"`；需要永久生效就把这行加进 shell 配置文件。

## 扫码登录

```sh
douyin-open-cli auth login
```

使用抖音 App 扫描二维码并确认授权。已有有效且满足当前权限要求的登录状态时，直接复用。登录会申请本版本的全部默认权限。

Agent 推荐用非阻塞流程，展示二维码 PNG 后轮询：

```sh
douyin-open-cli auth login --begin
# 展示返回的 qr_image_path（PNG），用户扫码确认后：
douyin-open-cli auth login --complete
```

若返回 `pending`，按 `retry_after_seconds` 等待后再次执行 `--complete`。

## 安装后

- CLI 默认装到 `~/.local/bin/douyin-open-cli`，配套 Skill 装到 `~/.agents/skills/douyin-open-cli/`。命令找不到时 `export PATH="$HOME/.local/bin:$PATH"`。
- 装好后读官方配套 Skill（`~/.agents/skills/douyin-open-cli/SKILL.md`）按用户任务执行投稿、评论、分析、分身等操作。
- 渠道版安装、Windows PowerShell 安装、ZIP 手动安装与校验、更新与自升级（`self update`）：读 [完整安装指南](references/installation.md)。
- 帮助体系：`douyin-open-cli -h`、`douyin-open-cli video -h` 等逐级查看；写入操作需用户确认并传 `--yes`，可先 `--dry-run` 预览。
