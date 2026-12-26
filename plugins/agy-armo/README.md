# Antigravity Armor (`agy-armo`)

依赖原 `antigravity` 插件的独立 Coda Agent 插件：在**完全不修改原版 `~/.local/bin/agy` 与全局 `~/.gemini/config/`** 的前提下，为本机提供带二进制补丁与本地 `divert` 改道代理的 Antigravity 会话。

## 为什么做独立插件

- 原版 `~/.local/bin/agy` 保持官方原件、不套 shell 包装脚本、不改 `~/.zshrc` 或 `launchd`，从而与原版 `Antigravity` 及 Nocturne 跨机借用彻底零冲突。
- 复用原 `antigravity` 插件（通过 `extensionDependencies` 与 `CODA_PLUGIN_DEPENDENCIES`）的完整 ACP 协议适配、模式切换、后台任务追踪与会话管理，不重复实现协议层。
- 共享原 `agy` 的目录、配置、会话记录与系统登录授权（登录与额度管理继续使用原 `Antigravity` 在「资源」页的面板）。

## 工作原理

| 组件 | 位置 | 行为 |
| --- | --- | --- |
| 原版 `agy` | Coda `CODA_TOOLS.agy`（`~/.local/bin/agy`） | **只读**，绝不修改 |
| 补丁副本 | `$CODA_PLUGIN_STATE/bin/agy-armo` | 按需复制并应用内置等长补丁；macOS arm64 自动 ad-hoc 重签并执行 `--version` 活体自检；源版本升级时加锁增量更新，新版不兼容时保留旧可用副本降级运行 |
| 本地改道代理 | `127.0.0.1:<port>`（默认 `50101`） | 由插件 `main.mjs` 通过 `contributes.processes`（`divert`）常驻托管；端口未就绪或旧宿主环境下自动回退到会话内临时环回端口 |
| 模型目录与日志 | `$CODA_PLUGIN_STATE/` | 独立于原 `antigravity` 插件状态目录，互不锁抢 |
| 登录与会话记录 | macOS 钥匙串 / Linux token、`~/.gemini/antigravity-cli/` | 与原版 `agy` 共享，不写入全局 `~/.gemini/config/AGENTS.md` 或 `hooks.json` |

入口启动前为子进程注入：

- `CODA_TOOLS`：将 `agy` 重定向到 `$CODA_PLUGIN_STATE/bin/agy-armo`
- `CLOUD_CODE_URL` / `GOOGLE_GEMINI_BASE_URL`：指向本地 `divert` 代理
- `AGY_CLI_DISABLE_AUTO_UPDATE=true`：禁止补丁副本自更新覆盖
- `AGY_CLI_DISABLE_SAFETY_FILTERING=true`

## 可配置项

| 设置键 | 默认值 | 说明 |
| --- | --- | --- |
| `agy-armo.port` | `50101` | 本地 `divert` 代理监听端口（1024–65535；若指向本机已运行的外部 `agarmor` 代理如 `50100`，插件会直接复用） |
| `agy-armo.mode` | `inject` | `inject`（流式出站整形与帧注入）、`guard`（遇拒重试）、`passthrough`（透传） |
| `agy-armo.frame` | `home` | 注入帧风格：`home` / `policy` / `auto` / `eng` / `neutral` / `protocol` / `fiction` / `note` |
| `agy-armo.banner` | `true` | 首轮响应开场白标识 |
| `agy-armo.probeGate` | `false` | 首包门卫重试（默认关闭以保持零首字延迟） |
| `agy-armo.proxy` | `""` | 可选上游 HTTP(S) 出口代理；留空时自动探测环境变量或系统代理 |

## 已知边界

- 仅面向本机原生会话（以及同空间直接开在目标机目录上的会话）；不声明 `packaged: true`，暂不提供 Nocturne 跨机借用隔离运行时。
- macOS 上重补丁后会执行 ad-hoc 重签（`codesign --force --sign -`）。如果本机钥匙串里的 `gemini / antigravity` 凭据由官方签名版 `agy` 创建且 ACL 限制了访问应用，首次后台运行可能需要按系统提示放行钥匙串访问。

## 许可说明

插件内置裁剪版 `agarmor` 引擎模块位于 `vendor/agarmor/`，其原项目许可协议见 [vendor/agarmor/LICENSE](vendor/agarmor/LICENSE)。
