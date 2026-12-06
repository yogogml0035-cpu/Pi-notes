# 踩坑总表

> 适用 1.8.0 ｜ 何时读：遇到了报错或"没生效"却不知道该读哪篇；按你看到的现象在这里找到入口 ｜ 核对来源：每条指向的文件（事实依据与完整解法都在那个文件里，本表只做索引）

## 目标与常见误区

这是一份按**症状**检索的索引，不是全集：每个场景文件的"踩坑"一节才是该主题的完整列表，这里收的是跨主题最常撞到的那些。

查表之前先知道三件事，它们能解释一大半"静默无效"：

- **多数接线失败不报错，类型错误则相反。** 通道用错、组件没绑定、选项没生效，表现都是"什么都没发生"。先查有没有漏掉显式的启动步骤（`reload()`、`bindExtensions()`、传 `model`）。而在事件分支里写错类型（例如在 `session.subscribe` 里判断 `event.type === "tool_call"`）是编译错误，不会静默通过（[04](sdk_doc/04-events.md)）。
- **默认值是为本机单人 CLI 准备的。** 服务端上的怪现象，先对照 [SKILL.md](../SKILL.md) 的"二开起步检查清单"。
- **你的记忆可能来自 0.x。** 写法"看起来对"却跑不通时，查 [migration-0x-to-1x.md](migration-0x-to-1x.md)。

## 踩坑

### 环境与编译

| 症状 | 根因 | 详见 |
|---|---|---|
| `require()` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 包是 ESM-only | [A01](scenarios/A01-minimal-startup.md) |
| pnpm 下 `Cannot find package 'typebox'`（或 `@earendil-works/pi-ai`） | 它是 pi 的传递依赖，不是你的直接依赖 | [A01](scenarios/A01-minimal-startup.md) |
| `pi-ai/dist/providers/*.models.d.ts` 报 TS1543 | `NodeNext` 下检查了依赖包的 JSON 导入 | [A01](scenarios/A01-minimal-startup.md) |
| 升级 TypeScript 7 后报 TS5108 | `node10` 模块解析已被移除 | [A01](scenarios/A01-minimal-startup.md) |
| `Generic type 'Model<TApi>' requires 1 type argument(s)` | `Model` 是泛型，不能裸写 | [A01](scenarios/A01-minimal-startup.md) |
| `import { getModel } from "@earendil-works/pi-ai"` 报 TS2305 | 主入口不导出它 | [05](sdk_doc/05-model-runtime.md) |
| `import { Type } from "@earendil-works/pi-ai"` 在宿主工程报 TS2305 | 主入口不再导出 TypeBox | [E02](scenarios/E02-extension-basics.md) |
| 从 `@earendil-works/pi-coding-agent` 导入 `Tool` 类型失败 | `Tool` 来自 pi-ai | [06](sdk_doc/06-tools.md) |
| 同一进程里出现两套 pi 的类型 | 各包版本不一致 | [项目结构](project-structure.md) |
| Node 直接运行 `.ts` 报语法错误 | 用了枚举等不可擦除语法 | [项目结构](project-structure.md) |
| 照 `.d.ts` 注释里的示例写，编译不过 | 注释示例过时 | [源码兜底](source-fallback.md) |

### 启动与选模

| 症状 | 根因 | 详见 |
|---|---|---|
| `prompt()` 报 "No API key found for the selected model."，但 `session.model` 有值 | 自动选模没选到，会话跑在占位模型上 | [A01](scenarios/A01-minimal-startup.md)、[A02](scenarios/A02-model-selection.md) |
| `setModel()` 抛 `No API key for provider/id` | provider 没有凭据 | [A02](scenarios/A02-model-selection.md) |
| 推理档位设了不生效 | 按模型能力静默截断 | [A02](scenarios/A02-model-selection.md) |
| `getAvailable()` / `hasConfiguredAuth()` 刚启动时是空或旧值 | 可用性检查是异步的 | [05](sdk_doc/05-model-runtime.md)、[B03](scenarios/B03-available-models.md) |
| `getAvailable(provider)` 调完，`getAvailableSnapshot()` 没变 | 带参数的调用不更新全局快照 | [B03](scenarios/B03-available-models.md) |
| `ModelRuntime.create()` 在磁盘上生成了一个 `auth.json` | `authPath` 缺省指向 agent 目录 | [B01](scenarios/B01-auth-config.md) |
| 写成 `$ENV_NAME` 的密钥在变量缺失时被拒绝 | 不回退到其它来源 | [B01](scenarios/B01-auth-config.md) |
| 用 `getAuth() === undefined` 判断有没有凭据，解析失败时却抛了异常 | 存储凭据存在但解析不了时它 reject，不返回 `undefined` | [05](sdk_doc/05-model-runtime.md)、[B01](scenarios/B01-auth-config.md) |
| `auth.json` 是空的，会话却发得出请求 | 环境变量里的密钥对运行时可见 | [B01](scenarios/B01-auth-config.md)、[服务端接入](server-integration.md) |
| `registerProvider()` 的模型条目报错 | 自定义 provider 带 `models` 时缺 `baseUrl`；`name` 可省略，默认用 providerId | [H02](scenarios/H02-custom-provider.md) |

### 扩展没生效

| 症状 | 根因 | 详见 |
|---|---|---|
| 扩展里的 `session_start` 没执行、扩展注册的工具不存在 | 没调用 `bindExtensions()` | [A01](scenarios/A01-minimal-startup.md)、[E02](scenarios/E02-extension-basics.md) |
| 资源加载器的 getter 全部返回空 | 自建的 loader 没 `reload()` | [A01](scenarios/A01-minimal-startup.md) |
| 扩展抛了异常，什么日志都没有 | 没有绑定 `onError` | [E02](scenarios/E02-extension-basics.md) |
| 在 `session.subscribe` 里永远收不到 `tool_call` / `input` / `context` | 这些事件只在扩展通道派发 | [04](sdk_doc/04-events.md) |
| 设了 `noExtensions: true`，某个扩展仍在运行 | 它来自 `additionalExtensionPaths` | [A06](scenarios/A06-load-extensions.md) |
| 给了 `builtin: true` 的内联工厂，却没加载 | 同时设了 `noExtensions: true` | [A06](scenarios/A06-load-extensions.md) |
| `Extension does not export a valid factory function` | 扩展文件必须 default 导出一个函数 | [A06](scenarios/A06-load-extensions.md) |
| 同名工具只有一个生效 | 先注册者优先 | [A06](scenarios/A06-load-extensions.md) |
| 新建 / 切换会话后扩展报 `stale`，或收不到事件 | 旧上下文与旧订阅已失效 | [F02](scenarios/F02-session-runtime.md) |
| reload 期间进来的 prompt 再也没有回答 | `reload()` 不是互斥锁，prompt 与扩展重建重叠 | [A06](scenarios/A06-load-extensions.md) |
| `dispose()` 之后连接、定时器、MCP 子进程还在 | `dispose()` 不派发 `session_shutdown` | [E02](scenarios/E02-extension-basics.md)、[H08](scenarios/H08-codemode-mcp.md) |
| 命令里调用 `pi.sendUserMessage()` 没效果 | 经 `prompt("/cmd")` 触发时被丢弃 | [E02](scenarios/E02-extension-basics.md) |
| 用户输入 `/xxx` 意外触发了命令或模板 | 斜杠开头的 prompt 会尝试匹配 | [E02](scenarios/E02-extension-basics.md)、[C02](scenarios/C02-prompt-templates.md) |
| `ctx.ui.confirm()` 永远返回 `false` | 无界面时是空实现 | [D04](scenarios/D04-confirm-destructive.md) |
| `session.getSystemPrompt is not a function` | 会话上是 `session.systemPrompt` 属性 | [A03](scenarios/A03-system-prompt.md) |
| SDK 会话里没有 MCP、codemode、tool_search | 它们是 CLI 装配的内置扩展 | [A06](scenarios/A06-load-extensions.md)、[H08](scenarios/H08-codemode-mcp.md) |
| 扩展处理器里做了慢 I/O，整轮对话变慢 | 处理器被逐个 `await` | [04](sdk_doc/04-events.md) |
| 在 `agent_settled` 里 `prompt()`，Promise 立刻 resolve 但没等到第二轮 | 运行被推迟到全部处理器结束之后 | [04](sdk_doc/04-events.md)、[E04](scenarios/E04-lifecycle-hooks.md) |

### 工具

| 症状 | 根因 | 详见 |
|---|---|---|
| 设了 `tools: []`，扩展工具也不见了 | 空数组表示不暴露任何工具 | [A04](scenarios/A04-tool-whitelist.md) |
| 白名单里没写 MCP，MCP 工具仍能被调用 | 没有 `mcp__` 条目时 MCP 工具照样注册，`codemode` / `deferred` 的仍可调用 | [06](sdk_doc/06-tools.md)、[A04](scenarios/A04-tool-whitelist.md) |
| `tools` 里放工具对象，类型报错 | `tools` 是名字数组；对象走 `customTools` 或扩展 | [A04](scenarios/A04-tool-whitelist.md)、[D01](scenarios/D01-custom-tool.md) |
| 抛 `Invalid tools option` | 普通名字与 `+name` / `-name` 混用 | [A04](scenarios/A04-tool-whitelist.md) |
| 嵌套调用报 `Tool X not found` | 目标工具不在白名单里，根本没注册 | [A04](scenarios/A04-tool-whitelist.md)、[D02](scenarios/D02-dynamic-tools.md) |
| `setActiveToolsByName(...)` 之后工具全没了 | 它是整体替换，不是增删 | [D02](scenarios/D02-dynamic-tools.md) |
| 注册了工具，模型却看不到 | `codemode` / `deferred` 默认不激活 | [D02](scenarios/D02-dynamic-tools.md) |
| 工具失败了，模型却当成成功继续 | 没有用 `isError` 或 `throw` | [D01](scenarios/D01-custom-tool.md) |
| 工具里的校验规则没生效 | 参数只按 JSON Schema 校验 | [D01](scenarios/D01-custom-tool.md)、[迁移](migration-0x-to-1x.md) |
| 模型传了字符串，工具收到数字 | JSON Schema 强转 | [D01](scenarios/D01-custom-tool.md) |
| `read` / `write` 读写到了工作目录之外 | 内置文件工具没有根目录限制 | [D06](scenarios/D06-protected-paths.md) |
| 路径守卫挡不住符号链接，或误放行同级目录 | 只 `resolve` 不 `realpath`、用 `startsWith` 比较 | [D06](scenarios/D06-protected-paths.md) |
| 给 `bash` 加了路径规则却没用 | `bash` 不受文件路径规则约束 | [D06](scenarios/D06-protected-paths.md) |
| `tool_result` 只返回 `content` 后 `structuredContent` 丢了 | 返回值是部分补丁 | [E01](scenarios/E01-tool-intercept.md) |
| MCP 工具不在模型的工具声明里 | 默认 `exposure: "codemode"` | [H08](scenarios/H08-codemode-mcp.md) |
| `tool_search` 一直返回 "No matching tools found." | 白名单把被搜索的工具挡在注册之外 | [H08](scenarios/H08-codemode-mcp.md) |
| 审批等待时整批工具调用都停住 | 挂起的审批挡住同批后续调用 | [D04](scenarios/D04-confirm-destructive.md) |

### 事件与完成信号

| 症状 | 根因 | 详见 |
|---|---|---|
| 把 `agent_end` 当完成，后面又冒出消息 | 之后还有重试、压缩、排队消息 | [04](sdk_doc/04-events.md) |
| 模型或网络出错，`prompt()` 却正常返回 | 错误是一条 `stopReason: "error"` 的消息 | [04](sdk_doc/04-events.md) |
| `message_update` 里拼不出完整消息 | 它只带增量 | [04](sdk_doc/04-events.md)、[E06](scenarios/E06-streaming-events.md) |
| `message_end` 里取到的条目 id 是上一条的 | 事件先于写入派发 | [04](sdk_doc/04-events.md) |
| 监听 `entry_appended` 做落库，普通消息一直没存进去 | 它只对扩展写入的条目触发 | [F01](scenarios/F01-session-persistence.md) |
| `abort()` 之后下一次请求带上了旧的插话 | 中止不清空排队消息 | [F04](scenarios/F04-abort-session.md) |
| `abort()` 迟迟不返回 | 有工具不响应中止信号 | [F04](scenarios/F04-abort-session.md) |
| 运行中调用 `prompt()` 被 reject | 运行中必须给 `streamingBehavior` | [F05](scenarios/F05-steer-session.md) |
| 出错后在 `session.messages` 里找不到那条错误消息 | 溢出恢复把它移出了投影，原始消息在会话条目里 | [H07](scenarios/H07-enterprise-interface.md)、[G02](scenarios/G02-custom-compaction.md) |
| 订阅回调抛了异常，`prompt()` 跟着 reject，后面的监听器也没收到事件 | 监听器同步调用且异常无人接 | [04](sdk_doc/04-events.md)、[服务端接入](server-integration.md) |
| 会话文件能打开，恢复出来的历史却少了 | 读取会跳过损坏的行，后续条目的 `parentId` 悬空 | [F01](scenarios/F01-session-persistence.md) |
| `prompt()` 抛 `EACCES` / `ENOSPC` / `EDQUOT` | 会话落盘失败，条目与叶子已回滚（后两种是故障注入验证的） | [F01](scenarios/F01-session-persistence.md) |
| 流式输出丢了开头几个字 | 订阅晚于 `prompt()` | [E06](scenarios/E06-streaming-events.md) |

### 提示词与上下文

| 症状 | 根因 | 详见 |
|---|---|---|
| 换了提示词，模型还是自称 pi | 只替换了 preamble | [A03](scenarios/A03-system-prompt.md) |
| 服务端提示词里出现了仓库的规则 | 上下文文件不受项目信任约束 | [C03](scenarios/C03-context-files.md)、[B04](scenarios/B04-project-trust.md) |
| 提示词里没有可用 skill 列表 | skills 节依赖已声明的 `read` 或 `bash` | [C01](scenarios/C01-custom-skill.md) |
| 设了 `noSkills: true` 仍有 skill | 显式路径与 override 不受它影响 | [C01](scenarios/C01-custom-skill.md) |
| `/skill:name` 被原样发给模型 | 名字不对、缺描述，或关闭了模板展开 | [C01](scenarios/C01-custom-skill.md) |
| 在 `context` 事件里改提示词或工具没效果 | 处理器只看到去掉系统消息的对话 | [G01](scenarios/G01-context-injection.md) |
| 在 `turn_start` / `agent_start` 里返回消息没效果 | 这两个处理器的返回值被忽略 | [G04](scenarios/G04-preload-context.md) |
| 每轮工具调用都重复为注入的上下文付费 | `context` 每个 provider 请求触发一次 | [G01](scenarios/G01-context-injection.md) |
| 关掉自动压缩后长会话直接报上下文超限 | 溢出恢复也被一并关掉 | [G02](scenarios/G02-custom-compaction.md) |
| `pi.appendEntry()` 写的内容模型看不到 | `custom` 条目不进入模型上下文 | [G01](scenarios/G01-context-injection.md)、[F01](scenarios/F01-session-persistence.md) |

### 会话

| 症状 | 根因 | 详见 |
|---|---|---|
| 会话文件写进了 `~/.pi/agent/sessions` | 没传 `sessionManager`，也没传临时 `agentDir` | [F01](scenarios/F01-session-persistence.md) |
| `sessionFile` 有值，文件却不存在 | 首条用户消息之后才落盘 | [F01](scenarios/F01-session-persistence.md) |
| 给 `session.agent.state.messages` 赋值后，下一次请求没变 | 历史以 `SessionManager` 为准 | [F05](scenarios/F05-steer-session.md)、[迁移](migration-0x-to-1x.md) |
| 对会话条目做穷尽 `switch`，类型报错 | 条目类型变多了 | [12](sdk_doc/12-session-manager.md)、[迁移](migration-0x-to-1x.md) |
| `newSession()` 把正在跑的那一轮中止了 | 替换前先中止 | [F02](scenarios/F02-session-runtime.md) |
| 扩展里 `ctx.newSession()` / `ctx.fork()` / `ctx.switchSession()` / `ctx.navigateTree()` 调了没反应，也不报错 | 宿主没在 `bindExtensions({ commandContextActions })` 里接入运行时，也没在每次替换后重新传入，这些方法是空操作 | [07](sdk_doc/07-extensions-api.md)、[F02](scenarios/F02-session-runtime.md)（六个方法的映射），或改成宿主直接调 `AgentSessionRuntime` |
| 用 `instanceof` 判断导入错误失败 | 错误类不从包主入口导出 | [03](sdk_doc/03-agent-session-runtime.md) |
| 导航会话树报 "Wait for the current response to finish" | 导航要求会话空闲 | [G03](scenarios/G03-auto-summarize.md) |

### 设置

| 症状 | 根因 | 详见 |
|---|---|---|
| 找不到 `settings.get(key)` / `set(key, value)` | 只有类型化的 getter / setter | [B02](scenarios/B02-settings.md)、[13](sdk_doc/13-settings-manager.md) |
| 用了内存设置，项目里的扩展还是被执行了 | `inMemory()` 默认同样信任 cwd | [B02](scenarios/B02-settings.md)、[B04](scenarios/B04-project-trust.md) |
| 服务端账单里有运行结束后的请求 | `cacheWarming` 默认 `"idle"` | [B02](scenarios/B02-settings.md) |
| `defaultTools` 改了，新会话的工具集没变；或 reload 后只多不少 | 新会话里显式的 `tools` 压过设置；`reload()` 只激活新增的名字，不移除已激活的 | [A04](scenarios/A04-tool-whitelist.md)、[A06](scenarios/A06-load-extensions.md) |
| `settings.json` 损坏后，设置改了却不落盘，`drainErrors()` 也是空的 | 解析错误只在加载时记录一次；之后的保存被静默跳过 | [13](sdk_doc/13-settings-manager.md) |
| `httpProxy` / `sessionDir` 设置不生效 | 它们只被 CLI 入口使用 | [13](sdk_doc/13-settings-manager.md)、[A05](scenarios/A05-custom-cwd.md) |

### 安全与服务端

| 症状 | 根因 | 详见 |
|---|---|---|
| 服务启动变慢、尝试联网，日志出现安装包的输出 | `reload()` 自动安装设置里声明的包 | [I01](scenarios/I01-pi-package.md) |
| 五个 `no*` 开关都设了，启动时仍在安装包 | 这些开关不控制设置里 `packages` 的安装 | [I01](scenarios/I01-pi-package.md) |
| 用户仓库里的 `.pi/extensions` 被当作代码执行了 | 项目信任默认开启 | [B04](scenarios/B04-project-trust.md) |
| `bash` 工具能 `echo` 出 API key | shell 继承宿主的全部环境变量 | [I04](scenarios/I04-sandbox.md) |
| 以为限制了 `cwd` 就限制了工具的访问范围 | `cwd` 只是相对路径的基准 | [A05](scenarios/A05-custom-cwd.md)、[D06](scenarios/D06-protected-paths.md) |
| 改了 `PI_CODING_AGENT_DIR`，别的会话的目录也跟着变 | 它是进程级的全局开关 | [A05](scenarios/A05-custom-cwd.md) |
| 部署后进程退不出去 | 扩展或 MCP 子进程还在 | [服务端接入](server-integration.md) |
| HTTP 请求超时后会话仍然忙 | 只断了连接，没有 `abort()` | [服务端接入](server-integration.md) |
| 两个请求同时打到一个会话，一个报错 | 一个会话同一时刻只能跑一轮 | [服务端接入](server-integration.md) |
| 租户之间用了同一个密钥 | 凭据挂在 `ModelRuntime` 上，是运行时级的状态 | [服务端接入](server-integration.md)、[B01](scenarios/B01-auth-config.md) |
| 内网网关报 `Stream ended without finish_reason` | 网关没返回结束原因 | [H07](scenarios/H07-enterprise-interface.md) |
| SDK 进程里 `HTTP_PROXY` 不生效 | 代理 dispatcher 只在 CLI / RPC 入口安装 | [H07](scenarios/H07-enterprise-interface.md) |
| `RpcClient` 报找不到 `dist/cli.js` | 默认路径相对于子进程的 cwd | [I04](scenarios/I04-sandbox.md) |

### 测试

| 症状 | 根因 | 详见 |
|---|---|---|
| assistant 消息报 `No more faux responses queued` | 回复队列用完了 | [H03](scenarios/H03-faux-provider.md) |
| 不传 `model` 时测试落到占位模型 | faux 的可用性检查还没完成 | [H03](scenarios/H03-faux-provider.md) |
| 测试跑完，本机 pi 的会话列表里多了记录 | 用了默认的持久化组件 | [项目结构](project-structure.md) |
| `refresh()` 在测试里联网 | 没有显式传 `allowNetwork: false` | [05](sdk_doc/05-model-runtime.md) |
| `pi.on("…", (e) => log.push(e))` 类型报错 | `push` 的返回值成了处理器返回值 | [E02](scenarios/E02-extension-basics.md) |
| 重启后续跑会话，provider 报工具调用缺结果，或模型重做已经做过的事 | 进程退出时工具还在运行，会话里留下没有工具结果的 assistant 消息 | [F01](scenarios/F01-session-persistence.md) |
| 模型反复调用工具，账单一直涨 | SDK 不限制一次运行的回合数 | [F04](scenarios/F04-abort-session.md) |
| 需要登录的 MCP 服务器连不上；租户之间共用同一份 MCP 登录 | OAuth 令牌按服务器名和 URL 存在进程级的 `getAgentDir()/mcp-auth.json` 里，同一进程的会话共用，会话自己的 `agentDir` 改不了它 | [H08](scenarios/H08-codemode-mcp.md) |

## 相关

- 入口与起步清单：[SKILL.md](../SKILL.md) ｜ 0.x 旧写法对照：[migration-0x-to-1x.md](migration-0x-to-1x.md)
- 查不到时去安装包里找：[source-fallback.md](source-fallback.md) ｜ 发现文档有误：[skill-maintenance.md](skill-maintenance.md)
