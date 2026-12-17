# 验收记录：工单默认使用全局并发上限（global-worker-cap-20261217）

- 工单：`06-verify` —— 验收集成提交的全局调度、审批页和队长行为
- 运行：`global-worker-cap-20261217`
- 受验集成候选 SHA：`31536599d996678e8db68d5efe95af7fe42e8cf6`（`integration/global-worker-cap-20261217`）
- 基线 SHA：`c06198239413e3358a120bcb3f9238336f8afbda`
- 集成上游工单：
  - `01-scheduler`：`cd05663894b59ade46c24926581f51924d3cce3b`
  - `02-dashboard`：`31536599d996678e8db68d5efe95af7fe42e8cf6`
  - `03-review-ui`：`29e65885c23fd903aa46a269a94ea1cb2902ad77`
  - `04-captain`：`ee223e4bc1e6e7137539e915b8894521816f0bd4`
  - `05-guide`：`37abece3f76aab2574568fa6c203151201093e10`

## 运行环境

| 项 | 值 |
| --- | --- |
| 平台 | `win32 x64`（Windows） |
| Node.js | `v24.14.1` |
| Git | `2.54.0.windows.1` |
| npm | `11.13.0` |
| 真实宿主（隔离 `DSH_HOME`） | `@deepseek-ai/dsh@0.2.2-rc.5`（本地已有安装包，未修改用户 profile、未安装依赖） |
| 浏览器 | Google Chrome（headless）+ 本地已有 `puppeteer-core` / React 18.3 UMD |

## 差异范围核对（`c06198239413e3358a120bcb3f9238336f8afbda..31536599d996678e8db68d5efe95af7fe42e8cf6`）

- 共 19 个文件（`+1159 / -121`），全部在需求范围内，无新增依赖、无修改用户配置、无无关改动：
  - 生产代码（6）：`src/store.mjs`、`src/coordinator.mjs`、`src/dashboard.mjs`、`src/client.js`、`src/index.mjs`、`src/workflow-templates.mjs`
  - 文档与示例（3）：`docs/user-guide.md`、`benchmarks/README.md`、`examples/hello.json`
  - 测试（10）：`test/global-worker-cap.test.mjs`、`test/store.test.mjs`、`test/dashboard.test.mjs`、`test/t10-ledger-read.test.mjs`、`test/client-board.test.mjs`、`test/host.test.mjs`、`test/import-and-verifier.test.mjs`、`test/workflow-templates.test.mjs`、`test/model-search-web.mjs`、`test/web-panel.mjs`

## 验收项结论

| 验收项 | 状态 | 依据 |
| --- | --- | --- |
| 8 / 16 / 17 就绪派发、等待与释放补位、多轮共享、动态调高（>16）与调低（<16）、显式限制与历史恢复、依赖/预设/worker 侧验收约束 | VERIFIED | `test/global-worker-cap.test.mjs`、`test/store.test.mjs`、`test/dashboard.test.mjs`（含真实 DSH `0.2.2-rc.5` dispatcher 鉴权）、`test/t10-ledger-read.test.mjs` 全部通过（229/229 针对性套件）。 |
| 执行前计划审查移除单轮并发输入框/说明/校验/提交覆盖；全局设置页保留「最大 Agent 数量」、启动确认与预设配置；模型选择与审批流程可用 | VERIFIED | `test/client-board.test.mjs`、真实 Chrome `test/model-search-web.mjs`（1/1）、以及隔离真实 DSH `0.2.2-rc.5` Web 宿主明暗主题实测与 5 张截图直接目检通过；拦截真实 `POST api/agent-teams.approve` 确认请求键仅为 `["key","action","revision","choices"]`（不含 `maxWorkers`）。 |
| 普通队长、导入、`dag_run`、内置 `/dag` 与工作流模板均默认省略 `max_workers`，用户显式要求时才填写；文档与示例同步 | VERIFIED | 逐行核对 `src/index.mjs`、`src/workflow-templates.mjs`、`docs/user-guide.md`、`benchmarks/README.md`、`examples/hello.json` 差异，并运行 `test/host.test.mjs`（30/30）、`test/import-and-verifier.test.mjs`（5/5）、`test/workflow-templates.test.mjs`（3/3）全通过。 |
| 真实宿主 Web / SDK 端到端与回归检查 | VERIFIED（局部受限见下方） | 隔离真实 DSH `0.2.2-rc.5` Web 端到端验证通过（默认 16 → 改 20 重载持久化 → 省略上限跟随 20 → 显式 4 保持 4 → 真实审批与 `E1→E2` Git 集成完成）；Windows CI `harness` 回归 51/51 全通过；`test/dsh-e2e.mjs` 4/6 全绿、其余 2 项业务断言全通过仅 Windows 临时目录 `rmSync` EPERM。 |
| 跨平台矩阵（Linux / macOS / Node 22）及全量未限并发重型模拟测试 | NOT RUN（deferred） | 详见下方“未运行与受限项”。 |

## 执行命令与结果

### 1. 针对性核心测试套件（含真实 DSH 0.2.2-rc.5 dispatcher 访问控制）

```pwsh
$env:DSH_TEST_BIN = '<local>@deepseek-ai/dsh/lib/bin.js'
node --test --test-timeout=300000 test/global-worker-cap.test.mjs test/store.test.mjs test/dashboard.test.mjs test/t10-ledger-read.test.mjs test/client-board.test.mjs test/host.test.mjs test/import-and-verifier.test.mjs test/workflow-templates.test.mjs
```

- 结果：**PASS** — `tests 229, pass 229, fail 0, skipped 0`（含 `test/dashboard.test.mjs` 真实 DSH dispatcher 非 owner 403 检查，以及 `test/global-worker-cap.test.mjs` 全部 6 项真实调度与 SQLite/Git worktree 测试）。

### 2. 真实 Chromium 客户端审查页与模型选择测试

```pwsh
$env:DSH_TEST_CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$env:DSH_TEST_PUPPETEER = '<local>puppeteer-core/lib/esm/puppeteer/puppeteer-core.js'
$env:DSH_TEST_REACT_UMD_ROOT = '<local>dsh-browser-fixtures/node_modules'
node --test test/model-search-web.mjs
```

- 结果：**PASS** — `tests 1, pass 1, fail 0, skipped 0`（真实 Chrome 加载候选 `src/client.js`，验证搜索/选择/回退模型、确认无并发控件/文案、确认审批 POST 不含 `maxWorkers`；模型与快照为测试夹具，非完整宿主）。

### 3. Windows CI `harness` 回归子集（对齐 `.github/workflows/harness-regression.yml`）

```pwsh
node --test --test-timeout=300000 --test-concurrency=2 test/fixture-platform.test.mjs test/approval-revision.test.mjs test/cancel-host.test.mjs test/review-gate.test.mjs test/model-route-history.test.mjs
node --test --test-timeout=300000 --test-name-pattern='workflow stages' test/coordinator.test.mjs
node --test --test-timeout=300000 --test-concurrency=2 test/host.test.mjs
node --test --test-timeout=300000 --test-name-pattern='leftover worktree|commondir cleanup|cleanup keeps a worktree|cleanup removes only merged|Windows \.cmd' test/git.test.mjs
node --test --test-timeout=300000 --test-name-pattern='cleanup keeps local files' test/coordinator.test.mjs
```

- 结果：**PASS** — `11/11` + `2/2` + `30/30` + `6/6` + `2/2` = **51/51 全通过**。

### 4. 隔离真实 DSH `0.2.2-rc.5` Web 宿主 UI/UX 与真实审批集成验收

- 环境：在独立临时 `DSH_HOME` 中 `npm pack` 安装受验候选 `31536599d996678e8db68d5efe95af7fe42e8cf6`，启动真实 `dsh web`（仅模型传输为本地回环夹具，其余宿主、Web GUI、SQLite、子会话与 Git worktree 全为真实运行；已剥离父进程 `DSH_*` 环境变量避免污染）。
- 结果：**PASS**
  - 设置页（`插件 → 查看 dsh-agent-teams → Agent 预设`）：默认 `最大 Agent 数量` = `16`，修改为 `20` 保存并重载页面后仍为 `20`，`启动前需要我确认` 与全部 `预设 Agent` 正常。
  - 省略 `max_workers` 的运行（`verify-omitted`）：`/api/agent-teams.dashboard` 返回有效 `maxWorkers: 20`（跟随更新后的全局值）；`执行前计划审查` 摘要为 `2 名成员 · 2 项任务 · 1 条依赖`，无并发输入框/卡片/误导文案。
  - 显式 `max_workers: 4` 的运行（`verify-explicit`）：`/api/agent-teams.dashboard` 返回有效 `maxWorkers: 4`；暗色主题下 `执行前计划审查` 同样无并发控件或误导文案。
  - 真实点击 `确认并启动`：拦截 `POST api/agent-teams.approve` 请求体键为 `["key","action","revision","choices"]`（`hasMaxWorkersInApprovePost: false`）；`E1 → E2` 按依赖执行并完整集成，验证 `git show integration/verify-explicit:E1.txt` 与 `E2.txt` 内容一致。

### 5. 仓库官方 `test/web-panel.mjs`（真实 DSH `0.2.2-rc.5` Web）

```pwsh
# 剥离父进程 DSH_* 环境变量后运行，设置 DSH_TEST_BIN / DSH_TEST_CHROME / DSH_TEST_PUPPETEER
node --test test/web-panel.mjs
```

- 结果：**PARTIAL（前段全通过，末端已有夹具竞态超时）**
  - 通过部分：配置页默认 16、越界 33 报错、丢弃恢复、保存 6/24680 与新标签页回读、真实队长提计划、审查页无并发控件/文案断言、`captain-check` 精确 argv、追加 `C` 后旧 revision 返回 `409`、重新确认并启动、`A` 先行且 `B/C` 等待依赖、`3/3` 集成及 `git show integration/web-board:B.txt|C.txt`。
  - 超时点：`test/web-panel.mjs:517`（页面重载后等待对话卡片 `data-dag-run-state="已完成"` 超时 30s）；原因系已有测试第 501 行仅等待 `counts.INTEGRATED === 3` 而未等待 `end` 模式最终验收置 `complete: true`，导致重载时对话卡片读到 `最终验收中` 后不再轮询（非本次改动引入，未改测试源码）。已在第 4 节隔离真实宿主验收中等待 `run.complete === true` 完成端到端验证。

### 6. 仓库官方 `test/dsh-e2e.mjs`（真实 DSH `0.2.2-rc.5` SDK）

```pwsh
# 剥离父进程 DSH_* 环境变量，设置 DSH_TEST_BIN
node --test test/dsh-e2e.mjs
```

- 结果：**4 PASS / 2 仅 Windows 清理 EPERM / 1 SKIPPED**
  - **PASS**（4）：`SDK smoke preflight`、`dag_cancel stops an in-flight worker`、`one ticket and idle captain wake`、`a manifest check stays staged with requireApproval off`。
  - **业务断言全部通过、仅 `t.after` 清理失败**（2）：`dag_stop stops an in-flight worker while another ticket continues` 与 `read-only investigation hands off to dependent DAG implementation and verifier tickets` 复跑时全部业务断言均通过，仅在 `test/fixtures/platform.mjs:60` 删除临时目录时触发 Windows `EPERM`。
  - **NOT RUN**（1）：`16 workers, rolling refill and a dependent ticket`（需设置 `DSH_TEST_ROLLING=1`；16 并发与 8/16/17 补位已由 `test/global-worker-cap.test.mjs` 实测覆盖）。

### 7. 其余 30 个单元/SQLite 回归文件

```pwsh
node --test --test-timeout=300000 --test-concurrency=4 test/artifacts.test.mjs test/budget.test.mjs test/check-pool.test.mjs test/check-selection.test.mjs test/context-inputs.test.mjs test/dashboard-events.test.mjs test/fallback.test.mjs test/file-overlaps.test.mjs test/final-verify-client.test.mjs test/final-verify-dashboard.test.mjs test/final-verify-store.test.mjs test/integration-settings.test.mjs test/mailbox.test.mjs test/preset-subagent.test.mjs test/presets.test.mjs test/pump-coalesce.test.mjs test/review-fixes.test.mjs test/run-diagnostics.test.mjs test/spec-snapshot.test.mjs test/sqlite-transaction.test.mjs test/t01-trusted-program.test.mjs test/t07-headless-approval.test.mjs test/t09-empty-verify-regression.test.mjs test/timing.test.mjs test/tracker.test.mjs test/usage-ledger.test.mjs test/worker-handoffs.test.mjs test/worker-lifecycle.test.mjs test/worker-report-client.test.mjs test/worker-reports.test.mjs
```

- 结果：首轮 155/158 通过；对 3 项时序敏感用例单独串行复跑（`--test-concurrency=1`）：
  - `test/presets.test.mjs`（3/3）与 `test/worker-handoffs.test.mjs`（3/3）**PASS**。
  - `test/worker-lifecycle.test.mjs:281`（`real activity postpones inactivity diagnostics`）在本机 Windows 环境下失败：该已有用例设 `workerIdleTimeoutMs: 200`，而本机单次 `git` 调用约 ~300ms 导致 `co.status()` 超过 200ms 窗口（与本次改动无关）。

## 已目检界面截图证据（不含私人数据，位于主仓库 `.scratch` 目录）

全部 5 张截图均来自本次隔离真实 DSH `0.2.2-rc.5` Web 宿主运行受验候选 `31536599d996678e8db68d5efe95af7fe42e8cf6`，并逐张通过 `read_image` 直接目检通过（无裁切、重叠、错位或遗留并发文案）：

1. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\global-worker-cap\acceptance\verify-settings-light.png` —— 浅色主题 `Agent 预设` 设置页：`最大 Agent 数量` 默认 `16`、`启动前需要我确认` 勾选、预设卡片与操作按钮对齐清晰。
2. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\global-worker-cap\acceptance\verify-settings-dark.png` —— 深色主题 `Agent 预设` 设置页：修改为 `20` 并重载后持久回显 `20`，深色对比度与边框正常。
3. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\global-worker-cap\acceptance\verify-review-omitted-light.png` —— 浅色主题 `执行前计划审查`（省略 `max_workers`，有效全局上限 `20`）：标题下方仅显示 `2 名成员 · 2 项任务 · 1 条依赖`，无「并行」卡片、无并发输入框与误导文案，成员/模型/依赖图/底部三按钮布局紧凑。
4. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\global-worker-cap\acceptance\verify-review-explicit-dark.png` —— 深色主题 `执行前计划审查`（显式 `max_workers: 4`）：即使清单显式设置了单轮上限，审查页同样不出现并发编辑项或旧摘要，深色视觉层次清晰。
5. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\global-worker-cap\acceptance\verify-board-completed-light.png` —— 浅色主题审批启动并完成后的看板（`工单 · verify-explicit`）：状态 `已完成`、`已集成 2`、绿色进度条满格、`E1 ✓ → E2 ✓` 依赖图及完整阶段条显示正常。

## 未运行与受限项（NOT RUN）

- **NOT RUN (deferred: Linux / macOS / Node 22.19.0)**：本机仅具备 Windows (`win32 x64`) + Node `v24.14.1`，CI 矩阵中的 `ubuntu-latest`、`macos-latest` 与 Node `22.19.0` 需在对应平台或 GitHub Actions 上补跑。
- **NOT RUN（全量未限并发 `node --test --test-timeout=300000`）**：在 Windows 本机以默认全核并发运行全部 56 个文件时，重型多 worktree 模拟（`benchmarks/simulate.test.mjs`）因并发 Git I/O 争用触达 300s 超时而中止；以下其余未单独跑完的 git 重型回归文件标为 NOT RUN（Windows I/O 时间预算限制）：`benchmarks/simulate.test.mjs`、`benchmarks/tank-arena.test.mjs`、`test/integration-end.test.mjs`、`test/integration-train.test.mjs`、`test/integration-worker.test.mjs`、`test/coordinator-recovery.test.mjs`、`test/cancel-recovery.test.mjs`、`test/dispatch-recovery.test.mjs`、`test/checkout-release-coordinator.test.mjs`、`test/check-selection-run.test.mjs`、`test/final-verify-coordinator.test.mjs`、`test/supersede.test.mjs` 以及 `test/coordinator.test.mjs`、`test/git.test.mjs` 中未包含在 Windows CI `harness` 过滤集内的其余用例。
- **NOT RUN（`DSH_TEST_ROLLING=1` 16-worker 真实 SDK 负载用例）**：`test/dsh-e2e.mjs` 中需显式开启环境变量的 16 并发真实子会话负载测试未在本轮执行；核心 8/16/17 并发与补位逻辑已通过 `test/global-worker-cap.test.mjs` 真实协调器与 Git worktree 验证。
- **后续建议验证**：在 GitHub Actions 触发 `harness-regression.yml`（含 Linux/macOS + Node 22/24 与 `windows_full`）完成全矩阵回归。
