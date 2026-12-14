# dsh-session-subagent-models

> **⚠️ 实验性 / 不保证维护**
>
> 本插件通过包装宿主服务实例的读方法实现按会话覆盖，不经过宿主的能力接缝。
> 上游重构可能让它**静默失效**。**不承诺后续维护**：issue 和 PR 可能不会被处理。

Per-session subagent model route lists for [DSH].

A DSH plugin that edits, per Session, which provider/model routes a child agent
may be spawned with — without changing the Host route setting or the durable
session log.

> **⚠️ Experimental / unmaintained.** The plugin wraps Host service instance
> reads instead of crossing a capability seam; upstream refactors may disable it
> silently. No maintenance commitment.

---

## 它解决什么

DSH 的 `subagent-model-selection-settings` 是**宿主机级**设置：`subagent`、
`subagent_fork`、`list_subagent_models` 每次调用都读取它，因此改设置对所有会话同
时生效，无法让 A 会话只允许 `deepseek-v4.1-flash`、B 会话再加 `deepseek-v4-pro`。

本插件给单个会话追加一份**路由列表**，优先级高于宿主设置：

- 会话有列表时，该会话的委派只看这份列表；
- 会话没有列表时，完全跟随宿主设置（行为与未安装本插件一致）；
- 宿主设置、持久化日志、全局模型开关都不被修改。

覆盖值保存在 `<DSH_HOME>/session-subagent-models/overrides.json`，按会话 id 索引，
进程重启后仍在。

## 功能

- **输入框工具行入口**：`子智能体模型 · N`，与「完全权限」「模型选择器」同排、同规格。
- **编辑面板**：当前列表以可移除的胶囊列出；支持搜索、按 provider 全选/清空、「只看已选」
  筛选；宿主列表中的路由带 `全局` 标记；不在目录中的路由单独成组。
- **来源徽章**：`会话覆盖` / `全局设置` / `仅继承父 Agent 模型`，未保存的差异显示 `+n −m`。
- **键盘可用**：`↑`/`↓`/`Home`/`End` 移动游标，`Enter` 切换或保存。
- **字号跟随**：面板宽度、行高、控件尺寸随宿主的 `--dsh-content-font-size` 偏好缩放。
- **模型工具** `session_subagent_models`（`list` / `set` / `clear`）。
- **HTTP API**（要求宿主 Web 鉴权；写操作要求同源）：`GET /catalog`、
  `GET|PUT|DELETE /session/<id>`、`GET /overrides`。

## 截图

会话覆盖态：宿主列表中的路由带 `全局` 标记，第二条是本会话额外允许的路由。

![会话覆盖](docs/shots/session-override.png)

## 版本适配

宿主在 0.2.3 前后换过子智能体路由的授权机制，插件在 `src/seam.ts` 里按运行时探测到的
服务选择接缝：

| 宿主 | 接缝 | 覆盖怎么生效 | 面板基线 |
| --- | --- | --- | --- |
| 0.2.3 及以后 | `subagentModelSelection` 实时读 | 包装服务实例，按 `agents.currentInitiator()` 的会话返回列表 | 当前 Host 设置（`全局`） |
| 0.2.0–0.2.2 | `subagentModelSelectionPolicy` 投影单元 | 注册同名投影，用会话列表遮蔽活单元 | 创建会话时的快照（`快照`） |
| 其它 | 无 | 面板与模型工具报「宿主版本不支持」，写入返回 409 | 无 |

- 选择顺序：先看 `ctx.get('subagentModelSelection')`，没有再退到 `ctx.get('sessionProjections')`；
  两者都没有就报告不支持，而不是静默接受写入。
- 后期挂载的实时读服务会被 `ctx.inject` 追上（加载顺序不影响结果）；旧接缝在服务缺席时
  才启用。
- `engines.dsh` 声明 `>=0.2.0 <0.3.0`，只作为安装期门禁；实际能力以运行时探测为准。

## 它怎么做到（实现要点）

1. **会话身份**：实时接缝用 `agents.currentInitiator()` 取当前工具调用所属的 Agent，
   会话 id 即覆盖的键。宿主消费者在工具调用内同步读取策略，因此能拿到正确的会话；
   面板等 Agent 作用域之外调用时读到的仍是宿主设置。
2. **默认路由**：会话有列表时，`defaultRoute()` 只在宿主默认路由也属于该列表时返回它，
   否则返回 undefined（子智能体改为继承父模型）。
3. **显式选择闸门**：宿主编排器只校验显式传入的 `provider`/`model`，不带路由的委派会
   继承父模型。会话列表不含父路由时，`tools/pre-execute` 拒绝这种调用并提示先读
   `list_subagent_models`。配置 `enforceExplicitSelection: false` 可关闭。
4. **HTTP 信任**：路由使用宿主 Web 鉴权（`auth: 'required'`），不按来源套接字判断
   loopback，因此反向代理、`--public-url` 入口和远程访问的已认证客户端都可用；
   写操作额外要求同源（`Host` 与 `Origin` 一致，或同源 `Sec-Fetch-Site`）。

## 已知设计缺陷

这一节记录当前实现的风险，供使用者判断是否采用。

### 1. 包装宿主内部，不是能力接缝

宿主的 `subagentModelSelection` 没有「按会话解析」的接口：消费者在工具调用里直接读
一个进程级实例。实时接缝因此替换该实例的 `allowedRoutes` / `defaultRoute` 方法
（`src/seam.ts`），并在插件卸载时还原。旧接缝更进一步，直接读写投影注册表里的私有
`registrations` / `cells`。上游改动这些私有结构或方法语义时，插件会**静默失效**而不是
报错。

### 2. 覆盖值不在会话日志里

宿主规则：任何进入模型请求的内容都应能从会话日志重建。子智能体路由列表是
model-visible 的（决定模型能给 `subagent` 传什么），但本插件把它放在旁路文件
`overrides.json` 中。同一份会话日志换一个 `DSH_HOME` 会得到不同的授权结论。

### 3. 对 Team 成员无效

官方 `agent-team` 与第三方 `@nanmicoder/dsh-agent-teams` 都不经过
`assertAllowedModelSelection`，本插件**不能**控制 Team 成员的模型。

### 4. 依赖方缺失时功能空转

若 profile 中的 `tool-subagent` 行未开启 `modelSelection: true`（以及
`modelDiscovery: true`），委派工具就没有 `provider`/`model` 参数，任何路由列表都
没有消费者：面板显示 `暂无子智能体工具`，改动不影响行为。

若 `subagent-model-selection-settings` 未加载，则没有可包装的服务实例：面板显示
`模型选择未启用`，保存被禁用，`PUT` 返回 `409`。

### 5. 依赖注入器的槽位白名单

本插件的入口注册在 `conversation.input.left`。某些第三方注入器（如
`dsh-super-injector`）维护一份 `KNOWN_SLOTS` 文本白名单做静态校验；白名单缺项会导致
插件被拒或渲染到错误位置。

### 6. 工程性欠缺

- 面板文案硬编码中文，未接入宿主的 locale 字典。
- 无 ESLint/类型检查 CI；宿主侧测试是结构替身，不是真实组合测试。
- `overrides.json` 无版本号与迁移策略；上限 500 条按插入顺序淘汰。

## 安装

```sh
# 1. 构建（需要一个 DSH 源码 checkout 提供 tsc 与依赖）
DSH_CHECKOUT=/path/to/deepseek-harness bash scripts/build.sh

# 2. 让 profile 在启动时装载（持久）
#    在 ~/.dsh/profiles/web/cordis.patch.yml 末尾追加：
#      - insert:
#          - id: session-subagent-models
#            name: '@dsh-external/dsh-session-subagent-models'
#
#    或者用 dsh-super-injector 的 dev_inject_plugin <本目录> 做运行时注入（可热重载）。
```

`lib/client.js` 为手写的 `window.__ModuleLoader__.load` CJS bundle，无独立构建步骤。

前置条件：profile 中存在 `subagent-model-selection-settings` 行，且委派工具行开启了
`modelSelection: true`。

## 开发

```sh
node tests/host.test.mjs       # 宿主：读路径包装、会话隔离、HTTP 栅栏、模型工具
node tests/client.test.mjs     # jsdom：挂载真实 bundle，端到端驱动面板
bash dev/preview-build.sh      # 生成独立预览页 dev/out/
python3 -m http.server 4173 --directory dev/out
#   http://127.0.0.1:4173/index.html?scene=override&theme=dark&font=17
#   scenes: snapshot | override | empty | compact | unwatched | unavailable
```

## 许可

BSD-3-Clause。
