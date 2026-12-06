# validation — 支撑本 skill 结论的离线验证

本目录证明 skill 文档里的行为断言在真实包上成立。它不访问外部网络、不需要 API key：模型由 pi 自带的 faux provider 扮演，脚本按顺序返回预设回复；需要抓请求体的断言由测试自己在 `127.0.0.1` 上起一个网关；所有文件操作都发生在临时目录里。

## 跑起来

```bash
cd validation
npm install
npm run verify
```

需要 Node 22.19.0 或更高版本。`npm run verify` 依次执行三件事：

| 步骤 | 做什么 | 失败意味着 |
|---|---|---|
| `npm run check` | 用 TypeScript 7 严格模式编译 `src/` 与 `src/examples/` | 测试或示例引用的 API 在当前安装的包里不存在或签名不同 |
| `npm test` | 经 `run-tests.mjs` 用 Node 内置 test runner 执行全部 `src/*.test.ts`（串行，约 1 到 2 分钟）。HOME 指向一次性目录；跑完后那里只要多出文件、目录或符号链接就判失败，继承来的 `PI_CODING_AGENT_DIR` 会被先删掉。它还按文件对账：每个文件行首 `test(` 的个数，多于该文件实际报告了结果的顶层测试数就判失败，子测试不算数，别的文件的测试也补不上（一个文件一条测试都没跑、另一个文件的子测试把总数补够，曾经过得了关）；写全了标题的声明测试还必须都报告了结果——同一个文件里缩进的、循环生成的测试能把个数补平，补不上标题；点名却不存在、或行首一个 `test(` 都没有的文件，直接判失败。对账的数字由 `test-accounting.mjs` 报告：它是 `node --test` 的第二个 reporter，跑在执行测试文件的那个进程里、经管道交给启动器，测试文件写不到它（此前报告是临时目录里的一个文件，测试自己能改写）。在本平台上被跳过的测试（`test.skip(…)`、`test(…, { skip })`、`t.skip()`）不算失败，但每次运行都按名字列出来，写了原因的连原因一起列：它们证明不了任何事，而文档可能正引用它们；标了 `todo` 的测试（`test.todo(…)`、`{ todo: true }`、`t.todo()`）不算跑过，会让整次运行失败；`src/` 根下出现既不是测试、也不叫 `kit.ts` / `server-kit.ts` / `verify-docs-rules.ts` 的文件同样判失败 | 某条行为断言不再成立，对应文档需要改；某个测试往默认 agent 目录写了东西，需要给它显式传 `agentDir` / `authPath` / `modelRuntime`；或者有测试没跑（一个测试都没声明的文件、测试里调了 `process.exit()`、文件提前结束、声明了却走不到的测试、测试标了 `todo`）、点名的文件不存在、有文件永远不会被跑到 |
| `node verify-docs.mjs` | 抽取 skill 内全部 ```` ```ts ```` 代码块逐块编译，并检查内链与锚点、JSON 块、版本钉、文件模板、`SKILL.md` 的 frontmatter、被引用的测试是否存在（并列引用里的每一个标题都查：`测试 \`a\`、\`b\``，`测试 \`a\` 与 \`b\`` 也算并列）、带\"已验证 / 已确认 / 测试固定 / 已核验 / 经测试 / 实测过\"这类断言词的分句是否在同一分句里写出紧跟在"测试"二字后的测试标题（分句以 `。；！？\| ; ! ?` 结束；只有读者看得到的文字才算，两头都是：代码、围栏块、HTML 注释、标签的属性、`script` / `style` 的内部、链接地址与链接标题、图片不算断言，写在那里的标题也不算证据；`pre` 与 `textarea` 的文字、脚注定义读者看得到，照样算；读者看得到什么，由安装包自己钉住的 Markdown 解析器 `marked` 读出来；文档读进来时行尾统一成换行符，Windows 检出的副本校验结果相同；引号里的段落按正文读，要提到断言词本身就放进代码跨度；字里夹零宽字符、变体选择符这类默认可忽略的字符也照样算）、写到测试文件名的行是否同时给出测试标题且每个标题都属于该行点名的文件之一（文件名不带反引号、写在链接文字里、或只出现在链接目标里，同样算写到；写进注释或属性里的不算写到，标题却露在外面时同样报出来；例外只有三处，且只对这一条规则：模板的头行、说明校验器的三个元文件、迁移对照文档（`migration-0x-to-1x.md` 整篇））、测试文件的路径归一之后是否落在 `validation/src/` 下且文件存在（`./`、开头的 `../`、反斜杠分隔都认）、片段缺的名字是否同一篇文档里另一个块声明过（函数、类型、接口、import 在哪个块都行，`const` / `let` / `var` / `class` / `enum` 只认上面的块；参数缺类型注解时，它自己的注解里要出现别的块声明的类型，`Map<string, Shape>` 这样的泛型注解算在内）、印出的守卫与服务端代码是否等于测试夹具、示例里的隔离参数是否成套 | 文档里出现了编译不过的代码、缺的名字哪儿都没声明、`const` / `class` 声明在后面的块里或先用后声明的片段、断链或写坏的链接、过期版本号、不存在的测试名（并列引用里的也算）、没有测试标题的"已验证"、只写文件名、引用了别的文件里的标题或写错目录的行、与测试不一致的代码，或不符合模板的文件 |

只跑一部分：

```bash
node run-tests.mjs src/13-scenario-d.test.ts            # 一个测试文件（同样带 HOME 隔离）
node verify-docs.mjs ../references/pitfalls.md ../SKILL.md   # 只校验指定的文档
```

直接 `node --test src/<文件>` 也能跑，但不经过 HOME 隔离：某个测试一旦走了默认路径，写的就是你机器上真实的 `~/.pi/agent`。

启动器管不到的两件事：测试自己把 `HOME` 或 `PI_CODING_AGENT_DIR` 指到别处再往那里写；路径不是从 `os.homedir()` 得来的（例如 `os.userInfo().homedir`）。这两种情况只能靠写测试时自己守惯例。

## 测试文件

测试名就是一句行为断言。文档里紧跟在"测试"二字后面、用反引号引用的是测试标题，必须逐字存在，`verify-docs.mjs` 会检查；写了"已验证 / 已确认 / 测试固定"这类断言词的分句，必须在同一分句里写出紧跟在"测试"二字后、反引号里的测试标题，写到测试文件名的行也要给出属于该文件的标题，两条都由 `verify-docs.mjs` 检查（三处例外只属于后一条：模板头行、说明校验器的三个元文件、迁移对照文档（`migration-0x-to-1x.md` 整篇）；前一条只豁免三个元文件）；这几条规则本身是 `src/verify-docs-rules.ts` 里的纯函数，`src/35-verify-docs-rules.test.ts` 拿该拒和该放的文档喂给它们。脚本只能证明标题存在。被引用的测试是否真的证明了这句话，要读测试正文确认，不要只看测试名：一处引用只管它证明了的那半句，句子的另一半要么补一条测试，要么标"据源码"或"未实测"。

| 文件 | 覆盖 | 支撑的文档 |
|---|---|---|
| `src/kit.ts` | 公共夹具：临时 `agentDir`、faux provider、内存设置与内存会话、零环境发现 | — |
| `test-accounting.mjs` | `run-tests.mjs` 的对账员，作为 `node --test` 的第二个 reporter 加载：按测试文件报出报告了结果的顶层测试数与标题，以及被跳过、标了 `todo` 的测试 | `run-tests.mjs` |
| `src/server-kit.ts` | [服务端接入](../references/server-integration.md) 里印出的代码本体：隔离会话工厂、`removeSessionDir`（它认的是形状，不是出处：绝对路径、直接在临时目录下一级、名字以 `pi-session-` 开头、不是符号链接；别人的 `pi-session-*` 目录它也删，工厂自己只把建目录时记下的那个路径交给它）、带超时的 `runOnce`、`shutdown`、凭据范围断言。`verify-docs.mjs` 比对文档与这个文件 | 服务端接入 |
| `src/verify-docs-rules.ts` | `verify-docs.mjs` 里读文档的规则，写成纯函数：先用 `marked` 读出每一行读者看得到什么，再查断言词与测试标题、测试文件名与标题、片段能缺哪些名字。`marked` 在 `package.json` 里钉的是安装包自己钉住的那个版本 | — |
| `src/35-verify-docs-rules.test.ts` | 校验器自己的回归。必须被拒的绕过手法（历轮审查找到的）：ASCII 分号与竖线隔开的分句、断言词的同义词、字里夹的零宽字符与变体选择符、藏在注释 / 标签属性 / `script` / 链接标题里的标题、URL / 引号 / 链接地址里的注释开头、代码跨度里的注释结尾、汉字后面的撇号、引号里的断言、注释 / 字符串 / 正则字面量 / `if (…) /re/` 里 / 嵌套作用域里的"声明"、注释里的伪注解、后面块里才声明的值、两个文件名配第三个文件的标题、不带反引号的错目录、不存在的测试文件、只写在注释里的文件名、只给链接目标的指针、`与` / `和` 连接却少核对的引用。必须放行的诚实写法：解构的默认值与计算键、`Map<string, Shape>` 这样的泛型注解、带 `$` 的类型名、`a.return / 2` 与 `count++ / 2` 里的除号、带 info 串的围栏、`./` 与 `../` 开头的测试文件路径、反斜杠分隔的路径、引号里的文件名、代码跨度里提到的断言词、链接文字里的标题。另外单独断言读者看得到什么：注释、属性、`script`、链接地址、图片、自动链接、强调符号不在读者眼前，块引用与嵌套列表里的围栏仍是代码块，没闭合的围栏报错；另外几种要读得对：带 Windows 行尾的文档、以三个反引号开头的缩进代码块（它是代码块，不是没闭合的围栏）、以换行结尾的块不吃下一个块的引用标记、`pre` 与 `textarea` 里的文字和脚注定义要读而 `script` 与 `style` 里的不读、列表项与引用里围栏之后的正文要读而第二个围栏也是代码块、带断言词却没有标题的指针句与冒充模板头行的正文要拒；`if (…) /re/`、`;` 与 `export default` 后面的正则字面量里的"声明"都不算；`验证了` / `确认过` / `有测试` 是断言词而 `没有测试` 不是；链接目标按它所在的那一行算，徽章链接与引用式链接也算，注释里的链接不算 | — |
| `src/fixtures/protected-paths.ts` | D06 的路径守卫。测试导入的就是文档印出的那份，`verify-docs.mjs` 比对两者 | D06 |
| `src/fixtures/redact-tool-result.ts` | E01 模式二的脱敏处理器，同上 | E01 |
| `src/fixtures/stream-bridge.ts` | E06 的流式桥接 `attachStream` 与重连快照 `replay`，同上 | E06 |
| `src/fixtures/unhandled-subscriber.ts` | 子进程脚本：订阅者返回 rejected Promise 时进程会收到 `unhandledRejection` | 04、服务端接入 |
| `src/fixtures/async-send.ts` | 子进程脚本：宿主把 `send` 写成 `async` 函数、它返回的 Promise 被拒绝时，桥接接不住，成为一次 unhandled rejection | E06 |
| `src/fixtures/runner/` | 两个假测试文件（`leaky` 与 `clean`），只经 `run-tests.mjs` 启动：前者往默认 agent 目录写文件并留一个指向沙箱外的符号链接，后者什么都不写。`30-server-hardening.test.ts` 用它们回归启动器本身 | `run-tests.mjs` |
| `src/01-session.test.ts` | 创建默认值、`bindExtensions`、运行事件序列、模型错误、运行中输入、`dispose` | A01、A02、02、04 |
| `src/02-tools.test.ts` | 工具失败上报、`tool_call` 拦截与改参（含处理器返回的 `{ input }` 不生效）、嵌套调用与暴露方式、运行时改工具 | A04、D01、D02、E01 |
| `src/03-hooks.test.ts` | 无界面时的 `ctx.ui`、宿主自定义 UI、系统提示词分节、`before_agent_start`、`context`、`input` | A03、D04、E04、E05 |
| `src/04-sessions.test.ts` | 落盘时机、条目往返恢复、`message_end` 时序、`entry_appended` 范围、`AgentSessionRuntime` | F01、F02、12 |
| `src/05-events.test.ts` | 两条通道的事件集合（类型层面）、派发顺序、结束信号 | 04、E06 |
| `src/06-tool-selection.test.ts` | `tools` / `noTools` / `excludeTools` 的选择规则，含 `+name` / `-name` 列表、带 `*` 的修饰符、`codemode` 的替换与追加 | A04、06、H08 |
| `src/07-extensions.test.ts` | 扩展工厂、`session_start`、`session_shutdown`、命令与消息、`reload()` 后的失效 | E02、A06 |
| `src/08-agent-core.test.ts` | `pi-agent-core` 的 `Agent`：订阅者被等待、没有 `agent_settled`、历史在 `state.messages` | 架构选型 |
| `src/09-migration.test.ts` | 0.x 旧写法在当前版本的表现：`state.messages` 赋值、JSON Schema 强转、`finishTurn`、`appendContextEdit` | 迁移对照 |
| `src/10-scenario-a.test.ts` | 选模与档位、提示词分节、工具白名单与 `customTools`、`cwd` 的影响、扩展装载与冲突 | A02–A06 |
| `src/11-scenario-b.test.ts` | 凭据来源、`auth.json`、设置默认值与层叠、模型目录、项目信任 | B01–B04、05、13 |
| `src/12-scenario-c.test.ts` | skill 的发现与提示词呈现、模板展开、上下文文件 | C01–C03 |
| `src/13-scenario-d.test.ts` | 自定义工具的参数与信号、暴露方式、审批的三种做法、路径越界与护栏 | D01、D02、D04、D06 |
| `src/14-scenario-e.test.ts` | 工具拦截与结果替换、`turn_end` / `agent_before_settle` 边界、输入变换、流式桥接（导入文档印出的夹具：脱敏之前到达的事件、`send` 抛异常与 `onSendError` 抛异常、异步 `send` 的 rejection、嵌套调用的 `parentToolCallId`、重连快照与实时流一致、快照里的思考内容） | E01、E04–E06 |
| `src/15-scenario-f.test.ts` | JSONL 落盘、分支、运行时替换、中止与队列、steering 与 follow-up 的投递时机、六个命令上下文方法在每次替换后的接线（空操作过不去的断言）、内存会话 `switchSession()` 之后的目录去向 | F01、F02、F04、F05 |
| `src/16-scenario-g.test.ts` | `context` 的触发次数、压缩的采用与取消、分支摘要、预加载的可行钩子 | G01–G04 |
| `src/17-scenario-h1.test.ts` | 手动组装、本地 HTTP 网关上的兼容协议、网关缺字段时的表现 | H01、H02、H07 |
| `src/18-scenario-h2.test.ts` | faux provider 的行为、多会话与子会话、codemode、tool_search、MCP（假传输与本地子进程；`noTools` 与空 `tools` 对五种暴露方式的 MCP 工具的影响，每种先证明不受限时它会注册） | H03、H06、H08 |
| `src/19-scenario-i.test.ts` | pi 包的装载与自动安装、`bash` 的环境变量、隔离会话工厂、RPC 的导出 | I01、I04 |
| `src/20-sdk-session.test.ts` | `createAgentSession` 的默认行为、`prompt` 的排队与运行中的两个例外、推理档位变化时的事件、`exportToJsonl` 的默认路径、`AgentSessionRuntime` 的替换与导入（后缀、`MissingSessionCwdError`）、不接 `commandContextActions` 时命令上下文的方法是空操作、恢复的会话模型不可用时的回退文案 | 01、02、03、07 |
| `src/21-sdk-model-tools.test.ts` | `ModelRuntime` 的创建与注册、工具暴露方式、内置工具的路径行为 | 05、06 |
| `src/22-sdk-ext-loader.test.ts` | 资源加载器的 26 个选项、`reload()` 之前各 getter 为空、内联扩展的几种形态、目录的加载方式与加载顺序、覆盖回调、无界面 UI | 07、08、A06 |
| `src/23-sdk-storage-settings.test.ts` | 会话头与条目、分支与上下文投影、设置默认值、层叠、写回与损坏文件 | 12、13 |
| `src/24-server-integration.test.ts` | 共享 `ModelRuntime` 的并发隔离会话、`dispose()` 对扩展的通知、`runOnce` 的超时与中止 | 服务端接入 |
| `src/25-reconciliation.test.ts` | 不同小组结论相反处的裁定：faux 可用性的时机、`builtin: true` 的内联工厂、默认会话目录、agent 目录环境变量、`inMemory` 的 `cwd` 来源 | A02、A06、H03、F01 |
| `src/26-runtime-edge-cases.test.ts` | `abort()` 的覆盖范围、`reload()` 的两条拒绝文案与互斥、`dispose()` 后复用、`steer()` 与 `prompt(streamingBehavior)` 的差异、`SessionManager.create` 的目录来源与显式目录在 `newSession()` / `fork()` 之后保留 | 02、F02、F04、A06 |
| `src/27-storage-compaction.test.ts` | 会话 JSONL 的损坏与落盘失败（只读文件，以及注入的 `ENOSPC` / `EDQUOT`）、`SessionManager.create` 的默认目录与 `cwd` 写法、自定义压缩的 `firstKeptEntryId`、分支摘要进行中 `isCompacting` 为真而 `session_before_compact` 不派发 | F01、G02、12、A05 |
| `src/28-tools-edge-cases.test.ts` | 工具名与 schema 的校验边界、`noTools`、MCP 工具在白名单下的表现、`bash` 的输出与 PATH（含 bin 目录已在 PATH 上的情形）、硬链接与 TOCTOU、路径守卫（符号链接、悬空链接、链接循环、消失的工作目录、守卫前后的参数改写、取值器、继承来的路径，以及它分不出诱饵 `event.input` 的边界）与脱敏处理器 | 06、A04、D06、E01、I04 |
| `src/29-resources-settings.test.ts` | 资源加载器与设置管理的边界：`builtin:`、上下文文件候选顺序、模板的覆盖与 `resources_discover`、`getAuth()` 的 reject、`getWarnings()`、解析错误只记一次、`sendMessage` 的 `nextTurn`、`registerProvider` 的必需字段 | 05、08、13、B01、C02、G01 |
| `src/30-server-hardening.test.ts` | 服务端加固：订阅者在各事件上抛错的后果、`runOnce` 在每个窗口的超时（推迟的文本启动即中止，先 `dispose()` 也一样，被 `input` 处理器扣住时同样；`agent_start` 窗口到点立刻中止而 `before_agent_start` 窗口不中止，后一种留下的待命在 `prompt()` 被拒绝时撤掉；结算处理器启动的压缩不被碰；已 `dispose()` 的会话）、不是 `runOnce` 发出的推迟文本拦不住、顶层扩展命令、`input` 处理器接走文本时 `prompt()` 要等它返回、`prompt()` 的拒绝被拖晚时的表现、每次调用释放它自己建立的订阅（扣住文本的处理器永不返回时按设计保留守卫）、`removeSessionDir` 的出身校验（尾斜杠的符号链接、`..` 穿过符号链接的写法、核对之后才被换成符号链接的目录）、不响应中止的工具、初始化失败后的拆除、退出的预算与不留计时器（含 `runOnce` 自己的）、运行中 `prompt()` 的例外、包安装与环境凭据（含 Google ADC 的两条路径）、启动器自身的回归（含 `todo` 与平台跳过）、`message_end` 的返回形状 | 服务端接入、04、I01、01、03、F04 |
| `src/31-provider-compat.test.ts` | OpenAI 兼容请求的实际字段与 compat 开关（本机 loopback 网关抓请求体）、HTTP 200 非 SSE 响应、工具历史形状、provider 级与 agent 级重试、`.lazy` 入口的原生 Provider | H02、H07 |
| `src/32-upgrade-baseline.test.ts` | 基线事实：安装包的版本、typebox 与 Node 版本要求、只能 `import` 不能 `require`、`SKILL.md` 里印出的 1.x 变更记录计数（从安装包的 `CHANGELOG.md` 统计） | `SKILL.md`、project-structure |
| `src/33-coverage-*.test.ts`（A1、A2、B、C1、C2） | 第二轮审查后逐句核对"已由验证测试确认"时补的测试：原先没有测试证明的每个分句各有一条，按文档区域分成五个文件；其中几条纠正了与源码不符的断言 | 01–04、07、08、12、13、A01–D06、E02–G04、H01–I01、architecture |
| `src/34-tool-result-redaction.test.ts` | E01 脱敏处理器的测试：密钥形态、`structuredContent`、嵌套调用的参数（`message_start` 时已是脱敏后的）、只删临时目录下符合 shell 输出命名的文件、`toJSON` 背后的密钥、BigInt 与循环引用在落盘会话里不再丢条目、读不了的 `details`、Map / Set / 二进制数据 / Symbol 键 / 取值器、第二次读取才给出密钥的取值器 / Proxy / `Date` 子类、属性名里的密钥、畸形内容块整条拒绝、图片块的 `data`、工具的 `usage` 对象、`structuredContent` 里 bash 的全文路径、全文路径出现在 `details` 别的字段时也被藏起、读不了的 `structuredContent` / `usage` / 嵌套调用记录不原样放行、记录被冻结或只读时原地替换不抛异常、`Date` 上的取值器一次也不读 | E01 |
| `src/examples/*.ts` | 可运行的完整示例，只编译不运行：`01-minimal-service-session.ts` 被 A01 引用（faux provider），`02-observe-events.ts` 是只观察、不转发的事件示例，被 E06 引用 | A01、E06 |

## 惯例

- 夹具永远用 `SettingsManager.inMemory({}, { projectTrusted: false })` 和全新的临时目录，所以测试不会读写 `~/.pi`。
- 删除只删自己刚创建的东西：测试里的 `rmSync` 只交给它上面几行用 `mkdtempSync` 得到的路径，启动器收尾时再核对一次路径确实是系统临时目录下自己建的那个。不要为了清理去写 `rm -rf "$变量"`：变量没赋上值或者指向别处时，它删掉的是整个主目录。
- 不传路径的组件会落到默认 agent 目录：`ModelRuntime.create()` 不传 `authPath`、`createAgentSessionServices()` 不传 `modelRuntime` 和 `agentDir`，都会在 `~/.pi/agent` 下创建 `auth.json` 与 `models-store.json`。测试里要么显式传，要么像 `30-server-hardening.test.ts` 那样临时把 `PI_CODING_AGENT_DIR` 指到临时目录并在 `finally` 里还原。
- 需要刷新模型目录时传 `refresh({ allowNetwork: false })`，不依赖环境里的 `PI_OFFLINE`。
- 改文档前先改测试名，让失败信息指向要改的那句话。
- 测试声明写在行首（`test(` 开头）：`run-tests.mjs` 按行首的 `test(` 数每个文件声明的条数，再与实际跑过的条数比对。放在 `src/` 根下的辅助文件只能叫 `kit.ts`、`server-kit.ts` 或 `verify-docs-rules.ts`，其余放进 `src/fixtures/`；`src/examples/` 里的示例只编译、不运行。
- 不用固定时长的睡眠去等一件应该发生的事，改成带截止时间的轮询；需要"稍后仍然没有发生"的负向断言才睡眠。一个测试里用了闸门（等待某个 Promise）时，`finally` 里也要放开它，否则前面的断言一失败，收尾就会等到提供方自己的超时。
- 一句"已由验证测试确认"只写测试真的证明了的分句；测试没覆盖的那一半，要么补一条测试，要么标"据源码"或"未实测"。测试名存在不等于它证明了这句话。
- 断言一条排序或"最前面"的声明时比较位置（`split(delimiter)[0]`），不要只断言`includes`。
- 文档里印出、并要求读者照抄的守卫或服务端代码，把本体放进 `src/fixtures/` 或 `src/server-kit.ts`，让测试导入它，并登记到 `verify-docs.mjs` 的 `PRINTED_FIXTURES`；否则读者抄到的和测试跑的会悄悄分叉。
- 依赖版本钉死在 `package.json`。升级基线时先在这里升级并跑绿，再改文档，流程见 [skill-maintenance.md](../references/skill-maintenance.md)。
