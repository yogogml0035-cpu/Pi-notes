# D04 · 危险操作要人工确认

> 适用 1.8.0 ｜ 何时读：要在工具执行前让人点头，或发现确认框永远返回 `false`、危险工具被静默拦截 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`ExtensionUIContext`、`ExtensionUIDialogOptions`、`ToolCallEventResult`）、`dist/core/extensions/runner.js`（`noOpUIContext`）、`dist/core/agent-session.d.ts`（`ExtensionBindings.uiContext`）、`examples/extensions/`（`permission-gate.ts`、`confirm-destructive.ts`、`timed-confirm.ts`）、`docs/extensions.md`、`validation/src/03-hooks.test.ts`、`validation/src/13-scenario-d.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目标与常见误区

SDK 会话默认没有界面：`ctx.hasUI` 是 `false`，`ctx.ui.confirm()` 恒为 `false`，`select` / `input` 恒为 `undefined`，默认 `mode` 是 `"print"`（测试 `without a bound UI, ctx.ui.confirm() resolves false and ctx.hasUI is false`、`headless UI resolves select and input to undefined and reports mode print`）。于是"执行前先 confirm"的代码在服务端**永远走拒绝分支**：没有对话框，没人看到问题，工具被静默拦截——安全，但功能等于没做。

确认的关键决定不是"用哪个 API"，而是**谁来回答**：纯规则不需要人；CLI 有人；服务端需要把它变成宿主 UI 上的一个请求。每种做法的失败默认值不同，下面逐一说清。

## 默认行为与可用信号

| 调用 | 无界面时 | 有注入 `uiContext` 时 |
|---|---|---|
| `ctx.hasUI` | `false` | `true`（即使 `mode: "print"`，测试 `an injected uiContext makes ctx.hasUI true in print mode; without one it stays false`） |
| `ctx.ui.confirm(title, message)` | `false` | 宿主实现决定 |
| `ctx.ui.select(...)` / `input(...)` | `undefined` | 宿主实现决定 |
| `ctx.ui.notify(...)` | 无操作 | 宿主实现决定 |
| `ctx.mode` | `"print"` | 仍是绑定时传的 `mode` |

不要用 `mode === "print"` 推断"没有人"：`hasUI` 才表示是否绑定了能弹对话框的 UI。反过来说，`hasUI === true` 也不代表此刻有真人在线——服务端要自己判断会话是否还活着。

## 做法 A：注入自定义 `ExtensionUIContext`

```ts
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";

declare function askOperator(title: string, message: string, opts?: ExtensionUIDialogOptions): Promise<boolean>;

// 只实现对话类方法；其余终端成员没有实现，靠断言绕过接口完整性。
// 在普通事件处理器里调用未实现的成员会抛 TypeError 并被 bindExtensions 的 onError 捕获；
// 在 tool_call 处理器里抛出的异常不走 onError，而会成为该工具的错误结果（fail-closed）。
const hostUi = {
  confirm: askOperator,
  select: async () => undefined,
  input: async () => undefined,
  notify: (_message: string, _type?: "info" | "warning" | "error") => {},
} as unknown as ExtensionUIContext;

export { hostUi };
```

```ts
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;
declare const hostUi: ExtensionUIContext;

await session.bindExtensions({
  mode: "print",
  uiContext: hostUi,
  onError: (error) => console.error(error.event, error.error),
});
```

扩展里的 `ctx.ui.confirm()` 会拿到宿主的回答（允许与拒绝都已由测试 `an injected uiContext answers the extension's confirm and approves or denies the tool` 确认）。`askOperator` 必须自己兑现超时：`confirm` 的第三个参数 `{ timeout?, signal? }` 是传给 UI 实现的选项，计时与取消都要由那个实现完成；不 resolve 的 Promise 会让这次工具调用一直挂着。

失败默认值：由你的 `confirm` 实现决定；返回 `false` 时，只有按"拒绝就 block"的写法才会 fail-closed。终端接口有三十来个成员，只为一个确认框实现整个 `ExtensionUIContext` 通常不划算，而且漏掉的成员一旦被别的扩展调用就会出错——服务端更常用做法 C。`tool_call` 处理器里抛出的异常同样不进入 `onError`，而是直接变成该工具的错误结果（测试 `a throwing tool_call handler fails the tool with its message without reaching bindExtensions onError`）；审批/护栏要么自己 `try/catch`，要么把失败显式转成 `{ block: true, reason }`。

## 做法 B：纯规则拦截（不需要人）

```ts
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType("bash", event)) return undefined;
    const command = event.input.command;
    if (/\bsudo\b/.test(command) || /\brm\s+-rf\b/.test(command)) {
      return { block: true, reason: "Blocked by policy: privileged or recursive delete command." };
    }
    return undefined;
  });
}
```

`tool_call` 的处理器被运行逐个 `await`（据 `dist/core/extensions/runner.js` 的 `emitToolCall`：前一个返回 `block` 后，后面的处理器不再运行）；返回 `{ block: true, reason }` 后工具不执行，`reason` 作为错误结果进入模型上下文（测试 `without a bound UI a confirm-based policy blocks the call and the model sees the reason`、`extension handlers are awaited in registration order; subscribers are not awaited`、`a later tool_call handler can swap a symlink after the guard approves it (TOCTOU)`）。这是唯一不依赖任何人的 fail-closed 路径：没有 UI、宿主掉线、模型被注入，都仍然拦截。

代价是规则本身要可靠。命令字符串匹配容易被引号、变量、别名绕过；宁可只拦明确模式并配合关闭 `bash`（见 [A04](A04-tool-whitelist.md)、[I04](I04-sandbox.md)），也不要把正则当沙箱。

## 做法 C：宿主审批队列

扩展把请求放进宿主的队列，宿主在自己的 UI（Web / IM / 工单）上显示，收到回答后 resolve。扩展停在 `tool_call` 里，工具不会执行。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface ApprovalRequest {
  sessionId: string;
  tenantId: string;
  toolCallId: string;
  summary: string;
  resolve: (approved: boolean) => void;
}

export function approvalBridge(requests: ApprovalRequest[], tenantId: string, timeoutMs = 60_000): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "bash") return undefined;
      const sessionId = ctx.sessionManager.getSessionId();
      const command = String((event.input as { command?: unknown }).command ?? "");
      const approved = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => settle(false), timeoutMs);
        const settle = (value: boolean): void => {
          clearTimeout(timer);
          const index = requests.findIndex(
            (request) => request.sessionId === sessionId && request.tenantId === tenantId && request.toolCallId === event.toolCallId,
          );
          if (index !== -1) requests.splice(index, 1);
          resolve(value);
        };
        requests.push({ sessionId, tenantId, toolCallId: event.toolCallId, summary: command, resolve: settle });
        ctx.signal?.addEventListener("abort", () => settle(false), { once: true });
      });
      return approved ? undefined : { block: true, reason: "Not approved by the operator." };
    });
  };
}
```

宿主侧按 `(sessionId, tenantId, toolCallId)` 找到请求并回答；`settle` 负责从队列移除，回答、超时、abort 都走同一条路径：

```ts
declare const requests: ApprovalRequest[];
declare const sessionId: string;
declare const tenantId: string;
declare const toolCallId: string;

requests
  .find((request) => request.sessionId === sessionId && request.tenantId === tenantId && request.toolCallId === toolCallId)
  ?.resolve(true);
```

只按 `toolCallId` 匹配在多租户 / 多会话共用一个队列时无法路由到正确租户，也无法在 UI 上显示请求来自哪个会话。`ApprovalRequest` 至少要带 `sessionId` 与 `tenantId`；`resolve` 完成即从队列移除，否则超时请求会长期堆积（测试 `the approval queue example leaves a timed-out request in the array because settling only resolves it` 固定了旧示例的缺陷——不 remove 时数组长度保持 1）。

以下行为由这些测试确认（测试 `a host approval queue parks the tool call until the host resolves it`、`a denied or timed-out approval blocks the tool and leaves the reason in the transcript`、`an unanswered approval times out as denied`、`aborting the run resolves a parked approval as denied instead of hanging`、`a parked approval holds the rest of the tool batch: requests arrive one at a time`）：

- 请求未回答时运行保持 streaming，工具不会执行。
- 超时或拒绝走同一个 deny 分支，`reason` 留在工具的 error 结果里。
- `session.abort()` 会触发 `ctx.signal`，桥接代码把挂起的审批按拒绝结算，`prompt()` 正常 resolve，`agent_settled.aborted` 为真；不监听 `signal` 就会永远挂着。
- 一个被挂起的审批会**挡住同一批里的后续工具调用**：同一 assistant 消息里的两条调用只先到达一条 `tool_call`，第一条回答后才轮到第二条。所以队列可以按单条处理，但不要让一个请求等太久——它会拖住整批。

超时值自己定：审批链路（推送、UI 渲染、人的响应）比工具执行慢得多；宁可短超时 + 明确拒绝 + 让模型告知用户，也不要无限等。真正需要不限时审批的流程，把它拆成"工具提交工单、宿主在工单完成后调用下一轮"，而不是让一个 agent 运行挂几天。

## 做法 D：CLI 自带示例

| 示例 | 演示什么 | 无界面时 |
|---|---|---|
| `examples/extensions/permission-gate.ts` | `tool_call` 拦危险 bash；有 UI 就 `ui.select` 问，没有 UI 直接 block | fail-closed |
| `examples/extensions/timed-confirm.ts` | `ctx.ui.confirm` / `select` 的 `{ timeout }` 与 `{ signal }` 用法 | 无 UI 时 confirm 立即返回 `false` |
| `examples/extensions/confirm-destructive.ts` | 名字像工具确认，实际是 `session_before_switch` / `session_before_fork` 的**会话操作**确认 | 没有 UI 时直接放行，fail-open |
| `docs/extensions.md` 的 Tool Exposure 一节 | 按工具 `annotations`（`destructiveHint` / `readOnlyHint`）决定是否 `confirm` | 取决于 confirm 实现 |

读 `confirm-destructive.ts` 时注意它拦的是清空 / 切换 / 分叉会话，不是工具调用；把它当工具审批模板不会生效。

## 关键规则

- **人工审批放在 `tool_call`，不放在工具的 `execute` 里**。`tool_call` 对内置工具同样生效，且在副作用之前；`execute` 里的确认只覆盖你自己那个工具。
- **每种做法都要写明失败默认值**。没有超时、没有 abort 监听的审批 Promise 会让运行永久挂起；规则拦截则永远失败关闭。选择哪种由"没人回答时希望发生什么"决定。
- **`ctx.ui.confirm()` 返回 `false` 不等于用户点了"否"**。无界面时它就是默认值；不要把 `false` 展示成"用户拒绝"。
- **不要把审批放在 `session.subscribe` 里**。订阅者不拦截工具，也收不到 `tool_call`；只有扩展处理器能阻断。
- **审批请求要带 `(sessionId, tenantId, toolCallId)`**。原因：多租户 / 多会话共用一个队列时，`toolCallId` 不是租户边界，UI 也无法显示请求来自哪个会话。请求完成（回答、超时、abort）必须从队列移除，否则队列会长期增长。
- **拒绝的 `reason` 会成为模型上下文的一部分**。写清可执行的下一步（"改用 dry-run"、"联系管理员"），否则模型可能换个参数重试同类操作。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 所有危险工具都被拦，日志里没有任何提示 | 无界面时 `ctx.ui.confirm()` 恒为 `false` | 注入 `uiContext`（做法 A）或改纯规则 / 宿主队列（B / C） |
| `ctx.hasUI` 为真但确认框永远不返回，整轮卡死 | 注入的 `confirm` 没有超时，宿主端没人回答 | `confirm` 实现里用 `{ timeout }` / `signal`，或桥接层加定时器 |
| 审批请求从来没进队列 | 工具不在激活集合、名字判断写错，或前一个 `tool_call` 处理器已经 block | 用 `getActiveToolNames()` 核对；把审批处理器放在最前并按 `toolCallId` 记日志 |
| 批准了但运行仍在等 | 宿主 resolve 了错误的请求，或没有按 `toolCallId` 匹配 | 每个 `ApprovalRequest` 只 resolve 一次，完成即从队列移除 |
| 多租户共用一个审批队列，请求被发到错误的租户 | `ApprovalRequest` 只带 `toolCallId` | 带 `sessionId` / `tenantId`，按三元组匹配 |
| 审批队列在运行几天后越来越大 | `resolve` 只结算 Promise，没有从数组移除 | 回答、超时、abort 都走同一个 `settle`，在里面 `splice` |
| `tool_call` 处理器抛错后只在日志里看到工具错误，`onError` 没有记录 | `emitToolCall()` 没有 try/catch，异常直接成为该工具的错误结果 | 在处理器里自己记录；或返回 `{ block: true, reason }` |
| 中止运行后，待审批的 Promise 永远不结算 | 桥接代码没监听 `ctx.signal` | 在 `ctx.signal` 的 `abort` 上结算为拒绝 |
| 两条工具调用只看到一条审批请求 | 挂起的审批挡住同批后续调用（测试 `a parked approval holds the rest of the tool batch: requests arrive one at a time`） | 顺序处理即可；但不要在一个请求上无限等待 |
| 照 `confirm-destructive.ts` 写了工具审批，却没有拦截 | 该示例确认的是会话切换 / 分叉，不是工具调用 | 用 `permission-gate.ts` 或本文做法 B / C |
| `confirm` 的 `timeout: 5000` 和 bash 的 `timeout: 5` 混淆 | 对话框选项是毫秒，bash 工具参数是秒（`bash` schema 的 description） | 两处单位分别写清 |
| `event.toolName === "bash"` 之后 `event.input.command` 仍是 `unknown` | `CustomToolCallEvent.toolName` 是 `string`，与字面量比较不能收窄联合类型 | 用 `isToolCallEventType("bash", event)` 守卫（`docs/extensions.md`） |

## 相关

- 通用拦截与改写（非审批场景）：[E01](E01-tool-intercept.md) ｜ 工具白名单与关闭 `bash`：[A04](A04-tool-whitelist.md)
- 进程 / 容器隔离（审批挡不住的事）：[I04](I04-sandbox.md) ｜ 路径限制：[D06](D06-protected-paths.md)
- 扩展生命周期与 `bindExtensions`：[E02](E02-extension-basics.md) ｜ 事件通道对照：[sdk_doc/04](../sdk_doc/04-events.md)