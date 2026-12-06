# 服务端接入

> 适用 1.8.0 ｜ 何时读：要把 pi 放进 Web 服务、任务队列、多租户平台或任何长驻进程；上线前做安全评审；排查超时、串会话、退不出去 ｜ 核对来源：`validation/src/server-kit.ts`（下面几段代码的实现，只少了 `export`；`verify-docs.mjs` 会比对两者）、`validation/src/24-server-integration.test.ts`、`30-server-hardening.test.ts`、`01-session.test.ts`、`03-hooks.test.ts`、`05-events.test.ts`、`19-scenario-i.test.ts`、`dist/core/agent-session.js`（`prompt`、`_startRun`、`_emitAgentSettled`、`dispose`、`abort` 的实现）、`dist/core/resource-loader.js`（`reload` 的实现）、`dist/core/model-runtime.d.ts`、`dist/core/provider-composer.d.ts`（`AuthStatus.source`）、`pi-ai/dist/session-resources.js`、`pi-ai/dist/env-api-keys.js`、`docs/security.md`

## 目录

- [目标与常见误区](#目标与常见误区)
- [隔离：会话级状态，每个会话一个世界](#隔离会话级状态每个会话一个世界)
  - [dispose() 与初始化失败](#dispose-与初始化失败)
  - [这个工厂隔离不了的](#这个工厂隔离不了的)
- [并发模型](#并发模型)
- [一次请求的生命周期](#一次请求的生命周期)
- [错误怎么传播](#错误怎么传播)
- [人工审批与长等待](#人工审批与长等待)
- [退出与资源释放](#退出与资源释放)
- [多租户](#多租户)
- [可观测与成本](#可观测与成本)
- [踩坑](#踩坑)
- [相关](#相关)

## 目标与常见误区

pi 没有官方的服务端包：源码仓库里那套实验性的 server / client / plugin 栈从未随 npm 包发布，1.2.0 起被移除，`@earendil-works/pi-server` 等包不再发布（据安装包 `CHANGELOG.md` 的 1.2.0 条目）。所谓服务端接入，就是**你来写宿主**：管会话的生命周期、并发、隔离、错误和退出。

六个最常见的错误假设：

- **"示例里的 `createAgentSession()` 可以直接上服务器"**。它的默认值会读写运行机器的 `~/.pi`、信任 cwd、开启 `bash`。`bash` 还会继承宿主进程的**全部环境变量**，包括你的凭据（测试 `bash inherits the host environment and exposes PI_* session variables`）。
- **"关掉自动发现就隔离干净了"**。会话级的状态（目录、设置、历史）可以收进一次性目录；进程级的状态收不进去：环境变量里的 provider 密钥、宿主 HOME、`reload()` 对设置里 `packages` 的安装。
- **"一个会话可以并发处理多个请求"**。一个 `AgentSession` 同一时刻只能跑一轮。
- **"模型出错会抛异常"**。它是一条 `stopReason: "error"` 的消息，`prompt()` 照常 resolve。
- **"`abort()` 能兜住超时"**。它是协作式的：工具不响应信号时，运行不会停（测试 `runOnce still times out when a tool ignores the abort signal; the session stays busy until the tool returns`），而 `abort()` 要等会话空闲才返回（据源码 `dist/core/agent-session.js` 的 `abort()`），工具不返回它就不返回。
- **"`dispose()` 会清理一切"**。它不通知扩展（测试 `dispose() does not emit session_shutdown; emitting it before dispose does`），也不结束扩展启动的子进程（据源码 `dist/core/agent-session.js` 的 `dispose`：它只中止运行、让扩展上下文失效、取消缓存预热、运行 pi-ai 登记的会话资源清理）。

## 隔离：会话级状态，每个会话一个世界

一个会话的**会话级状态**收进一个一次性的目录；设置与历史放内存；关闭所有自动发现。下面这个工厂原样放在 `validation/src/server-kit.ts`，验证套件导入的就是它：两个会话共享一个 `ModelRuntime`，各自停在工具里时确实重叠运行，历史互不可见（测试 `two isolated sessions can run concurrently on one shared ModelRuntime without seeing each other`）。它隔离的是组件与会话级状态，不是文件系统；自备密钥、每租户一套的完整接线见 [A05](scenarios/A05-custom-cwd.md)。拷贝时把 `giveUpAfter` 和 `removeSessionDir` 一并带走：工厂在关闭超时和初始化失败两条路径上都调用前者，关闭和清理时调用后者，所以它们和工厂在同一个模块里（或改成从别处 `import`），缺了编译不过。目录的删除只认形状，不认出处：`removeSessionDir` 只删绝对路径、直接在临时目录下一级、名字以 `pi-session-` 开头的普通目录，也就是这个工厂自己创建的那一种形状，不删符号链接和文件；别人建的同样形状的目录它也删，所以只把工厂自己记下的那个路径交给它。换成别的布局时它什么都不删，由你按自己的布局清理。核对的和删除的是同一个规范化之后的路径，删除按核对过的那个来，不按调用方写的原样：带尾斜杠写出来的目录符号链接，`rmSync` 会跟进去删掉它指向的目录。核对时遇到符号链接就拒绝，由测试 `the session factory deletes only a pi-session-* directory directly under the OS temporary directory, which is the kind it makes` 固定；核对之后才被换成符号链接的目录，删除只删掉那个链接、不跟进，由测试 `the session factory does not follow a link put in the directory's place after the check, although the path was written with a trailing slash` 固定。临时目录本身是工厂建目录时记下的那一个，不随之后的 `TMPDIR` 改变（测试 `dispose() still removes its directory when TMPDIR has changed since the session was made`）。递归删除之前先核对路径的来历：一个没赋上值、或者指向别处的变量，足以删掉整个主目录。

```ts
import { lstatSync, mkdtempSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

interface IsolatedSession {
  session: AgentSession;
  agentDir: string;
  /** Tells extensions the session is over (waiting at most `graceMs`), disposes it and deletes agentDir when that is
   *  the directory the factory made (see removeSessionDir). Calls that overlap share one attempt. An attempt that
   *  fails rejects and may be repeated; after a successful one, further calls do nothing. */
  dispose(graceMs?: number): Promise<void>;
}

const SHUTDOWN_GRACE_MS = 2000;
const SESSION_DIR_PREFIX = "pi-session-";

/** Deletes the session directory, and nothing else. The path is known by its shape, not by where it came from: it has
 *  to be an absolute path to a `pi-session-*` directory directly under `sessionRoot` (the OS temporary directory
 *  unless given), which is the only kind this file creates, and it may not be a symbolic link or a file. A recursive delete of a path that came from anywhere
 *  else can take a home directory with it, so the path is checked before anything is removed, and it is removed as it
 *  was checked, by the normalised path and not as the caller wrote it: written with a trailing slash, rmSync follows a
 *  symlink to a directory, so a link put in the directory's place after the check would be followed. Says whether the
 *  directory is gone afterwards (it may have been gone already); false means nothing was touched. */
function removeSessionDir(agentDir: string, sessionRoot: string = tmpdir()): boolean {
  if (!isAbsolute(agentDir)) return false;
  const target = resolve(agentDir);
  if (dirname(target) !== resolve(sessionRoot) || !basename(target).startsWith(SESSION_DIR_PREFIX)) return false;
  let stat: Stats;
  try {
    stat = lstatSync(target);
  } catch (error) {
    // Nothing there is nothing to remove. Any other failure to look at the path is a failure to remove it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  // lstat does not follow a link: a symlink to a directory is not a directory here.
  if (!stat.isDirectory()) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

/** One session, one throwaway world. `modelRuntime` is shared process-wide; everything else is per session. */
async function createIsolatedSession(
  modelRuntime: ModelRuntime,
  model: Model<Api>,
  factories: ExtensionFactory[],
  tools: string[] = [],
): Promise<IsolatedSession> {
  // The root is remembered as it was when the directory was made: the guard compares against it, not against whatever
  // the environment says when the session is disposed.
  const sessionRoot = tmpdir();
  const agentDir = mkdtempSync(join(sessionRoot, SESSION_DIR_PREFIX));
  let session: AgentSession | undefined;
  try {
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
      extensionFactories: factories,
    });
    await resourceLoader.reload();

    const created = await createAgentSession({
      cwd: agentDir,
      agentDir,
      modelRuntime,
      model,
      resourceLoader,
      tools, // also empty for tools registered by `factories`: name them here to expose them
      sessionManager: SessionManager.inMemory(agentDir),
      settingsManager,
    });
    session = created.session;
    // Loading problems do not throw; they are only reported here, before any extension is started.
    if (created.extensionsResult.errors.length > 0) throw new Error(`extension failed to load: ${created.extensionsResult.errors[0].error}`);
    await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });
    const live = session;

    let disposed = false;
    let notified = false;
    let attempt: Promise<void> | undefined;
    return {
      session,
      agentDir,
      dispose(graceMs = SHUTDOWN_GRACE_MS) {
        if (disposed) return Promise.resolve();
        attempt ??= (async () => {
          try {
            // A shutdown handler that never returns must not keep the session and its directory alive.
            if (!notified) {
              await giveUpAfter(live.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), graceMs);
              notified = true;
            }
          } finally {
            // Whatever the handlers did, the session is torn down.
            const failures: unknown[] = [];
            try {
              live.dispose();
            } catch (error) {
              failures.push(error);
            }
            // dispose() itself can throw (a session-resource cleanup that fails); the directory goes regardless. A
            // path the guard refuses is not a directory this file made, and is left alone: that is reported too, so
            // that a directory still standing never passes for a disposal that succeeded. When both went wrong,
            // neither failure may hide the other. A removal that itself throws (no permission, a directory that
            // would not go) is the second failure too.
            try {
              if (!removeSessionDir(agentDir, sessionRoot)) {
                failures.push(new Error(`the session directory was not removed: ${agentDir} is not a directory directly under ${sessionRoot}`));
              }
            } catch (error) {
              failures.push(error);
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))).join("; "));
          }
          disposed = true;
        })();
        const current = attempt;
        // A failed attempt can be repeated: a later call starts a new one instead of waiting on the old rejection.
        current.catch(() => {
          if (attempt === current) attempt = undefined;
        });
        return current;
      },
    };
  } catch (error) {
    // A session that was created but could not be returned must not keep the timers and connections its extensions
    // opened in session_start. None of this may replace the original failure.
    if (session) {
      try {
        await giveUpAfter(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), SHUTDOWN_GRACE_MS);
      } catch {
        // Extensions may not be bound at all.
      }
      try {
        session.dispose();
      } catch {
        // The original failure is what the caller needs.
      }
    }
    try {
      removeSessionDir(agentDir, sessionRoot);
    } catch {
      // The original failure matters more than a directory that could not be removed.
    }
    throw error;
  }
}

/** Resolves when `promise` settles or `ms` has passed, whichever comes first. A rejection is not an error here. */
function giveUpAfter(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const clock = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    // When the promise wins, the clock must not keep the process alive until it fires.
    timer.unref();
  });
  return Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    clock,
  ]).finally(() => clearTimeout(timer));
}
```

逐项的原因：

| 做法 | 不这么做会怎样 |
|---|---|
| 每会话一个全新的 `agentDir` | 凭据、模型、设置、会话文件落在同一个目录里互相可见 |
| `SettingsManager.inMemory(..., { projectTrusted: false })` | 文件版设置会读写磁盘，且默认信任 cwd，等于执行 cwd 里的扩展代码 |
| 内存设置里不放 `packages` | `reload()` 会为设置里声明的包运行安装器（`npm install` / `git clone`，含生命周期脚本）。**五个 `no*` 开关拦不住它**（测试 `the five discovery switches do not stop reload() from running the installer for packages declared in settings`） |
| 五个 `no*` 开关全开 | 从 `~/.pi` 与 cwd 发现扩展、skill、模板、上下文文件。`noExtensions` 也会跳过 `builtin: true` 的内联工厂；普通内联工厂不受影响 |
| `tools` 给名字；本工厂默认 `[]` | 不给 `createAgentSession` 传 `tools` 时，SDK 默认激活 `read` / `bash` / `edit` / `write`，其中 `bash` 以宿主用户权限执行任意命令，并继承全部环境变量。本工厂默认传 `[]`：连内联扩展注册的工具也不暴露，要给模型用就把名字列进去（测试 `tools: [] hides the tools registered by inline extensions too; naming them exposes them`；默认四件套见 [A04](scenarios/A04-tool-whitelist.md)） |
| `cacheWarming: "off"` | 每轮结束后继续发付费请求预热缓存 |
| 内存 `SessionManager` | 会话写进运行机器的家目录 |
| 初始化失败时拆除已创建的会话、删除目录，并检查 `extensionsResult.errors` | 每个失败的请求留下一个临时目录，以及扩展在 `session_start` 里启动的定时器和连接；加载失败的扩展被静默跳过 |

`noExtensions: true` 只关**发现**，`extensionFactories` 里的普通内联扩展照常生效，所以审计、审批、护栏扩展应该走内联。业务数据需要落盘时，把目录放在会话自己的 `cwd` 下，并在 `dispose()` 时一并删除。

### `dispose()` 与初始化失败

`dispose(graceMs?)` 先派发 `session_shutdown`（最多等 `graceMs`，默认 2 秒），再拆除会话、删除目录。哪个关闭处理器不返回，也不会把会话和目录一直吊住（测试 `dispose() gives up on a shutdown handler that never returns, and a failed dispose can be repeated`）；处理器执行时会话和目录都还在（测试 `dispose() tells extensions the session is over before tearing the session down`）。重叠的调用合并成一次，扩展只被告知一次（测试 `overlapping dispose() calls share one attempt, so extensions are told once`）。

这次调用有三种失败。目录删不掉时，这次调用 reject。`session.dispose()` 自己抛错时——pi-ai 登记的会话资源清理（`registerSessionResourceCleanup`）里有一个失败，它抛 `AggregateError`——目录照样删除（测试 `dispose() surfaces a session-resource cleanup that throws, removes the directory anyway, and tells extensions once`）。路径已经不是可删的目录时（被换成了符号链接或文件），会话照样拆除，那个路径不动，这次调用以 `the session directory was not removed` reject：一个还站着的目录不会被报成清理成功（测试 `dispose() refuses a session directory that is no longer a directory it can remove, and rejects instead of reporting success`）。后两种同时发生时，抛出的是 `AggregateError`，两个错误都在里面，谁也不遮住谁（测试 `dispose() reports a teardown that throws and a directory it cannot remove together, so that neither hides the other`）。三种失败都可以重试，第三种在路径恢复成一个可删的普通目录之前重试还是拒绝；成功之后再调用什么都不做。

初始化失败有两种：扩展文件加载报错（`createAgentSession` 不抛，只在 `extensionsResult.errors` 里报告），以及 `bindExtensions()` 抛异常。两种情况下已创建的会话都会被拆除、目录被删除，然后原始错误才抛出（测试 `createIsolatedSession removes its directory when initialization fails, and reports a load error instead of ignoring it`、`createIsolatedSession() tears the session down when starting the extensions fails`）；拆除自己抛错时也是这样（测试 `createIsolatedSession() keeps the original error and removes the directory when the teardown after a failed start throws too`）。

### 这个工厂隔离不了的

隔离的是会话级状态。下面这些属于进程或宿主机器，每个会话一个目录拦不住：

- **环境变量里的 provider 密钥。** 凭据解析会读 `process.env`（`ANTHROPIC_API_KEY` 等）：`auth.json` 为空的运行时照样报告这些 provider 可用（测试 `a runtime whose auth file is empty still reports a provider as configured when its key is in the process environment`）。Google Vertex 有两条路会被算作已配置（测试 `Google Vertex counts as configured through GOOGLE_CLOUD_API_KEY alone, or through an ADC file plus a project and a location`）：`GOOGLE_CLOUD_API_KEY` 一个变量就够；或者一个 ADC 文件，再加 `GOOGLE_CLOUD_PROJECT`（或 `GCLOUD_PROJECT`）与 `GOOGLE_CLOUD_LOCATION`，只有 ADC 文件不算。ADC 文件取 `GOOGLE_APPLICATION_CREDENTIALS` 指向的那个；变量没有值时取宿主 HOME 下的 `~/.config/gcloud/application_default_credentials.json`。变量有值时只看它指向的文件：文件不存在就算没有 ADC 文件，不回退到 HOME 下的默认文件（测试 `Google Vertex's ADC file: the default one under the HOME directory counts, and GOOGLE_APPLICATION_CREDENTIALS naming a missing file does not fall back to it`）。处理办法见下文"多租户"。
- **`reload()` 的包安装。** 见上表。要彻底禁止：设置里不要出现 `packages` 与 `npmCommand`，或设 `PI_OFFLINE=1`。
- **全局的工具二进制目录。** 启用 `bash` 时，PATH 第一项是 `<默认 agent 目录>/bin`，不是会话自己的目录（测试 `bash puts the default agent directory's bin ahead of everything else on PATH, even in an isolated session`）；PATH 里已经有它时保持原位置、不移动（测试 `bash leaves PATH alone when the process-wide agentDir/bin is already on it`）。启用 `grep` / `find` 时，机器上没有 rg / fd 就会从 GitHub 下载到同一个目录（据源码 `dist/utils/tools-manager.js`）。见 [I04](scenarios/I04-sandbox.md)。
- **用户 HOME 下的 skill 目录。** 包管理器会扫描 `~/.agents/skills`；`noSkills: true` 只是不把结果交给会话（据源码 `dist/core/package-manager.js`）。
- **不传路径的组件会写默认 agent 目录。** `ModelRuntime.create()` 不传 `authPath` 时，它在那里创建一个空的 `auth.json` 和一个 `models-store.json`，不只是读（测试 `ModelRuntime.create() without authPath creates an empty auth.json and a models-store.json in the default agent directory`）。`createAgentSessionServices()` 既不传 `modelRuntime` 也不传 `agentDir` 时同样如此，五个 `no*` 开关全开也拦不住（测试 `createAgentSessionServices() without modelRuntime builds a default ModelRuntime, which writes both files into the default agent directory`）。

要隔离这些，只能在进程之外动手：容器里给进程一个空的 HOME 和干净的环境变量，或把不可信的会话放进 [I04](scenarios/I04-sandbox.md) 的子进程。

## 并发模型

| 对象 | 能否跨会话共享 | 说明 |
|---|---|---|
| `ModelRuntime` | 可以 | 目录与凭据是只读快照；上面的测试用同一个运行时跑两个会话。持不同密钥的租户不要共用，见"多租户" |
| `AgentSession` | **不可以** | 运行中再调 `prompt()`：普通文本不带 `streamingBehavior` 会 reject，带了按 `steer` / `followUp` 排队。两个例外排在 streaming 检查之前，都不需要 `streamingBehavior`：`prompt("/cmd")` 命中扩展命令会立刻执行，`input` 处理器根本看不到它（测试 `an extension command runs before the input handlers, which never see the command text`）；被 `input` 处理器吞掉的文本直接 resolve（测试 `a prompt() sent during a run resolves without streamingBehavior when an extension command or an input handler takes it`）。所以不要把外部输入原样交给运行中会话的 `prompt()`，排队走 `steer()` / `followUp()` |
| `SessionManager`、`SettingsManager`、`DefaultResourceLoader` | 不应该 | 各自持有单个会话的状态 |
| 订阅回调里的可变状态 | 自己加锁 | 订阅者不被等待，多个会话的事件会交错到达 |

- **一个会话一个请求队列。** 宿主给每个会话 ID 配一条串行队列；并发上限用信号量控制，超出的请求排队或快速失败。
- **全部在一个线程上。** 模型请求是异步 I/O，但工具的 `execute` 与扩展处理器跑在事件循环里。CPU 密集或阻塞的工具会拖慢同进程里的所有会话（它们共用一个事件循环，机制使然，未单独测试），要放进 worker 或子进程。
- **订阅者里只入队，并且自己 `try/catch`。** 监听器不被等待，但它抛出的异常没有人接，后果随事件而变（测试 `what a throwing subscriber does depends on the event: message_start and message_end reject prompt(), agent_end does both, most other events end the run as an error reply, agent_settled is absorbed`）。在 assistant 消息的 `message_start` / `message_end` 上抛出时，异常从 `prompt()` 冒出来，本事件后面的监听器被跳过，这条消息也不写进会话条目，会话与 agent 的状态从此不一致（测试 `a subscriber that throws makes prompt() reject, skips the later subscribers for that event, and leaves the message out of the session entries`）。异步监听器返回的 Promise 也没人等，它 reject 就是一次 unhandledRejection（测试 `a subscriber that returns a rejecting promise does not fail the run; the rejection is unhandled`）。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;
declare const queue: { push(event: unknown): void; drain(): AsyncIterable<unknown> };
declare function persist(event: unknown): Promise<void>;
declare function log(error: unknown): void;

session.subscribe((event) => {
  try {
    queue.push(event); // synchronous hand-off only
  } catch (error) {
    log(error); // never let it escape into the run
  }
});

// The work happens off the event path, and its rejection is handled here instead of becoming an unhandled one.
for await (const event of queue.drain()) persist(event).catch(log);
```

## 一次请求的生命周期

```ts
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** The run did not settle in time. Check `sessionUnusable` before reusing the session. */
class RunTimedOutError extends Error {
  /** A snapshot taken when the deadline hit. True when the session must not be reused at that moment: a run is
   *  going (it has been asked to abort; a tool that ignores its abort signal keeps the session busy), or a compaction
   *  or a branch summary is in progress (not touched, it is not this text's), or the prompt has not started yet and
   *  will be aborted the moment the SDK starts it. False when the run had already settled and only its `agent_settled` handlers were
   *  still running. A session that was disposed looks like that last case and must not be reused either. */
  readonly sessionUnusable: boolean;
  constructor(message: string, sessionUnusable: boolean) {
    super(message);
    this.sessionUnusable = sessionUnusable;
  }
}

/** `prompt()` took the text without starting a run, so there is no reply to return. */
class PromptNotStartedException extends Error {}

/** How long `runOnce` waits for `prompt()` to report a failure once the run is over without a reply. `prompt()`
 *  rejects right after the settle handlers returned; a rejection delayed further, behind a deferred run of another
 *  caller, is not waited for and the caller gets a generic error instead. */
const PROMPT_ERROR_GRACE_MS = 100;

/** Runs one prompt to completion and returns the final text. Resolves once this run's `agent_settled` reaches the
 *  subscribers, which is after the `agent_settled` extension handlers returned. Rejects when the SDK refuses the
 *  prompt, an extension command or an input handler takes it without a run, the run fails, is aborted, is cut off,
 *  ends on a terminated tool batch or exceeds `timeoutMs`, and when older messages are still queued. At the deadline
 *  a run that is going is asked to abort at once. A text that has not started yet is not aborted then (another
 *  caller's run may be the active one): it is aborted the moment the SDK starts it, on the Agent itself, which holds
 *  after `dispose()` too. The session must still emit events: on a disposed one every call runs into the deadline. */
async function runOnce(session: AgentSession, text: string, timeoutMs: number): Promise<string> {
  const queued = session.pendingMessageCount;
  if (queued > 0) throw new Error(`${queued} message(s) queued from an earlier run would be answered together with this prompt; call clearQueue() first or resend them`);
  let chosen: string | undefined; // the last preflightResult report: how the SDK says what became of the text
  let decide!: (value: string) => void;
  const decided = new Promise<string>((resolve) => {
    decide = resolve;
  });
  let started = false;
  let settled = false;
  let aborted = false; // an abort during agent_before_settle leaves the last message's stopReason untouched
  let timedOut = false;
  let promptError: unknown; // why prompt() rejected, when it does
  let promptSettled = false;
  let notePromptSettled!: () => void;
  const promptOutcome = new Promise<void>((resolve) => {
    notePromptSettled = resolve;
  });
  let announceStart!: () => void;
  let announceSettled!: () => void;
  const runStarted = new Promise<void>((resolve) => {
    announceStart = resolve;
  });
  const runSettled = new Promise<void>((resolve) => {
    announceSettled = resolve;
  });
  const replies: AssistantMessage[] = [];
  // Text that outlived its deadline is stopped on the Agent's own `agent_start`. The session's event handling, which
  // `session.abort()` relies on to turn the abort request into `agent.abort()`, is switched off by dispose(); this
  // subscription is not. Between the SDK's report of `started` and `agent.prompt()` no other run can begin, so the
  // next `agent_start` belongs to this text.
  let stopNextStart = false;
  const stopNextRun = session.agent.subscribe((event) => {
    if (!stopNextStart || event.type !== "agent_start") return;
    stopNextStart = false;
    stopNextRun();
    session.agent.abort();
  });
  // The reply comes from this run's events, not from session.messages: a prompt that was handled before starting
  // leaves the previous reply as the last one, and overflow recovery can drop a failed message from that view.
  const unsubscribe = session.subscribe((event) => {
    // Text sent while agent_settled handlers still run is deferred behind what was deferred before it, and those
    // earlier runs start first. "started" is reported right before this run's own agent_start.
    if (chosen === undefined) return;
    if (!started) {
      if (event.type === "agent_start") {
        started = true;
        announceStart();
      }
      return;
    }
    if (event.type === "agent_settled" && !settled) {
      settled = true;
      aborted = event.aborted;
      announceSettled();
      return;
    }
    if (!settled && event.type === "message_end" && event.message.role === "assistant") replies.push(event.message);
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Which window the deadline hit decides what can still be stopped. A run of another caller is never touched.
      timedOut = true;
      let advice: string;
      let sessionUnusable: boolean;
      if (chosen !== "started") {
        // The SDK has not announced a start in this caller's name: the session deferred the text, or an input
        // handler, an extension command or a before_agent_start handler is still holding it. Either way there is no
        // run of this text to abort yet; it is stopped the moment its start is announced, before the first request.
        advice = "the prompt has not started: the session deferred it, or an input handler, an extension command or a before_agent_start handler is still holding it. It is aborted the moment it starts; do not send the text again";
        sessionUnusable = true;
      } else if (session.isStreaming) {
        // The run is going (or still inside its settle boundary). abort() is cooperative and may never settle, so
        // it is started but not awaited.
        session.abort().catch(() => undefined);
        advice = "the run was still going and has been asked to abort; a tool that ignores its abort signal keeps the session busy, so dispose the session before reusing it";
        sessionUnusable = true;
      } else if (session.isCompacting) {
        // The run is over. A compaction or a branch summary is in progress, started by an agent_settled handler or
        // another caller; it is not this text's, so it is left alone.
        advice = "the run had settled, but a compaction or a branch summary is in progress and was not touched; the session can be reused once it ends, or disposed";
        sessionUnusable = true;
      } else {
        // The run is over; only its agent_settled handlers may still be running. A session that no longer emits
        // events because it was disposed looks the same from here.
        advice = "the run had settled; the session can be reused once the agent_settled handlers return. A disposed session looks the same and must not be reused";
        sessionUnusable = false;
      }
      reject(new RunTimedOutError(`run timed out after ${timeoutMs} ms; ${advice}`, sessionUnusable));
    }, timeoutMs);
  });
  let refuse!: (error: unknown) => void;
  const refused = new Promise<never>((_resolve, reject) => {
    refuse = reject;
  });
  try {
    // prompt() is used for its rejections only. When it resolves says nothing about this run: without any run when
    // an extension command or an input handler took the text, before the run starts when the text was deferred, and
    // only after runs that a settled hook started afterwards. A rejection that comes after this call has returned
    // (a deferred prompt of another caller failing during this run's settle dispatch) has a handler here, so it
    // does not surface as an unhandled rejection.
    session
      .prompt(text, {
        preflightResult: (value) => {
          chosen = value;
          decide(value);
          if (!timedOut) return;
          if (value === "started") {
            // "started" is reported once the run is marked active and before the first model request. The abort is
            // asked of the session and, for a session that was disposed meanwhile, armed on the Agent.
            stopNextStart = true;
            session.abort().catch(() => undefined);
          } else {
            stopNextRun();
          }
        },
      })
      .then(
        () => {
          promptSettled = true;
          notePromptSettled();
        },
        (error: unknown) => {
          promptError = error;
          promptSettled = true;
          notePromptSettled();
          // prompt() is over for this text: no run of it can start any more, so the guard on the Agent has nothing
          // left to stop and must not wait for anybody else's agent_start.
          stopNextStart = false;
          stopNextRun();
          refuse(error);
        },
      );
    await Promise.race([decided, refused, timeout]);
    // Deferred text is reported the same way once its turn comes.
    if (chosen !== "started") throw new PromptNotStartedException("an extension command or an input handler took the prompt, so there is no new reply to return");
    await Promise.race([runStarted, refused, timeout]);
    await Promise.race([runSettled, refused, timeout]);
  } finally {
    clearTimeout(timer);
    unsubscribe();
    // A text that has not been announced yet keeps its guard on the Agent. It is released by the preflight report that
    // says the text will not run, by a rejection of prompt(), or by the `agent_start` it stops. A text whose holder
    // never returns keeps it: the guard is then not armed and aborts nothing.
    if (!timedOut || chosen !== undefined) stopNextRun();
  }
  if (aborted || replies.at(-1)?.stopReason === "aborted") throw new Error("run was aborted");
  const last = replies.at(-1);
  if (!last) {
    // prompt() reports a failure only after the settle handlers returned, which is after this caller saw
    // agent_settled. Give it a short, bounded moment so its reason is thrown instead of a generic one.
    let grace: NodeJS.Timeout | undefined;
    if (!promptSettled) {
      await Promise.race([promptOutcome, new Promise<void>((resolve) => {
        grace = setTimeout(resolve, PROMPT_ERROR_GRACE_MS);
      })]);
    }
    clearTimeout(grace);
    throw promptError ?? new Error("run produced no assistant message");
  }
  if (last.stopReason === "error") throw new Error(last.errorMessage ?? "model error");
  if (last.stopReason === "length") throw new Error("reply was cut off at the model output limit");
  // A tool batch that was terminated stops the run without a final assistant message.
  if (last.content.some((block) => block.type === "toolCall")) throw new Error("run ended on a terminated tool batch, without a final assistant message");
  return last.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}
```

规则：

- **订阅先于 `prompt()`。** 事件不重放，订阅晚了就丢开头的增量。
- **`prompt()` 什么时候 resolve，不代表这次运行到了哪一步。** 据 `dist/core/agent-session.js` 的 `prompt()` 与 `_emitAgentSettled()`，它有四个 resolve 时机，只有一个是完成信号：

| 情形 | `prompt()` 何时 resolve | 能否当这次运行的完成信号 |
|---|---|---|
| 文本被扩展命令或 `input` 处理器接走 | 不发起运行就 resolve，但仍要等接走它的扩展命令或 `input` 处理器返回（测试 `prompt() resolves without a run when an input handler takes the text, but only after that handler returned`、`prompt() resolves without a run when an extension command handler takes the text, but only after that handler returned`）；没有运行（测试 `runOnce reports PromptNotStartedException for a top-level extension command: the command runs and the model is not asked`、`runOnce refuses to return the previous turn's answer when an input handler takes the prompt without starting a run`） | 不能：没有回答 |
| 在 `agent_settled` 派发期间发送（某个处理器或订阅回调还没返回） | 立即；运行在派发结束后才开始（测试 `a prompt sent while agent_settled is still being dispatched is deferred, and runOnce returns the answer of the run its text starts later`） | 不能：运行还没开始 |
| 正常发起一次运行 | 本次运行结算、`agent_settled` 的处理器都返回之后，含自动重试与溢出压缩的时间（据源码） | 能，但比 `agent_settled` 事件晚 |
| 派发期间又记下了别的 prompt | 等那些运行也结束（据源码） | 不能：比自己的运行晚 |

所以 `runOnce` 只把 `prompt()` 的 reject 当作 SDK 的拒绝原样抛出（测试 `runOnce passes on the SDK's refusal when a run is already streaming`），答案取自本次运行自己的事件：SDK 通过 `prompt()` 的 `preflightResult` 回调回报 `started` 之后的那次 `agent_start`，到它的 `agent_settled` 为止（测试 `when two prompts are deferred in the same dispatch, runOnce returns the answer of the run its own text started`）。`preflightResult` 是 `PromptOptions` 上的公开字段，类型声明里注明它是 RPC 模式用的内部钩子、prompt 被拒绝时不会调用：升级后它若有变动，`runOnce` 要跟着改。扩展的 `agent_settled` 处理器先于订阅回调执行，所以 `runOnce` 返回时它们已经跑完。`runOnce` 靠会话的事件通道：会话 `dispose()` 之后它收不到任何事件，每次调用都会等到期限，而模型照样被调用（测试 `runOnce on a disposed session runs into its deadline: the model is still called, but no event comes back`）。
- **在 `agent_settled` 派发期间发送的 prompt 会被推迟，SDK 没有取消它的入口。** 某个 `agent_settled` 处理器或订阅回调还没返回时，发出的文本被 SDK 记下，等派发结束才真正运行：`prompt()` 立即 resolve（测试 `when two prompts are deferred in the same dispatch, runOnce returns the answer of the run its own text started`）。这时会话算空闲（`isIdle` 为 `true`），所以 `abort()` 拦不住它，`waitForIdle()` 也不等它；`dispose()` 同样拦不住，被推迟的文本之后照常运行，工具的副作用照样发生（测试 `a deferred prompt that did not come from runOnce is not stopped by abort(), waitForIdle() or dispose()`）。例外是那个处理器启动了一次压缩或分支摘要：两者都让 `isCompacting` 为真，会话就不算空闲。派发结束时它还在进行，这条普通文本就不会运行——SDK 的 `prompt()` 预检以 `Cannot submit a prompt while compaction is in progress` 拒绝它。已注册的扩展命令是例外：命令处理器先于这项检查执行，被推迟的命令照常运行，发它的 `prompt()` resolve（测试 `a registered extension command that was deferred behind that dispatch still runs: the command handlers run before the compaction check`）。这个 reject 出在派发被扣住的那个 `prompt()` 上，被推迟的 `prompt()` 自己早已 resolve，所以只拿得到后者就看不到它。这时调 `abort()` 会取消那次压缩，并且等它结束才返回（测试 `abort() during a compaction that a settle handler started waits for it to end, and a text deferred behind that dispatch is refused instead of run`；分支摘要走的是同一处预检和同一个 `abort()`，据源码 `dist/core/agent-session.js`，未实测）。`runOnce` 自己发出的文本是例外：超时之后它一启动就被中止，模型收不到请求。这一条在会话被销毁之后同样成立，因为中止挂在 Agent 自己的事件上，不经过会话的事件通道（测试 `a timed-out prompt that was deferred, or is still held by an input handler, is not sent to the model even when the host disposes the session first`）。会话还活着时，这条文本已经作为 user 消息进了会话，后面跟一条 `stopReason: "aborted"` 的 assistant 消息（测试 `runOnce's timeout reports an unusable session while its prompt is still deferred, and the prompt is aborted the moment it starts`）。`runOnce` 遇到这种情况返回它自己那一轮的答案，不管它是从订阅回调里还是从扩展处理器里调用的（测试 `a prompt sent while agent_settled is still being dispatched is deferred, and runOnce returns the answer of the run its text starts later`、`runOnce called from an agent_settled extension handler returns the answer of the deferred run`）。自动续跑的钩子要自己持有这个 Promise，并且经 `runOnce` 发；直接 `await session.prompt()` 拿不到那一轮的结果，也拦不住它。
- **超时不能只靠 `abort()`。** `abort()` 只对已经标记为活动的运行有效，并且是协作式的：工具把信号传进每个 `await`，它才保证返回。所以 `runOnce` 到了期限就 reject，不等运行自己停，并按期限落在哪个窗口处理。SDK 已经报告这次文本 `started` 而运行还在进行，包括 `agent_start` 处理器还没返回的时候：到点立刻 `abort()`。文本还没有被报告 `started`（被推迟，或被 `input` 处理器、扩展命令、`before_agent_start` 处理器扣住）：到点不中止，那时分不清活动的运行是不是别的调用者的，等 SDK 报告它启动时再中止；对 `before_agent_start` 来说这仍在第一个模型请求之前。两种情况模型都收不到请求（测试 `runOnce's deadline while a before_agent_start or an agent_start handler is still running stops the run before its first model request`）。这个待命的中止只等一次 `agent_start`：文本在启动前就被 SDK 拒绝时（例如 `agent.prompt()` 在发出 `agent_start` 之前抛错，`prompt()` 以 reject 结束），待命被撤掉，不会去中止别的调用者的下一次请求（测试 `a guard left on the Agent by a timed-out text is released when prompt() then fails before the run starts, so the next request is not aborted`）。扣住文本的处理器抛了异常不算这种拒绝：异常交给 `onError`，`prompt()` 照常 resolve，文本随后启动，待命在它自己的 `agent_start` 上把它中止，模型收不到请求，下一条请求不受影响（测试 `a guard left on the Agent by a timed-out text is released when the handler holding the text throws: the error goes to onError, prompt() resolves, and the run is stopped as it starts`）；扣住文本的处理器一直不返回时，这次 `runOnce` 已经以超时返回，它留下的待命没有上膛（据这段代码：待命只在 SDK 报告 `started` 之后才上膛），什么也不中止。运行已经结算而一次压缩或分支摘要还在进行（两者都让 `isCompacting` 为真，测试 `session.isCompacting is true while a branch summary is being made, and session_before_compact is not dispatched for it`）：它不被碰，它是某个 `agent_settled` 处理器或别的调用者启动的（测试 `runOnce's deadline while a settle handler's compaction is running reports the compaction and leaves it alone`）。拿到 `RunTimedOutError` 之后看 `sessionUnusable`，它是期限那一刻的快照：
  - `true`：这个会话**此刻不能复用**。运行可能还在后台跑，工具不响应信号时它不会停（测试 `runOnce still times out when a tool ignores the abort signal; the session stays busy until the tool returns`），要等它返回的 `abort()` 也就不返回（据源码 `dist/core/agent-session.js` 的 `abort()`）；或者文本还没开始；或者一次压缩或分支摘要还在进行。`dispose()` 它，给用户换一个新会话，并且**不要重发同一段文本**：会话还活着时，被推迟的那条被中止后已经留在会话里，重发会出现两遍。
  - `false`：运行已经结算，只是 `agent_settled` 处理器还没返回。回复已经完整地留在会话里，处理器返回后会话可以接着用，紧接着发的下一条会被推迟到那时（测试 `runOnce's timeout reports a reusable session when only the agent_settled handlers are still running, and the next call waits for them`）。已经销毁的会话看起来也是这样，提示里会说明；它不能复用。

  `abort()` 的覆盖范围见 [F04](scenarios/F04-abort-session.md)。
- **"没有启动运行"也算失败。** `input` 处理器返回 `{ action: "handled" }`、或 prompt 命中扩展命令时，`prompt()` 正常 resolve 但没有发起运行。只看 `session.messages` 的最后一条 assistant，会把**上一轮**的回答当成这次的结果返回（测试 `runOnce refuses to return the previous turn's answer when an input handler takes the prompt without starting a run`）。所以 `runOnce` 抛 `PromptNotStartedException`，并且只从本次运行的事件里取回复；顶层命令也是一样，命令照常执行，模型不被请求（测试 `runOnce reports PromptNotStartedException for a top-level extension command: the command runs and the model is not asked`）；被推迟的 prompt 轮到它时被命令接走，同样是这个结果（测试 `runOnce reports PromptNotStartedException for a deferred prompt that an extension command takes`）。
- **被中止的运行不返回文本。** 在 `agent_before_settle` 边界上被中止的运行，回复的 `stopReason` 仍是 `"stop"`，只有 `agent_settled.aborted` 说明它被中止过；`runOnce` 以此抛出 `run was aborted`（测试 `runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop`）。
- **不返回半截结果。** 下面三种情况 `runOnce` 都 reject：队列里还留着上一轮的 steering / follow-up，它们会被这次 prompt 一起回答（据源码的队列语义；测试 `runOnce refuses a session that still holds queued messages from an earlier run` 只证明拒绝）；回复在模型输出上限处被截断（测试 `runOnce rejects a reply that was cut off at the model output limit`）；整批工具调用被 `terminate` 结束，没有最终的 assistant 消息（测试 `runOnce rejects when a terminated tool batch ends the run without a final answer`）。
- **两种结果不是 reject。** 本次运行结算后某个 `agent_settled` 钩子又启动了一轮时，`runOnce` 返回的仍是**这次**运行的答案，那一轮在它返回之后才开始（测试 `runOnce returns this run's answer even when a settled hook starts another run`）。模型确实只回了空文本时 `runOnce` 返回空字符串，这是合法结果，怎么呈现由宿主决定（测试 `runOnce returns an empty string when the model replies with empty text`）。运行没有留下 assistant 消息而 `prompt()` reject 了时，`runOnce` 抛的是 `prompt()` 的那个错误，不是一句笼统的话；它为此只等一小段有上限的时间，拒绝被别的推迟运行拖得更晚时，得到的是笼统的 `run produced no assistant message`，原因仍在 `prompt()` 自己的 reject 里（测试 `runOnce throws the error prompt() rejected with when a subscriber throws, not a generic message`、`when prompt()'s rejection is delayed behind a deferred run of another caller, runOnce reports a generic error while prompt() still rejects with its own`）。
- **一次 `prompt()` 可能产生多条 assistant 消息**（每个工具批次前一条，一条里可以有多个 toolCall）。给前端的"最终回答"取本次运行最后一条 assistant 的文本，流式过程取 `message_update`。
- **结果与状态从 `SessionManager` 取。** 运行结束后读 `getEntries()` 做增量落库；`entry_appended` 对普通消息不触发。
- **给客户端的取消绑到 `session.abort()`。** 中止不会抛异常。运行已经开始时，`agent_settled.aborted` 为 `true`；最后一条 assistant 消息的 `stopReason` 通常是 `"aborted"`，但在 `agent_before_settle` 边界上中止时它仍是 `"stop"`，以 `agent_settled.aborted` 为准（测试 `runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop`）。预检阶段（运行还没标记为活动）调 `abort()` 立即返回，那次 prompt 照常发起运行（测试 `abort() during prompt preflight returns as idle while the prompt still starts a model run`）。覆盖范围见 [F04](scenarios/F04-abort-session.md)。

## 错误怎么传播

| 错误来源 | 表现 | 宿主要做的 |
|---|---|---|
| 模型或网络 | 最后一条 assistant 消息 `stopReason: "error"` + `errorMessage`；`prompt()` 正常 resolve。自动重试默认开启（最多 3 次），发生在返回之前 | 检查 `stopReason`，转换成你自己的错误响应 |
| 工具 | 一条 `isError: true` 的工具结果，模型会看到并继续 | 要终止整轮，对同批**每一个**被拦的调用都返回 `{ block: true, terminate: true }`。只给一条设不会终止（测试 `terminate ends the run only when every tool result in the batch carries it; one terminated call among two does not`） |
| 会话存储写不进去（只读、磁盘满、配额） | `prompt()` 抛出写入的原始错误：`EACCES` 已实测（测试 `a session-file write failure rejects prompt() while the SessionManager keeps its old entries`）；`ENOSPC` / `EDQUOT` 没有真实写满磁盘，是在同一条写入边界上注入对应错误码验证的（测试 `a simulated ENOSPC or EDQUOT from the session file write follows the same path as a read-only file`）。本次运行的消息没有进 `SessionManager` | 视为会话不可继续：记录原始错误，重建或新建会话，不要在同一个会话上重试。见 [F01](scenarios/F01-session-persistence.md) |
| 宿主的订阅监听器 | 取决于在哪个事件上抛出。assistant 消息的 `message_start` / `message_end`：`prompt()` 以该错误 reject，这条 assistant 消息不进会话条目。`agent_start` / `turn_start`：`prompt()` 正常 resolve，回复变成一条 `stopReason: "error"` 的 assistant 消息，system 与 user 消息没有落盘。`message_update` / `tool_execution_*`：同样是一条错误回复，之前的消息都在。`agent_end`：两样一起发生，`prompt()` reject，会话里还多落一条错误回复，正常的回复和它都在。`agent_settled`：回复照常，`prompt()` reject（测试 `what a throwing subscriber does depends on the event: message_start and message_end reject prompt(), agent_end does both, most other events end the run as an error reply, agent_settled is absorbed`、`a subscriber that throws makes prompt() reject, skips the later subscribers for that event, and leaves the message out of the session entries`） | 监听器里 `try/catch`；给前端转发事件的代码自己兜住发送异常，否则一次发送失败会显示成模型错误（[E06](scenarios/E06-streaming-events.md)） |
| 扩展处理器（`tool_call` 除外） | 交给 `onError`；没绑定监听时被静默丢弃 | 绑定 `onError` 并写日志 |
| `tool_call` 处理器 | 抛出的异常变成该工具的一条错误结果，模型看得到；**不经过 `onError`**（测试 `a tool_call handler that throws fails that call and is not reported through onError`） | 审批、护栏要自己 `try/catch`，把失败转成明确的 `{ block: true, reason }`，见 [D04](scenarios/D04-confirm-destructive.md) |
| 宿主代码 | 普通异常 | 正常 `try / catch` |
| 加载期（设置、skill、扩展有问题） | 不抛异常。诊断在 `createAgentSession` 返回的 `extensionsResult.errors / warnings`、`resourceLoader.getSkills().diagnostics`、`settingsManager.drainErrors()` | 创建会话后逐个检查并写日志。用 `AgentSessionRuntime` 时还可以调 `takeUnreportedDiagnostics()` |
| prompt 被接走，没有发起运行 | `prompt()` resolve，但没有运行；`runOnce` 抛 `PromptNotStartedException` | 这条文本不会再有回答：不要返回旧的回答，也不要重发 |
| 在 `agent_settled` 派发期间发送的 prompt | `prompt()` 立即 resolve，运行在派发结束后才开始；不是 `runOnce` 发出的文本，超时、`abort()`、`dispose()` 都拦不住它 | 用 `runOnce` 等它自己的答案，它超时的文本在启动时被中止；不要重发 |

## 人工审批与长等待

SDK 会话没有界面，`ctx.ui.confirm()` 恒为 `false`，依赖确认框的工具会被静默拦截。服务端有两条路：纯规则的政策用 `tool_call` 处理器返回 `{ block: true, reason }`；确实需要真人点头的，把请求排进宿主的审批队列，由扩展在应答后放行或拦截。两种做法的代码与失败时的默认行为见 [D04](scenarios/D04-confirm-destructive.md)。

长等待不要占着 HTTP 请求：让 `prompt()` 在后台跑，请求立即返回任务 ID，进度走 [E06](scenarios/E06-streaming-events.md) 的事件桥。

## 退出与资源释放

`session.dispose()` 会中止运行、让扩展上下文失效、取消缓存预热，并释放 provider 的会话级资源。它**不派发** `session_shutdown`，所以扩展在 `session_start` 里建立的连接、定时器、MCP 子进程不会被告知退出。

```ts
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Stops every session that is in `sessions` when called, each within `graceMs`, and waits at most `graceMs` for
 *  credential writes to land, in parallel. It does not delete per-session directories: their owner does that. */
async function shutdown(sessions: Map<string, AgentSession>, modelRuntime: ModelRuntime, graceMs: number): Promise<void> {
  await Promise.all([
    ...[...sessions.values()].map(async (session) => {
      const deadline = Date.now() + graceMs;
      // A tool or an extension handler that never returns would otherwise keep the process alive forever. The first
      // half of the budget goes to stopping the run; the rest is left for the shutdown handlers, which flush buffers
      // and close connections and must not be starved by a tool that ignores its abort signal.
      await giveUpAfter(session.abort(), Math.max(0, deadline - graceMs / 2 - Date.now()));
      await giveUpAfter(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), Math.max(0, deadline - Date.now()));
      try {
        // A session that fails to tear down (a session-resource cleanup that throws) must not stop the others.
        session.dispose();
      } catch {
        // A session-resource cleanup error does not go through the extension error listener; log it here if it
        // matters. Nothing more can be done during exit.
      }
    }),
    // An unfinished credential write (a background OAuth refresh) must not hold up the exit either.
    giveUpAfter(modelRuntime.settleCredentialWrites(), graceMs),
  ]);
  sessions.clear();
}
```

- **退出路径上的每一步都要有上限。** `abort()` 会等不返回的工具，`session_shutdown` 会等不返回的处理器；不设上限，进程就退不出去（测试 `shutdown() finishes and notifies extensions even when a tool ignores the abort signal`、`shutdown() gives up waiting for a session_shutdown handler that never returns`）。上限用的计时器要 `unref()`，空闲进程才不会白等到期；每次调用返回时还要把它清掉，不然每次调用都留下一个计时器。同一条测试看着两件事：它数 kit 启动过、调用返回后仍挂着的计时器（测试 `shutdown() leaves no timer behind: an idle process exits without waiting out the grace period`）。
- **`graceMs` 是每个会话的总预算，不是每一步的。** 前一半留给 `abort()`，余下的留给 `session_shutdown` 处理器；凭据写入与它们并行，上限同样是 `graceMs`。工具和处理器都不返回时，`shutdown()` 在一个预算多一点的时间内返回，不是两个（测试 `shutdown() keeps to one grace period per session when both the tool and the shutdown handler never return`）。按产品给进程的退出时限来定 `graceMs`，不要自己先除以二。
- **`graceMs` 之外还要给宿主自己的收尾留余量。** `shutdown()` 返回之后还要关 HTTP、刷日志、结束子进程，而编排器强杀进程的时限是硬的：`graceMs` 取"退出时限减去收尾时间"，再留一个到点强退的兜底。先让扩展收到 `session_shutdown`，它们自己启动的子进程才有机会自己关；之后还没关的由宿主强制结束。

```ts
import type { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";

declare const sessions: Map<string, AgentSession>;
declare const modelRuntime: ModelRuntime;
// The shutdown() above.
declare function shutdown(sessions: Map<string, AgentSession>, modelRuntime: ModelRuntime, graceMs: number): Promise<void>;
declare function closeHttpServer(): Promise<void>;
declare function stopChildProcesses(): Promise<void>;

// The orchestrator kills the process this long after SIGTERM. shutdown() takes most of that time, the rest is for
// what the host does afterwards, and the last-resort exit still comes before the deadline.
const EXIT_DEADLINE_MS = 10_000;
const HOST_WRAP_UP_MS = 1_500;
process.once("SIGTERM", () => {
  setTimeout(() => process.exit(1), EXIT_DEADLINE_MS - 250).unref();
  void (async () => {
    await shutdown(sessions, modelRuntime, EXIT_DEADLINE_MS - HOST_WRAP_UP_MS);
    await Promise.all([closeHttpServer(), stopChildProcesses()]);
    process.exit(0);
  })();
});
```

- **先 `abort()` 再派发 `session_shutdown`，但别在关闭处理器里假定运行已经停了。** `abort()` 在预算内完成时，之后不会再有运行事件。工具不响应信号、前一半预算耗尽时，运行还在推进，`session_shutdown` 处理器执行期间 `message_end`、`agent_settled` 照样到达（测试 `run events can still arrive while session_shutdown handlers run, because abort() had used up its half of the budget`）。关闭处理器要按可能重入来写：刷缓冲、关连接做成幂等的，不要依赖"事件已经停了"。
- **一个会话拆不掉，不影响其他会话。** `session.dispose()` 可能抛错（见上文 `dispose()` 一节）；`shutdown()` 对每个会话单独隔离它，map 照样清空（测试 `shutdown() keeps going when a session's dispose() throws, and still empties the map`）。
- **`shutdown()` 只停调用那一刻在 `sessions` 里的会话（据源码：它先对 map 取一次快照），只停会话，不删目录。** 停机期间不要再往 `sessions` 里加会话：后来者不会被停，却会被最后的 `clear()` 从表里去掉（据源码）。 它接收的是裸 `AgentSession`，每个会话的 `agentDir` 归所有者删：用 `createIsolatedSession` 的宿主要保留 `IsolatedSession`，退出时逐个调 `dispose()`，或者自己删。
- **同一个会话只走一条收尾路径。** 先 `dispose()` 再放进 `shutdown()`，扩展会第二次收到 `session_shutdown`，拿到的上下文已经失效（测试 `shutdown() on a session that dispose() already tore down tells extensions a second time, on a stale context`）。两段代码都留着时，每个会话只用其中一段。
- **用 `AgentSessionRuntime` 管理会话时，它的 `dispose()` 会自己派发 `session_shutdown`**（测试 `AgentSessionRuntime.dispose() emits session_shutdown for the active session`）。
- **退出前 `await modelRuntime.settleCredentialWrites()`**，避免丢掉刚轮换的令牌（类型声明的注释明确要求）。`shutdown()` 里它和会话收尾并行，同样有上限。
- **扩展启动的子进程不受 `dispose()` 管理**（据源码 `dist/core/agent-session.js` 的 `dispose`）。给它们设超时，超时后由宿主强制结束。
- **`dispose()` 之后不要复用会话。** 底层运行结算后再 `prompt()` 仍能跑模型，但不再派发事件、不写 `SessionManager`，见 [F04](scenarios/F04-abort-session.md)。

## 多租户

- **凭据是 `ModelRuntime` 级的状态。** `setRuntimeApiKey(providerId, apiKey)` 改的是整个运行时，没有"每个会话一套密钥"的入口。不同租户用不同密钥时，每个租户（或每种密钥）建一个 `ModelRuntime`，把它传给 `createIsolatedSession`，不要让持不同密钥的租户共用一个运行时；完整写法见 [A05](scenarios/A05-custom-cwd.md)。或者把鉴权收敛到内网网关，宿主只用一个凭据。
- **每个租户一个 `ModelRuntime` 隔离不了环境里的密钥。** 凭据解析会读进程环境与宿主 HOME，这些是进程级的（见上文"这个工厂隔离不了的"）。所以服务端要么给进程一个干净的环境（不把任何 provider 密钥放进 `process.env`，运行用户没有 ADC 文件和对应的环境变量），要么在启动时自检并拒绝带病启动：

```ts
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Refuses to start when a runtime offers a provider that is not in `expected`, or, for each entry of `keys`
 *  (provider id → the key the host injected), when the runtime would use a different key for it: the process
 *  environment can supply a same-named provider, which the list alone lets through. */
async function assertOnlyProviders(
  runtime: ModelRuntime,
  expected: readonly string[],
  keys: Readonly<Record<string, string>> = {},
): Promise<void> {
  await runtime.refresh({ allowNetwork: false });
  const offered = new Set(runtime.getAvailableSnapshot().map((model) => model.provider));
  const problems = [...offered].filter((provider) => !expected.includes(provider)).map((provider) => `${provider} is not in the expected list (${runtime.getProviderAuthStatus(provider).source ?? "unknown source"})`);
  for (const [provider, key] of Object.entries(keys)) {
    const auth = await runtime.getAuth(provider);
    if (auth?.auth.apiKey !== key) {
      problems.push(`${provider} would not use the injected key (${auth ? (runtime.getProviderAuthStatus(provider).source ?? "unknown source") : "no credential"})`);
    }
  }
  if (problems.length > 0) throw new Error(`credential check failed: ${problems.join("; ")}`);
}
```

这是两道检查。第一道是 **provider 白名单**：`expected` 写这个租户自己的凭据会配置出的 provider 名单，运行时多出任何一个都让启动失败。第二道是 **密钥核对**：`keys` 写宿主为每个 provider 注入的密钥，运行时实际会用的和它不同就让启动失败；不传 `keys` 时只查名单。环境变量里恰好有同名 provider 的密钥时，白名单会放过去，这一道能拦住（测试 `a runtime whose auth file is empty still reports a provider as configured when its key is in the process environment`，环境里的密钥顶替注入的密钥）；文件里的密钥与注入的不同时同样拦住（测试 `the credential source that getProviderAuthStatus() reports tells an auth-file key from an injected one`）。两件事要分开写对：`expected` 只写这个租户的凭据确实会配置出的 provider，多一个就失败；`keys` 写宿主为每个 provider 注入的那把密钥，缺了密钥的 provider 不要靠"名单里有它"兜底，在请求层拒绝。把静态配置里的 provider 名直接抄进 `expected`，真正的环境密钥就会被放过去。`keys` 里只放用 API key 的 provider：对存着 OAuth 凭据的 provider 做核对会走刷新流程，可能联网（据 `pi-ai/dist/auth/resolve.js` 的 `resolveStoredOAuth`，未实测）。

两道检查都只在调用的那一刻看一眼，之后调 `setRuntimeApiKey()` 改掉运行时不会再被发现，所以放在每次注入密钥之后。错误信息里的来源标签是 SDK 的 `AuthStatus.source`（`environment` / `stored` / `runtime` / `fallback` / `models_json_key` / `models_json_command`，据 `dist/core/provider-composer.d.ts`），没有凭据时写 `no credential`，取不到来源时写 `unknown source`（这一支没有测试）。它说明 SDK 从哪里拿到这把密钥，不能反过来当成"环境变量里一定有它"：代码里注册的 provider 也记作 `environment`（测试 `the credential source that getProviderAuthStatus() reports tells an auth-file key from an injected one`）。

- **会话目录、设置、历史一律每会话一份**，绝不共用。
- **`bash` 继承宿主的全部环境变量**（测试 `bash inherits the host environment and exposes PI_* session variables`）。凭据不要放进 `process.env`；或者用 `spawnHook` 白名单化传给 shell 的环境变量（测试 `a spawn hook can strip environment variables and session metadata from bash`）；更彻底的是不开 `bash`，见 [I04](scenarios/I04-sandbox.md)。
- **不要用 `PI_CODING_AGENT_DIR` 做租户隔离。** 它是进程级的全局开关，`getAgentDir()` 每次调用都读取它，进程内一改，之后所有走默认路径的组件都跟着变。需要不同 agent 目录就给每个会话显式传 `agentDir`。MCP 扩展默认的 `mcp.json` 与 OAuth 凭据库是例外：它们读的是进程级的 `getAgentDir()`，会话的 `agentDir` 管不到（见 [H08](scenarios/H08-codemode-mcp.md)）。
- **租户之间要求强隔离时，进程内做不到。** 把每个租户的会话放进独立的子进程或容器，见 [architecture.md](architecture.md) 与 [I04](scenarios/I04-sandbox.md)。

## 可观测与成本

| 关注点 | 从哪取 |
|---|---|
| 单次请求的 token 与费用 | `message_end` 的 assistant 消息上的 `usage`（`input` / `output` / `cacheRead` / `cacheWrite` / `cost`） |
| 会话累计 | `session.getSessionStats()`：消息数、工具调用数、token 合计、`cost`、上下文占用 |
| 上下文余量 | `session.getContextUsage()`（估算 token 数、窗口大小、百分比；压缩后可能为 `null`） |
| 运行进度 | 事件流本身，见 [04-events](sdk_doc/04-events.md) |

会额外产生模型调用的三个默认行为：自动重试（默认开启）、上下文溢出时的自动压缩、缓存预热（默认 `"idle"`）。它们都会让"一次请求"的成本高于一次模型调用的成本，预算要按运行而不是按调用算。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 设了五个 `no*` 开关，容器启动时仍然联网装包 | `reload()` 无条件为设置里的 `packages` 运行安装器，`no*` 管不到 | 内存设置里不放包；预先装好；或设 `PI_OFFLINE`，见 [I01](scenarios/I01-pi-package.md) |
| `bash` 工具能 `echo` 出 API key | shell 继承宿主的全部环境变量 | 凭据不进 `process.env`，用 `spawnHook` 白名单，或不开 `bash` |
| 内联扩展注册了工具，模型却看不到 | `tools: []` 连扩展工具一起不注册 | 把工具名列进 `tools` |
| 同一租户的请求偶发串会话 | 共用了 `SessionManager` 或 agent 目录 | 每会话独立目录与内存会话 |
| 两个请求同时 `prompt()` 同一个会话，一个报错 | 一个会话同一时刻只能跑一轮 | 每会话一条串行队列 |
| 运行中发来的 `/xxx` 被当成了命令执行 | 扩展命令的派发排在 streaming 检查之前；命中命令时 `input` 处理器被跳过，拦不到它（测试 `an extension command runs before the input handlers, which never see the command text`） | 不要把外部输入原样交给 `prompt()`；传 `{ expandPromptTemplates: false }` 时斜杠文本原样进入（测试 `expandPromptTemplates: false keeps slash text verbatim and does not dispatch an extension command`），或在宿主侧拦掉 |
| HTTP 请求超时后会话仍然忙 | 只断了连接，没有 `abort()`；或工具不响应信号，`abort()` 也不返回 | 用上面的 `runOnce`；`sessionUnusable` 为 `true` 时 `dispose()` 该会话，并且不要重发 |
| 超时之后接口返回了上一轮的回答 | prompt 被 `input` 处理器或扩展命令接走，没有发起运行 | 用会抛 `PromptNotStartedException` 的 `runOnce` |
| 结算钩子里发出的下一条请求，`await prompt()` 立刻就过了，却迟迟没有回答；或者同一条被发了两次 | `agent_settled` 派发期间发送的 prompt 被推迟，`prompt()` 立即 resolve，`waitForIdle()` 也不等它 | 用 `runOnce` 等它自己的答案；不要因为"没有马上开始"而重发 |
| 超时之后同一个会话又收到一条请求，结果两条都跑了 | 被推迟的 prompt 不是 `runOnce` 发出的，超时、`abort()`、`dispose()` 都取消不了 | 下一条经 `runOnce` 发，它超时的文本启动即被中止；仍然不要重发 |
| 接口返回的话在半截处断掉 | 回复在模型输出上限处被截断 | 用会拒绝这种情况的 `runOnce` |
| 接口返回了空内容，日志里是整批工具被 `terminate` | 运行停在工具批次上，没有最终的 assistant 消息 | 用会拒绝这种情况的 `runOnce` |
| 这次的回答里混进了上一轮留下的消息 | 队列里还有上一轮的 steering / follow-up，这次 prompt 把它们一起回答了 | 用会拒绝的 `runOnce`；先 `clearQueue()`，或把它们发完 |
| 模型确实回了空串 | 合法结果 | `runOnce` 返回 `""`，是否当失败由宿主决定（测试 `runOnce returns an empty string when the model replies with empty text`） |
| 某次运行之后会话历史少了刚生成的回复，或 agent 状态里多了一条空的错误消息 | 订阅监听器抛了异常，或会话文件写不进去 | 监听器里 `try/catch`；写入失败后会话不可继续，重建它 |
| 模型报错但接口返回了成功 | 模型错误不抛异常 | 检查最后一条 assistant 消息的 `stopReason` |
| 策略处理器崩溃了，`onError` 里却没有任何日志 | `tool_call` 处理器的异常变成工具的错误结果，不走 `onError` | 处理器自己 `try/catch`，见 [D04](scenarios/D04-confirm-destructive.md) |
| 部署后进程退不出去 | 工具不响应信号，或扩展、MCP 子进程还在 | 退出的每一步设上限；先派发 `session_shutdown`，子进程超时后强制结束 |
| 退出比预算慢了一倍 | `abort()` 和 `session_shutdown` 各给了一个完整的预算 | 用一个按会话计算的截止时间，像上面的 `shutdown()` |
| 进程被编排器强杀，日志没刷完 | `graceMs` 用满了退出时限，宿主自己的收尾没时间 | `graceMs` 取"退出时限减去收尾时间"，再加一个到点强退的兜底 |
| 关闭处理器里看到状态还在变 | 工具没响应中止，运行在 `session_shutdown` 期间还在推进 | 关闭逻辑写成幂等，不依赖"运行已停止" |
| 请求都结束了，进程还多等了两秒才退出 | 收尾用的计时器没有 `unref()`、没有清掉 | 计时器 `unref()`，`Promise.race` 之后 `clearTimeout` |
| 退出时一个会话拆除失败，其余会话也没收尾 | `session.dispose()` 抛错：pi-ai 登记的会话资源清理里有一个失败 | 用按会话隔离错误的 `shutdown()`；`dispose()` 失败可以重试 |
| 进程退出了，临时目录还在 | `shutdown()` 只停会话，不删目录 | 保留 `IsolatedSession` 调 `dispose()`，或自己删 |
| 同一个会话先 `dispose()` 再 `shutdown()`，扩展收到两次 `session_shutdown`，第二次读 `ctx` 报 stale | 两条收尾路径各派发一次 | 每个会话只走一条 |
| 服务端用户输入 `/xxx` 触发了命令 | 斜杠开头的 prompt 会匹配命令与模板 | 面向外部输入时传 `{ expandPromptTemplates: false }`，或在宿主侧解析命令 |
| 扩展里的异常没有日志 | 没有绑定 `onError` | `bindExtensions({ mode: "print", onError })` |
| 改了 `PI_CODING_AGENT_DIR` 之后，别的会话的目录也跟着变了 | 它是进程级全局变量，每次调用 `getAgentDir()` 都读取 | 不靠它隔离；每个会话显式传 `agentDir` |
| 启动自检通过了，租户却用上了别的来源的密钥 | `expected` 抄的是静态配置，环境变量里同名的密钥也在名单里 | `expected` 只写该租户凭据配置出的 provider，并把注入的密钥交给 `keys` 核对；进程环境保持干净 |

## 相关

- 上线前过一遍安全边界：[B04](scenarios/B04-project-trust.md)（项目信任）、[D06](scenarios/D06-protected-paths.md)（路径限制）、[I04](scenarios/I04-sandbox.md)（沙箱）、[I01](scenarios/I01-pi-package.md)（包与安装）
- 最小骨架与默认值：[A01](scenarios/A01-minimal-startup.md) ｜ 选型与进程边界：[architecture.md](architecture.md)
- 流式输出：[E06](scenarios/E06-streaming-events.md) ｜ 中止与超时：[F04](scenarios/F04-abort-session.md) ｜ 多会话与子 Agent：[H06](scenarios/H06-multi-agent.md)
- 审批：[D04](scenarios/D04-confirm-destructive.md) ｜ 凭据来源：[B01](scenarios/B01-auth-config.md) ｜ 设置项：[B02](scenarios/B02-settings.md)
