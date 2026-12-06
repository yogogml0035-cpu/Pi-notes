# B01 · 配置 API key、OAuth、凭据来源

> 适用 1.8.0 ｜ 何时读：要把模型凭据接进自己的服务，决定密钥从哪来、怎么注入、怎么轮换，以及 OAuth 在无界面环境里怎么处理 ｜ 核对来源：`dist/core/model-runtime.d.ts`、`dist/core/auth-storage.d.ts`、`dist/core/runtime-credentials.d.ts`、`pi-ai/dist/auth/types.d.ts`、`pi-ai/dist/auth/credential-store.d.ts`、`pi-ai/dist/auth/resolve.d.ts`、`docs/providers.md`、`docs/environment-variables.md`、`examples/sdk/09-api-keys-and-oauth.ts`、`validation/src/11-scenario-b.test.ts`

## 目标与常见误区

0.x 的入口在这里全部作废：`AuthStorage` 不在主入口导出（只导出了 `readStoredCredential`），没有 `ModelRegistry.create()`，也没有能传给会话的 `authStorage` 选项。凭据只属于 `ModelRuntime`，通过 `ModelRuntime.create({ credentials })` 或 `authPath` 指定来源。

最容易带错的三个假设：

- **以为 `authPath` 指向的文件会被读取**：一旦传了 `credentials`，`authPath` 就被忽略。注入存储是服务端的首选做法（测试 `an injected credential store is used instead of an existing auth file at authPath`、`an injected credential store replaces auth.json for ModelRuntime`）。
- **以为 `setRuntimeApiKey()` 会写盘**：它只写在该 `ModelRuntime` 实例的内存覆盖层，`auth.json` 保持不变，同进程的其它 runtime 也看不到（测试 `setRuntimeApiKey() overrides the stored credential without writing auth.json`、`setRuntimeApiKey() only affects the ModelRuntime instance it was called on`）。
- **以为环境变量总能兜底**：只有"没有任何存储凭据"时才看环境。存储凭据存在但解析失败（例如 `$NAME` 缺失）会直接报错，不会悄悄回退到环境变量（`pi-ai/dist/auth/resolve.js`）。

## 凭据来源与优先级

| 层 | 怎么提供 | 作用范围 | 备注 |
|---|---|---|---|
| 运行时密钥 | `setRuntimeApiKey(providerId, key)` | 单个 `ModelRuntime` 实例的内存 | 最高优先级；覆盖存储凭据；不落盘；同进程的其它 `ModelRuntime` 看不到 |
| 注入的存储 | `ModelRuntime.create({ credentials })` | 你实现的 `CredentialStore` | 完全替代 `auth.json` |
| 文件存储 | `ModelRuntime.create({ authPath })` | `auth.json`（默认 `<agentDir>/auth.json`） | 每 provider 一条带 `type` 标签的凭据 |
| 环境变量 | `ANTHROPIC_API_KEY` 等 | 进程环境 | 仅当没有存储凭据时参与解析 |
| 模型配置里的 key | `registerProvider(..., { apiKey })` / `models.json` | provider 配置 | 值可以是字面量、`$NAME` 或 `!command` |

`hasConfiguredAuth(providerId)` 回答"这个 provider 现在有可用凭据吗"，但读的是快照：可用性检查是异步的，创建后可能短暂为 `false`。判断一次请求能不能发，不能只看 `getAuth()` 是否返回 `undefined`：没有凭据时它返回 `undefined`，而**存储凭据存在但解析失败（`$NAME` 缺失、`!command` 失败）时它会 reject**（据 `pi-ai/dist/auth/resolve.js`；测试 `getAuth() returns undefined for an unconfigured provider but rejects when a stored credential cannot be resolved` 固定了这两种分支）。宿主应写 `try { return !!(await modelRuntime.getAuth(provider)) } catch { return false }`，或读 `getProviderAuthStatus(provider).configured`（也是快照，见上一段）。

`credentials` 的键是 **`Provider.id`**（`anthropic`、`openai`…），每个 provider 一条凭据，与模型 id 无关。环境变量也是按 provider 读取的；常用的是 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`、`DEEPSEEK_API_KEY`、`OPENROUTER_API_KEY`、`XAI_API_KEY`、`MISTRAL_API_KEY`、`GROQ_API_KEY`（完整表见 `docs/providers.md`）。Anthropic 额外认 `ANTHROPIC_AUTH_TOKEN`（bearer）与 `ANTHROPIC_OAUTH_TOKEN`；Bedrock / Vertex 走 AWS、GCP 的 ambient 凭据。

## 服务端：凭据来自密钥管理

`InMemoryCredentialStore` 是 pi-ai 提供的 `CredentialStore` 实现。`modify()` 是唯一写入口，写入按 provider 串行化；把密钥管理的值灌进去，进程重启后重新灌即可。

```ts
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

declare function loadKeyFromVault(providerId: string): Promise<string>;

const credentials = new InMemoryCredentialStore();
await credentials.modify("anthropic", async () => ({ type: "api_key", key: await loadKeyFromVault("anthropic") }));

const modelRuntime = await ModelRuntime.create({
  credentials, // takes precedence over authPath
  modelsPath: null, // do not read <agentDir>/models.json
  allowModelNetwork: false,
});
```

`modify()` 的回调接收当前凭据、返回新凭据；返回 `undefined` 表示不改。并发写同一个 provider 时它们会排队，OAuth 刷新也在这把锁里完成，所以不会双刷。

## 运行时注册 provider 与轮换密钥

`registerProvider(name, config)` 适合接入 OpenAI 兼容端点或临时供应商；配置会与同名 provider 的已有配置按字段合并（据源码 `dist/core/model-runtime.js` 的 `registerProvider`，未实测），`apiKey` 让它在 `getProviderAuthStatus()` 里立刻显示为已配置（测试 `registerProvider() adds catalog models and reports its configured apiKey`）。但带 `models` 的重注册不是纯合并：对**自定义** provider，`baseUrl` 与 `api` 必须同时给出（校验以 builtin / `models.json` 为基线，不以上一次扩展注册为基线），只传 `{ models }` 会抛 `Provider <id>: "baseUrl" is required when defining custom models.`；内置 provider 可以只给 `models`（测试 `registerProvider() accepts a models-only re-registration for a built-in provider but rejects it for a custom one` 固定了这两种结果）。

```ts
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

declare const modelRuntime: ModelRuntime;
declare const acmeApiKey: string;

modelRuntime.registerProvider("acme", {
  name: "Acme",
  baseUrl: "https://api.acme.example/v1",
  api: "openai-completions",
  apiKey: acmeApiKey,
  authHeader: true,
  models: [
    {
      id: "acme-large",
      name: "Acme Large",
      api: "openai-completions",
      input: ["text"],
      cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 },
      reasoning: false,
      contextWindow: 128000,
      maxTokens: 8192,
    },
  ],
});
```

轮换密钥不需要重建会话，也不需要重建 `ModelRuntime`：

```ts
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

declare const modelRuntime: ModelRuntime;

await modelRuntime.setRuntimeApiKey("acme", "sk-rotated-key");
// The override is in effect for the next request; auth.json is untouched.
await modelRuntime.settleCredentialWrites(); // before process exit, so a refreshed OAuth token is not lost
```

`synchronizeCredentialState()` 是 `ModelRuntime` 的**私有**方法（`dist/core/model-runtime.d.ts` 里是 `private synchronizeCredentialState`），宿主不能调用；`setRuntimeApiKey()` / `removeRuntimeApiKey()` 内部会同步该 provider 的可用性，需要完整重算时用 `await modelRuntime.refresh({ allowNetwork: false })`。`removeRuntimeApiKey()` 移除覆盖，回落到存储凭据。

## auth.json 的格式

`auth.json` 是 `{ "<providerId>": Credential }` 的对象，每个 provider 只有一条凭据，靠 `type` 区分：

```json
{
  "anthropic": { "type": "api_key", "key": "sk-ant-...", "env": { "CLOUDFLARE_ACCOUNT_ID": "..." } },
  "openai": { "type": "oauth", "refresh": "...", "access": "...", "expires": 1893456000000 }
}
```

- `api_key` 的 `key` 支持 `!command`：首次需要时执行命令并缓存输出，适合不让密钥落盘（据 `docs/providers.md`）。
- `env` 是 provider 作用域的额外配置，优先级高于进程环境。
- 只想一次性读取一条凭据、不实例化存储时用 `readStoredCredential(providerId, authPath?)`（从主入口导出）。

## OAuth 与无界面服务

`login(providerId, "oauth", interaction, options)` 是唯一的交互入口，`interaction` 需要实现 `prompt()` / `notify()`（`pi-ai/dist/auth/types.d.ts` 的 `AuthInteraction`）；登录成功后凭据通过 `CredentialStore.modify()` 持久化。SDK 里没有"点一下就登录"的默认实现。

服务端可行的两条路：

1. **离线获取一次**：在有浏览器的机器上完成登录，把得到的 `OAuthCredential`（`refresh` / `access` / `expires`）存进自己的密钥管理；服务启动时用 `modify()` 灌入。之后 token 刷新由 pi 在每次请求解析时自动完成：剩余有效期不足 5 分钟就刷新，刷新在存储锁内进行并立即写回（`pi-ai/dist/auth/resolve.js`；OAuth 刷新没有联网实测，据源码）。
2. **自己实现设备码 UI**：把 `AuthInteraction` 接到你的前端，把 `auth_url` / `device_code` 事件转给用户。这要求你的进程能持续接收输入，不是"无人值守"场景。

`getAvailable()` / `checkAuth()` **不会**触发交互式登录，也**不会**刷新 OAuth；它们只看存储凭据的类型（`pi-ai/dist/models.js`）。刷新只发生在 `getAuth()` / 真正发请求时。

## `allowModelNetwork` 拦的是什么

`allowModelNetwork` 默认 `false`，它只控制 `create()` 时的**模型目录网络刷新**（`refresh({ allowNetwork: false })`）。它不拦模型请求，也不拦 OAuth token 刷新。另外 `PI_OFFLINE` 一旦设置，即使传 `allowModelNetwork: true` 也不会联网（`dist/core/model-runtime.js`）。

## 关键规则

- **服务端总是传 `credentials`，或至少把 `agentDir` / `authPath` / `modelsPath` 指到受控目录**。`createAgentSession` 只在传了 `agentDir` 时把 `auth.json` / `models.json` 指过去（`dist/core/sdk.js`）；直接 `ModelRuntime.create()` 时默认读 `~/.pi/agent`。
- **`setRuntimeApiKey()` 是轮换手段，不是持久化手段**。它只写在**这一个 `ModelRuntime` 实例**的内存覆盖层里；同进程的其它 runtime 与其它进程都看不到。多实例部署要让每个实例都灌一次，或直接用共享的 `CredentialStore`。
- **存储凭据存在就不再回退环境**。密钥管理灌了一个解析失败的值时，请求会失败而不是用环境变量兜底；在启动时用 `try { await modelRuntime.getAuth(provider) } catch` 校验，不要只判断 `undefined`。
- **退出前 `await settleCredentialWrites()`**。OAuth 刷新可能已经用掉唯一的 refresh token，没写回就退出会让下次启动只剩废 token。
- **`$NAME` 缺失会让 `getAuth()` 抛错**：错误消息包含变量名（测试 `a provider key written as $ENV is resolved at request time and rejects while the variable is missing`）；在会话里 `prompt()` 会在发出请求前以 `No API key found for <provider>.` 拒绝，不是模型里的错误消息（测试 `a missing $ENV provider key rejects prompt() before any model request`）。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `No API key found for the selected model.` | 会话跑在占位模型上，或 provider 没有任何解析成功的凭据 | `try { await modelRuntime.getAuth(provider) } catch` 确认（解析失败会 reject）；显式传 `model` |
| `Provider is not configured: <id>` | `getAuth()` 返回 `undefined`（没有凭据，或凭据类型与 provider 不匹配） | 检查 `getProviderAuthStatus(provider)` 的 `source`；存储凭据解析失败时看到的是解析错误，不是这一条 |
| `Failed to resolve API key for provider "acme" from environment variable: ACME_API_KEY` | 配置里写了 `$ACME_API_KEY`，运行时变量不存在 | 在部署环境注入变量，或改用密钥管理灌入 |
| 轮换了密钥，旧会话还在用旧 key | 改的是环境变量或文件，没有走运行时覆盖；或者调到了另一个 `ModelRuntime` 实例 | 在会话使用的那一个 `ModelRuntime` 上 `await modelRuntime.setRuntimeApiKey(provider, key)` |
| 进程退出后 OAuth 需要重新登录 | 刷新结果还没写回就退出 | 退出前 `await modelRuntime.settleCredentialWrites()` |
| `auth.json` 出现在仓库或镜像里 | 默认 `authPath` / 默认 `agentDir` 指向了不该去的地方 | 用 `credentials`，或把 `authPath` 指到临时/受控目录 |
| 传了 `credentials`，模型目录仍来自开发机的 `~/.pi` | `credentials` 只换凭据；`modelsPath` 仍默认 `<agentDir>/models.json` | 同时传 `modelsPath: null` 或指向受控文件 |

## 相关

- 选哪个模型、推理档位怎么定：[A02](A02-model-selection.md)
- 列出可用模型、给前端做选择器：[B03](B03-available-models.md)
- 接入非标准协议 / 自建 provider：[H02](H02-custom-provider.md)
- 设置项与默认值：[B02](B02-settings.md)