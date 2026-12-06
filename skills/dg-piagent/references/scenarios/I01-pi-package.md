# I01 · 打包分发扩展与 Skill

> 适用 1.8.0 ｜ 何时读：要把扩展 / skill / 提示词模板 / 主题作为包分发，或排查"包声明了却没加载 / 启动时偷偷装包" ｜ 核对来源：`docs/packages.md`、`dist/core/pi-manifest.d.ts`、`dist/core/package-manager.d.ts`、`dist/core/resource-loader.d.ts`、`src/core/package-manager.ts`、`validation/src/19-scenario-i.test.ts`

## 目标与常见误区

pi 包不是"把文件塞进 `~/.pi/agent`"，而是带清单的目录或 npm 包；解析与安装发生在 `DefaultResourceLoader.reload()`。`createAgentSession()` 在没传 `resourceLoader` 时会构造并 `reload()` 一个，传了自己的 loader 则不会——这就是"启动时联网装包"的来源。最常见的三个错误假设：扩展文件可以直接 `import` 任意第三方包而不声明依赖；SDK 会话不会联网装包；`pi install` 只是复制文件。三件事都相反。

## 包是什么

包是普通目录或 npm 包。没有 `pi` 清单时，装载器按常规目录发现资源：`extensions/`、`skills/`、`prompts/`、`themes/`。需要把资源放在别处或做过滤时，在 `package.json` 写 `pi` 清单（字段定义在 `dist/core/pi-manifest.d.ts`）：

```json
{
  "name": "acme-pi-tools",
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./src/extension.ts"],
    "skills": ["./skills"],
    "prompts": ["./prompts/*.md"],
    "themes": ["./themes/*.json"],
    "changelogPath": "./CHANGELOG.md"
  }
}
```

路径相对包根，数组接受 glob 与排除。**只要 `pi` 里出现任一资源字段，常规目录发现就整体让位给清单**：清单只写了 `extensions` 时，包里的 `skills/` 不会被发现（测试 `a pi manifest that declares only extensions suppresses conventional skill discovery`；实现见 `src/core/package-manager.ts` 的 `collectPackageResources`）。`keywords` 含 `pi-package` 才进入包市集；`pi.changelogPath` 指向更新后要展示的变更文件。

## 来源与安装落点

| 来源 | 例子 | 行为与落点 |
|---|---|---|
| 本地 | `./vendor/my-tools` | 不复制、不安装，直接按路径读；依赖由包作者自己准备 |
| npm | `npm:@acme/pi-tools` | 缺失时安装到 `<agentDir>/npm/node_modules/<name>`；项目级装到 `<cwd>/.pi/npm/...` |
| git | `git:github.com/acme/pi-tools@v1` | clone 到 `<agentDir>/git/...`；项目级装到 `<cwd>/.pi/git/...` |

项目级声明只在项目被信任后读取，否则 `SettingsManager` 返回空的项目设置（据 `src/core/settings-manager.ts`）。本地路径拼错不会报错：`resolveLocalExtensionSource()` 找不到就静默返回，表现为"包声明了但没加载"（测试 `a missing local package source is skipped without an install warning`：缺失的本地源既不产生资源也不产生警告）。

## reload() 时发生什么

`DefaultResourceLoader` 构造自己的 `DefaultPackageManager`；`reload()` 依次：重新读设置 → `packageManager.resolve()` 收集全局与项目 `packages` → 对缺失的 npm/git 源现场安装 → 按清单/常规目录收集资源 → 用 jiti 加载扩展文件。`noExtensions: true` 会让包里与磁盘上的扩展都不加载，只保留 CLI 临时路径；想用包里的扩展就不要开它。注意它不阻止安装，见下文"自动安装对服务端的含义"。

SDK 侧没有全局安装器，但导出了 `DefaultPackageManager`。用它时要传与装载器相同的 `cwd` / `agentDir` / `settingsManager`，否则装到另一个目录或写丢设置：

```ts
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

async function installLocalPackage(cwd: string, agentDir: string, source: string): Promise<void> {
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  await manager.installAndPersist(source);
  await manager.resolve();
}

void installLocalPackage;
```

`installAndPersist()` 在文件版设置上会写回 `settings.json`；`SettingsManager.inMemory()` 下只改内存。`pi install` 是 CLI 的入口，SDK 里对应的就是这组方法。

## 扩展如何带第三方依赖

扩展文件由 jiti 加载，pi 只把宿主包（`@earendil-works/pi-ai`、`pi-agent-core`、`pi-coding-agent`、`pi-tui`、`typebox`）映射到自己的副本；其他裸导入按扩展文件所在位置做普通 Node 解析。官方示例 `examples/extensions/with-deps/index.ts` 就依赖这一点：包目录里先 `npm install`，扩展再 `import ms from "ms"`。测试 `an extension inside a package resolves its own node_modules dependencies` 确认：临时包在 `node_modules/fixture-dep` 放一个依赖，清单指向的扩展 `import` 它后能注册出可用工具。

分发时把运行时依赖放 `dependencies`（`devDependencies` 不会被装），宿主提供的包放 `peerDependencies` 且范围写 `"*"`：

```json
{
  "name": "acme-pi-extension",
  "type": "module",
  "pi": { "extensions": ["./index.ts"] },
  "dependencies": { "ms": "^2.1.3" },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-agent-core": "*",
    "@earendil-works/pi-coding-agent": "*",
    "typebox": "*"
  }
}
```

把宿主包写进 `dependencies` 会在装好的副本里再带一份 pi，绕过扩展加载器的模块映射，产生两份注册表与初始化状态；装载器检测到这种清单会给出警告（据 `src/core/resource-loader.ts`）。扩展文件的入口契约是**默认导出一个工厂函数**；导出数组或 `{ factory }` 会被判为 "does not export a valid factory function"。

## 自动安装对服务端的含义

- `reload()` 会为设置里缺失的 npm/git 包执行安装器，`PI_OFFLINE` 为 `1`/`true`/`yes` 时跳过并尽量用缓存。测试 `reload() attempts to install a missing npm package declared in settings` 用假的 `npmCommand` 证明：只在内存设置里声明一个缺失的 npm 包，`reload()` 就会 spawn 安装命令。
- **五个发现开关（`noExtensions` / `noSkills` / `noPromptTemplates` / `noThemes` / `noContextFiles`）不阻止安装。** 它们只决定装完之后收不收集资源；安装发生在那之前。全部设为 `true` 时 `reload()` 仍会执行安装命令（测试 `the five discovery switches do not stop reload() from running the installer for packages declared in settings`）。要不上网，用 `PI_OFFLINE=1`，或保证该运行时读到的设置里没有 `packages`。
- npm 安装参数里没有 `--ignore-scripts`（据 `src/core/package-manager.ts` 的 `getNpmInstallArgs`），所以包的 `postinstall` 等生命周期脚本会以宿主权限执行。自动安装等于"启动时拉取并执行第三方代码"，生产环境应预装并锁定版本，或显式离线。
- 单个包装失败不会中断启动：资源被跳过，失败信息进 `loader.getExtensions().warnings`。测试 `reload() attempts to install a missing npm package declared in settings` 确认警告文本含 `failed to install`。
- 每个被安装的包有独立模块根；不要假设两个包共享同一个依赖实例。需要跨包复用的只有宿主包，走 `peerDependencies`。

## 关键规则

- **本地包不被复制**：改包目录即改行为，适合内网分发，但依赖树要随包一起提供。
- **清单资源字段是排他的**：写了 `pi.extensions` 就要把 `skills` / `prompts` / `themes` 也写全，否则常规目录里的会被丢掉。
- **同一包按身份去重**：npm 按包名、git 按仓库 URL、本地按解析后的绝对路径；项目声明覆盖全局，`autoload: false` 时项目声明变成对全局的过滤增量（据 `docs/packages.md`）。
- **服务端不要依赖默认安装根**：默认 `<agentDir>` 是 `~/.pi/agent`，安装与缓存都会落到运行用户的 home；显式传 `agentDir` 到临时目录或只读预置目录。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 扩展报 `Cannot find package 'ms'` | 依赖没写进 `dependencies`，或本地包没执行 `npm install` | 补齐依赖并安装；本地包由作者准备 `node_modules` |
| 启动变慢且联网（设了 `onPackageProgress` 可看到 `Installing ...`） | `reload()` 在装设置里声明的包 | 预装后设 `PI_OFFLINE=1`，或去掉运行期安装 |
| 五个 `no*` 开关全开，启动时仍在装包 | 这些开关只管资源收集，不管安装 | 不向设置写 `packages`，或设 `PI_OFFLINE=1` |
| 装好的包与宿主出现两份 `pi-ai`、工具注册丢失 | 宿主包写进了 `dependencies` | 移到 `peerDependencies`，范围 `"*"` |
| 包里有 `skills/` 但 skill 没加载 | 清单只声明了 `extensions`，常规发现被清单取代 | 在 `pi.skills` 里显式声明 |
| 本地包路径写错却毫无报错 | 本地源缺失时静默跳过 | 启动后检查工具列表；本地源缺失不会产生警告 |
| 扩展文件导出数组或对象后不生效 | 加载器只接受默认导出的函数 | 改成 `export default function (pi) {...}` |
| `pi install` 后项目里仍不加载 | 声明写进了项目设置但项目未受信任 | 改用全局设置，或先处理项目信任，见 [B04](B04-project-trust.md) |

## 相关

- 扩展文件的发现与装载：[A06](A06-load-extensions.md) ｜ 扩展写法：[E02](E02-extension-basics.md)
- 项目信任与项目级包：[B04](B04-project-trust.md) ｜ 资源加载器选项：[sdk_doc/08](../sdk_doc/08-resource-loader.md)
- 不可信包的执行边界：[I04](I04-sandbox.md)