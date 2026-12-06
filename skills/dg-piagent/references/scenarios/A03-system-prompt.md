# A03 · 换系统提示词与人设

> 适用 1.8.0 ｜ 何时读：要把 pi 的"编码助手"人设换成产品人设、追加业务规则，或想知道最终发给模型的提示词由什么拼成 ｜ 核对来源：`dist/core/resource-loader.d.ts`、`dist/core/system-prompt.d.ts`、`dist/core/extensions/types.d.ts`、`examples/sdk/03-custom-prompt.ts`、`docs/sdk.md`、`validation/src/03-hooks.test.ts`、`validation/src/10-scenario-a.test.ts`

## 目标与常见误区

最常见的一步做错：以为 `systemPromptOverride` 换掉的就是模型看到的全部提示词。实际上它是**替换 preamble**；默认提示词是分节拼的，`docs`、`rules`、`tools` 这些节要么保留原样，要么在自定义 preamble 时整节消失。另一个常见错误是把 `DefaultResourceLoader.getSystemPrompt()` 当成最终提示词，它只返回你传入的那一段自定义源。

这篇讲两个设置入口的区别、分节结构、怎么读到最终提示词，以及按请求替换的写法。

## 两个入口，别混用

| 选项 | 类型 | 作用 |
|---|---|---|
| `systemPromptOverride` | `(base: string \| undefined) => string \| undefined` | 拿到发现的 `SYSTEM.md` 内容（没有则 `undefined`），返回值成为自定义 preamble |
| `appendSystemPromptOverride` | `(base: string[]) => string[]` | 拿到发现的 `APPEND_SYSTEM.md` 列表，返回值**整体替换** addendum 的来源，不是追加；要保留 base 就返回包含它的数组 |
| `systemPrompt` | `string` | 源。字符串是已存在文件路径时读文件，否则当字面文本（据 `src/core/resource-loader.ts` 的 `resolvePromptInput`） |
| `appendSystemPrompt` | `string[]` | 同上，每一项都可以是路径或字面文本 |

服务端推荐用两个 `*Override`，因为文件发现的行为可以显式关掉；用 `systemPrompt` / `appendSystemPrompt` 时，一旦字符串恰好等于某个存在的路径，它会被当文件读取。

```ts
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const cwd = "/srv/work";
const agentDir = "/srv/agent";
const modelRuntime = await ModelRuntime.create({ authPath: `${agentDir}/auth.json`, modelsPath: null });
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });

const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  systemPromptOverride: () => "You are Acme's support agent. Answer from the tools and never invent account data.",
  appendSystemPromptOverride: () => ["Never mention the underlying agent framework to the user."],
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  resourceLoader,
  settingsManager,
  tools: [],
  sessionManager: SessionManager.inMemory(cwd),
});
await session.bindExtensions({ mode: "print" });
console.log(session.systemPrompt);
```

如果只想在默认 pi 提示词后面追加，**不要返回只含新增内容的数组**：返回值整体替换 base，`[extra]` 会让发现到的 `APPEND_SYSTEM.md` 一起丢掉；返回 `[...base, extra]` 没问题，返回新数组本身不是问题，丢掉 base 才是（测试 `appendSystemPromptOverride returns a replacement: an array without base drops the discovered APPEND_SYSTEM.md`）。

```ts
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";

declare const settingsManager: SettingsManager;

const resourceLoader = new DefaultResourceLoader({
  cwd: "/srv/work",
  agentDir: "/srv/agent",
  settingsManager,
  appendSystemPromptOverride: (base) => [...base, "Always answer in Chinese."],
});
```

## 分节结构

`buildSystemPromptSections()` 按固定顺序产出。`preamble` 是裸文本，其余每节都用同名 XML 标签包起来，后续请求以"分节补丁"的形式增量更新。

| 节 | 内容来自 | 自定义 preamble 时 |
|---|---|---|
| `preamble` | 默认 pi 人设，或 `systemPrompt` / `systemPromptOverride` | 被替换 |
| `tools` | 已声明工具的 `promptSnippet` 列表 | **整节消失** |
| `rules` | 工具的 `promptGuidelines` + 内置规则 | **整节消失** |
| `docs` | pi 包内文档与示例路径 | **整节消失** |
| `addendum` | `appendSystemPrompt` / `appendSystemPromptOverride` | 保留 |
| `project_context` | `AGENTS.md` 类上下文文件 | 保留 |
| `skills` | 已发现的 skill 摘要（且当前工具集能读文件） | 保留 |
| `cwd` | 传入的 `cwd`，反斜杠归一为正斜杠 | **总是保留** |

测试 `a custom prompt replaces the preamble and drops the default tools, rules and docs sections` 确认了前四行的关系；`A03: session.systemPrompt is the assembled prompt; the loader getter is only the custom source` 确认 `<cwd>` 在自定义提示词下仍然出现。

自定义 preamble 的代价要算清楚：模型仍然通过 API 的工具声明拿到工具，但它不再看到工具用途和规则。业务规则、工具使用规范、禁止事项都要自己写进 preamble 或 addendum；给工具写 `promptGuidelines` 不会生效，因为 `rules` 节根本没被构建。

## 读到最终提示词

三个 getter 返回不同层次：

```ts
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;
declare const ctx: ExtensionContext;

console.log(session.systemPrompt); // 最终渲染结果，含尚未发给模型的分节变化
console.log(ctx.getSystemPrompt()); // 扩展处理器里看到的同一份最终文本
console.log(session.resourceLoader.getSystemPrompt()); // 只是自定义源；没有自定义时为 undefined
```

没有 `session.getSystemPrompt()` 这个方法。`AgentSession` 上是 `get systemPrompt()`；`getSystemPrompt()` 只存在于资源加载器与扩展上下文上。

## 按请求替换

`before_agent_start` 的处理器可以返回 `{ systemPrompt }`，这一次运行的全部请求都使用这段文本。它不是"追加"，而是整体替换；下一次运行如果没有处理器再返回，会回到会话的常规提示词。

```ts
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const perRequest: ExtensionFactory = (pi) => {
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return undefined;
    return { systemPrompt: `You are Acme support. The customer asked: ${event.prompt}` };
  });
};
```

处理器拿到的 `event.systemPromptOptions` 是可变的 `NormalizedBuildSystemPromptOptions`：可以改 `sections`、`appendSystemPrompt`、`selectedTools` 等分节输入，让后续处理器和最终构建看到修改。返回值里的 `systemPrompt` 优先级最高，且是"强制文本"：它会投影到本次请求的头部，不会覆盖会话里已持久化的分节。

## 工具自带的提示词片段

默认提示词下，工具可以用 `promptSnippet` 进入 `tools` 节，用 `promptGuidelines` 进入 `rules` 节；两者都只在**工具处于激活状态**且**没有自定义 preamble**时出现。

```ts
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const searchSchema = Type.Object({ query: Type.String() });

const search: ToolDefinition<typeof searchSchema> = {
  name: "search",
  label: "Search",
  description: "Searches Acme records.",
  promptSnippet: "Search Acme records",
  promptGuidelines: ["Use search before answering billing questions."],
  parameters: searchSchema,
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: params.query }],
    details: {},
  }),
};
```

测试 `A03: promptSnippet and promptGuidelines appear in the default prompt, not under a custom prompt` 确认。

## 为什么产品要换掉默认人设

默认 preamble 自称"a coding assistant running inside pi, a coding agent harness"；`docs` 节还会给模型 pi 的本地文档与示例路径。对终端用户产品，这会做两件不该做的事：把实现框架暴露给用户，以及让模型把"读 pi 文档、改 harness"当成合法任务。换 preamble 是产品边界，不是文案优化。

## 关键规则

- **换人设 = 换 preamble，不等于换全部提示词**。要连 `docs` 一起去掉，必须用自定义 preamble；只追加 addendum 会保留默认 pi 人设和文档指引。
- **`appendSystemPromptOverride` 接收 base 并返回最终列表**。返回值整体替换 base；只返回 `[extra]` 会静默丢掉发现的 `APPEND_SYSTEM.md`，返回 `[...base, extra]` 才是"追加"。
- **自定义 preamble 会丢工具规则**。要么把规则写进 preamble，要么别用自定义 preamble、改用 addendum 做增量。
- **`session.systemPrompt` 是唯一可靠的"模型将看到什么"**。loader 的 getter 是输入源，不是结果。
- **按请求替换用 `before_agent_start`**。它的返回文本只作用于该次运行，不会改写持久化的分节。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 换了提示词，模型还是自称 pi、还去读 pi 文档 | 只改了 preamble；`docs` 节在默认提示词里仍在 | 用 `systemPromptOverride` 整体替换；或接受默认人设只追加业务规则 |
| `session.getSystemPrompt is not a function` | 那是资源加载器 / 扩展上下文的 API | 会话上读 `session.systemPrompt` |
| `loader.getSystemPrompt()` 是 `undefined`，但会话提示词正常 | 没有自定义源；默认提示词由构建器生成 | 读 `session.systemPrompt` 或捕获请求 |
| 自定义 preamble 后 `promptGuidelines` 没进提示词 | `rules` 节只在默认 preamble 分支构建 | 把规则写进 preamble / addendum |
| 自建 loader 的 `getSystemPrompt()` 一直为空 | 构造后没有 `reload()` | `await resourceLoader.reload()` 再创建会话 |
| 追加的 `APPEND_SYSTEM.md` 消失 | `appendSystemPromptOverride` 的返回值替换了 base | 返回 `[...base, ...]` |
| `systemPrompt: "PROMPT.md"` 没有按字面文本生效 | 该路径存在，被当成文件读了 | 用 `systemPromptOverride` 返回字面文本；或确认路径不存在 |
| `before_agent_start` 返回的提示词下一次运行就没了 | 它是按请求的强制覆盖 | 需要长期生效就改 loader 的源，而不是只挂事件 |

## 相关

- 提示词各节由哪些资源决定：[sdk_doc/08](../sdk_doc/08-resource-loader.md)
- 上下文文件与注入边界：[C03](C03-context-files.md)
- `before_agent_start` 与其他生命周期钩子：[E04](E04-lifecycle-hooks.md) ｜ 事件全集：[sdk_doc/04](../sdk_doc/04-events.md)