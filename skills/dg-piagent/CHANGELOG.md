# 变更记录

本文件记录 skill 自身的变化。pi 上游的变化及其对嵌入者的影响在 [references/migration-0x-to-1x.md](references/migration-0x-to-1x.md)。

## 1.8.0 基线重构

把一个核对到 0.83.0 的"pi 介绍 + API 对照"型 skill，重做成面向 **pi SDK 1.8.0 二次开发**的开发指导 skill：读者是 LLM agent，目标是让它写出与安装包一致的代码，并在架构与安全上做对决定。

### 什么变了

| 方面 | 之前 | 现在 |
|---|---|---|
| 基线 | 0.83.0 | 1.8.0（`@earendil-works/pi-coding-agent` / `pi-agent-core` / `pi-ai`） |
| 开篇 | 概念与快速上手 | 先覆盖 0.x 旧先验（60 秒校准），再给服务端起步清单 |
| 证据 | 文字对照，无机器校验 | ```` ```ts ```` 代码块逐块对真实包编译（片段与反例按"验证"一节的规则处理）；行为断言由 `validation/` 里的离线测试支撑，文档里的引用写测试标题 |
| 默认值 | 罗列 API | 逐项说明默认行为对服务端的后果与替换方式 |
| 事件 | 事件列表 | 两条通道的事件集合（12 / 11 / 29）、派发顺序、结束信号 |
| 安全 | 散落在各篇 | 起步清单、[服务端接入](references/server-integration.md)、[I04](references/scenarios/I04-sandbox.md) 集中说明信任、环境变量与隔离边界 |
| 维护 | 无流程 | [skill-maintenance.md](references/skill-maintenance.md)：对齐新版本的步骤与文件模板 |
| 审查 | 无 | 初稿之后由多个角色做对抗式审查，发现的问题先用测试固定再改文档，见下文"对抗式审查" |

### 新增的文件

`references/architecture.md`、`references/migration-0x-to-1x.md`、`references/pitfalls.md`、`references/server-integration.md`、`references/skill-maintenance.md`、`references/scenarios/H08-codemode-mcp.md`、本文件，以及整个 `validation/` 目录。

### 旧文件去向

场景文件的编号保留在文件名里，旧的链接按编号仍然能找到对应主题。

| 旧文件（0.83.0） | 新文件（1.8.0） |
|---|---|
| `SKILL.md` | 重写为路由页 |
| `references/project-structure.md`、`references/source-fallback.md` | 重写 |
| `sdk_doc/01-create-agent-session`、`02-agent-session`、`03-agent-session-runtime`、`04-events`、`06-tools`、`07-extensions-api`、`08-resource-loader`、`12-session-manager`、`13-settings-manager` | 同名文件，按 1.8.0 的类型声明重写 |
| `sdk_doc/05-auth-model-registry` | `sdk_doc/05-model-runtime`（入口换成 `ModelRuntime`） |
| `sdk_doc/09-skills`、`10-prompt-templates`、`11-context-files` | 并入场景 `C01-custom-skill`、`C02-prompt-templates`、`C03-context-files` |
| `sdk_doc/16-custom-provider` | `H02-custom-provider`，评估清单拆到 `H07-enterprise-interface` |
| `sdk_doc/18-compaction` | `G02-custom-compaction`、`G03-auto-summarize` |
| `sdk_doc/20-pi-package` | `I01-pi-package` |
| `sdk_doc/21-multi-agent` | `H06-multi-agent` |
| `sdk_doc/22-extension-recommender` | 取消。按意图路由已由 `SKILL.md` 的意图总表承担 |
| `scenarios/D05-tool-result-render` | 取消（终端界面专属）。一段说明留在 `E01-tool-intercept` |
| `scenarios/E06-streaming-transform`、`E11-sse-progress-streaming` | 合并为 `E06-streaming-events` |
| `scenarios/I02-distribute-extension`、`I03-extension-deps` | 并入 `I01-pi-package` |
| `scenarios/I05-subagent` | 并入 `H06-multi-agent` |
| 其余场景文件 | 同名重写 |

### 验证

`cd validation && npm install && npm run verify` 依次执行：

1. **类型检查**：用 TypeScript 7 严格模式编译全部测试源码。
2. **行为测试**：676 项，`node:test`，不访问外网、不花 token。模型由 pi 自带的 faux provider 扮演；OpenAI 兼容协议的断言走本机 loopback HTTP 网关，由测试抓取请求体。`npm test` 经 `run-tests.mjs` 运行：HOME 指向一次性目录，继承来的 `PI_CODING_AGENT_DIR` 先被删掉，测试跑完后沙箱里只要多出文件、目录或符号链接就判失败，所以套件不会读写运行机器上的 `~/.pi`；启动器自己有一条回归测试，另外它按文件对账——每个文件行首 `test(` 的个数，多于该文件实际报告了结果的顶层测试数就判失败，子测试不算数，别的文件补不上；写全了标题的声明测试还必须都报告了结果，同一个文件里缩进的、循环生成的测试补不上；数字由第二个 reporter 在执行测试的进程里经管道报出，测试文件写不到；点名的测试文件不存在、或 `src/` 的子目录里躺着永远跑不到的测试文件时直接失败；标了 `todo` 的测试会让整次运行失败，在本平台上被跳过的测试每次运行都按名字列出来（写了原因的连原因）；它收尾时只删除自己刚创建的那个沙箱目录，删之前核对路径。
3. **文档校验**：`verify-docs.mjs` 抽取全部 ```` ```ts ```` 代码块逐块编译（156 块：144 块完整示例、6 块片段、3 个编译器拦不住的反例、3 个必须报出指定错误码的反例；片段只允许缺同一篇文档里另一个代码块声明过的名字），并检查内链与锚点、JSON 块、版本钉、文件模板、`SKILL.md` 的 frontmatter、被引用的测试是否存在、带"已验证 / 已确认 / 测试固定 / 已核验 / 经测试"这类断言词的分句是否在同一分句里写出了完整的测试标题（只看读者看得到的文字，由安装包自己钉住的 Markdown 解析器 `marked` 读出，文档读进来时行尾统一成换行符）、写到测试文件名的行是否同时给出该文件里的标题、路径是否落在 `validation/src/` 下且文件存在、片段缺的名字是否同一篇文档里另一个块声明过且声明在上面、印出的守卫与服务端代码是否等于测试夹具（路径守卫、脱敏处理器、流式桥、服务端工具函数四份）、示例的隔离参数是否成套。

数字口径：测试数是 `validation/src/*.test.ts` 里 `test(...)` 的个数，代码块数取自 `verify-docs.mjs` 的输出行。改动测试或文档后，以重新运行的结果为准。

撰写过程中有过三处不同小组得出相反结论的地方，都由 `validation/src/25-reconciliation.test.ts` 的测试裁定，文档按测试结果修正：faux provider 的可用性是时机问题；`builtin: true` 的内联工厂默认加载、被 `noExtensions` 跳过；普通工具白名单不拦截 MCP 工具的注册。

### 第一性原理拆解

动手写第一份文档之前，先把任务拆到不能再拆的几条上。下面是当时工作笔记里的结论（2026-12-05），在这里留一份；后半部分是九轮审查之后对它们的修正。

- **本质问题**：一个带着 0.x 旧先验的 LLM，要在有限的上下文预算里写出与 1.8.0 安装包一致的代码，并在架构与安全上做对决定；而 pi 漂移很快（调研时查到 1.x 两个月发了 16 个版本），写下来的东西很快过期。
- **底层假设**（整个 skill 建立在它们上面，任何一条不成立都要重新设计）：
  1. 真相在本地：装好的包自带文档、示例与 `.d.ts`，它们比任何转述都准。
  2. 读者会照抄示例：印出来的代码等于生产代码，示例里的一行错误就是读者线上的一行错误。
  3. 没有机器校验的文字必然漂移：只有能被脚本反复证明的断言才值得写下来。
  4. 读者的旧记忆是最大的错误来源：先覆盖旧先验，再教新的。
- **目标**：读者按这份 skill 写出的代码与安装包一致；读者在被问到架构、安全、升级时做对决定。
- **约束**：基线 1.8.0，三个包同版本；Node ≥ 22.19.0；包只提供 ESM；中文；skill 的名字与路径不变；验证离线进行，不花 token。
- **由它们推出的设计原则**：
  - P1 先覆盖旧先验再教学（假设 4）。
  - P2 安装包的 `.d.ts` 与源码优先于 skill 正文（假设 1）。
  - P3 按决策路由，不按 API 罗列（第二个目标，加上上下文预算）。
  - P4 踩坑从三处系统推导：默认上下文的差异（CLI 的单用户 TUI 对宿主应用）、CHANGELOG 里的破坏性变更、社区的失败报告。
  - P5 不复述 `node_modules` 里已有的内容（上下文预算）。
  - P6 每段代码过编译器（假设 2）。
  - P7 渐进披露，零断链。
  - P8 版本纪律：钉版本，不装 latest。
- **八轮审查之后的修正**：
  - P6 从"每段代码过编译器"加强为"印出的代码就是测试跑的那份"。编译器拦不住运行期的缺陷：第二轮在服务端示例里找到的缺陷，每一段都能编译。
  - 假设 3 多了一层：校验器自己也会漂移。校验器里手写的规则每一轮都被找到新的绕过形态，所以凡是能用真实现的地方不再手写近似：读 Markdown 改用安装包自己钉住的解析器，缩进代码块与围栏由解析器自己标的 `codeBlockStyle` 区分，页面上的链接由解析器报出。
  - 新增一条，来自撰写过程中的一次事故：凡是递归删除，只删代码自己创建的那一种路径；校验与删除用同一个规范化后的路径；符号链接不删；校验本身要有测试，包括"尾斜杠的符号链接"和"核对之后才被换成符号链接"这两种形态。
  - 新增一条，来自变异测试：一条测试是否真的在守护某一行，要看把那一行改坏之后它会不会失败。改坏了没人失败的，要么补测试，要么说明它为什么与原代码等价。
  - 新增一条，来自审查本身：第七、八、九轮每一轮都在上一轮的修正里找到了新问题（第六轮的删除守卫、第七轮的 `settle` 与"最后一个换行"、第八轮为修备注改成的 `delete`）。修正本身也是新代码，同样要被审；而"再审一轮"的收益递减，轮数要事先封顶。这次做到第九轮才停，是因为封顶定晚了。

### 对抗式审查

初稿完成后，由七个角色分别审查（会话与运行时事实、扩展与工具事实、安全与服务端、消费者视角、边界条件、版本漂移、结构与导航），按各报告里带级别标记的小节统计共 124 条（必须修 10、应该修 55、备注 59）；修正之后又做了一轮针对修正本身的复审。下面是因此改掉的主要问题，每一条都先有测试、再改文字：

- **路径守卫可以被绕过**：原先的 `tool_call` 守卫只做 `resolve`，`file://` URL 与内置 `read` 的文件名回退都能绕过。守卫改写成复刻内置解析规则的版本，并写明硬链接、TOCTOU 与 `bash` 只有容器隔离能兜底（`validation/src/28-tools-edge-cases.test.ts`，[D06](references/scenarios/D06-protected-paths.md)）。
- **脱敏有旁路**：`bash` 截断时，未脱敏的全文还留在 `details.truncation.content` 与主机临时文件里。脱敏处理器现在同时处理这两处（[E01](references/scenarios/E01-tool-intercept.md)）。
- **取消、重载与销毁的边界写宽了**：`abort()` 只取消已经开始的运行；`reload()` 不是互斥锁；`dispose()` 之后复用会话会"能跑但不留痕"（`validation/src/26-runtime-edge-cases.test.ts`）。
- **五个 `no*` 开关不阻止包安装**：全部打开时 `reload()` 仍会为设置里声明的包执行安装器，服务端启动时可能联网装包（`validation/src/30-server-hardening.test.ts`，[I01](references/scenarios/I01-pi-package.md)）。
- **白名单之下 MCP 工具仍然可调用**：白名单里没有 `mcp__` 条目时它们照样注册，`codemode` / `deferred` 暴露的仍能被调用（[06](references/sdk_doc/06-tools.md)）。
- **会话文件比看上去脆弱**：读取会跳过损坏的行；落盘失败时条目回滚，错误以 `stopReason: "error"` 出现；自定义压缩返回的 `firstKeptEntryId` 不被校验（`validation/src/27-storage-compaction.test.ts`）。
- **订阅回调的异常会让 `prompt()` reject**，流式桥还会把带提示词分节的 system 消息发给前端。服务端文档补了加固后的 `runOnce` 与 `shutdown`，流式桥过滤 system 消息（[服务端接入](references/server-integration.md)、[E06](references/scenarios/E06-streaming-events.md)）。
- **文档印出的代码曾经不是测试跑的那份**：路径守卫、脱敏处理器、流式桥、服务端工具函数现在放在 `validation/src/fixtures/` 与 `src/server-kit.ts`，测试导入它们，`verify-docs.mjs` 比对文档与夹具。
- **验证套件自己往默认 agent 目录写过文件**：一个测试经默认 `ModelRuntime` 在 `~/.pi/agent` 下创建 `auth.json` 与 `models-store.json`。已改为显式传组件，并加了带 HOME 隔离的测试启动器 `run-tests.mjs`。
- **包内 README 的选项表与 `.d.ts` 不一致**（`thinkingLevel` 的默认值等）。速查以 `.d.ts` 与测试为准（`validation/src/29-resources-settings.test.ts`）。

#### 第二轮：针对修正的复审

第一轮修正落地后，再由三个角色分别审查（运行时与服务端、工具与安全、消费者视角与诚实性），共 66 条发现（必须修 16、应该修 24、备注 26），全部处理。这一轮暴露的问题比第一轮更靠近"示例代码本身会出事"：

- **服务端示例代码里的真实缺陷**（`validation/src/server-kit.ts`）：退出用的 `giveUpAfter()` 留下没清的计时器，进程被吊住一个宽限期；`runOnce()` 会把结算钩子启动的下一轮、或队列里上一轮残留消息的回答当成这次的结果，整批工具被终止时还把空串当成功返回；`shutdown()` 的实际最坏等待是两倍宽限期，最后的凭据写入没有上限；初始化失败后已创建的会话没有被拆除。以上都先写成失败的测试再改代码，[服务端接入](references/server-integration.md) 的代码块由脚本从夹具切出。
- **退出期间事件并没有停**：工具不响应中止信号时，`session_shutdown` 处理器执行期间运行事件照样到达。原文"扩展可以假定不会再有事件"已改，并补了测试。
- **路径守卫的四个绕过**：工作区经符号链接进入时 `../` 可以逃逸；悬空符号链接让 `write` 把文件建到区外；新建多级目录被误杀；工作目录消失时把真实路径回显给模型。守卫重写（`validation/src/fixtures/protected-paths.ts`，[D06](references/scenarios/D06-protected-paths.md)）。
- **脱敏与流式桥的旁路**：失败的工具结果没有脱敏；`tool_execution_update` 在 `tool_result` 之前就把 `bash` 的明文快照发给了前端；桥接把 `display: false` 的 custom 消息也转发了（[E01](references/scenarios/E01-tool-intercept.md)、[E06](references/scenarios/E06-streaming-events.md)）。
- **验证套件自己的两个漏洞**：启动器的隔离可以被继承的 `PI_CODING_AGENT_DIR`、符号链接绕过；在测试里再启动一次启动器时，它一条测试都不跑却报告成功。
- **与源码不符的断言**，逐条用测试纠正：`ctx.newSession()` 等命令上下文方法只有宿主接入 `commandContextActions` 才生效，否则是空操作；手动构造的 `AgentSession` 仍会登记内置工具并默认激活四个；`sendUserMessage()` 不是"总是发起一轮运行"；`$NAME` 缺失时 `prompt()` 在发请求前就拒绝，不是模型错误消息；Vertex 要 ADC 文件加项目、位置两个环境变量才算已配置；`exportToJsonl()` 省略路径时落在宿主进程的 `process.cwd()`，不是会话的 cwd。
- **"已验证"没有测试名**：文档里当时有 153 处"已由验证测试确认"（第二轮开始时的统计），其中 150 处没有写出测试名，抽查发现若干处测试只证明了半句话。处理办法是把每一处都换成它对应的测试名：没有测试的要么补测试（这一步新增 46 条），要么把没证明的那一半标成"据源码"或"未实测"；并给 `verify-docs.mjs` 加了规则，以后这种句子必须带测试名。需要说明的是，脚本只能证明测试名存在，"这条测试是否真的证明了这句话"靠逐条对照测试正文完成，没有再做第二遍独立复核。
- **消费者走不通的两条路**：A01 把"服务端骨架"说成"不依赖运行机器上的任何状态"，实际进程环境变量里的密钥仍然可见；唯一一份"自备密钥 + 每租户隔离"的完整示例（A05）没有从凭据和多租户入口链过去，而且它的标题"完整隔离"与启用的 `read` 工具不符。另有依赖模板漏了 `pi-agent-core`、三个不存在的 `dist/*.ts` 路径、缺少"升级后排查自己的项目"的步骤、`registerProvider()` 的报错根因写错。

#### 第三轮：对第二轮修正的复审，加上引用的逐句核对

第二轮修正之后，再由四个角色分别审查（服务端与运行时事实、引用与测试的对应、安全与凭据、消费者视角），共 98 条发现（必须修 11、应该修 43、备注 44），全部处理。这一轮多做了一件事：把文档里每一处测试引用拿出来，对照被引测试的正文，看它是否真的证明了那句话。

- **`runOnce()` 会把别的运行的结果当成这次的结果**（`validation/src/server-kit.ts`）。扩展在 `agent_settled` 派发期间调用 `runOnce()`，或两次调用撞上同一次派发时，SDK 会把这条 `prompt()` 推迟并立刻返回，旧实现等到的是别的运行的结果；扩展命令或输入处理器接管了这条输入时，旧实现把它当成超时。现在按事件追踪这次调用自己启动的那一轮，输入被接管时抛 `PromptNotStartedException`，超时时说明会话还能不能复用（`validation/src/30-server-hardening.test.ts`，[服务端接入](references/server-integration.md)）。
- **服务端示例的收尾缺陷**：并发调用 `dispose()` 会把扩展通知两遍，失败之后不能再试；`shutdown()` 遇到一个会话销毁时抛错就停下，其余会话不再关闭；SDK 自己登记的会话资源清理抛错时，`dispose()` 以 `AggregateError` 结束。都是先写成失败的测试再改代码。
- **`ctx.newSession()` 等六个命令上下文方法默认是空操作**：只有宿主在首次绑定和之后每次替换会话时都传入 `commandContextActions`，它们才接到运行时，文档里的运行时骨架原先漏传（[F02](references/scenarios/F02-session-runtime.md)、[07](references/sdk_doc/07-extensions-api.md)）。
- **`noTools` 让 `defaultTools` 设置失效，`defaultTools` 里的 `+name` 是追加**：设置 `noTools` 之后默认工具名是空集，`defaultTools` 被静默忽略（[A04](references/scenarios/A04-tool-whitelist.md)、[06](references/sdk_doc/06-tools.md)）。
- **脱敏处理器有四处漏**（[E01](references/scenarios/E01-tool-intercept.md)）：`details` 里有 BigInt 或循环引用时处理器抛异常，整个返回值被丢弃，明文照常进入模型上下文；只出现在 `structuredContent` 里的密钥没有处理；嵌套调用的参数记在父结果的 `nestedCalls` 上，`tool_result` 事件里看不到它；顶层是数组时被复制成对象。处理器重写，回归测试在 `validation/src/34-tool-result-redaction.test.ts`。流式桥也会把 `nestedCalls` 与工具的 `details` 原样发给前端，现在默认剥离（[E06](references/scenarios/E06-streaming-events.md)）。
- **路径守卫之后注册的 `tool_call` 处理器能改写它刚批准的路径**：文档写明守卫要最后注册，并加了测试（[D06](references/scenarios/D06-protected-paths.md)）。
- **凭据的两处事实**：Google Vertex 只凭 `GOOGLE_CLOUD_API_KEY` 就算已配置，或者 ADC 文件加项目、位置两个环境变量，ADC 文件单独不够；`getProviderAuthStatus()` 报告的来源能区分文件里的密钥与代码注入的密钥（[服务端接入](references/server-integration.md)、[A01](references/scenarios/A01-minimal-startup.md)）。
- **引用只证明了半句话**：全部引用都能解析到真实测试，但逐句对照后有十几处引用只证明了句子的后半句，前半句其实有测试却没有写进来；还有两处测试标题比正文强（一条叫 "between runs"，正文没有发起请求；一条叫 "supplies its own baseUrl"，正文只读了目录条目）。处理办法不变：能补测试的补测试，补不了的改措辞或标"据源码"。其中补上的两条测试值得单说：模型级的 `baseUrl` 确实会把请求发到那个地址；恢复的会话里记录的模型不可用时返回 `Could not restore model …`，但若同时没有任何可用模型，这条信息会被 "No models available…" 覆盖，恢复失败的原因不会出现在返回值里（[01](references/sdk_doc/01-create-agent-session.md)、[H02](references/scenarios/H02-custom-provider.md)）。
- **升级评估的范围写窄了**：原先让读者读"基线之后"的变更记录，项目版本低于基线时会漏掉中间的版本；改为读项目当前版本到目标版本之间的全部记录（[SKILL.md](SKILL.md)、[source-fallback.md](references/source-fallback.md)）。
- **`verify-docs.mjs` 的引用规则本身有漏洞**：只认字面的"已由验证测试确认"，同义的"已验证 / 已确认 / 由某个测试文件确认"等 65 行完全看不到；句子边界只认句号，"引用 A 分句、声明 B 分句"可以蒙混；只写测试文件名、或用省略号截断标题都算通过；一个先用后声明的代码块曾被当成"片段"放过。规则收紧为：带断言词的分句必须在同一分句里写出完整的测试标题，写到测试文件名的行必须同时给出标题，片段只能缺同一篇文档里另一个代码块声明过的名字。

#### 第四轮：对第三轮修正的再审

第三轮修正之后，再由四个角色分别审查（服务端示例与运行时、引用与测试的对应、安全夹具、消费者视角），范围只限第三轮改过的地方，共 78 条发现（必须修 10、应该修 32、备注 36），全部处理。这一轮找到了前三轮都没碰到的问题，其中一条是第三轮审查建议本身的错：

- **脱敏处理器还有四个洞**（[E01](references/scenarios/E01-tool-intercept.md)）。`details` 里的对象带 `toJSON()` 时，密钥只在它的返回值里：处理器看不到字符串就不出补丁，而会话落盘用的 `JSON.stringify` 会把它叫出来。第三轮按审查建议"原样保留"的 BigInt 与循环引用，会让持久会话落盘时抛错，整条 toolResult 条目静默消失，`prompt()` 照常 resolve。扩展可以占用内置工具名，一个叫 `bash` 的扩展工具能借 `details.fullOutputPath` 让处理器删掉任意主机文件。`text` 不是字符串的内容块让处理器整体抛错，排在后面的密钥块原样放行。处理器重写：副本必须能落盘，带不进 JSON 的值换成占位，原对象里有副本装不下的东西就用副本顶替；删除同时认路径；内容块的形状不认识就整条拒绝（`validation/src/34-tool-result-redaction.test.ts`）。
- **`dispose()` 拦不住被推迟的 prompt**。F04 与服务端文档写过"不想让它跑就 `dispose()`"，而 SDK 不清空推迟队列，`dispose()` 之后文本照常运行，连工具副作用都会发生。文档改正；`runOnce` 自己发出的文本在超时后一启动就被中止，并按期限落在哪个窗口分别处理：运行已经报告 `started` 且仍在进行就到点立刻 `abort()`（之前只在订阅者看到 `agent_start` 之后才中止），文本还没被报告 `started` 就等它启动（`validation/src/30-server-hardening.test.ts`，[服务端接入](references/server-integration.md)、[F04](references/scenarios/F04-abort-session.md)）。对 `server-kit.ts` 做的 14 种人为破坏（删 `clearTimeout`、先删目录再通知、失败后不拆除等）全部被测试抓住。
- **两条测试的断言是空的**。"替换会话后必须重新绑定"那条里，记录 `session_start` 的数组从未被写入，删掉重新绑定也照样通过；"六个命令上下文方法都生效"那条对 `waitForIdle` / `navigateTree` 的断言，与没接线时空操作的返回值一模一样。两条都改成空操作过不去的写法，并用故意破坏确认过（`04-sessions`、`15-scenario-f`）。补强时还带出一个文档里没有的坑：从内存会话 `switchSession()` 之后 `newSession()`，新会话写进全局默认目录 `~/.pi/agent/sessions`（[F02](references/scenarios/F02-session-runtime.md)）。
- **订阅者抛错的后果取决于事件**。文档说监听器抛错让 `prompt()` reject，这只在 assistant 消息的 `message_start` / `message_end` 上成立；在 `message_update` 或工具事件上，回复会变成一条像是模型出的错误。补了事件与后果的对照测试，流式桥自己接住 `send` 的异常，嵌套调用的信封带上 `parentToolCallId`（[E06](references/scenarios/E06-streaming-events.md)）。
- **路径守卫前面注册的处理器可以给 `path` 装取值器**：守卫读的时候是区内路径，工具读的时候是区外路径。守卫改为只接受普通的数据属性；同一条线上补了"`write` 在守卫之后被改参数会在区外建文件"的测试（[D06](references/scenarios/D06-protected-paths.md)）。
- **引用体系的最上层还有漏洞**。`prompt()` 的 resolve 时机在五篇文档里被写成"一律在 `agent_settled` 之后"；"所有 `setProject*` 都抛错"被 `setProjectTrusted` 反例；校验器只认字面的断言词，ASCII 分号可以隔开分句，片段可以从注释和字符串里"借"名字，跨块先用后声明被放过。校验器里读文档的规则抽成了 `validation/src/verify-docs-rules.ts`，第四轮找到的每种绕过手法都是一条回归测试（`validation/src/35-verify-docs-rules.test.ts`）。另外把 Google Vertex 的 ADC 默认路径放进了子进程测试，它不再是"未实测"。

#### 第五轮：对第四轮修正的再审

第四轮修正之后，再由三个角色分别审查（服务端示例与运行时、安全夹具、校验器与引用），范围只限第四轮改过的 47 个文件，共 67 条发现（必须修 14、应该修 23、备注 30；另有一条只关乎简报本身的元备注未计），全部处理。两轮下来有一条规律：每一轮修掉的东西都引入了新的问题，其中两条就是上一轮修正本身的错。

- **脱敏处理器"没发现要改的字符串"时放行原对象**（[E01](references/scenarios/E01-tool-intercept.md)）。工具返回的对象可以在第二次被读时给出别的东西：一个取值器第一次返回安全值、之后返回密钥；一个 Proxy 遍历时干净、按索引读时带出密钥；一个覆盖了 `toISOString` 的 `Date` 子类。密钥于是进了会话文件、`session.messages` 和两个订阅通道。处理器重写为**永远用自己亲手复制的副本顶替原值**：每个值只读一次，读到的存成数据属性；属性名也脱敏；`Date` 变成等时刻的新 `Date`；读 `content` 时抛错整条拒绝，处理器在任何输入下都不抛异常（`validation/src/34-tool-result-redaction.test.ts`）。
- **`dispose()` 之后"启动即中止"失效**。第四轮给 `runOnce` 加的保护依赖会话的事件通道，而文档让宿主在超时后 `dispose()` 会话，`dispose()` 恰好关掉这条通道：被推迟的文本于是照常发起一次付费的模型请求，请求里带的还是旧的会话投影。中止现在挂在 Agent 自己的事件上，销毁之后同样成立（`validation/src/30-server-hardening.test.ts`，[服务端接入](references/server-integration.md)、[F04](references/scenarios/F04-abort-session.md)）。同一轮里纠正了文档对超时窗口的描述：`before_agent_start` 还没返回时到点并不中止，要等 SDK 报告启动；结算处理器启动的压缩到点不被中止，错误里写明。对 `server-kit.ts` 的 24 种人为破坏（在第四轮的 14 种上加了"不挂在 Agent 上""到点中止别人的运行""不释放订阅""`runOnce` 不清计时器""不等 `prompt()` 的拒绝"等）全部被测试抓住。
- **校验器的规则 12 没修完**：带断言的指针句（"所有断言都成立的测试在某个测试文件里"）和"写两个文件名、引用第三个文件的标题"都还能通过。现在写到测试文件名的行必须给出属于该行点名文件的标题，不再有指针句豁免；另外堵上了零宽字符、成对引号里的整段提及、正则字面量里的花括号与注释符、解构的默认值与计算键、借用后面参数的类型注解；写坏的链接不再让校验器崩溃（`validation/src/35-verify-docs-rules.test.ts`）。测试启动器不再把标了 `todo` 的测试算作跑过。
- **路径守卫前面注册的处理器可以把 `event.input` 整个换成诱饵**，守卫检查诱饵，工具照旧用原始参数：`tool_call` 层分不出来，文档写明只能靠 `operations` 层或进程隔离，并有测试固定这个边界（[D06](references/scenarios/D06-protected-paths.md)）。取值器与继承来的路径现在对 `read` / `write` / `edit` 都有测试。
- **重连快照曾带着实时流从未发送的 bash 输出与摘要**（不经 `tool_result` 脱敏）。桥接改为只带会经 `message_end` 发出的消息；`onSendError` 自己抛的异常也被接住；异步 `send` 的 rejection 不在覆盖范围，文档写明（[E06](references/scenarios/E06-streaming-events.md)）。
- **措辞**：六处"文本被接走时立即 resolve"改为"不发起运行就 resolve，但仍要等接走它的处理器返回"；E06 里 `abort()` 的绝对句与"完成信号有两条等价路径"加了限定；MCP 工具在 `noTools` 与空 `tools` 下的注册表现补齐到五种暴露方式。

#### 第六轮：对第五轮修正的再审

第五轮修正之后，再由三个角色分别审查（脱敏与流式夹具、服务端示例与运行时、校验器与引用），范围只限第五轮改过的文件，共 56 条发现（必须修 5、应该修 22、备注 29），全部处理。收尾时又做了两件前五轮都没做的事，各自找到了问题：把变异测试扩到脱敏处理器，以及让校验器核对并列引用里的每一个标题。

- **工具的 `usage` 对象和 bash 写进 `structuredContent` 的全文路径没过脱敏**（[E01](references/scenarios/E01-tool-intercept.md)）。`usage` 出自工具之手，一个取值器就能让密钥进会话文件和两个订阅通道；输出超过 1 MB 时 bash 把已删的全文文件路径放进 `structuredContent`，codemode 调用方和 `tool_execution_end` 的订阅者读得到。处理器现在对 `usage` 也返回亲手复制的副本，把 `structuredContent` 里的这两个字段一并拿掉，全文路径出现在 `details` 别的字段里也换成占位；`Date` 上的取值器一次也不读；记录被冻结或只读时原地替换不抛异常，那条记录原样留下并写明；读不了的 `structuredContent` / `usage` / 嵌套调用记录不原样放行（`validation/src/34-tool-result-redaction.test.ts`）。顺带删掉了一条一字不差的重复测试。
- **`runOnce` 留在 Agent 上的待命中止会误伤下一次请求**（`validation/src/server-kit.ts`）。文本超时之后 SDK 才报告它启动、运行却在启动前失败时，待命的中止仍然上膛，下一次别的调用者的运行一启动就被中止。现在 `prompt()` 一 reject 就撤掉它（`validation/src/30-server-hardening.test.ts`，[服务端接入](references/server-integration.md)）。
- **`prompt()` 被 `input` 处理器接走时要等处理器返回**，此前六处文档都写成"立即 resolve"。补了测试，文档同步；订阅者在 `agent_end` 上抛错的后果（`prompt()` reject，同时多落一条错误回复）补进了两张对照表。
- **分支摘要的两个事实**：进行中 `session.isCompacting` 为真，而 `session_before_compact` 不为它派发——想换摘要模型的那条路只对压缩成立。此前文档写"压缩进行中"的地方都改成"压缩或分支摘要"（`validation/src/27-storage-compaction.test.ts`，[G02](references/scenarios/G02-custom-compaction.md)）。
- **校验器的十来种绕过**：HTML 注释里的标题、注释标记写在代码跨度里、字里夹的变体选择符、单个引号与撇号、竖线作分句结束、不带反引号或写在链接文字里的文件名、`x/src/` 这样的目录、`Map<string, Shape>` 形式的注解、`a.return / 2` 里的除号、带 `$` 的类型名、带 info 串的围栏、正文里的假头行。规则收紧，每种都是一条回归测试（`validation/src/35-verify-docs-rules.test.ts`）。**并列引用是收尾时自己发现的**：`测试 \`a\`、\`b\` 里只有第一个标题被核对，后面的改了名不会报；补上之后立刻查出三处文档里改名后没跟上的旧测试名。
- **测试启动器**：标了 `todo` 的测试（`test.todo(…)`、`{ todo: true }`、套件里的 `t.todo()`）不再算跑过；被跳过的测试每次运行都按名字和原因列出。
- **服务端示例里的递归删除不校验路径**（`validation/src/server-kit.ts`）。工厂关闭会话和初始化失败两处都是 `rmSync(agentDir, …)`，读者照抄时只要 `agentDir` 来自别处就是一个不设防的递归删除。起因是撰写这份 skill 的过程中发生的一次事故：一条清理命令删掉了作者机器上的主目录。现在删除只认出身：`removeSessionDir` 只删系统临时目录下直接一级、名字以 `pi-session-` 开头的目录，也就是工厂自己创建的那一种；启动器 `run-tests.mjs` 收尾时的两处删除同样先核对路径。
- **变异测试扩到两个夹具**：对 `server-kit.ts` 的 30 种、对 `redact-tool-result.ts` 的 13 种人为破坏。第一遍有三个漏网——别的字段里的全文路径、读不出的 `structuredContent`、读不出的嵌套调用记录——各补了一条测试。

#### 第七轮：对第六轮修正的再审

第六轮修正之后，再由三个角色分别审查（脱敏与流式夹具、服务端示例与运行时、校验器与引用），范围只限第六轮改过的 23 个文件，共 53 条发现（必须修 9、应该修 17、备注 27），全部处理。其中最重的一条是第六轮修正自己带进来的：

- **递归删除的校验与删除用的不是同一个写法的路径**（`validation/src/server-kit.ts`）。第六轮给 `removeSessionDir` 加的出身校验看的是 `dirname` / `basename`，删除却用原样的 `agentDir`：在临时目录下建一个 `pi-session-*` 符号链接指向别处，调用时带上尾斜杠，`rmSync` 会跟着链接进去，删掉它指向的目录。现在校验和删除都用规范化之后的同一个路径，只接受绝对路径，符号链接与普通文件一律不删；临时目录的根是工厂建目录时记下的那一个，不随之后的 `TMPDIR` 改变；路径已经不是工厂建的那个目录时，`dispose()` 以 reject 结束，不报成功（`validation/src/30-server-hardening.test.ts`，[服务端接入](references/server-integration.md)）。核对与删除之间还有一个窗口：核对之后目录被换成符号链接。这个窗口由测试确定性地造出来——把 `lstatSync` 换成"先答、再换"的函数，node 内建模块的具名导出是活绑定，`syncBuiltinESMExports()` 让替换送达被测函数。
- **两处文档句子被安装包否定**（[F04](references/scenarios/F04-abort-session.md)、[服务端接入](references/server-integration.md)）。扣住文本的处理器抛了异常时，异常交给 `onError`，`prompt()` 照常 resolve，文本随后启动，文档却写成"`prompt()` 以 reject 结束"。结算处理器启动了压缩时，会话并不空闲：`abort()` 会取消压缩并等它结束才返回，被推迟的文本不运行，拒绝出在上一个 `prompt()` 上。两处都先写成测试再改文字。另外补上"扩展命令处理器接走文本时 `prompt()` 也要等它返回"的测试，此前只有 `input` 处理器的那一半。
- **脱敏处理器把事件对象的字段各读两次**（[E01](references/scenarios/E01-tool-intercept.md)）。`details`、`structuredContent`、`usage` 在处理器里被读两到三次，排在前面的事实上可以给它们装上取值器，让第二次读给出密钥。把读取改成一次还不够：runner 派发完所有处理器之后，还从同一个事件对象上读一次结果。处理器现在每个字段只读一次，读完就把字段换成副本的普通属性；嵌套调用记录同样只读一次，读取时抛错的按读不了处理。此前没有测试的四处各补了一条：`structuredContent.full_output_error` 的删除、分支摘要不进重连快照、数组元素与属性名里的全文路径、`nestedCalls` 上的取值器（`validation/src/34-tool-result-redaction.test.ts`、`validation/src/14-scenario-e.test.ts`）。取值器被设成不可重定义的换不掉，文档写明那属于同进程的敌对扩展，这一层防的不是它。
- **校验器里手写的读者模型整类换掉**（`validation/src/verify-docs-rules.ts`）。第六轮给规则 11、12 加的 HTML 注释状态机只修了报告里的那一个形态：URL、链接地址、引号里的 `<!--` 仍能把规则 11 关到文末，代码跨度或围栏里的 `-->` 又不结束注释；多行注释、标签属性、`script` 里的标题仍算证据；不带反引号的测试文件路径完全不查目录；汉字后面的两个撇号被当成一对引号；嵌套列表里的围栏对编译器不可见。评估了两条路。用 TypeScript 的语法树判"声明"走不通：`typescript@7` 的 npm 包里只有原生编译器，没有 JavaScript API。用 Markdown 解析器读"读者看得到什么"可行：安装包自己精确依赖 `marked` 18.0.11，`validation/package.json` 声明同一个版本。现在每一行先由 `marked` 读出可见文字，规则只看可见文字；58 份文档的代码块与旧实现逐一相同；第七轮报告点名的每一种绕过形态，连同相邻的形态，都写成了必须被拒的用例。仍然手写的部分只做定点修补：`if (…) /re/` 里的"声明"、注释里的伪注解、`}` 后面跟正则字面量的情况。
- **换掉读者模型之后，又找到它自己的四处错**（同一文件，`validation/src/35-verify-docs-rules.test.ts`）。其一，token 以换行结尾、又没能在文档里原样找到时（引用标记后面跟制表符的缩进代码块会这样），宽容匹配会把下一个块的引用标记一起吃掉，那一行读者看得到、规则却不读；找它的办法是差分：5000 份随机拼出的文档分别喂给两份实现，有 6 份结果不同，取其一切成测试；现在最后一个换行之后不再取标记。其二，缩进代码块以三个反引号开头时被当成没闭合的围栏报错；现在由解析器自己标的 `codeBlockStyle` 区分缩进块与围栏。其三，`<pre>` 与 `<textarea>` 里的文字读者看得到，却被当成 `script` 那样不渲染的内容跳过，脚注定义 `[^1]: …` 也被当成不渲染的链接定义；现在前三者照样读，`validation/README.md` 里写错的规则一并改正。其四，写在 HTML 注释或标签属性里的链接目标被算成"点名了测试文件"；现在页面上的链接由解析器报出位置，注释里的链接不算。另外，文档读进来时行尾统一成换行符，Windows 检出的副本校验结果相同。
- **测试启动器的对账能被别处的子测试补平**（`validation/run-tests.mjs`）。此前比较的是整次运行的总数：一个文件声明的测试一条没跑，只要另一个文件有足够的子测试就能通过；报告写在临时目录里的一个文件里，测试自己能改写。现在按文件比较顶层测试数；报告由第二个 reporter（`validation/test-accounting.mjs`）在执行测试的进程里经管道报出，测试文件写不到它；点名的测试文件不存在时直接失败，因为 `node --test` 对不存在的文件什么都不跑却退出 0。`verify-docs.mjs` 收尾时的删除同样先核对路径。
- **变异测试扩到校验器、启动器与流式桥**：在第六轮 43 种的基础上扩到 89 种。第一遍 82 种里漏了一个——删除时用调用方写的原样路径——逐项分析后，在本机上它只在"核对之后目录才被换成符号链接"的窗口里与原代码有差别，补了上面那条造窗口的测试。之后自查读者模型，又找到上一条里的四处错，连同其余改动各配了测试与变异。86 种的全量重跑全部被测试抓住，其后新增的 3 种各自单独重跑被抓住。这一轮自己留下的错，见第八轮。

#### 第八轮：对第七轮修正的再审

第七轮修正之后，再由三个角色分别审查（脱敏与流式夹具、服务端、校验器与启动器），范围只限第七轮改过的 23 个文件，共 39 条发现（必须修 7、应该修 12、备注 20），必须修与应该修全部处理。这一轮最重的几条：

- **脱敏处理器的失败路径把工具的原对象放了回去**（[E01](references/scenarios/E01-tool-intercept.md)）。补丁里省略 `usage` 时，agent loop 合并补丁会退回工具自己的用量对象：用量里有个读不出来的取值器，整条 toolResult 就从会话文件里消失，`prompt()` 照常 resolve、`onError` 不报——正是文档说示例已避免的故障；整条结果被拒绝的那条路径上，runner 直接读事件上没动过的 `usage`，原对象进了消息与磁盘。现在给不出副本时换上一个全零的空用量。`content` 也没有做 settle：runner 写回返回值时第一个写的就是它，撞上前面处理器装的取值器就抛错，整个返回值被丢掉，明文的 content 与 details 进模型；现在 `content` 同样只读一次就换成普通属性，拒绝路径上五个字段（`content` 在内）都先换好。`fullOutputPath` 的值不是字符串时字段照样删掉。文档里"不可重定义的取值器换不掉，传下去的是第一次读到的值"在真实会话里不成立：在 `details` 这类字段上，runner 的写回抛 `TypeError`，进消息的是取值器的下一次回答——句子已改，并配了真实会话的测试（`validation/src/34-tool-result-redaction.test.ts`）。
- **服务端有三句话被引的测试证明不了**（[服务端接入](references/server-integration.md)、[F04](references/scenarios/F04-abort-session.md)）。"`abort()` 取消那次压缩"：测试里的处理器不看 signal，把 `abort()` 换成 `waitForIdle()` 照样全过；现在处理器监听 signal 并断言它被中止。"拒绝路径上会话照样拆除"：只有一条在 dispose 之前就已为真的 `isIdle` 断言，跳过拆除的变异 72 条全过；现在用会话资源清理的计数器证明。"被推迟的文本被预检拒绝"：对已注册的扩展命令不成立，命令处理器先于压缩检查执行；句子限定为普通文本，补了测试，[F05](references/scenarios/F05-steer-session.md) 的两处绝对表述一并限定。另外，`dispose()` 在拆除与删除同时失败时现在抛出带两个错误的 `AggregateError`；"只接受绝对路径"那一行有了能区分的测试。
- **第七轮收尾时我自己写错了一处**。那条"隔着符号链接的 `..`"测试用 `path.join` 拼路径，`join` 先把 `..` 折掉了，函数收到的根本不是那个写法；我据此在第七轮的记录里写下"本机 `rmSync` 按字面折叠、只在别的系统上有差别"，是从同一个有毛病的探针得出的，是错的。用字符串拼接重做之后：原样写法 `root/link/../x` 在本机（macOS）会跟进符号链接，删掉的是另一个目录；守卫按规范化后的路径删除在 mac 上同样是必要的。测试已改成字符串拼接，那条记录已删。
- **校验器的读者模型又漏了一整类行**（`validation/src/verify-docs-rules.ts`）。列表项里的围栏块之后，正文、标题、第二个围栏都被并进代码块，规则 11、12 对它们整段不读，第二个围栏里的代码也不编译——第七轮"最后一个换行不取引用标记"的修法只修了引用标记这一个方向，缩进的方向还在。现在 token 以换行结尾时之后什么都不取。规则 12 的链接目标偏移按全文记、却按行取，第二行起的纯链接目标完全不查（这是第八轮修正前我自己引入的）；现在链接目标用解析器读出的地址，按它所在的行归属，徽章链接与引用式链接也算，注释与属性里的链接不算。断言词补上 `验证了`、`确认过`、`有测试`（`没有测试` 不算）；`;` 与 `export default` 后面的正则字面量不能再借名；`validation/README.md` 里一行表格多出的两格删掉，表内一个没转义的竖线补上。
- **启动器的对账能被同一个文件里的缩进测试补平**（`validation/run-tests.mjs`）。行首声明的测试一条没跑，同文件里两个缩进的 `test(` 报了结果，个数就平了。现在除了比个数，还比标题：写全了标题的声明测试必须都报告了结果，数字由对账员一并报出；`src/` 子目录里永远跑不到的测试文件也有了回归。
- **社区资料怎么用的**：见下文"社区资料的用法"。结果是补了 11 行迁移对照和三条服务端会踩的坑（运行没有轮数上限、进程在工具运行中途退出、MCP 的 OAuth 凭据按服务器存而不按用户存）。
- **变异测试**：在第七轮 89 种的基础上扩到 105 种，加上脱敏处理器的新失败路径、路径守卫、服务端的拆除与双失败、读者模型的换行与链接、断言词、启动器的标题对账。

#### 第九轮（最后一轮）：对第八轮修正与社区资料增补的再审

第八轮修正与社区资料的增补之后，再由三个角色分别审查（夹具与新增的场景测试、服务端、校验器与启动器与迁移对照），范围只限这之后改动的 26 个文件，共 49 条发现（必须修 8，其中两个角色报了同一条，实为 7 个问题；应该修 17；备注 24）。必须修全部处理，应该修里影响正确性的也都处理了。用户要求审查循环到此为止，这一轮之后不再审。

- **脱敏处理器又让原型上的取值器露了出来**（[E01](references/scenarios/E01-tool-intercept.md)）。第八轮为了修一条备注，把 `settle` 改成了"值是 `undefined` 就删掉这个属性"。事件上没了自有属性，读到的就是原型上的东西：排在前面的处理器只要给事件换一个带取值器的原型，工具没有 `details` / `usage` / `structuredContent` 时，取值器给的值就进了消息、会话文件和 `tool_execution_end`。现在先在读取之前把事件的原型换回 `Object.prototype`，每个字段都留下自己的普通属性，不删；空用量每次一份新的，不再是一个共享的对象。E01 里关于不可重定义取值器的两句话与包的行为相反：在 `content` 上，runner 第一次写回就抛错、整个返回值被丢掉，进模型的是工具自己的原结果，不是取值器的下一次回答；取值器带 setter 时不抛错、`onError` 里什么也没有。句子按"哪个字段、哪种取值器"分开重写，三种情形各配了真实会话的测试（`validation/src/34-tool-result-redaction.test.ts`）。
- **我在社区资料增补里写错了一条多租户会照做的结论**（[H08](references/scenarios/H08-codemode-mcp.md)）。我写的是"服务端工厂给每个会话一个一次性 `agentDir`，MCP 的 OAuth 登录也就每个会话各一份"。实际相反：默认的凭据库建在 `join(getAgentDir(), "mcp-auth.json")`，而 `getAgentDir()` 只读进程级的 `PI_CODING_AGENT_DIR`（没设就是 `~/.pi/agent`），会话的 `agentDir` 参数到不了这里；默认的 `mcp.json` 也是从这个目录读的。同一进程里的会话共用同一份登录。两处隔离建议（[A05](references/scenarios/A05-custom-cwd.md)、[服务端接入](references/server-integration.md)）原本只说"给每个会话传 `agentDir`"，现在写明这是例外。同时"自己配一份凭据库做不到"也说过头了：类不从入口导出，不能直接构造，但选项是公开的、`McpOAuthServerStore` 接口由 `@earendil-works/pi-mcp/oauth` 导出，可以照它自己实现、传进去时做一次类型转换。文档按三条路重写；"`getAgentDir()` 不随会话的 `agentDir` 改变"与"自己写的凭据库能传给 `createMcpExtension`"各有一条测试（`validation/src/28-tools-edge-cases.test.ts`）。
- **F04 说扩展的 `turn_end` 处理器"不能结束运行"，把返回值和处理器能做的事混为一谈**。它的返回值确实只能要求继续，但处理器可以调 `ctx.abort()`，效果与宿主在 `turn_end` 上数回合后 `abort()` 相同；补了测试，文档改写成三条路（`ctx.abort()`、宿主计数、`finishTurn` 返回 `{ action: "end" }`）。
- **`dispose()` 在删除本身抛错时吞掉拆除错误**（[服务端接入](references/server-integration.md)）。印出的注释说"两个失败谁也不遮住谁"，但守卫通过、`rmSync` 自己抛错（没权限、目录非空）时，异常直接穿出 `finally`，调用者只拿到删除的错误。现在删除抛错也进入聚合，补了一条让 `rmSync` 抛错的测试。被推迟的扩展命令那条测试补上了"命令确实被推迟"的断言。
- **校验器**（`validation/src/verify-docs-rules.ts`）。第八轮新加的断言词没有排除否定句：`未经测试`、`没有测试覆盖`、`没有验证过`、`没有确认过`这类诚实句子会被判成没有测试名的断言。否定守卫按"匹配之前的文字"判断而不是写在正则的向后断言里，因为 `没有实测过` 整体是否定，而里面还套着一个更短的断言词。另补了几个常见同义形态；规则 12 不再把带协议的链接（指向别的仓库的测试文件）当成本套件的测试文件；链接检查器认得带标题的链接、尖括号目标和反斜杠转义（带标题的死链此前整条漏检，尖括号写法的存在文件被判断链）。
- **启动器**（`validation/run-tests.mjs`）。标题对账的两处误报：标题里的 `\n`、`\uXXXX` 这类转义序列被近似地解错，跑过的测试被报成"没有报告结果"；`describe` 套件被当成一条顶层测试，套件里的测试名又没记下。现在标题按 JavaScript 字符串的规则解码，读取标题的代码只有一份（规则文件里的纯函数，启动器与文档校验器共用）；套件不算测试，它的测试按标题对账；套件自己的事件不能替一条没跑的声明补数，这条也有了回归。
- **其余应该修**：F01 的测试现在断言请求里确实带着那个没有结果的工具调用（此前只断言角色顺序）；`appendContextEdit` 的参数是会话条目 id 而不是 `toolCall.id`，文中写明；迁移对照里三处证据标签补全，两处表述改正（OpenRouter 图像模型由 pi 1.7.0 存下的会自动迁移；`usesDefaultSessionDir()` 只说有没有传自定义目录）；`CHANGELOG` 里的数字与几处说过头的话改正。
- **变异测试**：在第八轮 105 种的基础上扩到 109 种，加上事件原型、套件与标题解码、否定句、远程链接、删除抛错。在最终树上的全量重跑里，109 种有 107 种被测试抓住，没有存活的；另外 2 种的锚点在最后几处修正里挪了位置、没有施加上，改对锚点后各自单独重跑，也被抓住。

### 社区资料的用法

`/Users/hsikey/Repositories/Pi Agent` 下采集到的 1.x 社区 skill 有六个（`wutongyuonce/pi-agent-skill` 1.2.0、mizchi 1.5.2、Sentry Junior 1.5.2、buildanagent 1.5.2、saale `^1.8.0`、365-skills 1.5.0），另有三个基线早于 1.0 的与几份教程。它们没有被当作事实来源：除 saale 那一份单文件约定外都停在 1.2.0 到 1.5.2，与基线 1.8.0 之间还隔着破坏性变更；本 skill 的每条事实都取自安装包。用到它们的地方有两处。

其一，**覆盖度对照**。第八轮之后逐个主题核对：社区 skill 讲到、而本 skill 没有对应内容的主题有哪些；再逐条核对安装包 `pi-coding-agent/CHANGELOG.md` 里 0.83.0 之后全部 35 条破坏性变更（采集报告只摘录了其中 12 条）。对照下来补了 11 行迁移对照（[迁移](references/migration-0x-to-1x.md)：`ModelsRequestTransforms`、`refresh()` 与 `setRuntimeApiKey()` 的新签名、config-form 的 OAuth 回调要接收 signal、OpenRouter 图像 API 改名、`GoogleApiThinkingLevel`、配置 schema 的地址、grep 的 `readFile` 回调不再被调用、工具调用参数与结果细节限定为 JSON 值、空 `tools` 字段的省略、`render()` 返回只读数组、Windows 上 shell 命令的传递方式）；并补了三条服务端会踩的坑：运行没有轮数上限（[F04](references/scenarios/F04-abort-session.md)）与进程在工具运行中途退出后会话里留下没有结果的工具调用（[F01](references/scenarios/F01-session-persistence.md)），各配测试；MCP 的 OAuth 凭据按服务器名和 URL 存在进程级的默认目录里、同一进程的会话共用，且凭据库的类不从包的公开入口导出（[H08](references/scenarios/H08-codemode-mcp.md)；有测试的是"会话自己的 `agentDir` 到不了这个目录""类不导出""宿主自己写的凭据库能传给 `createMcpExtension`"三条，其余据类型声明）。35 条里只有一条（`pi mcp list --json` 的输出格式）没有单列，它属于不在范围的 CLI 用法。

其二，**范围的边界**。社区 skill 里属于终端界面组件、CLI 用法、`pi-agent-core` 的低层循环与代理流、可恢复会话的部分，本 skill 不覆盖，写在 `SKILL.md` 的"适用范围"里，指向安装包自带的文档。

### 没有验证到的范围

下列内容**包括但不限于**这些：只有类型声明或源码依据的，依赖无法离线满足的条件的。清单是历轮审查各自报出的项目累加起来的，没有做过一次穷举。用到它们之前自己确认：

- **真实的模型服务**：限流、流中途断开、非法的工具名、思考与 prompt cache 相关的请求字段，都没有对着真实 provider 跑过。兼容协议的断言只覆盖本机网关能模拟的那部分。
- **真实的磁盘写满与配额（`ENOSPC` / `EDQUOT`）**：会话落盘失败验证了只读文件（`EACCES`）；`ENOSPC` / `EDQUOT` 是在 `SessionManager.appendMessage` 这条写入边界上注入错误码验证的，没有真实写满磁盘。
- **Google ADC 文件的两种来源**：`GOOGLE_APPLICATION_CREDENTIALS` 指向的文件与 HOME 下的默认文件各验证了一种配置（后者在子进程里），没有用真实的凭据文件发出过请求。
- **被引用的测试与那句话的对应关系**：`verify-docs.mjs` 只能证明测试标题存在。第二轮是逐条读测试正文建立的对应关系；第三轮由独立角色核对了一遍：机械核对了全部引用都能解析、提案里的证据都落在被引测试的正文内，并抽样 100 处逐句对照测试正文；第四轮又核对了第三轮改过的全部句子，两轮发现的问题都已修。之后的每次改动同样只经过一遍核对。
- **真实的 CLI 子进程与 RPC 协议**：`RpcClient` 只验证了导出与可构造性，没有启动过 CLI 进程。
- **OAuth 登录与刷新、远程模型目录、任何网络行为**：没有联网，没有真实凭据。
- **`PI_OFFLINE`、`npmCommand` 与真实的 npm / git 包安装**：只验证了 `reload()` 会调用安装器（用假的安装命令）。
- **容器、虚拟机、SSH 等隔离后端**：按包内文档描述。
- **`pi-durable`、`chord`、`pi-env`**：验证工程没有安装它们。
- **终端界面相关 API**：渲染器、组件、快捷键、主题。
- **Windows 专属行为**（`powershell` 工具在 Windows 上的注册与调用、Git Bash、路径改写，以及路径守卫对 `~\\` 的处理）。`powershell` 的定义在所有平台无条件创建这一点只有源码依据，测试只在非 Windows 平台上跑过。
- **同进程的扩展**：路径守卫分不出被换成诱饵的 `event.input`，脱敏处理器管不了 `tool_execution_*` 事件的参数与 assistant 消息里的内容；别的扩展先冻结了消息时，脱敏处理器改不动那条嵌套调用记录，后面的订阅者看到的是明文。文档把它们写成边界，没有试图在 `tool_call` 层解决。
- **删除的出身校验只对测试自己造的路径验过**：`removeSessionDir` 与启动器的清理都只接受"系统临时目录下、带自己前缀的目录"（前者另外只接受绝对路径，不删符号链接和文件）。测试没有拿真实的主目录或临时目录本身去试一个坏掉的校验，那样做太危险；它用测试自己建的同名目录、别的前缀的目录、指向别的目录的符号链接（带尾斜杠与不带）、核对之后才被换成符号链接的目录、普通文件和空路径来证明校验在起作用。`removeSessionDir` 认的是路径的形状，不是出处：别人的 `pi-session-*` 目录它也删，工厂自己只把建目录时记下的那个路径交给它。
- **MCP 的 OAuth**：令牌默认存放在进程级的 `getAgentDir()/mcp-auth.json`（不是会话的 `agentDir`）、按服务器名和 URL 为键，连接不发起登录，登录要经 `/mcp` 或 `pi mcp login`，这些来自类型声明的注释与实现源码，没有实测（实测要连一台真实的远端 MCP 服务器）。有测试的是三条：`getAgentDir()` 不随会话的 `agentDir` 改变、凭据库的类不从公开入口导出、宿主自己写的凭据库能传给 `createMcpExtension`。照 `McpOAuthServerStore` 接口自己实现一份并走完登录流程，没有实测。
- **进程中途退出后的会话**：SDK 重开会话时把没有结果的工具调用原样发给模型，这有测试；这样的请求会不会被真实 provider 拒绝，取决于 provider，没有实测。
- **运行没有轮数上限**："三个包的类型声明里没有这类选项"是对 `.d.ts` 的检索结论，"循环只在模型不再调用工具时结束"据 `dist/core/agent-loop.js`；测试只证明一次运行走了 13 个回合，证明不了没有更大的内部上限。扩展 `turn_end` 处理器调 `ctx.abort()` 的效果有测试，它的返回值只能要求继续据类型声明；让 `finishTurn` 返回 `{{ action: "end" }}` 在 pi-agent-core 一层有测试，把它接到 `session.agent` 上的做法未实测。
- **校验器的读者模型**：`marked` 18.0.11 的解析结果就是"读者看得到什么"的定义，换一个 Markdown 实现可能不同；它与旧的手写规则只在 58 份文档上比对过代码块，可见文字的判定以 `validation/src/35-verify-docs-rules.test.ts` 的用例为准。找宽容匹配吃掉下一个块标记的那次差分，只覆盖生成器里列出的那几种文档形态（引用、列表、缩进、制表符、带空白的空行、围栏、表格、HTML），不是全部 Markdown。用 HTML 实体拼出的断言词（`&#24050;&#39564;&#35777;`）读不出来，这与不写断言词是同一回事，没有处理。校验器里仍然手写的部分（JS 的词法：正则与除号的区分、绑定模式）不是语法树，`}` 后面跟正则字面量等形态没有覆盖。
- **测试启动器的对账**：它按 `node --test` 在 Node 24 上报出的事件计数，一个测试都没跑的文件在事件里是"一条以文件名命名的通过"，靠名字识别，套件靠 `details.type` 识别；换 Node 版本后若报法变了，`30-server-hardening.test.ts` 里那些回归会失败并指出来。标题对账按 node 报出的名字逐字比较，标题里带插值的声明不查；按源码文本找 `test(`，所以写在模板字符串或块注释里的 `test(` 也会被数进去。
- **变异测试的清单是手写的**：109 种变异每一处改坏什么、该由哪个测试文件发现，都是人定的；清单之外的改法（比如同时改两处、只改空白、改测试自己）没有覆盖。变异只施加在 `validation/` 里的七个文件上，文档正文不在其中。
- **异步的 `send`**：流式桥只接住同步抛出的异常；`async` 函数返回的 Promise 被拒绝时是一次 unhandled rejection，文档写明，没有替宿主处理。
- **"稍后也没有发生"这类负向断言**：靠短暂等待确认，例如工具返回之后再调 `onUpdate` 不会发出事件。如果实现把事件推迟到等待窗口之后，测试会假通过。
- **各速查表里的纯签名行**：来自 `.d.ts`，没有逐个写行为测试。每个文件头部列出了它的核对来源。正文里引用的源码行号对应基线版本的安装包，升级后可能漂移。
