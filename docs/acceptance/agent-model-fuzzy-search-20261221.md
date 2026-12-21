# 验收记录：预设 Agent 模糊模型搜索（agent-model-fuzzy-search-20261221）

- 工单：`03-verify-acceptance` —— 运行真实测试与浏览器截图验收并记录证据
- 运行：`agent-model-fuzzy-search-20261221`
- 受验集成候选 SHA：`75415ac8934ed3db882d32aff9b85bc6a3c95eaf`（`integration/agent-model-fuzzy-search-20261221`）
- 冻结基线：`75415ac8934ed3db882d32aff9b85bc6a3c95eaf`（合入前分支基底 `36ff703`）
- 集成上游工单：
  - `01-ui-fuzzy-model-search`：`308f54fac87b71da8a0a1ff0fc119c13b98eafae`（源提交 `dcee6f6186bc18e316e797adf8113d141633ffee`）
  - `02-docs-user-guide`：`75415ac8934ed3db882d32aff9b85bc6a3c95eaf`（源提交 `f0edbc9a9bd995e13ee7b48630412eccb99b92af`）

## 运行环境

| 项 | 值 |
| --- | --- |
| 平台 | `win32 x64`（Microsoft Windows NT 10.0.26200.0） |
| Node.js | `v24.14.1` |
| npm | `11.13.0` |
| Git | `2.54.0.windows.1` |
| 浏览器 | Google Chrome（`C:\Program Files\Google\Chrome\Application\chrome.exe`，headless） |
| 浏览器测试夹具 | `%TEMP%\dsh-browser-fixtures\node_modules`（已有 `puppeteer-core@^24.43.1`、`react@^18.3.1`、`react-dom@^18.3.1`，未安装新依赖） |

## 差异范围核对（`36ff703..75415ac8934ed3db882d32aff9b85bc6a3c95eaf`）

共改动 4 个文件（`+374 / -35`），无新增依赖，未改动非目标文件（`src/dashboard.mjs`、`src/agents.mjs`、`src/store.mjs`、`package.json` 均未变）：

- `src/client.js`（`+74 / -13`）：新增 `searchText`、`boundaryAt`、`fuzzyScore`；`SearchableModelSelect` 保留 `open`/`query` 两个 `useState` 顺序并升级为 NFKC + 大小写不敏感多词 AND 模糊匹配与相关度排序，弹窗增加 `tabIndex: -1`；`ModelPicker` 在非 `bare` 且 `searchable: true` 时改用 `div.dtd-model-field` 替代 `<label>`；`AgentRule` 主「模型」与每个「备选模型（Fallback）」启用 `searchable: true`；补充设置页触发器对齐与弹窗定位 CSS。
- `docs/user-guide.md`（`+2 / -2`）：更新计划审查与图形配置面板中关于模糊模型搜索及按相关度排序的说明。
- `test/client-board.test.mjs`（`+136 / -17`）：更新 3 处旧 `<select>` 断言并补充模糊子序列、NFKC/多词、相关度排序、空查询、无结果与设置页 CSS/结构单测。
- `test/model-search-web.mjs`（`+165`）：补充模糊搜索与「预设 Agent」设置页（主模型、备选模型、窄屏 355px）真实 Chrome 端到端校验。

## 验收项结论

| # | 验收项 | 状态 | 依据 |
| --- | --- | --- | --- |
| 1 | 预设 Agent 设置页主「模型」和每个「备选模型（Fallback）」渲染 `SearchableModelSelect`（含搜索输入、提供商分组与模糊匹配），不修改「推理强度」`<select>` | VERIFIED | 代码核对 `src/client.js:940-944,1030,1045-1056`；`node --test test/client-board.test.mjs test/client-collab-and-fanout.test.mjs`（167/167 PASS）；`node --test test/model-search-web.mjs`（2/2 PASS）；实测截图目检确认。 |
| 2 | 模糊子序列（`gpt62`、`opus55`、`ds41f`）、多词（`ROUTING-GROUP 5.5`、`magpie opus`）与 NFKC 全角查询（`ＦＬＡＳＨ`、`Ｄｅｅｐ 2`）匹配并按相关度排序；空查询保持目录原序；无匹配（`zzz`）显示 `没有匹配的模型`；保留 `宿主默认`/`请选择模型…` 与已保存但目录缺失路由搜索 | VERIFIED | `test/client-board.test.mjs` 全部模糊搜索与排序单测通过；`test/model-search-web.mjs` 在真实 Chrome 中验证 `opus55`、`gpt62`、`ＦＬＡＳＨ`、`ds41f`、`zzz`、`请选`、`magpie opus45`、`lgcy gone` 与 `ROUTING-GROUP 5.5` 全通过。 |
| 3 | 点击弹窗内部（输入框、提供商标题、弹窗留白、空态提示）不关闭弹窗；`Escape`、`ArrowUp`/`ArrowDown`、`Enter` 键盘操作正常；触发器与「推理强度」对齐；弹窗在设置页与 355px 窄侧栏均无横向溢出或回归 | VERIFIED | `test/model-search-web.mjs` 断言 `align`、`contained`、点击 `.dtd-model-provider`/留白/`[role=status]` 不关闭、键盘导航与 355px 窄屏；实测 DOM 指标 `triggerTopDiff=0`、`triggerHeightDiff=0`、`popupLeftDiff=0`、`popupInsidePanel=true`、`overflow=false`；5 张截图逐张 `read_image` 目检确认。 |
| 4 | `node --test test/client-board.test.mjs test/client-collab-and-fanout.test.mjs` 0 失败；真实浏览器截图采集并直接目检 | VERIFIED | `167/167 PASS`（0 fail / 0 skip）；真实 Chrome 运行 `test/model-search-web.mjs`（2/2 PASS）并采集 5 张截图保存于主仓库 `.scratch/agent-model-fuzzy-search/acceptance/`，全部通过 `read_image` 直接目检。 |

## 执行命令与实测结果

### 1. 受影响客户端单元测试

```powershell
node --test test/client-board.test.mjs test/client-collab-and-fanout.test.mjs
```

结果：**PASS**

```text
ℹ tests 167
ℹ suites 0
ℹ pass 167
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 654.3399
```

### 2. 真实 Chrome 浏览器自动化测试

```powershell
$outDir = "D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance"
$env:DSH_TEST_CHROME = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$env:DSH_TEST_PUPPETEER = "$env:TEMP\dsh-browser-fixtures\node_modules\puppeteer-core\lib\esm\puppeteer\puppeteer-core.js"
$env:DSH_TEST_REACT_UMD_ROOT = "$env:TEMP\dsh-browser-fixtures\node_modules"
$env:DSH_TEST_MODEL_SEARCH_SCREENSHOT = "$outDir\plan-review-355px-sidebar.png"
$env:DSH_TEST_PRESET_MODEL_SCREENSHOT = "$outDir\preset-primary-fuzzy-flash.png"
$env:DSH_TEST_PRESET_MODEL_NARROW_SCREENSHOT = "$outDir\preset-primary-narrow-355px.png"
node --test test/model-search-web.mjs
```

结果：**PASS**

```text
✔ Chrome: search and select models in the staged sidebar (2729.5213ms)
✔ Chrome: fuzzy-search preset Agent models in the settings page (2120.3333ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 4942.6468
```

### 3. 45 套件回归测试（全部客户端、看板、存储、审批、宿主工具与核心单测）

```powershell
node --test --test-concurrency=4 test/client-board.test.mjs test/client-collab-and-fanout.test.mjs test/final-verify-client.test.mjs test/worker-report-client.test.mjs test/dashboard.test.mjs test/dashboard-and-readonly-policy.test.mjs test/dashboard-events.test.mjs test/final-verify-dashboard.test.mjs test/model-route-history.test.mjs test/t07-headless-approval.test.mjs test/file-overlaps.test.mjs test/selection.test.mjs test/check-selection.test.mjs test/spec-snapshot.test.mjs test/workflow-templates.test.mjs test/run-diagnostics.test.mjs test/run-diagnostics-wait.test.mjs test/store.test.mjs test/store-readonly-fanout.test.mjs test/final-verify-store.test.mjs test/tracker.test.mjs test/usage-ledger.test.mjs test/worker-reports.test.mjs test/worker-handoffs.test.mjs test/mailbox.test.mjs test/budget.test.mjs test/artifacts.test.mjs test/context-inputs.test.mjs test/pump-coalesce.test.mjs test/sqlite-transaction.test.mjs test/t01-trusted-program.test.mjs test/t10-ledger-read.test.mjs test/check-pool.test.mjs test/final-plan.test.mjs test/fixture-platform.test.mjs test/import-and-verifier.test.mjs test/integration-settings.test.mjs test/preset-subagent.test.mjs test/review-fixes.test.mjs test/review-gate.test.mjs test/supersede.test.mjs test/fallback.test.mjs test/t09-empty-verify-regression.test.mjs test/approval-revision.test.mjs test/host.test.mjs
```

结果：**PASS（0 失败，1 跳过）**

```text
ℹ tests 450
ℹ suites 3
ℹ pass 449
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 118866.7274
```

注：唯一 1 条跳过为 `test/dashboard.test.mjs` 中的 `the installed DSH dispatcher rejects a non-owner before serving any dashboard data`（`Set DSH_TEST_BIN to test host access control`）。

### 4. 全量 `npm test`（Windows 无并发限制尝试记录）

```powershell
npm test
```

结果：**未完整收敛（既有 Windows 夹具卡住，>35 分钟后手动终止）**

- 观察到的既有问题（非本次 `src/client.js` / `docs/user-guide.md` 改动引入）：
  1. 高并发（Windows 默认并发启动十余个真实 Git 套件）下，`benchmarks/simulate.test.mjs` 中 3 条基准仿真用例触发超时（`a` 266.5s、`af` 249.2s、`e and aef` 300.0s）。
  2. 其余测试文件结束后，仅剩 `test/checkout-release-coordinator.test.mjs` 停滞超过 25 分钟无进展（对应既有 Windows `t.after` 清理顺序缺陷：`repo(t)` 先注册 `t.after(() => rm(root))`、用例后注册 `t.after(() => co.close())`，在 Windows 上因 SQLite 句柄未关闭而阻塞，参见 `docs/acceptance/worker-outcome-20261217.md:147`）。

## 浏览器视觉截图验收（逐张 `read_image` 目检）

全部 5 张截图保存于主仓库未提交目录 `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance\`（工作树干净，不提交 PNG）：

1. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance\preset-primary-fuzzy-gpt62.png`（760×720）：「预设 Agent」`架构 (architect)` 展开态，主「模型」弹窗打开并输入模糊子序列 `gpt62`，分组列出 `Magpie` → `gpt-6.2-sol` 与 `Magpie · Responses` → `GPT-6.2 Sol · ChatGPT`（`gpt-6.2-sol`）；触发器与右侧「推理强度」`High` 顶部/高度误差均为 `0px`，弹窗左对齐触发器且宽度相等（`popupLeftDiff=0`、`popupWidthDiff=0`），清晰覆盖下方备选行，无横向溢出（`overflow=false`）。
2. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance\preset-primary-fuzzy-flash.png`（800×700）：主「模型」弹窗打开并输入全角 NFKC 查询 `ＦＬＡＳＨ`，按相关度将 `Magpie`（`Gemini 3.1 Flash Image`）排在 `DeepSeek`（`DeepSeek-V4.1-Flash`）之前；输入框聚焦边框、清除按钮、字体对比度与层级阴影清晰正常。
3. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance\preset-primary-narrow-355px.png`（355×1019）：355px 窄屏下的「预设 Agent」设置卡片，主「模型」空查询按目录原序展示 `宿主默认` 与 `DeepSeek` 列表（当前选中项 `DeepSeek-V4.1-Flash` 高亮），弹窗完整包含在卡片内无溢出。
4. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance\preset-fallback-fuzzy-opus.png`（760×720）：「备选模型（Fallback）」`备选 1` 弹窗打开并输入多词查询 `magpie opus`，展示 `Magpie` → `Claude Opus 5.5 · Claude Code` 与 `Claude Opus 4.5`；触发器与同行推理强度下拉框误差 `0px`，弹窗与整条 `.dtd-route` 等宽左对齐（`popupLeftDiffFromTrigger=0`、`popupWidthDiffFromRoute=0`），清晰浮于 `备选 2` 上方且包含在面板内（`popupInsidePanel=true`、`overflow=false`）。
5. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\agent-model-fuzzy-search\acceptance\plan-review-355px-sidebar.png`（331×1484）：执行前计划审查 355px 窄侧栏中 `实现者` 模型弹窗打开并输入 `ROUTING-GROUP 5.5`，展示 `自定义路由` → `Opus 5.5`（`opus-latest`），弹窗完整落在侧栏内，无溢出或布局回归。

## 未运行项（NOT RUN）

- **NOT RUN (deferred: Linux / macOS / Node 22.19.0)**：本机为 Windows (`win32 x64`) + Node `v24.14.1`，CI 矩阵中的 `ubuntu-latest`、`macos-latest` 及 Node `22.19.0` 需在对应平台或 GitHub Actions（`.github/workflows/harness-regression.yml`）中验证。
- **NOT RUN（全量无过滤 `npm test` 在 Windows 完整收尾）**：因既有 Windows 夹具问题（`test/checkout-release-coordinator.test.mjs` `t.after` 清理阻塞与并发下 `benchmarks/simulate.test.mjs` 超时），未能在 Windows 上让无过滤 `npm test` 自然结束；受影响客户端套件（167/167）、真实 Chrome 浏览器套件（2/2）以及 45 套件回归（449/450 pass, 0 fail, 1 skip）均已实测通过。
- **NOT RUN（依赖真实 DSH 宿主的 `DSH_TEST_BIN` 用例）**：本环境未设置 `DSH_TEST_BIN`，`test/dashboard.test.mjs` 宿主访问控制用例（1 skipped）、`test/dsh-e2e.mjs` 与 `test/web-panel.mjs` 未运行（本次改动仅涉及前端 `src/client.js` 与文档 `docs/user-guide.md`，不涉及后端宿主调度或访问控制）。

## 结论

- **PASS**：集成候选 `75415ac8934ed3db882d32aff9b85bc6a3c95eaf` 满足全部可观测验收条件，单元与回归测试零失败，真实 Chrome 端到端测试与 5 张覆盖主模型、备选模型、窄屏设置页及 355px 计划审查侧栏的截图目检全部正常。
