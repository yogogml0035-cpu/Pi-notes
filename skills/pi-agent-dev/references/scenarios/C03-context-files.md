# C03 · 注入或屏蔽 AGENTS.md 类上下文文件

> 适用 1.8.0 ｜ 何时读：要把业务规则放进每次请求、或阻止仓库里的 AGENTS.md 影响模型 ｜ 核对来源：`examples/sdk/07-context-files.ts`、`docs/security.md`（上下文文件不受信任门控）、`dist/core/resource-loader.d.ts`、`dist/core/resource-loader.js`（`loadProjectContextFiles`）、`dist/core/system-prompt.js`、`dist/core/extensions/types.d.ts`、`validation/src/12-scenario-c.test.ts`

## 目标与常见误区

上下文文件是 pi 的"项目说明书"：`AGENTS.md` 会进入系统提示词的 `project_context` 节。四个最容易带错的假设：

- 以为只读仓库根的一个文件。实际会从 `<agentDir>` 和 `cwd` 的**每一级祖先目录**各取一个，直到文件系统根。
- 以为同目录多个候选会合并。每个目录只取**第一个命中的候选**，其余被忽略。
- 以为 `noContextFiles: true` 之后无法再加。`agentsFilesOverride` 在 `noContextFiles` **之后**执行，仍可注入（测试 `noContextFiles disables discovery and agentsFilesOverride can still inject business rules`）。
- 以为 `AGENTS.md` 是可信配置。它是**提示词注入面**：仓库里的内容可以指示模型执行命令、改文件。

## 候选文件与发现顺序

每个目录的候选，按优先级从高到低（`dist/core/resource-loader.js` 的 `loadContextFileFromDir`）：

| 候选 | 作用 |
|---|---|
| `AGENTS.override.md` | 覆盖同目录的 `AGENTS.md` / `AGENTS.MD` / `CLAUDE.md` / `CLAUDE.MD` |
| `AGENTS.md` | 默认的项目说明书 |
| `AGENTS.MD` | 大小写变体 |
| `CLAUDE.md` | 兼容其他 agent 的约定 |
| `CLAUDE.MD` | 大小写变体 |

发现顺序：先 `<agentDir>` 全局（默认 `~/.pi/agent`，只取一个），再从 `cwd` 向上到文件系统根；祖先按**从根到 cwd** 的顺序追加（`unshift`），按路径去重。

上下文文件**不受项目信任门控**：`loadProjectContextFiles({ cwd, agentDir })` 不读 `projectTrusted`。所以服务端即使设了 `projectTrusted: false`，仓库里的 `AGENTS.md` 仍会进入提示词（测试 `project trust gates project skills and project settings but not context files`），必须显式关掉。

## 进入提示词的形式

`dist/core/system-prompt.js` 的 `renderProjectContext()` 把内容原样拼进 `project_context` 节：

```text
<project_context>
Project-specific instructions and guidelines:

<project_instructions path="/repo/AGENTS.md">
# Rules
- Answer in Chinese.
</project_instructions>
</project_context>
```

内容以纯文本原样注入，不做扫描、不改写。它和 `systemPrompt`、`appendSystemPrompt` 是三个独立入口。

## 控制方式

| 需求 | 做法 |
|---|---|
| 完全关闭 | `noContextFiles: true` |
| 注入业务规则（不往 cwd 写文件） | `agentsFilesOverride` 返回固定列表 |
| 只要应用自己的规则 | `noContextFiles: true` + `agentsFilesOverride` |
| 过滤仓库里的文件 | 在 `agentsFilesOverride` 里 `filter` |
| 每次请求动态注入 | 扩展 `before_agent_start` 里 push 进 `event.systemPromptOptions.contextFiles` |

每次请求的动态注入只影响当次运行，且只能是扩展侧行为；稳定规则用 override 固化（测试 `a before_agent_start handler can append a context file for the coming run` 确认 push 会进入当次提示词；测试 `a before_agent_start context push applies to that run and not the next` 确认它不进入下一次）。

最小做法：服务端关闭发现，用 override 注入自己的规则。只设 `noContextFiles` 仍会保留其余自动发现——默认 `settingsManager` 信任 cwd，`<cwd>/.pi/extensions/` 会被执行（测试 `the C03 loader shape that sets only noContextFiles still executes a project .pi/extensions file`）。完整隔离要五个 `no*` 全开，并显式给 `agentDir` / `settingsManager` / `modelRuntime` / `model`：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession as createSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "pi-context-server-"));
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const loader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [],
  agentsFilesOverride: () => ({
    agentsFiles: [
      {
        path: "/virtual/AGENTS.md",
        content: "# Business rules\n- Escalate refund disputes to a human.",
      },
    ],
  }),
});
await loader.reload();

const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
// faux 只用于让示例离线可运行；换成你自己的 provider 与模型。
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);

const { session } = await createSession({
  cwd: agentDir,
  agentDir,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager,
});
console.log(loader.getAgentsFiles().agentsFiles.map((file) => file.path));
session.dispose();
```

需要按路径过滤时，在 override 返回前 `filter`；`agentsFilesOverride` 拿到的 `current.agentsFiles` 是基线（`noContextFiles: true` 时为空数组）。签名是 `(base: { agentsFiles: Array<{ path: string; content: string }> }) => { agentsFiles: Array<{ path: string; content: string }> }`：返回值整体替换基线，不是增量合并。

下面这个片段保留自动发现、只演示过滤逻辑，仅适用于本机 / 受信任仓库；服务端仍应先 `noContextFiles: true`，再在 override 里返回受控列表：

```ts
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

declare const cwd: string;
declare const agentDir: string;

const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  agentsFilesOverride: (current) => ({
    agentsFiles: current.agentsFiles.filter((file) => file.path.startsWith(agentDir)),
  }),
});
```

## 关键规则

- **服务端一律 `noContextFiles: true`，再用 `agentsFilesOverride` 给出受控内容**。原因：context 发现不受项目信任门控，`<cwd>` 及祖先里的 `AGENTS.md` / `CLAUDE.md` 会原样进入提示词，配合 `bash` 工具可变成仓库控制的执行链。
- **`AGENTS.override.md` 覆盖同目录的 `AGENTS.md`**。这是有意设计：让上层可以就近改正。它只影响同目录，不影响下一级。
- **发现会走到文件系统根**。所以 `/tmp/.pi`、`/Users/xxx/AGENTS.md` 这类仓库外的文件也可能进入提示词。服务端要隔离，就不能依赖 cwd。
- **`noContextFiles` 与 `agentsFilesOverride` 是两个阶段**。前者把基线清空，后者在清空之后执行；因此 override 仍能注入（测试 `noContextFiles disables discovery and agentsFilesOverride can still inject business rules`）。
- **没有 context-file 专属扩展事件**。`resources_discover` 只回传 `skillPaths / promptPaths / themePaths`，不含上下文文件；静态注入走 `agentsFilesOverride`，逐次注入走 `before_agent_start` 的 `systemPromptOptions.contextFiles`。
- **文件改动后要 `await loader.reload()`**。内容只在 reload 时读取。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 服务端出现仓库里的规则 | `noContextFiles` 为 false，context 又不受信任门控 | 显式 `noContextFiles: true` |
| 同目录两个 `AGENTS.md` 只生效一个 | 每目录只取第一个命中的候选 | 用 `AGENTS.override.md` 或删掉一个 |
| 注入的虚拟文件没出现 | `agentsFilesOverride` 返回形状错，或没 `reload()` | 返回 `{ agentsFiles: [...] }`，reload 后再建会话 |
| 改了 override 逻辑不生效 | loader 已缓存 | 重新 `await loader.reload()` |
| 想按路径过滤却找不到开关 | 没有内置路径过滤 | 在 `agentsFilesOverride` 里自己 `filter` |
| 上层目录的 `AGENTS.md` 意外进入 | 发现走到文件系统根 | 用 `noContextFiles` + override 隔离 |
| 以为有 `contextFiles` 选项或事件 | `createAgentSession` 没有该选项，也没有 context 专属事件 | 静态用 `agentsFilesOverride`，动态用 `before_agent_start` 的 `systemPromptOptions.contextFiles` |

## 相关

- skill 的发现与过滤：[C01](C01-custom-skill.md)
- 提示词模板的发现与覆盖：[C02](C02-prompt-templates.md)
- 项目信任到底管什么：[B04](B04-project-trust.md)
- 系统提示词的分节与替换：[A03](A03-system-prompt.md)
- loader 全部选项与 getter：[sdk_doc/08-resource-loader.md](../sdk_doc/08-resource-loader.md)