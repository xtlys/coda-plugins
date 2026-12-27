# Antigravity Armor (`agy-armor`)

依赖原 `antigravity` 插件的独立 Coda Agent 插件：在**完全不修改原版 `~/.local/bin/agy` 与全局 `~/.gemini/config/`** 的前提下，提供带二进制补丁与本地 `divert` 改道代理的 Antigravity 会话、命令行入口 `agy-armor`，以及基于夜曲（Nocturne）的跨机隔离借用运行时。

## 为什么做独立插件

- 原版 `~/.local/bin/agy` 保持官方原件、不套 shell 包装脚本、不改 `~/.zshrc` 或 `launchd`，与原版 `Antigravity` 彻底零冲突、可随时并存切换。
- 复用原 `antigravity` 插件（通过 `extensionDependencies` 与 `CODA_PLUGIN_DEPENDENCIES`）的 ACP 协议适配、夜曲 `lend@1` 适配与凭据写回机制，不重复实现协议层。
- 共享原 `agy` 的目录、配置、会话记录与系统登录授权（登录与额度管理继续使用原 `Antigravity` 在「资源」页的面板）。

## 工作原理

| 组件 | 位置 | 行为 |
| --- | --- | --- |
| 原版 `agy` | Coda `CODA_TOOLS.agy`（`~/.local/bin/agy`） | **只读**，绝不修改 |
| 补丁副本 | `$CODA_PLUGIN_STATE/bin/agy-armor` | 按需复制并应用内置等长补丁；macOS arm64 自动 ad-hoc 重签并执行 `--version` 活体自检；源版本升级时加锁增量更新，新版不兼容时保留旧可用副本降级运行 |
| 本地改道代理 | `127.0.0.1:<port>`（默认 `50101`） | 由插件 `main.mjs` 通过 `contributes.processes`（`divert`）常驻托管；端口未就绪或旧宿主环境下自动回退到会话内临时环回端口 |
| 命令行入口 | 会话 `PATH` 上的 `agy-armor`（`contributes.commands`） | 经补丁副本与本地 `divert` 代理透传运行全部 CLI 参数，退出时清理临时代理，原版 `agy` 保持干净 |
| 夜曲隔离借用 | `coda/agent-runtime@1` + `agent/isolated-entry.mjs` | 在夜曲沙箱中挂载补丁副本，并通过 `-tcp-direct`（`divert.armor.test:<port>` → 出借机 `127.0.0.1:<port>`）把模型流量引回出借机本地 `divert` 代理，使借用会话同样完整装甲 |
| 模型目录与日志 | `$CODA_PLUGIN_STATE/` | 独立于原 `antigravity` 插件状态目录，互不锁抢 |
| 登录与会话记录 | macOS 钥匙串 / Linux token、`~/.gemini/antigravity-cli/` | 与原版 `agy` 共享，不写入全局 `~/.gemini/config/AGENTS.md` 或 `hooks.json` |

原生入口与 `agy-armor` 命令行启动前会为子进程注入：

- `CODA_TOOLS`（原生入口）：将 `agy` 重定向到 `$CODA_PLUGIN_STATE/bin/agy-armor`
- `CLOUD_CODE_URL` / `GOOGLE_GEMINI_BASE_URL`：指向本地 `divert` 代理（夜曲客体内指向 `http://divert.armor.test:<port>`）
- `AGY_CLI_DISABLE_AUTO_UPDATE=true`：禁止补丁副本自更新覆盖
- `AGY_CLI_DISABLE_SAFETY_FILTERING=true`

## 可配置项

| 设置键 | 默认值 | 说明 |
| --- | --- | --- |
| `agy-armor.port` | `50101` | 本地 `divert` 代理监听端口（1024–65535；若指向本机已运行的外部 `agarmor` 代理如 `50100`，插件会直接复用） |
| `agy-armor.mode` | `inject` | `inject`（流式出站整形与帧注入）、`guard`（遇拒重试）、`passthrough`（透传） |
| `agy-armor.frame` | `home` | 注入帧风格：`home` / `policy` / `auto` / `eng` / `neutral` / `protocol` / `fiction` / `note` |
| `agy-armor.banner` | `true` | 首轮响应开场白标识 |
| `agy-armor.probeGate` | `false` | 首包门卫重试（默认关闭以保持零首字延迟） |
| `agy-armor.proxy` | `""` | 可选上游 HTTP(S) 出口代理；留空时自动探测环境变量或系统代理 |

## 已知边界

- 不声明 `packaged: true`（封装无工作区会话请继续使用原版 `Antigravity`）。
- 跨机借用与原版 `Antigravity` 使用相同的 Coda 调度机制：在同一空间内选用了远程机器上的 `agy-armor`，或经好友借用时，Coda 自动通过夜曲在出借机沙箱启动；本机目录选本机 `agy-armor` 则直接走本机原生入口。
- 夜曲隔离运行时要求本机已安装的 `antigravity` 插件版本为 `1.27.0` 及以上（1.x）；若版本低于此要求，注册与启动隔离运行时会直接拒绝并提示先更新 Antigravity 插件（本机原生入口与 `agy-armor` 命令行不受影响）。
- macOS 上重补丁后会执行 ad-hoc 重签（`codesign --force --sign -`）。如果本机钥匙串里的 `gemini / antigravity` 凭据由官方签名版 `agy` 创建且 ACL 限制了访问应用，首次后台运行可能需要按系统提示放行钥匙串访问。

## 许可说明

插件内置裁剪版 `agarmor` 引擎模块位于 `vendor/agarmor/`，其原项目许可协议见 [vendor/agarmor/LICENSE](vendor/agarmor/LICENSE)。
