# 前端维护规范

前端使用原生 JavaScript、CSS 和 Node 内置工具，不添加运行时或开发期 npm 依赖。保持现有界面、交互和宿主协议；模块拆分通过显式参数和现有组件组合完成。

## 目录与依赖

| 目录 | 职责 | 接入方式 |
|---|---|---|
| `src/api/` | 业务 URL、参数、兼容条件 | 页面通过业务操作调用，不直接请求接口 |
| `src/core/httpClient.js` | Sidecar、HTTP、CDP、取消与去重 | 只处理传输，不决定页面业务 |
| `src/store/` | 唯一状态、动作、轮询、缓存、设置事务 | 从具体所有者导入，禁止添加聚合门面 |
| `src/domain/` | 选择器与领域展示/诊断 | 接受显式数据，不访问业务 Store、DOM、网络 |
| `src/features/` | 账号、会话、编排、步骤、用量、矩阵的业务职责 | 控制器管理操作与有效性；视图管理 DOM |
| `src/components/ui/` | 基础控件和视觉原语 | 不导入业务 Store、API、feature、业务 Widget |
| `src/components/widgets/` | 业务展示组件 | 数据和动作通过 props/回调传入 |
| `src/components/charts/` | 图表、数学和提示生命周期 | 纯计算与 DOM 分开；实例持有自己的资源 |
| `src/components/layout/overlay/` | 浮层主题、会话协调、开合、定位 | `WindowOverlayShell` 只装配与维持公共协议 |
| `src/registries/` | 指标、步骤列、Widget 元数据与装配 | 新指标/列优先扩展现有登记点 |
| `src/reports/` | 步骤/用量报告及公用转义 | 文件落盘通过 `fileExportClient`；浏览器能力通过 `browserIO` |
| `src/styles/` | token、基础组件、页面布局、宿主与 Modern 覆盖 | 遵循下文样式归属 |

`telemetryState` 是唯一遥测状态实例。`telemetryActions` 协调读取和代次；`telemetryPolling` 只调度；`telemetryCache` 持有有界缓存；`telemetryReconcile` 处理纯比较。设置写入统一经过 `settingsActions` 和 `settingsTransactions`，维持全局队列、revision 和逐键回滚。

展示层的订阅放在页面或注册表装配边界。预览复用真实 Widget，临时状态由实例持有。不要给每个单元格添加 Store 订阅。

## 复用已有实现

- 卡片、设置行、按钮、行内反馈、通知分别使用 `Panel`、`SettingRow`、`Button`、`InlineFeedback`、`AppToast`，扩展变体必须有当前消费者。
- 下拉、分段、导航和数字输入遵守 `setProps` 的更新及删除语义，disabled 同时限制鼠标、键盘和公开操作入口。
- DOM 更新使用 `domPatch`；测量和定位使用 `geometry`；拖动使用 `drag`。列宽、虚拟窗口、行渲染和单元格交互由步骤 feature 各自持有。
- 领域文案使用 `modelPresentation`、`agentPresentation`、`stepDiagnostics`；基础数字、日期、币种格式使用 `formatters`，不要互相重导出。

## 样式所有权

`tokens.css` 定义语义颜色、字号、间距与动效。`styles/ui/` 持有公共原语；`views-*.css` 持有页面布局和专有语义；`overlay.css` 持有宿主固定尺寸；`modern-ui.css` 只覆盖 Modern 差异。

组件和页面使用语义 token。宿主色从 token 和主题桥接入口进入，固定调色值只在 token/Modern 主题层定义。字号使用字体 token，宿主胶囊固定字号按具体选择器登记例外。静态外观写在所属 CSS；运行时宽度、坐标、比例、动画起止值和数据系列颜色保留在 JavaScript。不要复制公共控件的基础规则或添加整段内联外观。

`[hidden]`、原生滚动条隐藏、减少动态效果按具名语义规则检查。其他必要的 `!important` 和宿主桥接在 `scripts/frontend-exceptions.json` 按文件、选择器/符号和属性登记，并写明原因、适用边界、退出条件。门禁拒绝目录通配例外和已失效的例外。

## 请求、错误与异步提交

业务 API 定义在对应 `*Api.js`。`hostI18nClient` 是独立宿主语言包协议适配器。端点动作捕获请求上下文，在后续派发及结果接纳前验证代次；共享设置队列不因页面退出而撤销已授权写入。

未知错误原样传播，保留 Error、stack、cause 和业务字段。实际消费错误的 UI 或后台任务边界记录原始 Error 与操作上下文，同一错误只记录一次。内部正常逻辑不添加推测性的 try/catch、重试或空数据回退。

兼容仅匹配已确认的未注册路由、桥接 token 失效和已识别的网络阻断，次数与失败出口必须明确。网络恢复识别 Chromium 的 `Failed to fetch`，或 `fetch failed` 携带的明确网络 cause.code；普通程序 TypeError 直接传播。JSON 解析失败和业务错误不触发另一套实现；写入结果未知时不自动重放。用户取消沿用既有取消状态。

设置队列链尾的恢复仅用于启动下一笔任务，原始 Promise 仍把失败交回调用方。资源回收使用 finally；主操作和清理同时失败时，保留主错误并记录清理错误。解析用户 JSON 的 SyntaxError 按输入校验处理。

## 生命周期

资源在创建它的实例登记并释放：子组件、订阅、监听器、观察器、timer、rAF、临时 DOM、Blob URL。使用 `onCleanup` 或实际资源所有者的 `dispose`；需要逐项释放时使用 `createDisposableScope`，避免一个清理错误阻止后续释放。

销毁必须幂等。销毁后，已捕获的回调和迟到结果不得改 DOM、通知旧父层、写本机暖缓存或登记新资源。关闭/隐藏只影响可见性；迁移中隐藏继续当前批次，销毁/失效停止尚未派发的批次。普通入口由 pagehide 释放；BFCache 的 persisted 页面保留实例。

## 构建与检查

新增运行时模块按依赖顺序登记 `scripts/build-bundle.mjs` 的 `jsOrder` / `cssOrder`。构建继续输出 IIFE，支持当前具名导入、具名重导出和 side-effect import。动态 import、import.meta、默认导出和星号重导出明确报错，需要先核对语法与运行需求，不能绕过检查。

```powershell
npm --prefix sidecars/panel run check:frontend
npm --prefix sidecars/panel run build
npm --prefix sidecars/panel run check:bundle
npm --prefix sidecars/panel run test:frontend
npm --prefix sidecars/panel run test:frontend:host
```

`check:frontend` 检查相对导入、导出、环、模块登记、依赖方向、请求归属、静态外观、强覆盖、零依赖和九语言词典。字面量及可枚举的文案引用自动检查；动态键和插值参数通过 `frontend-governance`、原图表/控件和业务 fixtures 验证，新增动态键必须补相应场景。

`build` 同步三个产物。`check:bundle` 在内存走相同转换和语法校验，直接比较内容并核对 HTML 两个资源版本，成功和失败均不写文件，不生成新时间戳。不进行哈希、摘要或指纹验证。

## 验收与回退

测试与风险匹配。接口覆盖取消、去重、A→B→A、兼容次数及未知写入零重放；组件覆盖真实 disabled、更新/删除态和销毁迟到；表格覆盖虚拟窗口、锁宽、滚动恢复和大数据；报告覆盖三种格式、精度、语言、转义和下载清理。

视觉检查固定数据、宽度、主题、字体与语言，直接比较计算样式、布局和截图。宿主检查 Desktop/IDE/VS Code 的实际可用入口、Shadow DOM、composer、顶栏、SSH 切换和关闭；明确区分真实环境与模拟用例。三平台 CI 保留既有矩阵并增加只读门禁。

重构提交同时包含调用迁移、相关测试、显式构建顺序和生成产物。回退按对应提交反向恢复，重新 build/check 并运行受影响场景；不保留无消费者的旧实现作为第二套运行路径。
