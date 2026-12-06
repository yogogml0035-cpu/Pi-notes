# B03 · 列出可用模型

> 适用 1.8.0 ｜ 何时读：要给前端做模型选择器、判断某个 provider 能不能用，或排查"目录里有模型但选不到" ｜ 核对来源：`dist/core/model-runtime.d.ts`、`dist/core/model-registry.d.ts`、`pi-ai/dist/models.d.ts`、`pi-ai/dist/types.d.ts`、`pi-ai/dist/auth/types.d.ts`、`docs/models.md`、`docs/models-configuration.md`、`examples/sdk/02-custom-model.ts`、`validation/src/11-scenario-b.test.ts`

## 目标与常见误区

"有哪些模型"和"哪些能用"是两个不同的问题，分别对应两套方法：

- `getModels()` / `getModel()`：**目录**，同步，返回所有已知模型，不管有没有凭据。
- `getAvailable()` / `getAvailableSnapshot()`：**可用模型**，按 provider 的凭据解析结果过滤，同步的只是上一次结果。

最常见的三个错误：

- **把 `getModels()` 的结果直接给用户选**：用户会选到一个没有 key 的 provider，请求时才发现用不了。
- **用 `hasConfiguredAuth()` 判断"现在能不能发请求"**：它读的是快照，异步可用性检查完成前可能是 `false`。
- **以为 `getAvailable(providerId)` 会更新快照**：带 provider 参数时它直接询问该 provider，不写回 `getAvailableSnapshot()`（测试 `the availability snapshot stays empty until a refresh runs when refreshOnCreate is off`）。

## 四个查询方法的区别

| 方法 | 同步/异步 | 范围 | 是否过滤凭据 | 是否更新快照 |
|---|---|---|---|---|
| `getModels(providerId?)` | 同步 | 所有 chat 模型 | 否 | 否 |
| `getModel(providerId, id)` | 同步 | 单个 chat 模型 | 否 | 否 |
| `getAllModels(providerId?)` | 同步 | chat + image + classifier | 否 | 否 |
| `getAvailable(providerId?, options?)` | 异步 | chat 模型 | 是 | 只有省略 `providerId` 时 |
| `getAvailableSnapshot()` | 同步 | 上次可用性检查的结果 | 是 | 否（只读） |
| `getAllAvailable(providerId?, options?)` | 异步 | 所有模型类型 | 是 | 否 |

`getModelsOfType("image" | "classifier", providerId?)` 与 `getAvailableOfType(...)` 是同类的按类型版本；`ModelType` 只有 `chat` / `image` / `classifier` 三种。

`getAvailable()` 的过滤逻辑在 `Models.checkAuth()`：provider 的 `auth.apiKey.check()`（若有）或 `resolve()` 必须返回一个结果。`AuthOperationOptions` 只有一个 `signal`：它只用于取消，**不会**弹出登录、**不会**刷新 OAuth token（`pi-ai/dist/models.js` 的 `checkProviderAuth` 对 OAuth 只检查存储类型）。

## 给前端做模型选择器

把需要的字段压成自己的 DTO，不要把 `Model` 对象直接序列化给前端：它带 `headers`、`compat` 等内部字段。

```ts
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

interface ModelOption {
  ref: string;
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  inputUsdPerMillionTokens: number;
  outputUsdPerMillionTokens: number;
}

async function listModelOptions(modelRuntime: ModelRuntime): Promise<ModelOption[]> {
  const models: readonly Model<Api>[] = await modelRuntime.getAvailable();
  return models.map((model) => ({
    ref: `${model.provider}/${model.id}`,
    provider: model.provider,
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    inputUsdPerMillionTokens: model.cost.input,
    outputUsdPerMillionTokens: model.cost.output,
  }));
}
```

字段类型：`cost` 的四个单价都是 **USD / 百万 token** 的数字；`contextWindow` / `maxTokens` 是 token 数；`reasoning` 决定前端要不要显示推理档位。`cost.tiers` 是按输入 token 量分档的定价，做成本预估时要用 `calculateCost(model, usage)`（pi-ai 导出）而不是自己乘。

## 扩展侧的同步门面

扩展拿到的是 `ctx.modelRegistry`，类型是 `ModelRegistry`：`getAvailable()` 同步返回快照，`getAll()` 返回目录，`find(provider, id)` 同步查单个，`hasConfiguredAuth(model)` 读快照。它也提供异步的 `refresh()`，在需要拿到新目录时 await 它。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    const available = ctx.modelRegistry.getAvailable();
    const current = ctx.model;
    if (!current) return;
    console.log(`${available.length} models available, current=${current.provider}/${current.id}`);
  });
}
```

`ModelRegistry` 没有 `create()`，构造是 `new ModelRegistry(modelRuntime)`；扩展以外的地方直接用 `ModelRuntime`，因为只有它能在需要时 `await` 一次刷新，经门面拿到的只是同步快照。

## 自定义目录：models.json 与 registerProvider

`ModelRuntime.create({ modelsPath })` 会读 `models.json` 并合并同名 provider；新 provider 必须有 `baseUrl` 和 `api`。模型条目可以只写 `id`，其余字段有默认值；`apiKey` 支持 `$NAME` / `!command`。运行时临时注册用 `registerProvider(name, config)`，见 [B01](B01-auth-config.md)。

```json
{
  "providers": {
    "acme": {
      "name": "Acme",
      "baseUrl": "https://api.acme.example/v1",
      "api": "openai-completions",
      "apiKey": "$ACME_API_KEY",
      "models": [
        {
          "id": "acme-large",
          "name": "Acme Large",
          "input": ["text"],
          "cost": { "input": 2, "output": 8, "cacheRead": 0.2, "cacheWrite": 2.5 },
          "contextWindow": 128000,
          "maxTokens": 8192
        }
      ]
    }
  }
}
```

## 目录的新鲜度

| 选项 / 行为 | 默认 | 含义 |
|---|---|---|
| `allowModelNetwork` | `false` | 只影响 `create()` 时的目录网络刷新；模型请求不受影响 |
| `refreshOnCreate` | `true` | 设为 `false` 时创建后可用性快照为空，要自己触发一次刷新 |
| `modelRefreshTimeoutMs` | 无 | 仅当允许网络刷新时限制它 |
| `catalogBaseUrl` | pi 官方目录 | 远程目录的地址；企业内网可指向镜像 |
| `PI_OFFLINE` | 未设置 | 设置后即使 `allowModelNetwork: true` 也不联网 |
| `refresh({ allowNetwork })` | 缺省取 `PI_OFFLINE` 的反值 | 显式调用 `refresh()` 时，`allowModelNetwork: false` **不会**自动继承（`dist/core/model-runtime.js`） |

所以"离线部署"要做两件事：`create({ allowModelNetwork: false })`，并避免在 `PI_OFFLINE` 未设置时裸调 `refresh()`。`getError()` 会把目录加载、provider 组合和可用性检查的错误拼在一起，启动时打一条日志能省很多排查。

## faux provider 的可用性

faux provider 的 `auth.apiKey.resolve` 返回一个空的 auth 对象；`checkAuth()` 看到"解析成功"，因此把它算作已配置，`getAvailable()` 会返回 faux 模型（测试 `the faux provider counts as configured because its auth resolves an empty object`；`auth.apiKey.resolve` 返回 `{ auth: {} }` 据源码 `@earendil-works/pi-ai/dist/providers/faux.js`，未实测）。不要依赖"faux 永远不在可用列表里"；需要"未配置 provider"的例子时，注册一个 `apiKey: "$MISSING_ENV"` 的 provider，`getModels()` 有它、`getAvailable()` 没有它（测试 `getModels() lists the catalog while getAvailable() filters providers with unresolved auth`）。

## 关键规则

- **目录用 `getModels()`，选择器用 `await getAvailable()`**。同步的 `getAvailableSnapshot()` 只适合"我已经触发过刷新"的场景。
- **带 provider 的 `getAvailable(id)` 不写快照**；要刷新全局视图就调用无参 `getAvailable()`，或 `refresh({ providers: [...] })`。
- **可用性 ≠ 请求一定成功**。密钥可能被吊销、端点可能 401；`getAvailable()` 只验证凭据能解析，不验证网络与配额。
- **`hasConfiguredAuth()` 是快照视图**。创建后或凭据变化后要等可用性检查落定，或用 `getProviderAuthStatus()` 看 `source` 与 `configured`。
- **模型字段以目录为准**。`contextWindow` / `maxTokens` / `cost` 是压缩、计费和选择器的输入，不要在前端硬编码。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 目录里有模型，用户选了却报没有 key | 用了 `getModels()` 而不是 `getAvailable()` | 选择器只列 `await getAvailable()` |
| `getAvailable()` 刚创建时是空数组 | 可用性检查异步，或 `refreshOnCreate: false` | await 一次 `getAvailable()`；或创建后主动刷新 |
| `hasConfiguredAuth()` 一直是 `false`，但请求能发 | 读的是旧快照，凭据是在快照之后才可解析的 | 用 `getAuth()` 判断请求可用性，或重新 `getAvailable()` |
| 服务启动时莫名联网 | 裸调了 `refresh()`，`allowNetwork` 缺省为真 | 传 `{ allowNetwork: false }`，或设置 `PI_OFFLINE` |
| 前端的模型列表和 `session.model` 对不上 | 列表是全局可用模型，会话可能被 `enabledModels` / `--models` 限定 | 用 `ctx.scopedModels` 或自己的租户配置取交集 |
| 自定义 provider 的模型不出现在列表 | provider 没有解析成功的 `apiKey`（`$NAME` 缺失） | 修环境变量或 `setRuntimeApiKey()`；用 `getProviderAuthStatus()` 看 `source` |

## 相关

- 凭据怎么给：[B01](B01-auth-config.md)
- 接入兼容端点 / 自建 provider：[H02](H02-custom-provider.md)
- `ModelRuntime` 全量成员：[sdk_doc/05](../sdk_doc/05-model-runtime.md)
- 选模与推理档位的运行时行为：[A02](A02-model-selection.md)