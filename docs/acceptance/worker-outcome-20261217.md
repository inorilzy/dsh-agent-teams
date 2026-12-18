# 验收记录：工单结果显式声明、报告入账与看板显示（worker-outcome-20261217）

- 工单：`05-verify` —— 验收结果声明、报告入账与看板显示
- 运行：`worker-outcome-20261217`
- 受验集成候选 SHA：`4e53359906e66c4ee1229a310079794b98d040bf`（`integration/worker-outcome-20261217`）
- 基线 SHA：`d6942cf325208dd77f0f98a71c6d7eee5a3c5ffd`
- 集成上游工单：
  - `01-outcome-core`：`828b797375d98df50f1194b40092a349829b1d24`
  - `02-verifier-preset`：`d6f1616e5ed35eb0c25034edd72116ef109cc9b6`
  - `03-board`：`cfe10e636d1d95ca79e4a3b735237e86cd706849`
  - `04-guide`：`4e53359906e66c4ee1229a310079794b98d040bf`

## 运行环境

| 项 | 值 |
| --- | --- |
| 平台 | `win32 x64`（Microsoft Windows 10.0.26200） |
| Node.js | `v24.14.1` |
| Git | `2.54.0.windows.1` |
| npm | `11.13.0` |
| 真实宿主（隔离 `DSH_HOME`） | `@deepseek-ai/dsh@0.2.2-rc.5`（本地已有安装包，未修改用户 profile、未安装依赖） |
| 浏览器 | Google Chrome（headless）+ 本地已有 `puppeteer-core` |

## 差异范围核对（`d6942cf325208dd77f0f98a71c6d7eee5a3c5ffd..4e53359906e66c4ee1229a310079794b98d040bf`）

- 共 16 个文件（`+1866 / -113`），全部在需求范围内，无新增依赖（`package.json` 未变动）、未修改用户 profile、无无关重构：
  - 生产代码（10）：`src/handoffs.mjs`、`src/store.mjs`、`src/coordinator.mjs`、`src/agents.mjs`、`src/client.js`、`src/dashboard.mjs`、`src/git.mjs`、`src/index.mjs`、`src/run-diagnostics.mjs`、`src/timing.mjs`
  - 文档（1）：`docs/user-guide.md`
  - 测试（5）：`test/worker-outcome.test.mjs`、`test/client-board.test.mjs`、`test/dashboard.test.mjs`、`test/presets.test.mjs`、`test/worker-handoffs.test.mjs`

## 验收项结论

| 验收项 | 状态 | 依据 |
| --- | --- | --- |
| 声明 `done` 且有合规 commit 正常集成；旧 worker 仅提交不声明结果仍按 `done` 兼容成功；格式不合法或缺失按兼容规则处理 | VERIFIED | `test/worker-outcome.test.mjs`（6/6 PASS）及隔离真实 DSH `0.2.2-rc.5` Web 9 工单实测（`T01-legacy` 无声明集成、`T02-done` 显式 JSON `done` 集成）。 |
| 声明 `done` 但无合规 commit 的写代码工单判为 `NEEDS_ATTENTION`（执行异常），不自动重试，保存最终报告并发送 `[执行异常 \| outcome=done]` 通知 | VERIFIED | `test/worker-outcome.test.mjs` 及隔离真实 DSH Web 实测（`T07-err-done` 进入 `NEEDS_ATTENTION`、看板展示原因与 `本次结束报告 / 提交 未提交`）。 |
| 声明 `no_changes`：只读与验收类工单在工作树干净时无 commit 即可完成并将 `report.md` 入账；写代码工单声明 `no_changes` 明确判为 `NEEDS_ATTENTION` 并保留报告；验收工单留脏文件时报错并保存报告 | VERIFIED | `test/worker-outcome.test.mjs` 完整覆盖 `ro-check`、`verify-ok`、`after-verify`、`code-no-changes`、`verify-dirty`；隔离真实 DSH Web 实测验证 `T03-ro`、`T04-verify-ok` 无提交集成且看板灰字摘要展示。 |
| 声明 `failed`（`REJECTED` / 验收未通过）与 `blocked`（`BLOCKED` / 已受阻）进入独立状态，不触发冲突退回或自动重试，下游依赖保持阻塞，队长收到带原因摘要的区分通知；支持 `dag_retry` 与 `dag_add` 追加修复工单 | VERIFIED | `test/worker-outcome.test.mjs` 验证 `REJECTED` / `BLOCKED` 独立状态、下游 `PENDING`、零自动重试、区分通知、`dag_retry` 与 `dag_add` 修复链路；隔离真实 DSH Web 实测验证 `T05-rejected` → `T08-down-rej`、`T06-blocked` → `T09-down-blk` 及真实队长通知 `[验收未通过 \| outcome=failed]` / `[工单受阻 \| outcome=blocked]`。 |
| 所有结束路径（成功、失败、停止、异常、投递中断）均把 worker 最终报告写入账本，且在 `dag_status`、看板卡片/详情卡与通知可见 | VERIFIED | `test/worker-outcome.test.mjs`、`test/dashboard.test.mjs`、`test/worker-handoffs.test.mjs`、`test/worker-reports.test.mjs`、`test/worker-report-client.test.mjs` 全通过，并在真实 DSH Web 看板目检展开的 `完整报告` 与 `本次结束报告`。 |
| 声明解析健壮：支持结构化 JSON、代码块 JSON、独立 `DAG-Outcome:` 标记（含全角冒号/行内原因），跳过围栏代码，兼容中文 `## 总结` + Markdown 表格格式 | VERIFIED | `test/worker-outcome.test.mjs` 单测与真实 DSH Web 实测（`T03-ro`、`T05-rejected` 中文 `## 总结` + Markdown 表格 + 尾行 `DAG-Outcome` 准确解析）。 |
| 验收员预设与 worker 提示词同步新协议（含工单分支 `git commit` 预授权且不含 `git push`）；历史 7 状态 SQLite 账本冷读与迁移可读不报错；使用手册同步更新 | VERIFIED | `test/presets.test.mjs`（5/5）、`test/client-board.test.mjs`、`test/host.test.mjs`、`test/worker-outcome.test.mjs`（7 状态历史账本冷读 + 原地迁移）、`test/t10-ledger-read.test.mjs` 全通过，逐行核对 `docs/user-guide.md` 差异与实现一致。 |
| 看板真实浏览器三类状态区分与原因展示（明/暗主题） | VERIFIED | 隔离真实 DSH `0.2.2-rc.5` Web + Chrome 实测并逐张通过 `read_image` 目检 5 张截图（详见下方截图证据）。 |
| 跨平台矩阵（Linux / macOS / Node 22.19.0）与全量重型回归 | NOT RUN (deferred) | 详见下方“未运行与受限项”。 |

## 执行命令与结果

### 1. 新增核心套件 `test/worker-outcome.test.mjs`

```pwsh
node --test --test-timeout=300000 test/worker-outcome.test.mjs
```

- 结果：**PASS** — `tests 6, pass 6, fail 0, skipped 0`（`359380ms`）。

### 2. 受影响套件（store、dashboard、client-board、presets、handoffs、diagnostics、timing、只读工单、worker 报告）

```pwsh
node --test --test-timeout=300000 --test-concurrency=2 test/store.test.mjs test/store-readonly-fanout.test.mjs test/t10-ledger-read.test.mjs test/worker-handoffs.test.mjs test/worker-report-client.test.mjs test/dashboard.test.mjs test/dashboard-and-readonly-policy.test.mjs test/dashboard-events.test.mjs test/client-board.test.mjs test/client-collab-and-fanout.test.mjs test/presets.test.mjs test/import-and-verifier.test.mjs test/run-diagnostics.test.mjs test/run-diagnostics-wait.test.mjs test/timing.test.mjs test/final-verify-store.test.mjs test/final-verify-dashboard.test.mjs test/final-verify-client.test.mjs
```

- 首轮并行说明：与其它 Git 套件重叠执行时，14 个无 Git 争用文件全部通过（`233/233`），`test/import-and-verifier.test.mjs`、`test/presets.test.mjs`、`test/worker-handoffs.test.mjs` 因并发 Git I/O 争用触达 60s/90s 超时，`test/dashboard.test.mjs` 1 项依赖 `DSH_TEST_BIN` 的用例被跳过。
- 串行独立复跑上述 4 个文件并传入本地真实 `@deepseek-ai/dsh@0.2.2-rc.5` 二进制：

```pwsh
$env:DSH_TEST_BIN = '<local>@deepseek-ai/dsh@0.2.2-rc.5/lib/bin.js'
node --test --test-timeout=300000 --test-concurrency=1 test/dashboard.test.mjs test/import-and-verifier.test.mjs test/presets.test.mjs test/worker-handoffs.test.mjs
```

- 结果：**PASS** — `tests 44, pass 44, fail 0, skipped 0`（含真实 DSH dispatcher 权限校验）。

只读扇出与 worker 报告套件：

```pwsh
node --test --test-timeout=300000 --test-concurrency=2 test/session-isolation-readonly-fanout.test.mjs test/worker-reports.test.mjs
```

- 结果：**PASS** — `tests 10, pass 10, fail 0, skipped 0`。

### 3. Windows CI `harness` 回归子集（对齐 `.github/workflows/harness-regression.yml`）

```pwsh
node --test --test-timeout=300000 --test-concurrency=2 test/fixture-platform.test.mjs test/approval-revision.test.mjs test/cancel-host.test.mjs test/review-gate.test.mjs test/model-route-history.test.mjs test/host.test.mjs
node --test --test-timeout=300000 --test-name-pattern='workflow stages|cleanup keeps local files' test/coordinator.test.mjs
node --test --test-timeout=300000 --test-name-pattern='leftover worktree|commondir cleanup|cleanup keeps a worktree|cleanup removes only merged|Windows \.cmd' test/git.test.mjs
```

- 结果：**PASS** — 分别 `41/41`、`4/4`、`6/6`，合计 **51/51 PASS**（`fail 0, skipped 0`）。

### 4. 真实隔离 DSH `0.2.2-rc.5` Web + Chrome 实测

1. **9 工单结果协议全景实测（`outcome-ui`）**：打包当前候选 worktree 安装至临时隔离 `DSH_HOME`（不触碰用户 `~/.dsh`），通过本地可控模型服务端在真实 DSH Web 宿主与真实 Chrome 中执行 `T01-legacy`、`T02-done`、`T03-ro`、`T04-verify-ok`、`T05-rejected`、`T06-blocked`、`T07-err-done`、`T08-down-rej`、`T09-down-blk` 并在看板审批启动：
   - 最终计数：`INTEGRATED: 4, REJECTED: 1, BLOCKED: 1, NEEDS_ATTENTION: 1, PENDING: 2`。
   - 看板图例：`已集成 4 / 进行中 0 / 等待 2 / 验收未通过 1 / 已受阻 1 / 执行异常 1`。
   - 依赖图节点原因文本准确显示，真实队长通知收到 `[验收未通过 | outcome=failed]` 与 `[工单受阻 | outcome=blocked]`（含原因摘要与 `dag_status` / `dag_add` / `dag_retry` 指引）。
2. **`test/web-panel.mjs` 实测与既有测试时序说明**：
   - 直接运行 `node --test --test-timeout=300000 test/web-panel.mjs`：前段设置页、计划审查、409 修订冲突、审批启动、`A/B/C` 3/3 集成均通过并产出实时看板截图，但在第 517 行（`third.reload()` 后等待对话内 `RunCard` 变为 `已完成`）超时。
   - 根因核实：诊断输出 `{"complete":false,"mode":"active","counts":{"INTEGRATED":3},"finalPhase":null}`，属 `test/web-panel.mjs:501` 既有测试竞态 —— `planReaching(run => run.counts.INTEGRATED === 3)` 在默认 `end` 集成模式下未等待最终验收置 `run.complete === true` 即触发 `third.reload()`，而对话内 `RunCard` 按设计仅挂载读取一次（不轮询），在 Windows 较慢的 Git 检出下读到 `complete: false`。在临时副本中将第 501 行改为等待 `run.counts.INTEGRATED === 3 && run.complete === true` 后复跑，`test/web-panel.mjs` **1/1 PASS**（`95699ms`），非本轮改动缺陷。

## 已目检界面截图证据（位于主仓库 `.scratch/worker-outcome/acceptance`，不含私人数据）

以下 5 张截图均来自本次隔离真实 DSH `0.2.2-rc.5` Web 宿主 + Chrome 运行受验候选 `4e53359906e66c4ee1229a310079794b98d040bf`，已逐张通过 `read_image` 直接目检：

1. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\worker-outcome\acceptance\board-overview-rejected-light.png` —— 浅色主题看板总览与依赖图：顶部显示 `整轮无法继续 · 3 个原因`，总览徽标 `运行中 · 有待处理工单`，进度条与图例清晰分段展示 `已集成 4`、`等待 2`、`验收未通过 1`（玫红）、`已受阻 1`（琥珀）、`执行异常 1`（红）；依赖图中三类失败状态各自具有独立图标（`⊗` / `⊖` / `(!)`）、颜色和中文原因行，下游 `T08-down-rej` / `T09-down-blk` 明确显示 `等待依赖 (0/1)`；选中 `T05-rejected` 后详情卡显示 `验收未通过` 徽标。
2. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\worker-outcome\acceptance\board-list-expanded-light.png` —— 浅色主题展开工单列表：`T04-verify-ok` 显示 `已集成` 及灰色 `成员声明：无需改动 (no_changes) · 摘要：...`；`T05-rejected` 显示 `验收未通过` 徽标、`成员声明：验收未通过 (failed) · 原因：POST /api/login 空密码返回 500（期望 400）` 及展开后的 `完整报告`（完整呈现中文 `## 总结` 与 Markdown 表格）；`T06-blocked` 显示 `已受阻` 徽标与琥珀色原因条。
3. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\worker-outcome\acceptance\board-filter-blocked-light.png` —— 浅色主题 `T06-blocked` 详情卡：显示 `已受阻` 徽标、`解锁 T09-down-blk`、声明原因条与展开的 `本次结束报告 · 第 1 次尝试 · 受阻 (blocked)`，元信息明确标注 `提交 未提交`，完整 JSON 报告自动换行无溢出。
4. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\worker-outcome\acceptance\board-three-states-dark.png` —— 深色主题看板与 `T07-err-done` 详情卡：深色背景下五段图例对比度清晰，依赖图三类失败节点与选中态高亮可辨，`T07-err-done` 详情卡显示 `执行异常` 徽标与 `Worker declared done without a valid completion commit: Ticket must have a clean worktree and a new commit` 告警条。
5. `D:\tmp\dsh-ticket-dag-workspace\plugin\.scratch\worker-outcome\acceptance\web-panel-board-live.png` —— `test/web-panel.mjs` 浅色主题实时运行中看板：`A` 执行中（`工作树` 阶段）、`B/C` 等待依赖、进度图例对齐正常。

- 目检轻微样式备注（非阻断缺陷）：在窄栏依赖图节点中，若工单 ID 换行占 2 行且同时有原因行与标题行，底部标题文字末尾会轻度被右下角悬浮 `查看对话` 按钮遮挡（如 `T07-err-done` 节点所示，属既有紧凑节点悬浮按钮布局特征）。

## 未运行与受限项（NOT RUN）

- **NOT RUN (deferred: Linux / macOS / Node 22.19.0)**：本机仅具备 Windows (`win32 x64`) + Node `v24.14.1`，CI 矩阵中的 `ubuntu-latest`、`macos-latest` 与 Node `22.19.0` 需在对应平台或 GitHub Actions 上补跑。
- **NOT RUN（全量无过滤 `node --test` 与其余非直接受影响的重型 Git/基准测试）**：`benchmarks/*` 及未列入受影响套件与 Windows CI `harness` 子集的其余重型多 worktree 测试文件未在本轮 Windows 串行预算内全量运行。
- **NOT RUN（`test/dsh-e2e.mjs`）**：本次已通过隔离真实 DSH `0.2.2-rc.5` Web 宿主完成 9 工单结果协议端到端及 `test/web-panel.mjs` 实测；独立 CLI/SDK 套件 `test/dsh-e2e.mjs` 未额外重跑，建议合并后在 GitHub Actions 触发 `harness-regression.yml` 完成全平台与 `test/dsh-e2e.mjs` 回归。
