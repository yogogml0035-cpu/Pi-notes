# 13 · SettingsManager 速查

> 适用 1.8.0 ｜ 何时读：要决定服务端用哪些设置、查某个设置项的默认值、确认文件版设置写到哪，或查 `SettingsManager` 某个 getter / setter ｜ 核对来源：`dist/core/settings-manager.d.ts`、`dist/core/settings-defaults.d.ts`、`dist/core/settings-schema.d.ts`、`src/core/settings-manager.ts`、`src/core/sdk.ts`、`docs/settings.md`、`examples/sdk/10-settings.ts`、`validation/src/23-sdk-storage-settings.test.ts`

## 目标与常见误区

`SettingsManager` 负责**读取、层叠、写回**设置，但不负责把每一项都应用到运行时：`createAgentSession()` 会消费压缩、重试、超时、缓存预热、队列模式等 getter；而 `httpProxy`、`sessionDir` 这类没有进入 SDK 装配链的值，需要宿主自己接。

最常见的四个错误假设：

- 以为 `SettingsManager.create()` 只读自己的目录。缺省 `agentDir` 是 `~/.pi/agent`，缺省 `projectTrusted` 是 `true`，所以 `<cwd>/.pi/settings.json` 会被读进来。
- 以为 `inMemory({})` 就是"不信任项目"。它的 `projectTrusted` 同样缺省 `true`；服务端要显式传 `{ projectTrusted: false }`。
- 以为 setter 会立刻同步写盘。它先改内存、把写任务放进队列；`flush()` 才是持久化边界，且没有变更事件。
- 以为所有设置项都在 `getSettings()` 里以默认值出现。`getSettings()` 只返回合并后的**显式值**；默认值在各自的 getter 里兜底。

## 构造方式

| 构造 | 文件 I/O | 行为 |
|---|---|---|
| `create(cwd, agentDir?, options?)` | 读两个文件 | 全局 `<agentDir>/settings.json`，项目 `<cwd>/.pi/settings.json`；`agentDir` 缺省 `~/.pi/agent`（`PI_CODING_AGENT_DIR` 可改）；`options.projectTrusted` 缺省 `true` |
| `inMemory(settings?, options?)` | 无 | `settings` 写入 global 层，project 层为空；`options.projectTrusted` 缺省 `true` |
| `fromStorage(storage, options?)` | 由 storage 决定 | 自定义后端：只要求 `withLock(scope, fn)`。`SettingsStorage` 类型未从包主入口导出，按结构传对象即可 |

没有单独的"设置文件路径"选项：要换文件位置就换 `cwd` / `agentDir`，或用 `fromStorage` 自己接管读写。也没有 `isInMemory()` 之类的状态方法——`isProjectTrusted()` 只回答信任，不回答存储类型，构造方式只能由宿主自己记住。

## 层叠与优先级

```
SETTINGS_DEFAULTS + getter 兜底
  → global   (<agentDir>/settings.json)
  → project  (<cwd>/.pi/settings.json)    仅当 projectTrusted
  → applyOverrides(...)                   仅当前内存，下一次 save()/reload() 丢失
```

- **深合并**：嵌套对象递归合并，project 覆盖 global 的同名叶子；`defaultTools` 是特例——只有 `+name` / `-name` 的列表追加到继承值，含普通名字的列表整体替换。
- **数组字段的合并视图会覆盖**：`extensions` / `skills` / `prompts` / `themes` / `packages` 在 `SettingsManager` 的深合并里是数组整体替换，`getSettings()` 和 `getExtensionPaths()` 只看到最后一层。资源发现不是这样：`DefaultPackageManager` 分别读 `getGlobalSettings()` 与 `getProjectSettings()` 再合并两层（`src/core/package-manager.ts`）。所以不要用这些 getter 判断实际加载了哪些资源。
- **项目层可被整体忽略**：`projectTrusted: false` 时 project 文件不读入，`getProjectSettings()` 返回 `{}`。之后调用项目作用域的 setter 会抛 `Project is not trusted; refusing to write project settings`。
- **`setProjectTrusted(true)` 会重新读项目层**；`setProjectTrusted(false)` 立即清空它（测试 `reload() re-reads files and setProjectTrusted() loads or drops the project layer`）。
- **只读 global 的 getter**：`getCacheWarmingMode()`（预热花钱）与 `getDefaultProjectTrust()`（信任策略本身不能由项目改）。项目文件里的同名值会被合并进 `getSettings()`，但这两个 getter 不读它（测试 `cacheWarming and defaultProjectTrust read the global layer only`）。
- **`applyOverrides()` 只改有效视图**。它不改 `globalSettings` / `projectSettings`；任意 setter 触发 `save()` 后，视图会从两层重新合并，override 消失（测试 `applyOverrides() changes the effective settings and is lost after the next save`）。`reload()` 同样重读存储层，所以 `session.reload()` 之后 override 也不在了（测试 `A06: session.reload() activates tools newly added to the defaultTools setting file and keeps removed ones active`）。

## 公开成员

| 分组 | 成员 | 说明 |
|---|---|---|
| 状态 | `getSettings()` / `getGlobalSettings()` / `getProjectSettings()` | 三者都返回深拷贝；第一个是合并后的有效值 |
| | `isProjectTrusted()` / `setProjectTrusted(trusted)` | 当前信任状态；切换会载入 / 清空项目层 |
| | `reload()` | 重新读 global 与 project；等待未完成的写队列 |
| | `applyOverrides(overrides)` | 只在当前内存的有效视图上再合并一层 |
| | `flush()` | 等待写队列落盘 |
| | `drainErrors()` | 取出并清空 `{ scope, path?, error }[]` |
| 模型 | `getDefaultProvider()` / `setDefaultProvider(provider)` | 启动 provider；setter 写 global |
| | `getDefaultModel()` / `setDefaultModel(modelId)` | 启动模型；setter 写 global |
| | `setDefaultModelAndProvider(provider, modelId)` | 一次写两个字段 |
| | `getDefaultThinkingLevel()` / `setDefaultThinkingLevel(level)` | 未设置时返回 `undefined`；运行时再用 `medium` 兜底 |
| | `getModelThinkingLevel(provider, modelId)` / `getAllModelThinkingLevels()` / `setModelThinkingLevel(...)` / `removeModelThinkingLevel(...)` | 按 `provider/modelId` 的档位覆盖 |
| | `getThinkingBudgets()` | 各推理档位的 token 预算 |
| | `getEnabledModels()` / `setEnabledModels(patterns)` | 启动选模与循环的模型模式 |
| | `getTransport()` / `setTransport(transport)` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` |
| 压缩 / 重试 / 网络 / 缓存 | `getCompactionEnabled()` / `setCompactionEnabled(enabled)` | 自动压缩开关 |
| | `getCompactionReserveTokens(model?)` / `getCompactionKeepRecentTokens(model?)` | 按模型覆盖 → 普通值 → 内置默认逐级解析 |
| | `getCompactionSettings(model?)` | 上面三项的合并结果 |
| | `getBranchSummarySettings()` / `getBranchSummarySkipPrompt()` | 分支摘要的预留与跳过 |
| | `getRetryEnabled()` / `setRetryEnabled(enabled)` | agent 级重试开关 |
| | `getRetrySettings()` | `{ enabled, maxRetries, baseDelayMs, maxAgentDelayMs }` |
| | `getProviderRetrySettings()` | `{ timeoutMs?, maxRetries?, maxRetryDelayMs }`；`maxRetryDelayMs` 默认 60000 |
| | `getHttpIdleTimeoutMs()` / `setHttpIdleTimeoutMs(ms)` | HTTP 空闲超时；0 表示无限 |
| | `getWebSocketConnectTimeoutMs()` | 未设置时返回 `undefined` |
| | `getCacheWarmingMode()` / `setCacheWarmingMode(mode)` | `"off" \| "streaming" \| "idle"`；只读 global |
| 会话 / 队列 / 工具 | `getSessionDir()` | `sessionDir` 设置值；CLI 用它，SDK 要自己传给 `SessionManager` |
| | `getSessionShareDestination()` / `setSessionShareDestination(dest)` | `/share` 去向（CLI） |
| | `getSteeringMode()` / `setSteeringMode(mode)` | `"all" \| "one-at-a-time"` |
| | `getFollowUpMode()` / `setFollowUpMode(mode)` | 同上 |
| | `getDefaultTools()` | 解析后的启动工具名；未设置时 `undefined` |
| 资源 | `getPackages()` / `setPackages(...)` / `setProjectPackages(...)` | Pi 包来源；含自动安装语义，见 [I01](../scenarios/I01-pi-package.md) |
| | `getExtensionPaths()` / `setExtensionPaths(...)` / `setProjectExtensionPaths(...)` | 扩展文件或目录 |
| | `getSkillPaths()` / `setSkillPaths(...)` / `setProjectSkillPaths(...)` | skill 文件或目录 |
| | `getPromptTemplatePaths()` / `setPromptTemplatePaths(...)` / `setProjectPromptTemplatePaths(...)` | 提示词模板 |
| | `getThemePaths()` / `setThemePaths(...)` / `setProjectThemePaths(...)` | 主题 |
| | `getEnableSkillCommands()` / `setEnableSkillCommands(enabled)` | 把 skills 注册成 `/skill:name` |
| 诊断 / 更新 | `getLastChangelogVersion()` / `setLastChangelogVersion(version)` | 已读 changelog 版本 |
| | `getExtensionChangelogVersion(key)` / `setExtensionChangelogVersion(key, version)` | 扩展 changelog 版本记录 |
| | `getEnableAnalytics()` / `getTrackingId()` / `setEnableAnalytics(enabled)` | 分析上报；缺省关闭 |
| | `getOrCreateDeviceId()` | 首次使用时生成稳定安装 ID |
| | `getCollapseChangelog()` / `setCollapseChangelog(collapse)` | 精简 changelog 显示 |
| | `getDefaultProjectTrust()` / `setDefaultProjectTrust(value)` | `"ask" \| "always" \| "never"`；只读 global |
| 文件 / 杂项 | `getShellPath()` / `setShellPath(path)` | 自定义 shell 路径 |
| | `getShellCommandPrefix()` / `setShellCommandPrefix(prefix)` | 每条命令的前缀 |
| | `getNpmCommand()` / `setNpmCommand(command)` | npm 查找 / 安装命令 |
| | `getExternalEditorCommand()` | `externalEditor` 设置 → `$VISUAL` → `$EDITOR` → 平台默认（Windows `notepad`，其他 `nano`；Windows 的默认值据 `dist/core/settings-defaults.js`，未实测） |
| | `getQuietStartup()` / `setQuietStartup(value)` | 启动横幅 |
| | `getHideThinkingBlock()` / `setHideThinkingBlock(hide)` | 隐藏 thinking 块 |
| | `getTheme()` / `getThemeSetting()` / `setTheme(theme)` | `getThemeSetting()` 返回原始字符串；`getTheme()` 对含 `/` 的路径形式返回 `undefined` |
| | `getWarnings()` / `setWarnings(warnings)` | 警告开关（如 Anthropic 额外用量）。getter 只返回**显式设置**：未设置时是 `{}`，不会填充 `true` 默认值 |
| | `getNotices()` / `setNotice(key, shown)` | TUI 提示项；`setNotice` 只改一个键 |
| 终端 / 显示（无界面服务不用） | `getTuiMode()` / `setTuiMode(mode)`、`getFullscreenExitOutput()` / `setFullscreenExitOutput(v)` | 全屏 TUI 与其退出输出 |
| | `getFullscreenScrollbar()` / `setFullscreenScrollbar(v)`、`getFullscreenCopyOnSelect()` / `setFullscreenCopyOnSelect(v)`、`getFullscreenWheelScrollLines()` / `setFullscreenWheelScrollLines(v)` | 全屏滚动 / 选择行为 |
| | `getShowImages()` / `setShowImages(v)`、`getImageWidthCells()` / `setImageWidthCells(v)`、`getClearOnShrink()` / `setClearOnShrink(v)`、`getShowTerminalProgress()` / `setShowTerminalProgress(v)` | 内联图片与终端进度 |
| | `getTerminalCapabilityOverrides()`、`getImageAutoResize()` / `setImageAutoResize(v)`、`getBlockImages()` / `setBlockImages(v)` | 终端能力覆盖、图片缩放与拦截 |
| | `getDoubleEscapeAction()` / `setDoubleEscapeAction(v)`、`getTreeFilterMode()` / `setTreeFilterMode(v)`、`getShowHardwareCursor()` / `setShowHardwareCursor(v)`、`getEditorPaddingX()` / `setEditorPaddingX(v)`、`getOutputPad()` / `setOutputPad(v)`、`getAutocompleteMaxVisible()` / `setAutocompleteMaxVisible(v)`、`getCodeBlockIndent()`、`getMermaidRenderingMode()` / `setMermaidRenderingMode(v)` | 编辑器 / 树 / markdown 的界面偏好 |

## 嵌入者需要知道的设置项

关键项（默认值来自 `SETTINGS_DEFAULTS` 或 getter 兜底；带测试名的由对应测试读出）：

| 设置项 | 默认值 | 作用 | 服务端建议 + 原因 |
|---|---|---|---|
| `cacheWarming` | `"idle"` | 运行后继续发付费请求预热 provider 缓存，最长 30 分钟 | `"off"`：否则每次运行结束还会产生费用；测试 `cacheWarming is read from global settings only` 确认 getter 默认 `"idle"` |
| `compaction.enabled` | `true` | 自动压缩旧历史 | 保持开启：关闭后自动压缩与溢出恢复都不再执行，长会话容易撞模型窗口 |
| `compaction.reserveTokens` | `16384` | 距上下文上限多少 token 时开始压缩 | 按模型窗口调大更安全、成本更高；默认值对 200k 窗口偏保守 |
| `compaction.keepRecentTokens` | `20000` | 压缩后保留的近期 token | 过小会丢失当前任务细节；按业务轮次长度调 |
| `compaction.modelOverrides` | 无 | 按 `provider/modelId` 覆盖上面两项 | 多模型产品用它按模型窗口分别调 |
| `retry.enabled` | `true` | 瞬时失败自动重试 | 保持开启；否则一次网络抖动就变成一条 `stopReason: "error"` 消息 |
| `retry.maxRetries` | `3` | agent 级重试次数 | 按 SLA 调；重试期间占用会话 |
| `retry.baseDelayMs` | `2000` | 指数退避初始延迟 | 保持默认；过小会放大供应商限流 |
| `retry.maxAgentDelayMs` | `60000` | 单次重试的最大延迟 | 按总超时预算调 |
| `retry.provider.maxRetryDelayMs` | `60000` | 服务器要求延迟的上限；0 关闭上限 | 保持上限，避免无限期等待 |
| `httpIdleTimeoutMs` | `300000` | HTTP header / body 空闲超时 | 服务端有外层超时可调小；长思考模型可调大 |
| `steeringMode` | `"one-at-a-time"` | 排队 steering 的交付方式 | 保持逐条交付，避免多条插话同时改写上下文 |
| `followUpMode` | `"one-at-a-time"` | 排队 followUp 的交付方式 | 同上 |
| `defaultProjectTrust` | `"ask"` | CLI 的信任缺省行为 | 不要依赖：SDK 不弹交互，显式 `projectTrusted: false` |
| `defaultTools` | 未设置（运行时 `read` / `bash` / `edit` / `write`） | 启动工具集 | 服务端显式传 `tools` 白名单；`defaultTools` 会被项目层改写，见 [A04](../scenarios/A04-tool-whitelist.md) |
| `transport` | `"auto"` | 多传输 provider 的偏好 | 确认网关支持 WebSocket 才用 `auto`；只支持 SSE 时显式 `"sse"` |
| `httpProxy` | 未设置 | 代理 URL，写到 `HTTP_PROXY` / `HTTPS_PROXY` | **只有 CLI 入口应用它**；SDK 宿主自己设环境变量，否则不生效 |
| `sessionDir` | 未设置 | 会话存储目录 | **只有 CLI 入口应用它**；SDK 自己读 `getSessionDir()` 再传给 `SessionManager` |

其余设置项（名字 / 默认值 / 一句话作用；CLI 与界面专属项合并标注）：

| 设置项 | 默认值 | 作用 |
|---|---|---|
| `defaultProvider` / `defaultModel` | 未设置（自动） | 启动 provider 与模型 |
| `defaultThinkingLevel` | 未设置（运行时 `medium`） | 启动推理档位；getter 不返回 `medium` |
| `modelThinkingLevels` | 无 | 按 `provider/modelId` 的启动档位 |
| `thinkingBudgets` | 无（内置预算） | 各推理档位的 token 预算 |
| `enabledModels` | 无（全部可用模型） | 启动选模与循环的模型模式 |
| `hideThinkingBlock` | `false` | TUI 隐藏 thinking 块 |
| `notices.*`（4 项） | 全 `false` | TUI 提示：缓存未命中 / 预热成本 / 压缩成本 / 推理被丢 |
| `sessionShareDestination` | `"auto"` | `/share` 去向（CLI） |
| `branchSummary.reserveTokens` | `16384` | 分支摘要预留 token |
| `branchSummary.skipPrompt` | `false` | 跳过分支摘要提示 |
| `retry.provider.timeoutMs` | 未设置（用 `httpIdleTimeoutMs`） | provider 请求超时 |
| `retry.provider.maxRetries` | 未设置（按 0） | provider 层重试次数；默认不做 provider 重试 |
| `websocketConnectTimeoutMs` | 未设置 | WebSocket 连接超时 |
| `shellPath` / `shellCommandPrefix` | 平台默认 / 无 | 自定义 shell 与命令前缀 |
| `npmCommand` / `selfUpdateCommand` | 未设置（`npm` / 无） | npm 查找安装命令 / 自更新命令（更新仅 CLI） |
| `packages` | `[]` | Pi 包来源；`DefaultResourceLoader.reload()` 会通过包管理器解析，可能触发安装 |
| `extensions` / `skills` / `prompts` / `themes` | 全 `[]` | 扩展、skill、提示词模板、主题的资源路径 |
| `enableSkillCommands` | `true` | 把 skills 注册成 `/skill:name` |
| `lastChangelogVersion` / `extensionChangelogVersions` | 未设置 | 已读 changelog 版本记录 |
| `trackingId` / `deviceId` | 未设置 / 首次生成 | 分析 ID 与稳定安装 ID |
| `collapseChangelog` / `enableAnalytics` | `false` / `false` | 精简 changelog / 分析上报 |
| `warnings.anthropicExtraUsage` | 未设置（getter 返回 `{}`；UI 消费方按 `!== false` 视为 `true`） | Anthropic 额外用量警告 |
| `theme` | UI 缺省 `"system"` | 主题名 |
| `quietStartup` | `false` | 启动横幅（CLI） |
| `externalEditor` | 未设置（`$VISUAL` → `$EDITOR` → 平台默认） | 外部编辑器（CLI）；设置值优先于环境变量 |
| `doubleEscapeAction` / `treeFilterMode` | `"tree"` / `"default"` | 双击 Esc / `/tree` 过滤（CLI） |
| `editorPaddingX` / `outputPad` / `autocompleteMaxVisible` | `0` / `1` / `5` | 编辑器内边距 / 输出内边距 / 补全条数（CLI） |
| `showHardwareCursor` | `false`（或 `PI_HARDWARE_CURSOR=1`） | 终端硬件光标（CLI） |
| `terminal.showImages` / `imageWidthCells` / `clearOnShrink` / `showTerminalProgress` | `true` / `60` / `false` / `false` | 内联图片与终端进度（CLI） |
| `terminal.hyperlinks` / `terminal.images` / `terminal.trueColor` | `"auto"` / `"auto"` / `"auto"` | 终端能力探测覆盖（CLI） |
| `images.autoResize` / `images.blockImages` | `true` / `false` | 图片缩放 / 阻止图片外发 |
| `markdown.codeBlockIndent` / `markdown.mermaid` | `"  "` / `"streaming"` | 代码块缩进 / mermaid 渲染（CLI） |
| `tuiMode` / `fullscreenExitOutput` / `fullscreenScrollbar` / `fullscreenCopyOnSelect` / `fullscreenWheelScrollLines` | `"fullscreen"` / `"transcript"` / `"auto"` / `true` / `"auto"` | 全屏 TUI 行为（CLI） |
| `codemode.mode` / `codemode.inlineBudget` | `"on"` / `3000` | codemode 内置扩展的工具呈现（CLI） |
| `$schema` | 未设置 | 编辑器 schema 提示，不影响运行 |
| `queueMode` / `websockets` / `showCacheMissNotices` | 旧键 | 加载时自动迁移；不要在新配置里写 |

## 写入行为

- setter 先改内存，再把写任务 `enqueueWrite` 到队列；`save()` 只持久化**本次改过的字段**，文件里的其它键保留（测试 `file-backed setters write only the changed fields to the global settings file`；测试 `a file-backed setter changes the in-memory view before the queued write reaches disk`）。
- global setter 写 `<agentDir>/settings.json`；项目 setter 写 `<cwd>/.pi/settings.json`。global setter 不会创建项目文件（测试 `file-backed setters write only the changed fields to the global settings file`；项目 setter 见测试 `create() merges global then project settings; project writes throw when untrusted`）。
- 写入是异步的。要在下一个持久化边界前 `await settingsManager.flush()`；进程直接退出可能丢最后一次写。
- **全局文件解析失败时 `save()` 直接返回**，不覆盖坏文件；错误通过 `drainErrors()` 取出（测试 `a malformed settings file is reported through drainErrors() and is not overwritten by setters`）。项目文件解析失败时不阻塞 global 写入（测试 `a malformed project settings file is reported but still allows global writes`）。
- **解析错误只在构造 / `reload()` 时记录一次**：`save()` 发现加载错误后直接 `return`，不会再追加一条错误；`drainErrors()` 又是取出即清空。所以启动时把错误取走一次之后，后续 setter 会在内存生效却永远不落盘，而且再也拿不到诊断（测试 `a global settings parse error is reported only on load; save() then skips writes without a new error`）。服务端启动时看到 global / project 解析错误，应把设置存储标记为 degraded 并持续告警，直到修复或删除文件；不要依赖"每次 setter 后 `drainErrors()`"来发现写盘失败。
- **没有变更事件**。压缩 / 重试 / 超时 / 缓存预热等 getter 在运行时按次读取，所以内存 setter 对下一轮有效；`defaultTools` 要 `session.reload()` 才重新计算；`steeringMode` / `followUpMode` 用 `session.setSteeringMode()` / `session.setFollowUpMode()` 改运行中的会话。
- 文件版设置适合 CLI 本机使用；服务端用 `inMemory`，由宿主决定持久化策略。

```ts
import { SettingsManager } from "@earendil-works/pi-coding-agent";

const settings = SettingsManager.inMemory(
  {
    cacheWarming: "off",
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 },
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
  },
  { projectTrusted: false },
);
settings.setDefaultModelAndProvider("anthropic", "claude-sonnet-4-6");
await settings.flush();
for (const error of settings.drainErrors()) console.warn(error.scope, error.error.message);
```

文件版与只读 global 的两个 getter：

```ts
import { SettingsManager } from "@earendil-works/pi-coding-agent";

declare const agentDir: string;
declare const cwd: string;

const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
console.log(settings.getDefaultModel(), settings.getCacheWarmingMode(), settings.getDefaultProjectTrust());
console.log(settings.getSettings().compaction);
```

自定义存储后端（`SettingsStorage` 类型未从主入口导出，按结构传）：

```ts
import { SettingsManager } from "@earendil-works/pi-coding-agent";

const values = new Map<string, string>();
const settings = SettingsManager.fromStorage({
  withLock: (scope, fn) => {
    const next = fn(values.get(scope));
    if (next !== undefined) values.set(scope, next);
  },
});
console.log(settings.getSettings());
```

## 关键规则

- **服务端永远显式给 `settingsManager`**。不传时 `createAgentSession()` 会 `SettingsManager.create(cwd, agentDir)`，读开发机的 `~/.pi/agent/settings.json` 并信任 cwd。
- **`inMemory` 也要显式 `{ projectTrusted: false }`**。它的缺省仍是 `true`，虽然内存版没有项目文件可读，但语义上会让 `isProjectTrusted()` 返回 `true`。
- **默认值是 CLI 取向，不是服务端取向**。`cacheWarming: "idle"` 会花钱，`defaultProjectTrust: "ask"` 在无界面下无法询问，`defaultTools` 默认开 `bash`。
- **配置项分两类**：一类由 `createAgentSession()` / `DefaultResourceLoader.reload()` 消费（压缩 / 重试 / 超时 / 缓存 / 队列 / 包安装），另一类只由 CLI 消费（代理、会话目录、更新命令）。后者 SDK 必须自己接。
- **设置文件加载时不做 schema 校验**。非法值可能到 getter 才抛（例如负数的 `compaction.reserveTokens`，测试 `an invalid compaction token value throws when the getter resolves it`）；写入前自己校验。
- **每租户一套 `cwd` / `agentDir` / settingsManager**，比在一套设置里做多租户分支更安全。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 服务器读到了开发机的模型与 API key | `create()` 缺省 `agentDir` 是 `~/.pi/agent` | 传租户 `agentDir`，或 `inMemory` |
| 服务端加载了用户仓库的 `.pi/settings.json` | `projectTrusted` 缺省 `true` | 显式 `{ projectTrusted: false }` |
| `setDefaultModel()` 之后进程退出，文件没变 | 写任务是异步队列 | `await settingsManager.flush()` |
| 内存设置改了，下一轮对话没变化 | 改的是 `getSettings()` 的深拷贝 | 用 setter，或 `applyOverrides`（但只影响当前内存） |
| `applyOverrides` 的改动在一次 `setX()` 后消失 | `save()` 从 global / project 重新合并 | 把 override 写进所属层，或每次运行前重放 |
| 项目设置文件里 `cacheWarming: "off"` 没用 | 该 getter 只读 global | 放到全局设置，或用 `setCacheWarmingMode()` |
| 项目设置里 `defaultProjectTrust: "always"` 没用 | 该 getter 只读 global | 放到全局设置 |
| 未信任项目时调用项目作用域 setter，抛 `Project is not trusted` | `projectTrusted` 仍是 false | 先 `setProjectTrusted(true)`，或不要写项目层 |
| 全局 settings.json 损坏后怎么改都不落盘 | 加载时的解析错误被记住后 `save()` 静默跳过；错误只在加载时记录一次，`drainErrors()` 取走后不再出现 | 启动时处理解析错误并把存储标记为 degraded、持续告警；修复 / 删除文件后重启 |
| 运行中调 `settingsManager.setSteeringMode()` 不生效 | 队列模式只在会话初始化 / `reload()` 时同步 | 用 `session.setSteeringMode()` |
| `httpProxy` / `sessionDir` 设置了却没效果 | 只有 CLI 入口消费它们 | SDK 自己设环境变量 / 把 `sessionDir` 传给 `SessionManager` |
| 想 import `Settings` 类型但主入口没有 | 包只导出 `SettingsManager` 等少数符号 | 用对象字面量，或 `Parameters<typeof SettingsManager.inMemory>[0]` |
| `defaultTools: []` 以为能关掉全部工具 | 它也受 `tools` / `noTools` / 扩展注册影响 | 要绝对空集用 `tools: []` 或 `noTools: "all"`，见 [A04](../scenarios/A04-tool-whitelist.md) |

## 相关

- 压缩、重试与缓存预热的实际行为：[B02](../scenarios/B02-settings.md)
- 项目信任的全貌：[B04](../scenarios/B04-project-trust.md)
- 会话存储与 `sessionDir`：[12](12-session-manager.md)
- 工具选择规则：[A04](../scenarios/A04-tool-whitelist.md)