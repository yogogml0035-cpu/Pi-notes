# 源码兜底

> 适用 1.8.0 ｜ 何时读：本 skill 没覆盖你要做的事、文档与实际行为对不上、或者项目装的版本与基线不同 ｜ 核对来源：`pi-coding-agent/package.json` 的 `files` 字段、`examples/sdk/`、`examples/extensions/README.md`、`docs/`、`schemas/`、各包 `dist/**/*.d.ts`（均为已安装包内的实际路径）

## 目标与常见误区

本 skill 是摘要，装在你项目里的包才是事实。两者冲突时以包为准。这份文件给你一套按问题类型直达权威资料的查法，让你不必通读一万多行文档。

三个误区：

- **先搜网页**。官方站点的 `latest` 和仓库主分支可能领先于你装的版本，拿到的 API 在你的版本里不存在或行为不同。
- **把 `.d.ts` 里的注释示例当代码**。类型声明是权威，但其中的 JSDoc 示例和 `examples/sdk/README.md` 的选项表有过时之处（例如从主入口导入 `getModel`、把 `thinkingLevel` 的默认值写成 `off`）。
- **全文 grep 不限文件类型**。`examples/extensions/doom-overlay/` 下有一个 wasm 二进制，会把终端刷满乱码。

## 第 0 步：确认版本

```bash
node -p "require('./node_modules/@earendil-works/pi-coding-agent/package.json').version"
```

不等于基线版本时，本 skill 的默认值、事件集合、选项名都可能过期。先读包内 `CHANGELOG.md` 里**项目当前版本到目标版本之间**每个版本的变更记录（不只是 `Breaking Changes`：`Fixed` / `Changed` 里涉及 SDK 的条目也算，按下文的检索配方按事件名、选项名、工具选择的关键词去找），再按下文以包为准，并告诉使用者这个差异。

## 四层优先级

按"能多快、多准地回答你的问题"排序，从上往下找，找到就停：

| 层 | 位置 | 回答什么问题 | 可信度 |
|---|---|---|---|
| 1 | `examples/sdk/*.ts`、`examples/extensions/` | "怎么做 X"的官方写法，随包发布、与包同版本 | 高；但示例为求简短常省略服务端需要的选项 |
| 2 | `docs/*.md` | "X 是什么、有哪些能力、怎么配置" | 高；叙述性文档可能滞后于代码 |
| 3 | `dist/**/*.d.ts` | "有没有这个符号、参数叫什么、类型是什么" | 最高（类型即事实）；注释里的示例除外 |
| 4 | `dist/**/*.js` | "为什么是这样" | 最高（这就是实际运行的代码） |

以上路径都在 `node_modules/@earendil-works/pi-coding-agent/` 下。其它包同理：`pi-ai/`、`pi-agent-core/`、`pi-mcp/`、`pi-codemode/`、`pi-schema/`。

## 按问题找位置

### "怎么做 X"：示例

| 问题 | 看这里 |
|---|---|
| 最小会话、选模型、改提示词、工具白名单、加载扩展 | `examples/sdk/01-minimal.ts` … `06-extensions.ts` |
| 上下文文件、提示词模板、API key 与 OAuth、设置 | `examples/sdk/07-context-files.ts` … `10-settings.ts` |
| 会话、完全手动组装、会话运行时、codemode 与 MCP | `examples/sdk/11-sessions.ts` … `14-codemode-mcp.ts` |
| 扩展怎么写（`examples/extensions/` 下 70 个顶层 `.ts` 示例 + 8 个子目录，按生命周期、工具、界面等分类） | `examples/extensions/README.md` 的分类表 |

服务端最值得读的几个扩展示例：`permission-gate.ts`（危险命令确认）、`protected-paths.ts`（保护路径）、`project-trust.ts`、`dynamic-tools.ts`、`tool-override.ts`（覆盖内置工具加访问控制）、`input-transform.ts`、`custom-compaction.ts`、`subagent/`、`bash-spawn-hook.ts`（改写传给 shell 的环境变量）、`shutdown-command.ts`、`structured-output.ts`（用工具调用结束运行并返回结构化结果）。

计数口径（在安装包的 `examples/extensions/` 下执行）：

```bash
ls -1 | wc -l                                             # 79 个顶层条目
find . -maxdepth 1 -mindepth 1 -name '*.ts' -type f | wc -l  # 70 个顶层 .ts 示例
find . -maxdepth 1 -mindepth 1 -type d | wc -l            # 8 个子目录
```

79 = 70 个 `.ts` + `README.md` + 8 个子目录；不要把 79 当成“79 个示例”。

### "X 是什么"：文档

| 主题 | `docs/` 下的文件 |
|---|---|
| SDK 与整体机制 | `sdk.md`、`how-pi-works.md`、`message-types.md` |
| 安全与环境 | `security.md`、`environment-variables.md`、`containerization.md` |
| 模型与凭据 | `providers.md`、`models.md`、`models-configuration.md`、`custom-provider.md`、`virtual-models.md` |
| 资源与扩展 | `extensions.md`（最长的一份文档，按需检索）、`skills.md`、`prompt-templates.md`、`slash-commands.md`、`packages.md`、`mcp.md` |
| 会话与输出 | `sessions.md`、`session-format.md`、`json.md`、`rpc.md`、`rpc-commands.md`、`rpc-extension-ui.md` |
| 配置 | `settings.md`、`configuration.md` |
| 终端专属（嵌入一般用不到） | `tui.md`、`terminal-setup.md`、`keybindings.md`、`themes.md`、`tmux.md`、`termux.md`、`windows.md`、`shell-aliases.md` |

`schemas/` 下有机器可读的配置结构：`settings.schema.json`、`models.schema.json`、`mcp.schema.json`。想知道"设置项到底有哪些"，直接读它比读文档准。

### "有没有这个符号、类型是什么"：类型声明

| 主题 | 文件 |
|---|---|
| 包的主入口导出了什么 | `dist/index.d.ts` |
| `createAgentSession` 的选项 | `dist/core/sdk.d.ts` |
| `AgentSession` 的全部成员与会话事件 | `dist/core/agent-session.d.ts` |
| `AgentSessionRuntime` | `dist/core/agent-session-runtime.d.ts` |
| 扩展 API、全部扩展事件、处理器上下文、工具定义、暴露方式 | `dist/core/extensions/types.d.ts` |
| 扩展的加载与派发 | `dist/core/extensions/loader.d.ts`、`runner.d.ts` |
| 模型与凭据 | `dist/core/model-runtime.d.ts`、`model-registry.d.ts`、`auth-storage.d.ts`；`pi-ai/dist/types.d.ts`、`models.d.ts`、`auth/*.d.ts` |
| 兼容协议的实现 | `pi-ai/dist/api/*.d.ts`（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 等） |
| 资源加载与提示词装配 | `dist/core/resource-loader.d.ts`、`system-prompt.d.ts`、`skills.d.ts`、`prompt-templates.d.ts` |
| 会话存储 | `dist/core/session-manager.d.ts` |
| 设置 | `dist/core/settings-manager.d.ts`、`settings-schema.d.ts`、`settings-defaults.d.ts` |
| 内置工具 | `dist/core/tools/` 下的 `index.d.ts`、`read.d.ts`、`bash.d.ts`、`edit.d.ts`、`write.d.ts`、`grep.d.ts`、`find.d.ts`、`ls.d.ts`、`powershell.d.ts` |
| 压缩 | `dist/core/compaction/*.d.ts` |
| RPC 与其它运行模式 | `dist/modes/index.d.ts`、`print-mode.d.ts`、`json-event.d.ts`、`rpc/rpc-client.d.ts`、`rpc/rpc-types.d.ts` |
| agent 循环 | `pi-agent-core/dist/agent.d.ts`、`agent-loop.d.ts`、`types.d.ts` |
| 测试用 provider | `pi-ai/dist/providers/faux.d.ts` |

### "为什么是这样"：实现

同名 `.js` 文件就是实际运行的代码，ES2024 输出，可读。需要跨文件追逻辑时，官方源码仓库里对应版本的 `packages/coding-agent/src/` 保留原始 TypeScript，但那是另一份资料，先确认它的版本标签与你安装的一致。

## 检索配方

```bash
# 某个符号是不是从包的主入口导出
grep -n "setActiveToolsByName" node_modules/@earendil-works/pi-coding-agent/dist/index.d.ts

# 某个选项类型的完整字段
grep -n "export interface CreateAgentSessionOptions" -A 60 node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.d.ts

# 官方示例里谁用了某个 API（只搜 .ts，避开二进制）
grep -rln --include="*.ts" "bindExtensions" node_modules/@earendil-works/pi-coding-agent/examples

# 某个行为在变更记录里是哪个版本改的
grep -n -i "bindExtensions" node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md
```

类型回答不了的问题（"运行时到底发不发这个事件"），用一段十行的探针脚本去问包本身：照 `validation/src/kit.ts` 的写法，用 faux provider 建一个会话，订阅事件，打印出来。不要靠推断。

## 找不到的时候

1. **它可能是 CLI 专属能力**。内置扩展、斜杠命令、终端界面都在 `dist/extensions/`、`dist/modes/` 里，SDK 会话默认不带。
2. **它可能在你的版本里还不存在，或已被改名**。在 `CHANGELOG.md` 里搜关键词。
3. **它可能没有从包的主入口导出**。有些内部声明的类型（例如若干错误类）不在 `dist/index.d.ts` 里，不能用 `instanceof` 判断，改用 `error.name`。
4. **它可能确实不存在**。用探针脚本确认后，如实告诉使用者"这个版本没有这个能力"，并给出最接近的替代做法。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 照 `.d.ts` 注释里的示例写，编译报 TS2305 | 注释示例过时 | 以类型签名为准；示例只用来看思路 |
| 照 `examples/sdk/README.md` 填选项，行为不符 | 该表的默认值与缺省项滞后 | 读 `dist/core/sdk.d.ts` 与 `settings-defaults.d.ts` |
| `grep` 输出刷屏乱码 | 匹配到了 `examples/extensions/doom-overlay/` 下的 wasm 二进制 | 加 `--include="*.ts"` 或 `--include="*.d.ts"` |
| 在 `.d.ts` 里找不到某个只在文档里提到的选项 | 文档领先于发布版本，或该选项属于 CLI | 核对版本；查 `CHANGELOG.md` |
| 声明文件里的导入路径带 `.ts` 后缀，照抄后自己的工程报错 | 包用 `allowImportingTsExtensions` 构建，你的工程未必开启 | 你自己的导入按你的 tsconfig 写 |
| 网上查到的写法在本地跑不通 | 网页对应的是更新的版本 | 只以本地安装包为准 |

## 相关

- 版本不一致时的处理：[SKILL.md](../SKILL.md) 的"版本协议" ｜ 要更新本 skill：[skill-maintenance.md](skill-maintenance.md)
- 过期先验对照：[migration-0x-to-1x.md](migration-0x-to-1x.md) ｜ 按症状排查：[pitfalls.md](pitfalls.md)
