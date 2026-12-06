# 05 · ModelRuntime 速查

> 适用 1.8.0 ｜ 何时读：要在宿主代码里创建模型运行时、查模型、管凭据、注册 provider，或排查"模型在目录里却没有凭据" ｜ 核对来源：`dist/core/model-runtime.d.ts`、`dist/core/model-registry.d.ts`、`dist/core/auth-storage.d.ts`、`pi-ai/dist/models.d.ts`、`pi-ai/dist/auth/types.d.ts`、`pi-ai/dist/types.d.ts`、`docs/models.md`、`validation/src/21-sdk-model-tools.test.ts`

## 目标与常见误区

`ModelRuntime` 是 coding-agent SDK 里模型与凭据的入口，它实现了 pi-ai 的 `Models` 接口。`createAgentSession()` 没收到 `modelRuntime` 时会自己建一个，默认读 `<agentDir>/auth.json` 与 `models.json`——所以"我只想列一下模型"的代码也会碰开发机的 `~/.pi`。

记忆里的 0.x 写法在基线版本上都不成立：

- `AuthStorage.create()` 不再能从主入口使用（`AuthStorage` 类不导出）、`ModelRegistry.create()` 不存在、`authStorage` 选项不存在。构造入口只有 `ModelRuntime.create()`。
- `getModel` 不能从 `@earendil-works/pi-ai` 主入口导入（已移到弃用的 `/compat`），用 `modelRuntime.getModel(provider, id)`。
- `Model` 是泛型，写 `Model<Api>`；同时容纳图像、分类模型时用 `AnyModel`。
- **"模型在目录里"不等于"有凭据"**。目录查询是同步且不解析凭据的；可用性查询是异步的。

这篇按 `dist/core/model-runtime.d.ts` 的成员顺序给全表，并标出每个成员缺省时的行为。做法与选型见 [B01](../scenarios/B01-auth-config.md)、[B03](../scenarios/B03-available-models.md)、[H02](../scenarios/H02-custom-provider.md)。

## `ModelRuntime.create()` 的选项

`CreateModelRuntimeOptions` 的每个字段：

| 字段 | 类型摘要 | 缺省时 | 含义与后果 |
|---|---|---|---|
| `credentials` | `CredentialStore` | 由 `authPath` 决定的文件存储 | 凭据来源。给了它，`authPath` 落在存储层之外，不再用于凭据 |
| `authPath` | `string` | `<agentDir>/auth.json` | 文件凭据位置；`agentDir` 来自 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`。构造时会在该路径生成空文件（测试 `create() materializes the auth file at authPath`） |
| `modelsPath` | `string \| null` | `<agentDir>/models.json` | `models.json` 的位置；`null` 表示不读也不管理 `models.json` |
| `modelsStore` | `ModelsStore` | 有 `modelsPath` 时是文件版，否则内存版 | provider 远程目录的持久缓存。测试里用 `InMemoryModelsStore` 避免写盘 |
| `modelsStorePath` | `string` | `dirname(modelsPath)/models-store.json` | 只在默认文件 store 生效 |
| `allowModelNetwork` | `boolean` | `false` | 只控制 **create 时**的目录刷新。为真且 `PI_OFFLINE` 未设置才联网 |
| `modelRefreshTimeoutMs` | `number` | 无 | create 时联网刷新的超时；外部 `signal` 也可取消同一轮刷新 |
| `catalogBaseUrl` | `string` | 内置远程目录地址 | 换远程模型目录的来源 |
| `signal` | `AbortSignal` | 无 | 取消 create 时的缓存恢复与可用性检查 |
| `refreshOnCreate` | `boolean` | `true` | 为 `false` 时跳过初始目录与可用性刷新；静态目录仍可用 |

```ts
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";

declare const agentDir: string;

const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: join(agentDir, "models.json"),
  modelsStore: new InMemoryModelsStore(),
  allowModelNetwork: false,
});
```

## 同步查询

这些方法读"最后一次已知"的目录，不解析凭据、不发请求：

| 成员 | 签名摘要 | 返回与坑 |
|---|---|---|
| `getProviders()` | `() => readonly Provider[]` | 所有已组装 provider（内置 + 注册 + 虚拟模型 provider） |
| `getProvider(id)` | `(string) => Provider \| undefined` | 组装后的 provider，含 `models.json` 覆盖层 |
| `getModels(provider?)` | `(string?) => readonly Model<Api>[]` | 聊天模型。不传 provider 时是全部 provider 的并集 |
| `getModel(provider, id)` | `(string, string) => Model<Api> \| undefined` | 聊天模型的同步查找；不检查凭据 |
| `getModelsOfType(type, provider?)` | `<T>(ModelType, string?) => readonly ...` | `type` 为 `"chat" \| "image" \| "classifier"` |
| `getModelOfType(type, provider, id)` | `<T>(ModelType, string, string)` | 非聊天模型用这个；`getModel` 只返回聊天模型 |
| `getAllModels(provider?)` | `(string?) => readonly AnyModel[]` | 三种模型类型的并集 |
| `getPhysicalModel(provider, id)` | `(string, string) => Model<Api> \| undefined` | 排除虚拟模型；虚拟模型路由时用 |
| `getError()` | `() => string \| undefined` | 汇总配置、provider 组装、可用性刷新错误，换行分隔 |
| `getRegisteredProviderConfig(id)` | `(string) => ProviderConfigInput \| undefined` | 只含扩展/运行时注册的配置，不含内置与 `models.json` |
| `getRegisteredNativeProvider(id)` | `(string) => Provider \| undefined` | 原生注册的 `Provider` 对象 |
| `getRegisteredProviderIds()` | `() => readonly string[]` | 只列注册的 provider（原生 + 配置），不含内置 |
| `getCompatibilityRequestConfig(model)` | `(Model<Api>) => CompatibilityRequestConfig` | 内部兼容垫片；宿主代码不要依赖 |

```ts
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const modelRuntime: ModelRuntime;

function requireModel(provider: string, id: string): Model<Api> {
  const model = modelRuntime.getModel(provider, id);
  if (!model) throw new Error(`model not in catalog: ${provider}/${id}`);
  return model;
}
```

## 可用性、认证与刷新

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `getAvailable(provider?, options?)` | `(string?, AuthOperationOptions?) => Promise<readonly Model<Api>[]>` | 只返回认证配置完整的模型。不传 provider 时发起一轮完整可用性刷新再读快照；若紧接着 `registerProvider` / `registerNativeProvider` 调用，注册触发的后台刷新可能更晚完成并抢占这一轮，于是拿到旧快照（例如新 provider 还没出现）。要确定性结果先 `await refresh({ allowNetwork: false })` |
| `getAvailableOfType(type, provider?, options?)` | 同上但按模型类型 | 只筛该类型的认证可用模型；不跑无参 `getAvailable()` 的完整刷新 |
| `getAllAvailable(provider?, options?)` | 同上，三种类型 | 认证可用的三种模型类型的并集；同样不跑无参 `getAvailable()` 的完整刷新 |
| `getAvailableSnapshot()` | `() => readonly Model<Api>[]` | 同步快照。可用性检查在后台异步进行，首轮完成前是旧值（可能为空；据 `dist/core/model-runtime.d.ts` 的 `markProvisionallyConfigured` 注释） |
| `checkAuth(provider, options?)` | `Promise<AuthCheck \| undefined>` | `{ source?, type: "api_key" \| "oauth" }`；不刷新 OAuth |
| `hasConfiguredAuth(provider)` | `(string) => boolean` | 读同步快照里的 configured 集合，不解析凭据 |
| `getAuth(providerOrModel, overrides?)` | `Promise<AuthResult \| undefined>` | 解析出 `AuthResult = { auth: { apiKey?, headers?, baseUrl? }, env?, source? }`；密钥在 `auth` 里，取 `(await runtime.getAuth(provider))?.auth.apiKey`。OAuth 过期时会加锁刷新；刷新失败抛 `ModelsError`；**存储凭据存在但解析失败时 reject**，不是返回 `undefined` |
| `getProviderAuthStatus(provider)` | `() => AuthStatus` | 状态 UI 用，含 `configured` 与 `source`；运行期密钥来源是 `"runtime"` |
| `isUsingOAuth(provider)` / `isUsingSubscription(provider)` | `(string) => boolean` | 后者还要 provider 声明 `isSubscription` |
| `refresh(options?)` | `ModelsRefreshOptions => Promise<ModelsRefreshResult>` | 重读 `models.json` 并刷新目录/可用性。**不传 `allowNetwork: false` 时可能联网** |
| `getError()` | `() => string \| undefined` | 与上节同一个方法，改配置后先查它 |

`ModelRuntimeAuthOverrides` 在 `AuthOperationOptions`（仅 `signal`）之上加了 `apiKey`、`env`、`minOAuthValidityMs`（默认五分钟）。

凭据解析顺序（据 `docs/models.md` 与 `pi-ai/dist/auth/resolve.js`）：调用方传入的 `apiKey` 覆盖 → 存储的凭据 → provider 配置里的 `apiKey`（`models.json` 或 `registerProvider`）→ provider 的环境变量 / 云环境。**存储凭据一旦存在就独占该 provider**，环境变量不再兜底。

```ts
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

declare const modelRuntime: ModelRuntime;

await modelRuntime.refresh({ allowNetwork: false });
const available = await modelRuntime.getAvailable();
const configured = modelRuntime.hasConfiguredAuth("anthropic");
const snapshot = modelRuntime.getAvailableSnapshot();
```

## 凭据

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `setRuntimeApiKey(provider, key, options?)` | `Promise<void>` | 写入内存覆盖层，**不持久化**；写完内部会同步可用性。测试 `setRuntimeApiKey() overrides the stored credential without writing auth.json` 确认 `auth.json` 未被改写 |
| `removeRuntimeApiKey(provider, options?)` | `Promise<void>` | 移除覆盖层；`hasConfiguredAuth` 随之回退 |
| `listCredentials(options?)` | `Promise<readonly CredentialInfo[]>` | 只列 `{ providerId, type }`，不解析密钥值；运行期密钥也会出现 |
| `settleCredentialWrites()` | `Promise<void>` | 等尚未落盘的凭据写入（含 OAuth 刷新）。进程退出前调用，否则可能丢掉已轮换的令牌 |
| `login(provider, type, interaction, options?)` | `Promise<Credential>` | 需要 `AuthInteraction` 应答提示；服务端一般预置凭据，不驱动这个流程 |
| `logout(provider, options?)` | `Promise<void>` | 删除存储凭据并重新检查可用性 |
| `readStoredCredential(provider, authPath?)` | 主入口导出的同步函数 | 一次性读 `auth.json`，不实例化存储。`AuthStorage` 类本身不在主入口导出 |

`Credential` 是 `{ type: "api_key", key?, env? }` 或 `{ type: "oauth", refresh, access, expires, ... }` 的联合；`CredentialStore` 的唯一写路径是 `modify(provider, fn)`（串行读改写，OAuth 刷新靠它防并发）。

```ts
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";

declare const tenantApiKey: string;

const credentials = new InMemoryCredentialStore();
await credentials.modify("anthropic", async () => ({ type: "api_key", key: tenantApiKey }));
const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null });

await modelRuntime.setRuntimeApiKey("anthropic", "sk-rotated-for-this-request");
```

## 注册 provider

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `registerProvider(id, config)` | `(string, ProviderConfigInput) => void` | 配置形态。重复注册按字段合并；给了 `models` 就**替换**该 provider 的模型列表；立即更新目录，可用性异步刷新。对**自定义** provider，带 `models` 的重注册必须同时给 `baseUrl` 与 `api`（校验以 builtin / `models.json` 为基线，不以上一次扩展注册为基线）；内置 provider 可以只给 `models` |
| `registerNativeProvider(provider)` | `(Provider) => void` | 原生形态。要求完整 `Provider`（id、auth、getModels、stream/streamSimple）；同步暴露模型，替换同 id 的配置形态 |
| `unregisterProvider(id)` | `(string) => void` | 移除注册并恢复被覆盖的内置 provider |
| `registerVirtualModel(def)` / `unregisterVirtualModel(provider, id)` | `(VirtualModelDefinition) => void` / `(string, string) => void` | 注册路由模型；再注册同 id 会替换。与物理模型 id 冲突时抛错 |
| `resolveModel(model, messages, options)` | `Promise<ModelRoute>` | 问虚拟模型的路由器要真实模型与档位；宿主一般不直接用 |

配置形态的 `ProviderConfigInput` 字段：`name`、`baseUrl`、`apiKey`（字面量、`$ENV` 插值或 `!command`）、`api`、`streamSimple`、`images`、`classifiers`、`headers`、`authHeader`、`models`、`refreshModels`、`oauth`。`api` 可取 pi-ai 的兼容协议名（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`、`bedrock-converse-stream`、`mistral-conversations` 等），自定义协议则同时给 `api` 与 `streamSimple`。签名里的 `ProviderConfigInput` 不在主入口导出；宿主代码用可导入的 `ProviderConfig` 构造配置，两者结构兼容。接入细节见 [H02](../scenarios/H02-custom-provider.md)。

```ts
import type { ModelRuntime, ProviderConfig } from "@earendil-works/pi-coding-agent";

declare const modelRuntime: ModelRuntime;

const acme: ProviderConfig = {
  name: "Acme AI",
  baseUrl: "https://api.acme.example/v1",
  apiKey: "$ACME_API_KEY",
  api: "openai-completions",
  models: [
    {
      type: "chat",
      id: "acme-chat",
      name: "Acme Chat",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    },
  ],
};
modelRuntime.registerProvider("acme", acme);
```

原生形态用一个现成实现最省事：faux provider 也是完整的 `Provider`。

```ts
import { fauxProvider } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

declare const modelRuntime: ModelRuntime;

const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);
const model = faux.getModel();
const registered = modelRuntime.getModel(model.provider, model.id);
if (!registered) throw new Error("native provider did not expose its models");
```

## 请求与辅助操作

嵌入者通常不直接调这些，`AgentSession`、压缩、分支摘要、标题生成和 codemode 在调：

| 成员 | 签名摘要 | 说明 |
|---|---|---|
| `stream(model, context, options?)` | `(Model<TApi>, Context, ...)` | 按 API 专用选项流式请求；`Context` 的 `systemPrompt` / `tools` 会被折进转录 |
| `complete(model, context, options?)` | 同上，`Promise<AssistantMessage>` | `stream().result()` |
| `streamSimple(model, context, options?)` / `completeSimple(...)` | `(Model<Api>, ...)` | provider 中立选项（如 `reasoning`）；跨 provider 代码用这组 |
| `streamDeferred` / `fetchDeferred` / `cancelDeferred` | `DeferredHandle` 相关 | provider 延迟响应（如 Codex）；不支持时抛 provider 错误 |
| `generateImages(model, context, options?)` / `classify(model, context, options?)` | 图像 / 分类模型 | 失败以错误结果返回，不向调用方抛 |

## 相关类型

| 类型 | 来源 | 用途 |
|---|---|---|
| `Model<TApi extends Api>` | `pi-ai/dist/types.d.ts` | 聊天模型；泛型参数必须写。`Model<Api>` 表示任意聊天模型 |
| `AnyModel` | 同上 | `Model<Api> \| ImageModel<ImageApi> \| ClassifierModel<ClassifierApi>` |
| `Api` | 同上 | 已知 API 名组成的字符串联合，也接受自定义字符串 |
| `Provider` | `pi-ai/dist/models.d.ts` | `registerNativeProvider` 的单位；`auth` 至少要有 `apiKey` 或 `oauth` |
| `Models` | 同上 | `ModelRuntime` 实现的接口；`createModels()` 可建轻量实现 |
| `CredentialStore` / `InMemoryCredentialStore` | `pi-ai/dist/auth/types.d.ts`、`credential-store.d.ts` | 服务端凭据从密钥管理注入 |
| `ModelsStore` / `InMemoryModelsStore` | `pi-ai/dist/models-store.d.ts` | 目录缓存；测试里避免写盘 |
| `InMemoryAuthStorageBackend` | `dist/core/auth-storage.d.ts`（未从主入口导出） | `AuthStorage` 的内存后端实现；宿主一般不需要 |
| `AuthResult` / `AuthCheck` | `pi-ai/dist/auth/types.d.ts` | `getAuth` / `checkAuth` 的返回 |
| `AuthStatus` | `dist/core/provider-composer.d.ts`（未从主入口导出） | `getProviderAuthStatus` 的返回形状 |
| `ModelRegistry` | `dist/core/model-registry.d.ts` | 扩展侧同步门面，见下 |
| `ModelRuntimeAuthOverrides` | `dist/core/model-runtime.d.ts` | `getAuth` 的覆盖参数 |

`ModelRegistry` 是给扩展用的同步门面：**`new ModelRegistry(runtime)`，没有 `create()`**。它的 `getAll` / `getAvailable` / `find` / `findOfType` 是同步读，`refresh()` 异步重载，`registerProvider` 同时接受 `Provider` 与 `(name, config)`。扩展拿到的 `ctx.modelRegistry` 就是它的实例。

```ts
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

declare const modelRuntime: ModelRuntime;

const registry = new ModelRegistry(modelRuntime);
await registry.refresh({ allowNetwork: false });
const models = registry.getAvailable();
```

## 关键规则

- **构造 `ModelRuntime` 就会碰 `authPath`**：测试 `ModelRuntime.create() without authPath creates an empty auth.json and a models-store.json in the default agent directory` 确认 `create()` 会生成该文件。服务端显式给临时目录或 `credentials`，否则默认落在 `~/.pi/agent/auth.json`。
- **离线代码每次 `refresh()` 都传 `{ allowNetwork: false }`**：`allowModelNetwork` 只约束 create 时那一轮，之后 `refresh()` 的默认值取自 `PI_OFFLINE`，未设置时可能联网。
- **目录查询与凭据查询分开**：`getModel` 能查到不代表能请求；`getAvailable` / `hasConfiguredAuth` 才是凭据视角。
- **可用性是最终一致的**：注册 provider 后有一轮后台检查；`getAvailableSnapshot()` 与 `hasConfiguredAuth()` 在它完成前可能是旧值。要确定性结果先 `await refresh({ allowNetwork: false })`。无参 `getAvailable()` 发起的刷新也可能被注册触发的后台刷新抢占，所以它同样不能当作"注册后立即可见"的保证。
- **`getAvailable(provider)` 与 `getAvailable()` 不等价**：前者直接问该 provider 的认证并返回模型，不更新全局快照；后者发起完整刷新再读快照。从快照读状态时用无参形式。
- **`getAuth()` 的 `undefined` 只表示"没有可用凭据"**：存储凭据存在但解析失败（`$NAME` 缺失、`!command` 失败）时会 reject。宿主判定"能不能发请求"要同时处理这两种结果，例如 `try { return !!(await runtime.getAuth(provider)) } catch { return false }`，或读 `getProviderAuthStatus(provider).configured`（快照，可能滞后）。
- **运行期密钥不持久化**：`setRuntimeApiKey` 是内存覆盖层，适合多租户按请求轮换；要持久就写 `CredentialStore.modify`，并在退出前 `settleCredentialWrites()`。
- **`registerProvider` 是合并不是替换**：重复注册只覆盖显式给出的字段；但 `models` 一旦给出会替换该 provider 的全部模型。对自定义 provider，带 `models` 的重注册还要同时给 `baseUrl` 与 `api`，否则会在校验阶段抛错。
- **虚拟模型没有凭据语义**：它路由到的物理模型必须有凭据；`getPhysicalModel` 才是请求层看到的模型。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `TypeError: ModelRegistry.create is not a function` | 0.x 的静态构造已删除 | `new ModelRegistry(await ModelRuntime.create(...))` |
| `AuthStorage` 导入失败或为 `undefined` | 类不在主入口导出 | 用 `InMemoryCredentialStore` 或 `readStoredCredential` |
| `The requested module ... does not provide an export named 'getModel'` | `getModel` 已从 pi-ai 主入口移到弃用的 `/compat` | `modelRuntime.getModel(provider, id)` |
| `Generic type 'Model<TApi>' requires 1 type argument(s)`（TS2314） | `Model` 在 1.x 是泛型 | 写 `Model<Api>`；混合模型列表用 `AnyModel` |
| 刚注册 provider 后 `hasConfiguredAuth()` 为 `false`，过一会儿又为 `true` | 可用性检查是后台异步的 | `await refresh({ allowNetwork: false })` 后再读 |
| `getAvailable()` 一开始返回空数组，稍后才有模型 | 同上；`getAvailableSnapshot()` 也只在刷新后更新 | 不要用同步快照做启动判定 |
| 开发机上能跑，服务器上模型全空 | 默认读服务器本地的 `~/.pi/agent/auth.json` / `models.json` | 显式 `authPath` + `modelsPath`，或注入 `credentials` / `modelsStore` |
| 构建目录里莫名出现 `auth.json` | `ModelRuntime.create()` 会在 `authPath` 生成空文件 | 指向临时目录；只读场景用 `credentials` 内存存储 |
| 测试里调用 `refresh()` 后访问了外网 | `refresh()` 的默认 `allowNetwork` 取自未设置的 `PI_OFFLINE` | 传 `{ allowNetwork: false }` |
| 注册同名 provider 后内置模型消失 | 给了 `models`，替换了该 provider 的模型列表 | 只覆盖 `baseUrl` / `headers` 时不要带 `models` |

## 相关

- 选模与推理档位：[A02](../scenarios/A02-model-selection.md) ｜ 会话怎么用模型：[02](02-agent-session.md)
- 凭据来源与 OAuth：[B01](../scenarios/B01-auth-config.md) ｜ 可用模型列表：[B03](../scenarios/B03-available-models.md)
- 接入兼容端点或自定义协议：[H02](../scenarios/H02-custom-provider.md)
- 工具定义与内置工具工厂：[06](06-tools.md) ｜ 会话的创建选项：[01](01-create-agent-session.md)