# A01 · 最小启动

> 适用 1.8.0 ｜ 何时读：第一次用 SDK 把 pi 嵌进自己的程序，或要搭一个新项目的骨架 ｜ 核对来源：`docs/sdk.md`、`examples/sdk/01-minimal.ts`、`dist/core/sdk.d.ts`、`src/core/sdk.ts`、`validation/src/01-session.test.ts`

## 目标与常见误区

`createAgentSession()` 一行就能跑起来，但它的默认值是为"本机单人使用的编码助手 CLI"设计的：读你机器上的 `~/.pi`、信任当前目录、开启 shell 工具、把会话写进家目录。示例代码照抄到服务端，等于把这些默认值一起带了进去。

这篇给出两种写法，并说清每种写法实际发生了什么：

- **本机脚本**：全用默认值，最短。
- **服务端骨架**：外部影响显式化，凭据与模型文件指向临时目录，不读 `~/.pi`。它**不是**不依赖运行机器：进程环境变量里的 provider 密钥仍会被 `ModelRuntime.create()` 解析（测试 `a runtime whose auth file is empty still reports a provider as configured when its key is in the process environment`），Google Vertex 还会被环境里的 `GOOGLE_CLOUD_API_KEY`，或一个 ADC 文件加项目、位置两个环境变量配置上（测试 `Google Vertex counts as configured through GOOGLE_CLOUD_API_KEY alone, or through an ADC file plus a project and a location`）。可运行的完整版本在 `validation/src/examples/01-minimal-service-session.ts`；它用 faux provider 演示，不是自备真实密钥的写法，后者的完整接线见 [A05](A05-custom-cwd.md) 与 [B01](B01-auth-config.md)。
- **启动时自检凭据**。服务端要么给进程一个干净的环境，要么按 [B01](B01-auth-config.md) 注入 credentials、或照 [A05](A05-custom-cwd.md) 用 `setRuntimeApiKey()`，再用[服务端接入](../server-integration.md)的 `assertOnlyProviders(runtime, expected, keys)`。`expected` 只写这个租户的凭据确实会配置出的 provider，运行时多出一个就失败；`keys` 写宿主为每个 provider 注入的密钥，运行时实际会用的和它不同就失败，环境里同名的密钥顶替租户密钥时启动失败（测试 `a runtime whose auth file is empty still reports a provider as configured when its key is in the process environment`、`the credential source that getProviderAuthStatus() reports tells an auth-file key from an injected one`）。不传 `keys` 时只查名单，所以两处都要写对；缺了密钥的 provider 不要靠"名单里有它"兜底。

## 环境

| 项 | 要求 | 不满足时 |
|---|---|---|
| Node.js | `>= 22.19.0`（包的 `engines` 字段） | npm 会告警；低版本 Node 缺少 pi 用到的运行时 API。还停在 Node 20 的环境只能装 dist-tag `legacy-node20`（核对时是 0.74.2，属于 0.x 线，不在本文范围） |
| 模块制 | ESM。包只导出 `import` 条件 | CommonJS 的 `require()` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`；改用 `import` 或动态 `import()` |
| 依赖 | pi 的三个包 + `typebox`（工具参数 schema） | `typebox` 是 pi 的依赖不是 peer，宿主自己 `import "typebox"` 时必须显式声明，否则 pnpm 等严格解析下找不到 |
| TypeScript | `moduleResolution` 用 `NodeNext`、`Node16` 或 `Bundler` 均可 | `NodeNext` 下必须 `skipLibCheck: true`，否则 `pi-ai/dist/providers/*.models.d.ts` 的 JSON 导入报 TS1543；TS 7 已移除 `node10` 解析 |
| 直接运行 `.ts` | Node 原生类型剥离（官方示例即如此） | 只支持可擦除语法；用了枚举、参数属性等需要先编译 |

```bash
npm install --save-exact @earendil-works/pi-coding-agent@1.8.0 @earendil-works/pi-agent-core@1.8.0 @earendil-works/pi-ai@1.8.0 typebox@1.3.27
```

`package.json` 里设 `"type": "module"`。

## 写法一：本机脚本

```ts
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession();

const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.message.role === "assistant" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await session.prompt("What files are in the current directory?");
  console.log(session.getLastAssistantText());
} finally {
  unsubscribe();
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
}
```

这段代码会使用：当前工作目录、`~/.pi/agent` 下的凭据与设置（没有 `auth.json` 时会新建一个空文件）、进程环境变量里的 provider 密钥、该目录下发现的 skills / 扩展 / 提示词模板、默认的 `read` `bash` `edit` `write` 四个工具，并把会话写进 `~/.pi/agent/sessions/`。在本机做实验没问题，放进服务器就不行。

## 写法二：服务端骨架

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "pi-service-"));
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager,
  systemPromptOverride: () => "You are Acme's support agent.",
  appendSystemPromptOverride: () => [],
  agentsFilesOverride: () => ({ agentsFiles: [] }),
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd: agentDir,
  agentDir,
  modelRuntime,
  // pickModel is the function printed further down; keep the two blocks in one file.
  model: await pickModel(modelRuntime),
  resourceLoader,
  tools: [],
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager,
});
await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });
```

`pickModel` 由你决定：从配置、请求参数或租户设置里解析出 `Model`。下面是一个实现，和上面的骨架放进同一个文件。在 `ModelRuntime` 上注册 provider 与密钥的做法见 [B01](B01-auth-config.md) 和 [H02](H02-custom-provider.md)。

```ts
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

// `Model` is generic: `Model<Api>` means "any chat model". A bare `Model` does not compile.
async function pickModel(modelRuntime: ModelRuntime): Promise<Model<Api>> {
  const model = modelRuntime.getModel("anthropic", "claude-sonnet-4-6");
  if (!model) throw new Error("model is not in the catalog");
  if (!modelRuntime.hasConfiguredAuth(model.provider)) throw new Error(`no credential for ${model.provider}`);
  return model;
}
```

## `createAgentSession` 实际做了什么

按源码顺序，每一步都是一个可以由你接管的边界：

1. 解析 `cwd`（默认 `process.cwd()`）与 `agentDir`（默认 `~/.pi/agent`）。
2. 没传 `modelRuntime` 就 `ModelRuntime.create()`，读 `agentDir` 下的 `auth.json`、`models.json`。
3. 没传 `settingsManager` 就 `SettingsManager.create(cwd, agentDir)`：读盘上的全局与项目设置，**并且信任当前目录**。
4. 没传 `sessionManager` 就建一个持久化的 `SessionManager`：会话以 JSONL 文件写进 `<agentDir>/sessions/`。`agentDir` 缺省是 `~/.pi/agent`，所以默认落盘到家目录。
5. 没传 `resourceLoader` 就 `new DefaultResourceLoader(...)` 并 `reload()`。你自己传入的 loader 不会被自动 `reload()`。
6. 选模型：`model` 参数 → 会话里保存的模型 → 设置里的默认模型 → 第一个"有凭据"的可用模型。都没有时**不报错**，返回 `modelFallbackMessage`，会话跑在 `provider`/`id` 均为 `"unknown"` 的占位模型上，直到 `prompt()` 才抛错。
7. 定推理档位：参数 → 会话记录 → 每模型设置 → 全局默认 → `medium`，再按模型能力截断（不支持推理的模型得到 `off`）。
8. 处理工具：`tools` 缺省时用 `defaultTools` 设置或四个内置工具；校验 `+name` / `-name` 与普通名字混用并抛 `Invalid tools option`。
9. 构造 `AgentSession` 并返回 `{ session, extensionsResult, modelFallbackMessage }`。**它不调用 `bindExtensions()`**，所以此时扩展还没收到 `session_start`。

## 关键规则

- **传了 `resourceLoader` 就要自己 `await loader.reload()`**。否则 skills、扩展、提示词都读不到，而 getter 只会返回空结果。
- **`await session.bindExtensions({...})` 是扩展真正启动的地方**。它会派发 `session_start`、应用 UI 与错误监听、处理 MCP 注册。不调用它，依赖 `session_start` 的扩展永远不初始化。
- **`dispose()` 不会派发 `session_shutdown`**（测试 `dispose() does not emit session_shutdown; emitting it before dispose does`；只有 `AgentSessionRuntime.dispose()` 会，测试 `AgentSessionRuntime.dispose() emits session_shutdown for the active session`）。长驻进程里先手动派发再 `dispose()`，否则扩展持有的连接不会被关闭（测试 `the MCP extension connects a configured server and exposes its tool to the model`），定时器也会继续运行（测试 `dispose() leaves an extension timer running until session_shutdown is emitted`）。
- **`tools: []` 不等于"只用扩展工具"**，它表示不暴露任何工具，扩展注册的也不行。要只留业务工具，把名字列出来，或用 `noTools: "builtin"`。
- **检查模型是否可用不要看 `session.model` 是否为空**，它从不为空；看返回值里的 `modelFallbackMessage`。
- **`cacheWarming` 默认是 `"idle"`**：每次运行结束后 pi 会继续发付费请求给模型预热缓存。服务端显式设为 `"off"`，除非你清楚这笔开销。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `Cannot find package 'typebox'` | 它是 pi 的传递依赖，不是你的直接依赖 | 加进 `package.json` 的 `dependencies` |
| `ERR_PACKAGE_PATH_NOT_EXPORTED` | 用 `require()` 加载了 ESM-only 的包 | 改 `import`，或 CommonJS 项目里用 `await import()` |
| `Generic type 'Model<TApi>' requires 1 type argument(s)`（TS2314） | `Model` 在 1.x 是泛型，不能裸写 | 写 `Model<Api>`；要同时容纳图像、分类模型时用 `AnyModel` |
| `prompt()` 报没有模型或 API key，但 `session.model` 有值 | 自动选模没选到，会话跑在 `unknown/unknown` 占位模型上 | 创建后检查 `modelFallbackMessage`；总是显式传 `model` |
| 扩展里的 `session_start` 没执行、MCP 没连上 | 没调用 `bindExtensions()` | 创建后立即 `await session.bindExtensions(...)` |
| 改了 `loader.getSkills()` 之类的返回值为空 | 自建 loader 没 `reload()` | 构造后 `await loader.reload()` |
| 服务器上凭据、模型、行为和开发机不一致 | 默认读了运行机器的 `~/.pi` | `ModelRuntime.create({ authPath, modelsPath })` 指向你自己的目录，设置和会话用内存版 |
| 服务器把用户仓库里的 `.pi/extensions` 当代码执行了 | `SettingsManager.create()` 默认信任 cwd | `SettingsManager.inMemory({}, { projectTrusted: false })`，见 [B04](B04-project-trust.md) |
| 停止服务后进程不退出 | 扩展或 MCP 子进程还活着；`dispose()` 没通知它们 | `dispose()` 前派发 `session_shutdown`，并给子进程设超时 |
| 上了 TS 7 后 `node10` 解析报 TS5108 | 该选项已被移除 | 改用 `NodeNext` / `Node16` / `Bundler` |

## 相关

- `createAgentSession` 每个选项的含义：[sdk_doc/01](../sdk_doc/01-create-agent-session.md)
- 之后必改的三处：[A03 系统提示词](A03-system-prompt.md)、[A04 工具](A04-tool-whitelist.md)、[F01 会话存储](F01-session-persistence.md)
- 目录与隔离：[A05](A05-custom-cwd.md)
- 项目怎么分层：[项目结构](../project-structure.md)
