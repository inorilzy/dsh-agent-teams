# Agent Teams 使用手册

使用内置的 `/dag` 执行时，即使任务很小，实现、测试、独立验收和修复也要进 DAG。提交计划前可以用 `dag_preset_subagent` 作只读调查，只能读图文文件、搜索本地代码或查阅网页（`web_search` / `web_fetch`），不能运行命令或更改项目。调查结束后才提交计划；已提交过 DAG 的会话不再接受 DAG 外派工，新目标需要调查时请开新会话。普通开发对话不会被自动切换成 DAG。


返回 [项目首页](../README.md)。

## 安装与首次运行

1. 从 [GitHub Releases](https://github.com/inorilzy/dsh-agent-teams/releases) 下载插件 `.tgz`，保存在运行 DSH 的电脑上。打开侧栏 **插件 → 添加插件 → 安装第三方插件**，输入该文件的本地绝对路径，例如 `D:\DSH-Plugins\dsh-agent-teams-0.22.1.tgz`，然后安装并启用。使用命令行也可以在目标 profile 安装同一个文件：
   ```powershell
   dsh plugin --profile web add "$HOME\Downloads\dsh-agent-teams-0.22.1.tgz"
   ```
   旧版用户可以等当前工单结束后，在同一 profile 使用上面的命令升级。SDK profile 将 `web` 换为 `sdk`。安装后重新打开插件详情；若宿主提示需要重启，则重启该 profile。
2. 在 **插件 → 已安装 → dsh-agent-teams** 中找到同名组件，点 **配置**。先运行示例时，点 **补入示例验收项**，再点 **保存配置**；已设置的同名验收项会保留。没有图形界面的 SDK 环境仍可将 `examples/profile.patch.yml` 中的配置合入当前 profile 的 `cordis.patch.yml`，并保留其他现有配置。该文件显式设置 `requireApproval: false`。SDK 会话没有右侧栏，默认开启的启动前确认会让 `dag_run` 停在待确认，而且这里没有“确认并启动”可以点。示例 `examples/hello.json` 只引用这份 profile 里的 `greeting`、`normalize`、`welcome`；这些命令是写入 profile 时认可的，所以首跑会直接派工、集成，并在完成时通知队长。合入时保留 `requireApproval: false`。
3. 在一个临时 Git 仓库中试跑示例。可以用下面的命令初始化，随后在该仓库启动 DSH。已有项目可直接使用自己的清单。
   ```powershell
   git init -b main dag-playground
   cd dag-playground
   git -c user.name="DAG Demo" -c user.email=demo@example.invalid commit --allow-empty -m "Initial commit"
   ```
   接下来 worker 和集成器也要能提交。请先用 `git config user.name` 和 `git config user.email` 检查仓库是否已有身份；需要时在**此仓库**设置自己的身份。
4. 将 `examples/hello.json` 的内容发给该仓库的队长会话，并附上：
   > 我批准执行这份清单。调用 dag_run，runId 使用 hello-01，manifest 使用上面的 JSON。返回运行 ID 后结束本轮，让插件负责派工，并在完成时通知我。
5. 应先并行执行 A、C，再运行依赖两者的 B。全部通过后检查：
   ```sh
   git log --oneline --first-parent main..integration/hello-01
   git show integration/hello-01:dag-demo/welcome.cjs
   git worktree list
   ```
   `integration/hello-01` 就是交付分支。主工作目录留在原分支，可按自己的流程审查后合到 main 或开 PR。

**宿主配置。** 使用包含 `spawn`、agent、工作目录服务、持久化会话和 Session 查询的 profile，配置可用模型并授权本项目所需的文件与命令操作。测试验收命令在候选 worktree 中执行，依赖须在该环境可用。并发采用「配置全局统一，调度按主会话隔离」：profile 中的「每个会话最大并发 Worker 数量」（配置键 `maxWorkers`，默认 16，可设 1–32）和各模板的「每个会话该模板最大并发 Worker 数量」（配置键 `maxConcurrent`，如 `verifier` 默认 1）在全局统一配置，但在调度时按顶层主会话（`parentId`）独立计数——同一主会话内的多轮运行共享该会话名额，不同主会话之间完全隔离、互不阻塞；清单 `max_workers` 为可选项（1–32，不能突破全局上限），实际并发还受依赖与 DSH 宿主 `maxActiveSubagents` 限制（`@deepseek-ai/dsh-subagent` 同样按顶层会话独立计数）。桌面版使用独立的嵌入式宿主，先核对其版本。

## 运行进度

看板跟着对话走：队长对话发起 `dag_run` 后，对话顶部出现 **查看工单** 按钮，点它在右侧栏打开本对话最新一轮运行的标签页。对话里每次 `dag_run` 也会留下一张工单卡片，显示运行 ID、与看板一致的状态（待确认、运行中、已暂停、已取消、已完成或记录不可读取），以及当前快照里的工单数和负责成员；审批改派和追加工单在卡片重新读取后显示。读取失败时卡片标明旧快照，不把启动时的记录当成当前状态。卡片上的 **查看工单** 打开对应那一轮的标签；关掉右侧栏或重新打开会话后，卡片仍在原处。每轮运行有自己的标签，标题为“工单 · 运行 ID”，标签里只显示这一轮；再次打开同一轮会切回已有标签，新的一轮开始时会自动开一个新标签。依赖图排在工单列表前面，标签页内容可上下滚动。已派出的工单在依赖图节点、列表和详情卡上有 **查看对话** 按钮，点它打开该工单子会话的对话记录，查看实现过程。打开的标签页每 2 秒读取一次最新状态，对话顶部的“查看工单”入口每 5 秒检查一次是否有新运行；运行结束后放慢到每 30 秒一次。浏览器页面隐藏时暂停读取，重新显示时立即读一次。读取失败时保留上一次的内容并提示“数据可能已过期”，按指数退避重试，最长间隔 30 秒；运行记录返回 404 时停止自动刷新。也可点“刷新进度”。完成数按已集成/已完成的工单计算（包括已合入本轮集成分支的代码工单，以及无提交完成的只读/验收工单）。子会话刚提交、正在排队试合并或正在验收的工单仍计为进行中。

看板由几块面板组成：显示队长对话当前模型的队长卡；运行概况卡（宿主已接管的实时运行会附带一行本会话实时并发占用，形如 `本会话 Worker active/limit · 本轮 runActive[/runLimit] · 模板上限 ...`，冷读取时不编造计数）；按“已集成 / 进行中 / 等待 / 验收未通过 / 已受阻 / 执行异常 / 已替代 / 已取消”分段的总进度；可收起、可筛选的工单列表（筛选器中的“需要处理”涵盖验收未通过、已受阻和执行异常三类状态）；从左到右按依赖深度排列的工单依赖图。看板将三类非成功结束状态分别呈现，不单靠颜色区分：`REJECTED` 显示为「验收未通过」（独立配色与圆叉图标）、`BLOCKED` 显示为「已受阻」（警告色与圆横杠图标）、`NEEDS_ATTENTION` 显示为「执行异常」（红色感叹号图标）。工单行、依赖图节点和详情卡用成员显示名（按成员颜色）标出负责人，而不是模板 ID：优先用模板的显示名，内置模板未存显示名时用内置中文名（架构 / 修复 / 实现者 / 前端 / 文书 / 验收员 / 探索 / 审计 / 审查），都没有时显示模板 ID，未指定模板的工单显示“默认成员”。工单卡片直接显示成员声明的结果与原因/摘要（如 `成员声明：验收未通过 (failed) · 原因：…` 或 `成员声明：无需改动 (no_changes) · 摘要：…`），下方可折叠展开「完整报告」；依赖图节点对失败/受阻工单标出状态与原因摘要（无障碍标签同步包含原因）；工单详情卡同样展示成员声明与原因/摘要，并可展开「本次提交报告」或「本次结束报告」（无 commit 结束时提交显示为“未提交”）及最多两份历史尝试报告。等待中的工单会在工单列表、依赖图节点、详情卡和诊断卡上明确标出中文等待原因与实时计数（见下文「等待原因与运行诊断」）。节点悬停可看到标题、状态、阶段和模型。点击节点可固定查看该工单的上游、下游、负责成员与模型，以及代码工单的“工作树 → 启动 → 执行 → 回执 → 试合并 → 验收 → 集成 → 清理”阶段条（最后一步按该工单的清理结果显示已完成或已跳过，悬停可见跳过原因）；只读工单（`review` / `audit` / `explore` / `readonly`）完成后显示「已完成」，阶段条简化为“准备快照 → 执行中 → 已完成”，并标出「审查基线」与「只读检出（无分支）」。点击节点后它的整条上下游链路会高亮，其余节点变暗；再次点击取消固定。未固定时，详情默认显示最需要关注的工单。

例如 A、C 同时开发、B 依赖两者时，先能看到 B 在等哪些上游；A 先合入，B 仍等 C。C 也合入后，B 才从当前集成提交开工。轮到验收时可查看当前检查 ID 及命令序号；遇到冲突或命令失败，可在工单中查看诊断，再回到原队长会话处理。

运行概况卡显示 **累计用时**：运行中每秒走动（页面本地计时，不增加读取请求），暂停、完成或取消后冻结，已暂停时标出“已暂停”。口径：从批准（无需批准时从启动）算起，不含待确认阶段（此时不显示）、暂停时间和完成后等待追加的时间；包含等待处理的时间，并在“用时分解”中单独列出。分解还列出工单工作合计、集成排队、验收、验收命令次数和冲突次数，账本无法得出的项显示“—”。工单列表每行的“执行信息”里有该工单的工作、排队、验收时长和尝试次数。

运行历史按 profile 保存索引。旧版创建的运行在原队长会话重新接管后出现在看板。宿主重启后，历史记录显示最后持久化的状态；打开看板只读取数据，不会自动恢复派工。

在「执行前计划审查 → Agent 模板」（区域「Agent 模板与执行实例」）打开模型下拉框，可按模型或提供商的名称/ID 模糊搜索（支持多词匹配并按相关度排序，空搜索保持原目录顺序）。勾选多个模板后可使用同一个搜索框样式批量改模型，选中选项不会启动工单。

模型列表由宿主按 provider 并行读取并缓存 45 秒（读取失败只缓存 5 秒），单个 provider 超过 8 秒未响应就记入 `failures`，不影响其他 provider；确认并启动时会重新校验所选模型。页面读取超过 12 秒会提示超时，点“重试”重新读取。

## 图形配置面板

**插件 → 已安装 → dsh-agent-teams** 详情页是专门配置 **Agent 模板** 的页面：每个会话最大并发 Worker 数量、启动前需要我确认、Agent 模板列表，以及每个模板的模型、备选模型、思考强度和每个会话该模板最大并发 Worker 数量。左侧列出全部模板及其当前模型（窄窗口下改为顶部横向列表），点选后在右侧直接编辑；有未保存的修改时，底部出现 **保存配置** 与 **丢弃修改**。主「模型」和每个「备选模型（Fallback）」都使用可搜索选择器，支持按模型或提供商的名称/ID 模糊搜索并按相关度排序。点该组件的 **配置**（「工单调度配置」）可以编辑下表全部设置，包括验收超时和验收命令。两处读写同一份 profile 配置。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| 每个会话最大并发 Worker 数量（`maxWorkers`） | 16（可设 1–32） | 「配置全局统一，调度按主会话隔离」：按顶层主会话（`parentId`）独立计数的同时派发 Worker 上限，同一主会话下的多轮运行共享该名额，不同主会话互不阻塞。实时生效、有空位时自动补位；新运行默认省略 `max_workers` 直接跟随，若清单显式设置 `max_workers` 则取两者较小值且不能突破该上限，同时受依赖、每个会话该模板最大并发 Worker 数量和宿主 `maxActiveSubagents` 约束 |
| `maxConcurrentChecks` | 4（可设 1–32） | 同一宿主进程所有运行共享的并发验收批次数，与按会话隔离的模型 Worker 并发独立 |
| `workerTimeoutMs` | `0`（关闭） | 工单派发后累计时长的软提醒，单位毫秒，不自动停止或重派 |
| `workerIdleTimeoutMs` | `0`（关闭） | 距上一次可信模型步骤或工具活动的软提醒，单位毫秒，不自动停止或重派 |
| 验收超时 | 120 秒 | 单条验收命令的时限；在配置文件中以毫秒保存为 `checkTimeoutMs` |
| 验收项 | 空 | 为每个 ID 填入可执行程序和参数，工单用 `verify` 引用。同一个 ID 可以依次执行多条命令 |
| Agent 模板列表（`agents`） | 按工单需要多难的判断分三档，内置模板均不指定模型：高档 `architect`（架构：先定下游共用的接口、骨架与共享注册点）、`debugger`（修复：复现、定位根因、最小修复加回归测试，3 次排错均被证伪时停手并声明 `blocked`；自动追加的 `fix-*` 工单也用它）、`auditor`（审计：只读审查安全、权限、并发、数据一致性与凭据合规风险，结束时显式声明 `no_changes` / `failed` / `blocked`）、`reviewer`（审查：只读审查代码正确性、边界条件、规范与需求一致度，结束时显式声明 `no_changes` / `failed` / `blocked`）；普通档 `implementer`（实现者，也负责给已有代码补测试）、`frontend`（前端：界面、渲染与对应的界面测试）、`verifier`（验收员，内置默认 `maxConcurrent` 为 0、不再单独限制并发，便于多路独立终验并行，已保存的预设仍遵守原上限；未执行的项目不得标为通过，独立终验返回纯 JSON 回执，普通非终验验收工单按显式结果协议声明 `done` / `no_changes` / `failed` / `blocked`）；便宜档 `scribe`（文书：文档、注释、配置及机械登记，遇到需设计决策时停手并声明 `blocked`）、`explorer`（探索：只读搜索本地代码库与外部资料，返回路径与原文摘录，结束时显式声明 `no_changes` / `blocked`） | Agent 模板是可复用的角色配置，工单用 `agent` 引用模板 ID，派工时为每张工单创建独立的 Worker 实例（同一模板可同时运行多个实例，也可按票或在并行实例上指定不同模型）。每个模板有显示名、简介、角色说明、模型、备选模型和思考强度，简介里写着建议的模型档位；选“宿主默认”则沿用宿主路由。「每个会话该模板最大并发 Worker 数量」（配置键 `maxConcurrent`，0–32，默认 0）按顶层主会话独立限制该模板最多同时运行的 Worker 实例数，0 表示仅受「每个会话最大并发 Worker 数量」约束。所有 worker 共用的工程规则（改动尽量小、照仓库写法、只改声明的 `files`、修根因不放宽测试、只报告实际跑过的结果、同一问题失败 3 次就停下报告）写在 worker 公共提示词里，不在模板里重复 |
| `requireApproval` | 开启 | 配置页“启动前需要我确认”。开启时新运行先停在待确认。无界面示例把它设为 `false`，只立即放行 profile 里的验收项；清单自带 `checks` 仍须人工批准，且清单显式把默认交付提升为不同于宿主默认的 `pr`/`merge-ff` 或改写 `prProvider`（不同于宿主默认）时同样强制进入待确认（`staged`）。实时生效 |
| `autoCleanup` | 开启 | 运行完成后自动删除已集成工单的 worktree 和分支，见下文“清理”。实时生效 |
| `maxAppendedTickets` | 20 | 单轮运行经 `dag_add` 累计最多追加的工单数，见下文“追加工单”。实时生效 |
| `trackerWriteback` | `off` | 从 GitHub 导入的工单集成后，是否在对应 issue 下评论（`comment`）或评论并关闭（`close`），见“从 spec 和工单导入”。实时生效 |
| `onCompleteDelivery` | `manual` | 配置页“完成后自动交付”。整轮工单完成（含终验与审查）后对集成分支的默认动作：`manual`（仅保留集成分支）、`pr`（自动推送并创建 Draft PR / MR）、`merge-ff`（主工作区干净且可快进时合入基线并删除本地集成分支；工作区脏或分叉时自动降级为创建 Draft PR / MR）。清单可通过 `delivery`、`onCompleteDelivery` 或 `on_complete_delivery` 覆盖默认值（字符串或 `{ mode?, prProvider? / pr_provider? }`；三别名间冲突值互斥拒绝，对象内 `prProvider` 与 `pr_provider` 冲突时同样拒绝；显式声明 `prProvider: "auto"` 会生效并覆盖非 `auto` 的宿主默认）。当 `requireApproval` 为 `false` 且清单把默认交付提升为不同于宿主默认的 `pr`/`merge-ff` 或改写 `prProvider`（含在固定 `github`/`gitlab` 默认下显式改回 `auto`）时，强制进入执行前计划审查（`staged`）；降级为 `manual` 或与宿主默认一致时仍可免审启动。可在“执行前计划审查”按单次运行覆盖交付方式；看板完成卡也提供一键快进合并与创建 Draft PR / MR 按钮 |
| `prProvider` | `auto` | 配置页“PR / MR 托管平台”。`auto` 按 `origin` 远端自动识别：`github.com` 走 `gh pr create --draft`，局域网/自建 GitLab 走纯 `git push --push-option=merge_request.*`（无需额外安装 CLI）；也可手动固定为 `github` 或 `gitlab`。清单显式指定的 `prProvider`（含 `"auto"`）会直接用于执行交付并覆盖宿主默认；与宿主默认不同时即使 `requireApproval: false` 也会强制进入 `staged` 计划审查 |
| `reviewOnComplete` | 关闭 | 配置页“完成后审查一轮”。一轮运行首次满足完成条件时，“运行完成”通知要求队长用 `code-review` 审查集成分支，并把要修的发现用 `dag_add` 追加为修复工单；修复集成后的完成通知会说明不再重复审查。实时生效 |
| `integrationMode` | `end` | 配置页“集成模式”。可选并已实现 `each`、`end`、`worker`、`worker-end`、`train`。见下文“集成模式” |
| `selectChecksByFiles` | 开启 | 配置页“按改动文件选验收命令”。打开时试合并后只运行负责文件与改动文件有交集的验收命令，见下文“集成模式” |
| `checkMeta` | 空 | 每个验收 ID 的元数据：`files`（负责的文件 glob 列表）和 `fast`（是否快测试）。只能在配置文件中编辑 |
| `maxFinalRepairs` | 2 | 只用于 `end`、`worker-end`：最终全量失败时一轮运行最多自动追加几张修复工单（0–10），超过后暂停运行。只能在配置文件中编辑 |
| `trainSize` | 4 | 只用于 `train`：一趟合并列车最多同时验收几张已提交的工单（2–16）。配置页选 B 合并列车时显示“合并列车长度” |

模板保存在配置键 `agents` 中。profile 一旦保存了自己的模板，就以保存的这一组为准，内置模板可以修改或删除，点「添加 Agent 模板」可新增，缺少内置项时会出现「补入内置模板」，点它可以加回来。角色说明会写进工单提示词，只约束模型行为，不做文件范围检查；验收命令与最终候选证据才决定相应验证是否完成（只读工单则由宿主工具白名单强制约束）。冻结分两个时点：`dag_run` 时，所用模板的角色说明和模型按当时的配置冻结进这轮运行的清单；开启启动前确认时，用户点 **确认并启动** 的那一刻，插件再按当时的配置重新解析每张工单负责人的模板（取其角色说明），并把用户在审查面板上选定的模型、思考强度与并行实例一起冻结进各工单的定义。计划中的模板若在这期间已从配置删除，仍沿用 `dag_run` 时冻结的那份。批准后再修改模板，只影响新的运行。同一 `runId` 在模板修改后重新提交，会因清单不同而被拒绝；用原清单重新提交（包括批准之后）则返回已有运行。「每个会话该模板最大并发 Worker 数量」（`maxConcurrent`）例外：它和「每个会话最大并发 Worker 数量」（`maxWorkers`）一样实时生效，保存后立即用于后续派工，不中断已在运行的工单；两者均按顶层主会话独立计数——某个模板在当前会话满额时，只暂缓该会话中该模板的工单，不影响其他模板，也不影响其他主会话的同名模板。

例如，可以添加一个名为 `git-check` 的验收项，将程序设为 `git`，参数分别设为 `diff`、`--check`、`HEAD^`、`HEAD`。程序和参数由 Git 候选工作树中的进程直接执行。请确认设置中的命令是你愿意在该仓库运行的。

用 `node --check` 做语法验收时要注意 Node 版本：对没有 `"type": "module"` 的 `.js` 文件，Node 22 遇到 ESM 语法错误时 `--check` 仍以 0 退出（不会判失败），Node 24 才以 1 退出。要在各版本上都可靠，请检查 `.mjs` 文件，或在 `package.json` 里声明 `"type": "module"`。

要让「每个会话最大并发 Worker 数量」（默认 16，可按需调整）在单会话内实际跑满，请同时在 **插件 → 子智能体 → 运行限制** 核对“子智能体并行数量上限”（`maxActiveSubagents`）。DSH 宿主的 `@deepseek-ai/dsh-subagent` 同样按顶层会话独立统计活跃子智能体；如果宿主上限低于本插件配置，派工触发 `ACTIVATION_LIMIT_REACHED` 后仅对当前顶层会话进入宿主并发配额冷却并自动重试，不阻塞其他主会话。插件表单只编辑本插件的字段。表单的修改在点击保存时写入当前 DSH profile。修改并发上限实时生效：调低后在途 worker 可以完成，后续工单等待容量；调高后等待中的就绪工单会按空位补派。已打开的运行继续用原验收命令；新运行使用更新后的命令。宿主冷启动恢复旧运行时，若之前使用的命令已被修改，先恢复该组命令再继续。超时修改用于下一批开始的验收。

## 集成模式

默认是 A+F：`integrationMode: end` 加 `selectChecksByFiles: true`。每张工单试合并后只跑与改动文件相关的快验收，慢验收在全部工单集成后统一跑一次。选它的依据是 plane-bench 的真实 AI 对比（每种 1 轮）：集成通道占用 A+F 32 秒、A+E+F 40 秒、B 4 分钟，冲突在试合并时立即发现；A+E+F 先跑 worker 侧验收再试合并，7 次冲突白跑了 3 分 35 秒。代价是只有慢验收能发现的错误要到最终全量才暴露，由自动追加的修复工单修。慢验收经常失败的项目，可在配置页改回 `each` 或 `train`。

不要为了终验猜命令。明确配置了 `verify` 后，可用 `check_meta` 优化命令运行：快验收（单元测试、lint、类型检查）标 `fast: true`，慢验收（端到端、soak、长基准）标 `fast: false`；`files` 宜宽不宜窄，匹配不到改动文件的命令会被跳过。`end` 未标任何快命令时，集成通道运行累计命令；如果根本没有命令，只做 Git 集成核对，不算命令通过。


`integrationMode`、`selectChecksByFiles`、`checkMeta`（`end`、`worker-end` 下还有 `maxFinalRepairs`，清单写法 `max_final_repairs`；`train` 下还有 `trainSize`，清单写法 `train_size`）在 `dag_run` 时冻结进这轮运行的清单，运行中途修改配置不影响它，`dag_add` 追加的工单也沿用冻结的那一份。清单也可以自己带：`"integration": {"mode": "each", "select_checks_by_files": true}` 和 `"check_meta": {"<验收 ID>": {"files": ["src/**"], "fast": true}}`，逐字段覆盖 profile 设置；`check_meta` 只能写工单 `verify` 用到的 ID。`integration` 只在模式不是 `each` 或打开了按文件选测试时写入（默认 A+F 下总会写入），`check_meta` 只在有非默认条目时写入；`each` 且关闭按文件选测试的 profile 生成的清单与 0.15 之前完全一致，没有 `integration` 字段的旧运行仍按 `each` 处理。同一 `runId` 在这些配置修改后重新提交，会因清单不同被拒绝，与预设的规则相同。

- **`each`**：每张工单试合并后跑完整的累计验收。0.15.2 及以前的默认。
- **按改动文件选测试（`selectChecksByFiles`）**：试合并后用 `git diff --name-only` 求出候选相对集成 tip 改了哪些文件。声明了 `files` 的验收命令只在有改动文件匹配其任一 glob 时运行；没有声明 `files` 的命令总是运行。所有命令都声明了 `files`、又有改动文件不被任何命令认领时，全部运行（全量兜底）；算不出改动文件时也全部运行。每次选择写一条 `checks_selected` 账本事件（运行、跳过的 ID 和兜底原因），看板的用时统计和 `benchmarks/report.mjs` 都会计入跳过次数。glob 支持 `**`、`*`、`?`、`{a,b}`，路径分隔符为 `/`，不带 `/` 的 glob 只匹配仓库根目录下的文件。单条 glob 最长 200 个字符，匹配用不回溯的实现，耗时只随路径长度和 glob 长度线性增长，所以 `*`、`**` 的个数不限，任何 glob 都不会卡住主线程。
- **`end`（A 先合并、最后测，默认）**：集成通道试合并后只跑 `checkMeta` 中 `fast: true` 的验收命令（开启按文件选测试时再按改动文件过滤）；清单里一条快验收都没有时跑全部累计验收。全部工单集成后，插件在一个临时的分离工作树（`<工作树根>/probes/`，带插件归属标记，用完只删自己的干净目录）里对集成 tip 跑一次全部累计验收（不按文件过滤）；命令通过后才继续独立终验（详见下节）。失败时按 `git rev-list --first-parent` 的合并点二分，只重跑失败的验收 ID，找到第一个失败的合并点，对合入它的工单自动追加修复工单 `fix-<工单>-<n>`（验收为原工单验收加失败的 ID；负责人是 `debugger` 预设，本轮已批准的工单里有 `debugger` 时沿用你给它选的模型，选的是宿主默认就用宿主默认；profile 没有可用的 `debugger` 时，沿用原成员（含默认成员）的批准默认路由，而非原工单的单票覆盖；提示词带失败输出末尾），并通知队长；修复集成后再跑一次最终全量。某项失败命令只有终验票引用、自动修复超过 `maxFinalRepairs`、或定位不到工单时，运行暂停并给出诊断，队长可以 `dag_add` 修复工单后 `dag_resume`。宿主重启或恢复后，没跑完的最终全量会重新执行；`dag_cancel` 会中止正在跑的最终全量。账本事件：`final_verify_started`、`check_finished`（stage 为 `final`/`bisect`）、`bisect_step`、`final_verify_failed`、`final_verified`。
- **`worker`（E 验收在 worker 侧）**：“worker 侧”指插件在 worker 提交的那个 commit 上、离开串行集成通道执行验收，不是让 worker 自己报告——worker 自己报告的结果仍然不算数（见“工单与控制工具”）。工单提交后，插件立即在一个临时的分离工作树（`probes/`，同 `end`）里检出这次提交，跑累计验收（本工单加已集成工单的 `verify`；开启按文件选测试时，按“提交已包含的集成 tip（没有则用冻结基线）→ 提交”的改动文件过滤）。多张工单的 worker 侧验收并行，同时最多跑本轮有效并发数（默认跟随「每个会话最大并发 Worker 数量」，清单显式设置 `max_workers` 时取两者较小值；实际并发验收批次另受 `maxConcurrentChecks` 约束）个，不占 worker 名额。结果写进账本事件 `worker_verify_finished`（命令事件 `check_finished` 的 stage 为 `worker`，记在该工单上），宿主重启后直接复用。失败时把工单退回原 worker 在原工作树续做，提示词带失败的验收 ID 和输出末尾（事件 `check_requeued`，与冲突退回分开计数，上限同 `maxConflictRetries`），超过上限进入“执行异常”（`NEEDS_ATTENTION`）。集成通道只接收 worker 侧对当前提交已通过的工单：试合并后跑 fast 验收（按文件选测试时再过滤）；worker 侧验收时的集成 tip 就是当前 tip 时不再跑慢验收，否则补跑全部累计验收（事件 `reverify`，按 tip..候选 的改动文件过滤）。worker 提示词会说明插件会在提交后立即跑这些验收，并要求提交前合入最新集成分支——这样 worker 侧验收覆盖的才是当前 tip，集成时不必补跑。
- **`worker-end`（A+E 验收在 worker 侧、最后全量）**：worker 侧验收同 `worker`；集成通道只做试合并和 fast 验收，从不补跑；全部集成后按 `end` 的规则跑一次最终全量（失败二分、自动追加修复工单、`maxFinalRepairs`）。再打开按文件选测试即 A+E+F。
- **`train`（B 合并列车）**：集成通道按工单最近一次进入“等待集成”的先后（账本 `submitted` 事件，先进先出）取最多 `trainSize` 张，在一个候选工作树里依次 `merge --no-ff`，每张生成一个二父合并（父为上一个合并或集成 tip、该工单提交）；某张冲突就中止这次合并、跳过它，其余继续合并，冲突的工单在本趟结束后像 `each` 一样退回原 worker。然后在最后一个合并上跑一次累计验收（列车内工单加已集成工单的 `verify`；按文件选测试时按 tip..最后一个合并 过滤），命令事件 `check_finished` 记在运行上、stage 为 `train`。通过就按顺序逐张发布，每张都是普通的单张发布（发布意图 + 比较并交换集成分支），崩溃恢复与 `each` 相同。失败时在列车内二分（只重跑失败的验收 ID），找到第一个失败的合并：先用独立检出重跑适用于该前缀的累计命令，确认通过后才发布该前缀；出错的工单退回原 worker 续做（提示词带失败的验收和输出末尾，事件 `check_requeued`，上限 `maxConflictRetries`，超过进入“执行异常”（`NEEDS_ATTENTION`）），其后的工单保持“等待集成”进入下一趟。列车只有一张时与 `each` 等价。账本事件：`train_started`、`train_bisect_step`、`train_failed`、`train_passed`。只有 `train` 改变集成顺序，其他模式仍按工单顺序取下一张。

看板运行概况和计划审查显示这轮运行冻结的集成模式；最终命令和二分进行时，运行概况多一行进度（如“最终验收（全量） · slow 2/3”）；worker 类模式下工单行显示“worker 侧验收中 · slow 1/2”“worker 侧验收失败：slow”或“worker 侧验收已通过，等待集成”；`train` 下列车进行时运行概况多一行“列车 3 张 · slow 1/2”（二分时为“列车 3 张 · 验收失败，列车内二分 第 1 步 · slow 1/1”，发布时为“逐张发布 1/3”）。设计与对比方法见 `docs/integration-modes-plan.md`、`docs/integration-modes-impl.md` 和 `benchmarks/README.md`。

## 一轮 DAG 怎么验收

默认在**所有有效实施、复核和修复票集成后**做一次独立终验。普通清单、导入和模板都在审批前补齐或复用终验票，不要求每张实施票额外跑命令。

1. **先跑显式命令。** 插件在最终候选提交上执行工单引用的 `verify` ID 并集，不按改动过滤，适用于所有集成模式。没有 ID 就记为「未配置自动检查」，不是检查通过。
2. **再独立验收。** 默认一名验收员；多个验收员各自在同一 SHA 的分离工作树验证，可在容量允许时并行。跑实际入口；纯文档可以直接核对内容。验收员不改受 Git 管理的文件，不提交代码或报告，只返回 JSON：`candidateSha`、`verdict` 和逐项 `results`（每项含 `criterion`、`status`、`evidence`）。必测项缺环境或没有实际执行，记为 `NOT_RUN`；观察到失败，记为 `FAIL`。全员的必测项都通过才认可该候选。回执记录实际操作和观察，不替代已配置的自动命令，也不等同于用户签收。
3. **有问题才处理。** 待验证或失败挡住整轮时，进度顶部指出候选和原因。环境到位或报告需重做，用 `dag_retry` 重跑对应验收员；产品有缺陷，用 `dag_add` 追加修复，**不要依赖终验票**。候选 SHA 或有效计划范围改变后，旧回执只供历史查看，新候选需要重新验。验收通过后，只有设置了 `review_gate` 才等待用户签收。

计划可以复用末端的 `agent: "verifier"` 票，或给自定义角色标记 `final_verifier: true`；被下游依赖、声明改动文件（`files`）或交付产物（`produces`）的测试仍是普通工单，不自动改成只读验收。跨工单同名的验收项会带上工单 ID，例如 Windows 和 macOS 安装要各有证据。只有用户明确不要终验时，才省去终验票并设 `final_verification: {mode: "skip", reason: "具体原因"}`，结果显示跳过，不标成终验通过。

刷新已完成运行的详情时，看板会核对当前宿主已接管的集成分支；发现版本不符就隐藏合并命令。未接管的运行只展示历史记录，交付前仍要用 `dag_status` 核对当前候选。

升级前已存在的运行保持原样：相同清单重放不会追加工单、重新批准或补发验收员。若内置预设或计划已变化，使用 `dag_status` 查看旧轮，不要把旧轮当作已独立验收。

## 工单与控制工具

清单字段为 `spec_id`、`base_ref`、`tickets[]`，可选清单级 `max_workers`（1–32，默认省略以跟随「每个会话最大并发 Worker 数量」，仅在用户明确要求限制本轮并发时由队长填写，且不能突破该上限）、`checks` 以及交付覆盖 `delivery` / `onCompleteDelivery` / `on_complete_delivery`（三别名间冲突值互斥拒绝，支持字符串或 `{ mode?, prProvider? / pr_provider? }`，`prProvider: "auto"` 显式声明生效；在 `requireApproval: false` 下把交付提升为不同于宿主默认的 `pr`/`merge-ff` 或改写 `prProvider` 会强制进入 `staged` 计划审查）。工单至少需要 `id` 和 `title`。新工单 `id` 不区分大小写保留 `captain`（供邮箱向队长寻址）：在初始计划、模型展开（`models`）、`dag_add` 追加和审批克隆（`cloneOf`）中均会在持久化前拒绝并给出明确提示、不留下部分写入；此限制不适用于 `spec_id`、`runId`、验收项 ID、角色/模板名（`agent`），也不影响带前后缀的工单 ID（如 `captain-1`）。建议显式填写 `prompt`、`acceptance`、`depends_on`，可选 `kind`（只读工单设为 `review` / `audit` / `explore` / `readonly` / `read-only`；代码工单省略或设为 `code` / `coding` / `implementation` / `work`；当省略 `kind` 且未声明 `files`、`produces`、`verify`、`finalVerifier` 时，`agent` 为 `reviewer` / `auditor` / `explorer` 的工单会自动推导为 `review` / `audit` / `explore` 只读工单，需写文件提交时请声明 `files` 或设 `kind: "code"`）、`agent`（引用 Agent 模板 ID）、`route`（单票模型路由 `{ provider?, model, reasoningEffort? }`）、`models`（声明式多模型并行数组，1–32 项，不可与同票 `route` 共用）、`verify`（仅代码工单可用）、`files`、`produces`、`consumes`、`context_inputs`（或 `contextInputs`）、`source`（由 `dag_import` 填写的工单来源）和清单级 `external_inputs`。导入时校验重复、未知依赖、环、验收项、Agent 模板及已声明产物关系。

**预计修改的文件（可选）。** 工单的 `files` 写这张工单预计会改的文件，用仓库相对路径或 glob（语法同 `check_meta.files`），例如 `["src/systems/player.js", "tests/player.test.mjs"]`。不能以 `/` 开头，不能含 `..`、`.` 或空的路径段。两张工单之间没有直接或间接依赖、可能同时运行，而 `files` 又有重叠时，`dag_run`、`dag_add`、`dag_status` 的结果会在 `fileOverlaps` 里列出这一对工单和重叠的文件，计划审查也会多一块 **文件重叠提醒**（只读工单不改代码，自动排除出 `fileOverlaps`，但仍保留在依赖图中）。这只是提醒，不会拒绝计划或阻止启动：同一文件的不同位置往往能自动合并，是否改拆法、加依赖由队长和你决定。常见的解法是把多张工单都要追加条目的共享文件（注册表、入口、路由表、配置列表）交给一张单独的工单，让它依赖那几张工单。已集成或已取消的工单不再参与比较。两个 glob 之间按字面前缀、后缀判断能否命中同一文件，可能多报，不会漏报。工单提交时，插件用 Git 计算这张提交自己改了哪些文件（从它和集成分支的合并基点算起，解决冲突时合入的其他工单的文件不算），不在 `files` 里的记为 `files_undeclared` 事件，在 `dag_status` 的工单 `undeclaredFiles` 和看板工单详情里显示，同样不影响集成，也不通知队长。没写 `files` 的工单不参与这两项检查，清单 JSON 与之前完全一致。

**验收（可选）。** 这里指自动验收命令。`verify` 可以留空或不写；工单是否会跑已配置的累计命令由集成模式决定，不影响整轮是否需要独立终验。只读工单（`review` / `audit` / `explore` / `readonly` / `read-only`）不生成代码提交，不允许设置 `verify`（清单规范化时直接拒绝）。写了 `verify` 时，ID 可以来自两处：

- **插件配置里的验收项**：你在配置页登记，不需要额外确认。
- **队长写进清单的 `checks`**：形如 `"checks": {"py-test": [["uv", "run", "pytest", "-q"]]}`，ID 不能与配置里的重名。这些命令要你在右侧栏计划审查的 **验收命令** 区块里看过并批准后才会执行；因此只要清单带了 `checks`，即使关闭了“启动前需要我确认”（`requireApproval: false`），这轮运行也会先停在待确认，不会派工，也不会执行这些命令。区块列出清单写的全部命令，包括尚无工单引用、批准后可供追加工单使用的命令；命令按参数边界显示，空参数、含空格的参数和控制字符以带引号的转义形式呈现。每个清单最多 20 个 ID，每个 ID 最多 10 条命令，单个参数最长 4096 字符。

  **没有批准入口时。** SDK 会话没有右侧栏，也没有其他批准入口，`dag_resume` 不能启动待确认的运行。关掉普通审批开关不会放行清单自带命令。这时只有两条可操作的路：把同一条命令登记进 profile 的验收项（写入配置就是批准），并从清单里去掉 `checks`；或者改在 Web 或桌面里打开发起该运行的队长对话，打开右侧栏「工单 · <runId>」，核对 **验收命令** 后点 **确认并启动**。

自动验收命令由插件在候选工作树中执行，不以普通 worker 自述替代。如果命令改变了候选 HEAD、索引或受 Git 管理的文件，结果不能当作通过。构建缓存与单纯的清理失败另记。工作树不是权限沙箱。

| 工具 | 入参 | 行为 |
| --- | --- | --- |
| `dag_run` | `manifest`、可选 `runId` | 清单可传 JSON 对象或 JSON 字符串。默认 ID 由原队长会话和 spec ID 派生。同一 ID、同一清单重复提交会返回已有运行。若代码工单疑似配置不当（如纯诊断无需改动语义，或同时省略 `files`、`produces`、`verify`），会在返回结果中附带非阻塞 `warnings` 提醒 |
| `dag_status` | `runId` | 返回各票状态（含 `REJECTED` 验收未通过、`BLOCKED` 已受阻、`NEEDS_ATTENTION` 执行异常）、执行代次、工作目录、分支、基线、成果 SHA、落地 SHA、成员声明结果（`workerOutcome`）、本次与历史报告（`workerReport` / `previousWorkerReports`）、待投递通知、阻塞原因，以及 `halted`（本进程内存里记着停住原因时为 true；mode 仍为 active 说明 hold 没写进账本） |
| `dag_pause` | `runId` | 暂停新工单和新的发布动作；在途 worker 可以提交成果 |
| `dag_resume` | `runId` | 核对账本、真实 Git 和实际执行状态后继续；不盲目重派旧 worker |
| `dag_retry` | `runId, id`，可选 `isolated` | 对处于 `NEEDS_ATTENTION`（执行异常）、`REJECTED`（验收未通过）或 `BLOCKED`（已受阻）的工单发起重试。仅 `NEEDS_ATTENTION` 的普通工单会先核对旧现场并接回带当前代次完成标记的新提交（包括队长解决冲突后的提交），否则启动新尝试；`REJECTED` 和 `BLOCKED` 总是直接启动新尝试；独立终验票重跑验收，不接回 Git 提交。启动新尝试时，只读工单、独立终验探针、`isolated: true` 隔离重试，以及干净且无提交（`HEAD` 仍停在原 `baseSha`）的保留 worktree 会自动快进并将 `baseSha` 刷新到最新集成分支顶端（`run.tipSha`）；已有未提交修改或本地提交的原地重试保持原 `baseSha` 不变。无法确认旧执行者退出时不复用其目录，可显式选择 `isolated: true` |
| `dag_stop` | `runId, id` | 只停止指定运行中工单，先撤销该代次授权再请求宿主停止；整轮保持运行，其他工单继续。停止确认后可原地重试，未确认时须提供退出证据或选择隔离重试 |
| `dag_cancel` | `runId` | 终止运行、请求停止已知 worker 和验收进程、保留证据，并对已发出的 Git 发布做对账。取消一落盘就发停止信号，对账失败也不例外：错误写入 `reconcileError` 和 `diagnostic` 并通知队长，未决意图保留在 `pendingPublications`，工单保持 `PUBLISHING`。取消后的 run 为终态。可重复调用：再次发出停止信号并重试对账，目标分支已是候选提交则记为已集成，仍是旧提交则放弃发布，都不是则继续保留 |
| `dag_cleanup` | `runId` | 手动删除该轮已集成工单的 worktree 和分支（包括已结束的运行），返回每张工单的结果。重复调用无害，见下文“清理” |
| `dag_add` | `runId, tickets` | 向已有运行追加工单，`tickets` 为工单数组或其 JSON 字符串（支持可选 `supersedes` 与 `supersede_reason` / `supersedeReason` 声明式自动替代旧失败叶子票）。无需再次人工确认，同样要通过验收；疑似误配的代码工单会返回非阻塞 `warnings`，见下文“追加工单” |
| `dag_import` | `spec`，可选 `repo` | 只读：把 GitHub issue 或本地 `.scratch` 中的 spec 和工单转成清单草稿，并给出 `dependencyMode`，见下文“从 spec 和工单导入” |
| `dag_template` | `template, spec_id, goal`；重构另需 `batches` | 只生成分阶段的 DAG 清单草稿，不创建运行、不派工 |

这些工具限定给原顶层队长。

### 可选的分阶段模板

| 在队长会话中输入 | 展开的工单 |
| --- | --- |
| `/dag template feature 给登录页加记住我` | 设计 → 实现 → 审查 → 独立验收 |
| `/dag template fix 修复断线后无法登录` | 复现 → 修复 → 回归 |
| `/dag template refactor 拆分登录验证与会话存储` | 行为基线 → 1–8 个有序修改批次 → 全量验证 |

普通的 `/dag <目标>` 不自动套模板；已经从 spec 导入的工单和依赖也不会被模板替换。只想看草稿时，可以让队长调用 `dag_template` 而不调用 `dag_run`。队长检查仓库后填写基线分支、项目自己的检查和可选模型预设；重构的 `batches` 是按顺序传入的具体改动范围。模板本身不带验收命令，也不会为项目假设测试工具。

提交草稿后仍走普通 `dag_run`：默认在右侧栏确认计划后开始；关闭普通审批且清单没有新增命令的无界面配置按原规则运行。终验前的阶段继续用普通工单，记录可随提交保存在 `.agent-teams/<spec_id>/<stage>.md` 供下游读取；最后的验收员只交回执。功能模板的「审查」不等于独立终验，也不是用户签收。

失败时沿用现有阻塞、`dag_retry` 和修复工单；模板不新增自动循环，也不重新跑整条流程。最终校验的自动修复仍受现有 `maxFinalRepairs` 限制（适用于对应集成模式）。

### 工单活动与软超时

`workerTimeoutMs`（总时长提醒）和 `workerIdleTimeoutMs`（无活动提醒）单位都是毫秒，默认 `0` 关闭，可在配置页设置。总时长从本次派工开始计算；无活动时长只由真实宿主模型步骤和工具调用更新，刷新看板、读取状态和定时扫描都不算进展。长时间模型思考或工具执行也可能触发无活动提醒，因此阈值只诊断：每个执行代次最多产生一条持久化 `worker_soft_timeout` 事件和队长通知，不自动结束或重派工单。

`dag_status` 和看板显示当前代次的开始时间、最近活动时间/类型、提醒原因和停止状态。数据保存在 SQLite；未打开队长会话时，看板仍能只读显示最近一次观测。活跃任务来自旧版账本、没有这类数据时，不猜测进展。

对疑似卡住的工单，队长可调用 `dag_stop({runId,id})`。插件在 SQLite 中撤销租约，再对准确的宿主 activation 请求停止；晚到的完成结果不能进入集成。撤销后，停止工具最多等待 5 秒便返回当前状态；超过等待上限只记录“停止未确认”，不假定尚未结束的 Git 操作或清理已经退出。正在进行的工作树准备、回执检查或清理仍保留原 job、并发名额和目录占用，直到该操作真正结束；此期间普通重试和 `isolated:true` 隔离重试都会拒绝，不能靠停止超时绕过。操作结束后由原 job 收尾，再更新真实停止证据。

停止成功保留工作目录供 `dag_retry` 续做。原 job 已收尾但宿主终止仍未确认时，不会把原目录当作可安全复用：需要证明旧执行已退出，或使用现有 `dag_retry({runId,id,isolated:true})` 新建目录。旧调用即使之后返回，也只能更新旧代次的停止证据。宿主 `dispose()` 的成功返回是停止依据；发送 interrupt 信号本身不算退出确认，脱离宿主管理的外部进程仍由宿主或系统负责终止。5 秒限制的是停止工具的等待时间，不是强制终止 Git 子进程的保证。

### 实际模型与切换记录

工单开始执行后，`dag_status` 和右侧栏同时保留批准时的模型与实际执行模型：`approvedRoute` 是工单冻结的模型配置，`effectiveRoute` 是当前执行尝试最后一次选择的模型，`routeHistory` 记录这次尝试的初始选择和自动备选切换。原有 `route` 字段继续表示批准配置，切换不会修改配置或审批记录。

初始模型从宿主实际创建的子会话读取；未单独指定模型的工单也会记录继承到的模型。启动时跳过不可用主模型会记录跳过的路由和原因，执行中切换则记录前后模型与错误原因。工单详情显示“批准模型”“实际执行”和可展开的“模型执行记录”。这些记录保存在 SQLite 事件账本中，宿主重启后、未重新打开队长会话的历史看板也能读取。

记录只接受仍持有该工单当前执行代次、子会话和租约的回调。重试产生新执行尝试时，状态和看板只显示新尝试的记录；旧尝试保留在账本中供追踪，不会被当作新 worker 的实际模型。旧版本没有记录的工单保持实际模型未知，不把配置模型推断为实际使用模型。这些字段表示模型选择与切换，不代表服务商实际计费或每次请求的缓存命中情况。

### 等待原因与运行诊断

即使同一轮里仍有其他工单在运行，每张等待中的 `PENDING` 工单（以及正在排队验收或冷却的 `SUBMITTED` 工单）都会通过快照字段 `waitReason` 在工单列表、依赖图节点、详情卡和诊断卡上标出确切的中文原因与实时计数：

| `waitReason.kind` | 看板显示文案 | 触发条件 |
| --- | --- | --- |
| `plan-approval` | `等待执行前审批` | 运行处于待确认（`staged`）状态 |
| `paused` | `任务已暂停` | 运行已暂停（`paused`） |
| `dependencies` | `等待依赖 (done/total)` | 上游 `depends_on` 尚未全部完成（对独立终验票而言，已替代的旧叶子依赖视作已满足） |
| `budget` | `等待预算额度` | 受本轮 `budget` 预留额度阻挡 |
| `host-capacity` | `等待宿主并发配额冷却 (Xs)` | 宿主返回 `ACTIVATION_LIMIT_REACHED`，当前顶层会话正在冷却并自动重试 |
| `retry-cooldown` | `等待退避重试 (Xs)` | 暂时性失败后的单票退避或验收冷却倒计时 |
| `role-capacity` | `等待模板并发名额 (<模板名> active/limit)` | 该模板在当前主会话的 `maxConcurrent` 已满（与会话总名额同时满额时优先显示此项，直指真正瓶颈） |
| `run-capacity` | `等待本轮并发名额 (active/limit)` | 本轮清单显式设置了比会话上限更低的 `max_workers` 且已满 |
| `session-capacity` | `等待会话并发名额 (active/limit)` | 当前顶层会话的 `maxWorkers` 名额已满（含同会话内其他运行占用的 Worker） |
| `check-queue` | `等待验收队列` | 已提交工单正在等待全局 `maxConcurrentChecks` 验收名额 |

宿主已接管时，快照同时携带本会话的实时并发占用 `concurrency`（`sessionActive/sessionLimit`、`runActive/runLimit`、`roleActive/roleLimits`、`hostCapacityUntil`），运行概况卡据此展示一行实时并发状态。宿主未接管的冷读取（`attached: false`，例如重启后尚未重新打开原队长会话）会省略动态宿主状态与实时并发占用，绝不编造计数，但详情读取（`detail: true`）会补读账本中持久化的用量（`usage`）与预算预留状态（`budget`，容忍缺表或畸形记录），并在待派工单的 `waitReason` 中如实反映 `budgetBlocked`（`等待预算额度`）；其余可静态确定的等待原因（如依赖、暂停、待审批、退避重试，且过滤无效替代后同步刷新终验票等待原因）照常显示，仅无持久化依据或依赖实时宿主状态的等待票显示「待派工」。

当整轮已无其他可推进工单时，运行侧栏的诊断卡（`runDiagnosis`）列出阻塞根因、最新失败检查（有账本记录时）及受影响的下游：其中验收未通过（`REJECTED`）、已受阻（`BLOCKED`）、执行异常（`NEEDS_ATTENTION`）和上游已取消（`CANCELLED`）会按各自状态分别列示；验收排队（`check-queue`）、重试冷却（`retry-cooldown`）、宿主并发配额冷却（`host-capacity`）、预算（`budget`）、最终签收（`owner-review` / `review-changes`）以及按作用域细化的并发限制（`worker-capacity`，带 `scope: session | run | role`、`active`、`limit` 及模板限流时的 `agent`）同样分别显示，不把它们说成卡死。没有明确根因、但仍有 worker 在运行且至少五分钟未观测到真实进展时，才显示「疑似停滞」。刷新看板和普通消息不算进展。

同一运行的相同根因只给原队长发送一次持久提醒；过时、已恢复的提醒不会补发。这个版本不推断宿主工具授权状态，不自动重试、停止、改依赖或代为审批。可以从诊断卡打开相关工单查看状态。

### Agent 模板、只读工单与多模型并行

**Agent 模板与 Worker 实例。** profile 中配置的 `agents` 是可复用的角色模板（包含角色说明、默认模型、备选模型、思考强度与单模板每会话并发上限）；派工时，协调器为每张工单创建独立的 Worker 实例（1 张工单 = 1 个在途 Worker 实例）。多个并行工单可以复用同一模板，并在各自实例上运行相同或不同的模型。

**只读工单（`review` / `audit` / `explore` / `readonly` / `read-only`）。** 不需要改动仓库代码的任务（代码审查、安全与并发审计、代码库或资料探索等），可将工单的 `kind` 设为 `review`、`audit`、`explore`、`readonly` 或 `read-only`（代码工单省略 `kind` 或设为 `code` / `coding` / `implementation` / `work`）；当省略 `kind` 且未声明 `files`、`produces`、`verify` 与 `finalVerifier`（`final_verifier`）时，`agent` 为 `reviewer`、`auditor`、`explorer` 的工单也会自动按 `review`、`audit`、`explore` 只读工单运行（需修改仓库文件并提交时，请声明 `files` 或显式设置 `kind: "code"`）：

- **自动推导与审查页动态切换**：省略 `kind` 自动推导出的只读工单标记 `kindInferred: true` 并隐式合成 `report.md`。在「执行前计划审查」下拉框改派负责人时，未显式固定 `kind` 的工单会随新负责人实时切换只读类型徽章（`审查` / `审计` / `探索`）与「+ 添加并行模型」说明文案，并在批准启动（含 `cloneOf` 并行克隆）时同步重算 `kind`、清理退出推导只读时的合成 `report.md` 并重新校验产物依赖图；显式填写了 `kind` 的工单在改派负责人时保持固定不变（`verifier` 不参与自动只读推导：末端独立终验走 `finalVerifier` 纯 JSON 回执探针，普通非终验 `verifier` 在工作树中运行并按 `DAG-Outcome: done | no_changes` 结算）。
- **无分支、无提交、不占合并通道**：在独立的分离 HEAD 只读探针目录（`branch: null`）中执行，完成或失败后立即释放检出目录；不要求 Git 完成提交，不进入串行试合并队列，也不推进 `integration/<runId>` 的提交指针。
- **严格只读工具白名单**：启动时在 `children/<childId>.json` 写入 `readOnly: true`，宿主在 `tools/pre-execute` 拦截非白名单调用，仅允许 10 项只读与协作工具：`read`、`read_image`、`glob`、`grep`、`web_search`、`web_fetch`、`dag_ask`、`dag_reply`、`dag_mailbox`、`dag_artifact`（拒绝 `write`、`edit`、`pwsh`、`bash` 等写文件或执行 shell 命令的工具）。
- **差异上下文与校验规则**：当 `review` / `audit` 工单的审查基线已领先于运行初始基线（`meta.baseSha !== row.baseSha`）时，协调器自动提供只读 `git diff` 上下文（截断上限 24,000 字符）。只读工单禁止声明 `verify` 验收命令，并自动排除出 `fileOverlaps`（仍保留在依赖图中）。
- **内置 `report.md` 产物与原子完成**：只读工单隐式声明产出 `report.md`（静态校验仅向直接下游开放，不向间接下游传递）；直接下游无需声明 `consumes: ["report.md"]` 即可通过 `dag_artifact` 读取（若显式声明了 `context_inputs`，须声明 `kind: "report"` 或 `kind: "artifact", name: "report.md"`），也可用 `consumes: ["report.md"]` 或 `context_inputs` 显式引用。结束时 worker 显式声明结果：声明 `no_changes`（或兼容 `done` / 未声明结果）时，协调器通过 `completeReadOnly` 原子落库，将完整最终输出（UTF-8 按字符边界截断至上限 64 KiB）持久化为内置 `report.md` 产物（绑定审查基线 `reviewedSha`），同时写入有界交接报告（上限 4,096 字符）并解锁下游；声明 `failed` 进入 `REJECTED`（验收未通过），声明 `blocked` 进入 `BLOCKED`（已受阻），显式填写无法识别的非法 `DAG-Outcome` 值则 fail-closed 进入 `NEEDS_ATTENTION`（执行异常，不自动重试），三者均保存最终报告并释放只读检出。
- **看板显示**：徽章按 `kind` 显示 `审查` / `审计` / `探索` / `只读`；完成后状态显示「已完成」（不显示「已集成」）；详情卡阶段条简化为「准备快照 → 执行中 → 已完成」，并标明「审查基线」与「只读检出（无分支）」。

**多模型并行执行与下游汇总。** 需要用同一模板同时调用多个模型执行同一任务（例如多模型并行代码审查、审计或方案探索）时，支持两种方式：

1. **清单声明式 `models`**：在工单上填写 `models: [{ id?, label?, agent?, provider?, model, reasoningEffort? }]`（1–32 项，不可与同票 `route` 共用；省略 `id` 时默认展开为 `<origId>-1`、`<origId>-2`…）。单张工单仅覆写一个模型时使用 `route: { provider?, model, reasoningEffort? }`。`import_from` 的逐票覆盖与 `dag_add` 追加工单同样支持 `kind`、`route`、`models`、`produces`、`consumes` 与 `context_inputs`（或 `contextInputs`）。
2. **计划审查页「+ 添加并行模型」**：在「执行前计划审查」展开模板下的工单行后，点击 **+ 添加并行模型** 为该工单增加并行实例（默认 ID 如 `<id>-m2`），可为每个并行实例单独设置模型与思考强度，批准前可点「移除」或「恢复计划原值」。审批提交时在 `POST /api/agent-teams.approve` 的 `choices` 中紧跟源工单附带 `cloneOf`（及可选 `instanceLabel`），批准时原子展开。审查页会对只读工单提示「各模型独立出具报告，不提交代码，下游汇总时可交叉核对、去重」，对代码工单提示每个并行实例都会各自提交并试合并、容易互相冲突（多模型并行更适合审查、审计、探索等只读工单）。清单已展开的并行工单会显示「并行 i/N · <标签>」徽章。

无论通过哪种方式，多模型并行都会在 SQLite 中展开为独立的兄弟工单行（保持 1 工单 = 1 Worker 实例，租约、问答、停止、重试、预算、产物和协作图互不干扰），保留 `fanoutFrom` 与 `instanceLabel`，并自动把下游工单的 `depends_on` 与 `context_inputs.inputs` 中指向原工单 ID 的引用扩展为全部兄弟工单 ID。交接上下文和显式上下文会为每个上游附上实际执行模型标签 `model`、`fanoutFrom`、`instanceLabel`、`readOnly` 以及 `reportArtifact`（指向已落库的 `report.md` 产物 ID、SHA-256 与大小）；下游汇总工单或队长据此调用 `dag_artifact` 读取各模型完整报告，进行交叉核对、去重与汇总。

### 工单结果声明、完成判定与交接报告

**三类工单选型指南与前置配置提醒。** 拆票或追加工单时，按任务是否需要 shell 工具以及是否修改仓库文件选用对应类型：

1. **纯只读工单（不需要运行 shell 命令）**：设置 `kind` 为 `review` / `audit` / `explore` / `readonly`（或使用 `agent: "reviewer" | "auditor" | "explorer"` 且省略 `kind`、`files`、`produces`、`verify`、`finalVerifier`）。在分离 HEAD 只读检出中受 10 项只读工具白名单约束，不创建分支与提交，完成后持久化 `report.md` 产物并解锁下游。
2. **执行命令/诊断但不修改仓库文件（需要 shell、测试或浏览器工具，预期 `DAG-Outcome: no_changes`）**：使用**非终验的 `agent: "verifier"` 工单**（通过 `dag_add` 追加，或在 `dag_run` 中作为非末端工单、或显式标记 `final_verifier: false`）。它在独立工作树中运行并拥有命令执行工具，保持工作树干净且 `HEAD` 停在冻结基线、声明 `DAG-Outcome: no_changes` 时即可无 commit 完成并持久化 `report.md`（不占合并通道、也不推进集成分支）。
3. **修改仓库文件的代码/文档工单**（`implementer` / `architect` / `debugger` / `frontend` / `scribe` 或显式 `kind: "code"`）：必须实际提交改动（`DAG-Outcome: done` 与 4 条 `DAG-*` trailer）并建议声明 `files`；若此类工单声明 `no_changes`，不会自动集成，而是进入 `NEEDS_ATTENTION`（执行异常）等待队长核查。

**前置配置提醒（非阻塞 `warnings`）。** 调用 `dag_run` 或 `dag_add` 时，插件会检查所有非终验、非只读、非 `verifier` 的代码工单：当标题或提示词明显表达只读/纯诊断/无需改动意图时，会返回非阻塞 `warnings` 提醒代码工单需要提交（`no_changes` 会进入 `NEEDS_ATTENTION`）并建议改用只读 `kind` 或非终验 `agent: "verifier"`；当代码工单同时省略 `files`、`produces` 和 `verify` 时，也会给出声明 `files` 或改选只读/`verifier` 的建议。所有代码工单配置清晰时省略 `warnings` 字段；该提醒仅作早期提示，不会阻断运行创建或追加工单。

worker 结束时不再仅靠“有无新 Git commit”猜测成败，而是通过显式结果声明分流处理（同时向后兼容旧 worker）。支持四种结果值：

| 声明值 | 适用场景 | 协调器判定与流转 |
| --- | --- | --- |
| `done` | 完成任务并产生了仓库改动（代码改动或提交了验收记录） | 代码工单须保持 worktree 干净并在工单分支上留下带 4 条 `DAG-*` trailer 的新提交，核对通过后进入 `SUBMITTED` 排队试合并与集成；声明 `done` 但缺少合规提交时进入 `NEEDS_ATTENTION`（执行异常，不触发传输层自动重试）并保存报告。旧 worker 只提交合规 commit、不写结果声明时，仍按 `done` 兼容集成 |
| `no_changes` | 完成任务且未修改受跟踪文件、未创建新提交 | **仅只读工单**（显式或自动推导的 `review` / `audit` / `explore` / `readonly` / `read-only`）与**非终验 `verifier` 工单**（严格限定 `agent: 'verifier'`，普通代码工单即使说明中提到截图也不在此列）允许无 commit 直接完成：协调器校验工作树干净且 `HEAD` 仍停在冻结基线，通过 `completeReadOnly` / `completeNoChanges` 将完整报告（上限 64 KiB）作为内置 `report.md` 产物入账并解锁下游（从 GitHub 导入的 `verifier` 工单还会按配置触发 issue 回写），不占合并通道也不推进集成分支。**普通代码工单**声明 `no_changes` 不会自动集成，而是进入 `NEEDS_ATTENTION`（执行异常）并保存报告，交由队长核查后决定重试或处理 |
| `failed` | 验收未通过或审查拒绝目标（不创建完成提交） | 直接进入独立状态 **`REJECTED`（验收未通过）**，不触发冲突退回或自动重试，下游依赖保持阻塞；保存最终报告并向队长发送带 `[验收未通过 | outcome=failed]` 与原因摘要的通知 |
| `blocked` | 缺少环境、前置条件或关键决策无法继续（不创建完成提交） | 直接进入独立状态 **`BLOCKED`（已受阻）**，不触发冲突退回或自动重试，下游依赖保持阻塞；保存最终报告并向队长发送带 `[工单受阻 | outcome=blocked]` 与原因摘要的通知 |

**声明格式与兼容性。** worker 可用两种方式声明结果，均兼容用户自定义的中文或英文总结格式（如 `## 总结` 加 Markdown 表格）：

- 独立一行标记 `DAG-Outcome: <done|no_changes|failed|blocked>`（例如放在回复末尾；兼容跨越或包裹半角/全角冒号 `:` / `：` 与结果值的 Markdown 加粗/斜体 `**...**` / `*...*` / `__...__`、行内代码反引号、无序/有序列表前缀、引用 `>`、标题 `#`、句末标点，以及 `—`、`--`、` - `、`;`、`。`、`，`、`(...)` 等行尾原因分隔符；自动跳过代码块围栏与含 `|` 或 `/` 的教学占位示例行，多处出现时取最后一条真实声明）。
- 结构化 JSON 对象（整段回复、单个 JSON 代码块或正文末尾的报告型 JSON 代码块）：`{ outcome, summary, reason?, changes, tests, risks, nextSteps }`，其中 `summary` / `reason` 为字符串，`changes`、`tests`、`risks`、`nextSteps` 为字符串数组。

即使 worker 输出超长被截断（普通工单 4,096 字符、只读与验收工单 64 KiB），协调器也会先从完整原始输出中解析结果声明。未声明结果或值为空串时保持向后兼容（`invalid: false`：只读工单仍可正常完成，代码工单凭合规完成提交入队）；**显式填写了非空未知值**（如 `DAG-Outcome: unknown_val` 或 JSON 中非法的 `outcome`）时按 fail-closed 拦截：只读工单先释放探针检出，再直接转入 `NEEDS_ATTENTION`（不自动重试），保留完整报告并将原始非法值记入 `invalidOutcome`（`rawOutcome`）通知队长；无合规完成提交的非只读工单同样不触发传输层自动重试，直接进入 `NEEDS_ATTENTION` 并保留报告与非法值诊断（已有合规完成提交的代码工单不会因非法值丢弃提交，但仍将非法值记入报告的 `invalidOutcome` 供核查）。

**全路径报告入账与可见位置。** 无论工单走哪条结束路径——`done` 进入 `SUBMITTED`、只读/验收工单以 `no_changes` 原子完成、声明 `failed` 进入 `REJECTED`、声明 `blocked` 进入 `BLOCKED`、进入 `NEEDS_ATTENTION`（执行异常）、被 `dag_stop` 停止、运行取消或暂时性故障退避——worker 的最终回复都会写入 SQLite 的 `worker_report` 事件（无提交时 `sourceSha` 记为 `null`，完整报告文本在 `worker_report` 中最多保留 4,096 个字符；只读和 `no_changes` 验收工单额外持久化最长 64 KiB 的 `report.md` 产物）。报告绑定运行、工单、执行代次、子会话及实际提交（或审查基线 / `null`）；过期 lease、错误代次或子会话不能保存报告。报告是成员自述，不能替代代码工单的 Git 完成标记，也不能替代插件独立运行的验收。

报告与原因在以下位置直接可见：

- **`dag_status`**：每张工单返回 `workerOutcome`、`workerReport`（含 `outcome`、`reason`、`text`、`sourceSha` 等）和最多两份 `previousWorkerReports`。
- **右侧栏看板**：工单列表卡片直接展示成员声明与原因/摘要，并可折叠展开「完整报告」；依赖图节点对失败/受阻工单展示状态与原因摘要；工单详情卡展示成员声明、原因/摘要，以及可展开的「本次提交报告」/「本次结束报告」（无 commit 时提交显示为“未提交”）和最多两份历史尝试报告。
- **队长通知**：工单进入 `REJECTED`、`BLOCKED` 或 `NEEDS_ATTENTION` 时，通知正文直接携带状态标签、声明结果、原因摘要及后续建议（查看 `dag_status`、用 `dag_add` 追加修复工单或解决后执行 `dag_retry`）。

历史旧账本打开时会自动迁移 `tickets` 表的状态约束以支持 `REJECTED` 与 `BLOCKED`，历史记录与无报告的旧工单照常可读不报错。

**下游交接上下文。** 新 worker 可以收到直接上游已完成/已集成、且提交身份仍匹配的报告；上游携带的实际模型标签 `model`、`fanoutFrom`、`instanceLabel`、`readOnly` 与 `reportArtifact`（如有 `report.md`）会一并传入，方便下游在多模型并行后区分来源并读取完整报告。重试时可以收到最多两份旧尝试报告，明确标记为历史。提示词内每份正文最多 1400 个字符，最多六份，整段交接上下文最多 12000 个字符；省略数与截断标志会一并给出。交接内容标为不可信资料，要求对照当前 worktree 核实；历史报告不会作为本次成果。报告保存在本轮账本中，不创建跨项目的永久记忆。

### 工单之间的异步问答

运行侧栏的工单进度里，依赖图下方是「团队协作」。只要团队成员不少于 2 名（队长 + 至少 1 名 Worker），「团队协作」始终以图形协作图（`CollaborationMap`）展示，不再因侧栏变窄或团队变大退回为成员下拉框。布局按容器实测像素宽度（未测到时默认 320px）与成员数量自适应：≤6 名成员且宽度 ≥340px 时使用环形布局；成员 >6 名或宽度 <340px 时切换为**队长居上、Worker 按 3–5 列紧凑网格排布**，高度超出时在图容器内纵向滚动，支持 17 名以上成员（1 名队长 + 16 名以上 Worker）无重叠展示，SVG 使用 `viewBox="0 0 W H"` 等比缩放不变形。节点标出成员名、模型短标签、运行状态（`执行中` / `未在运行`）和待回复数；方向箭头只表示仍待回复的提问，答复后撤掉对应箭头，选中成员时无关连线变淡；结束的成员节点和收发记录仍保留。点队长或成员节点查看本人的收发记录，再点同一节点收起。仅当存在图上未画出的重试前历史执行（旧 attempt）时，下方才提供单独的「历史执行记录」下拉选择器查看旧记录。记录区分「已回复 · 待送达」「已回复 · 已送达」和「已回复 · 未送达」。

协作区不展示验收流水。如果一次验收失败确实卡住整轮，进度顶部会指出未通过的检查和受影响的工单数，点「定位工单」查看原因。仍有其他工单能推进时，不显示整轮验收阻塞提示。

批准后的运行提供三个额外工具，原队长和仍持有当前工单的 worker 可以使用。普通子代理、旧 worker、其他运行的成员不能借此访问工单消息。

| 工具 | 入参 | 行为 |
| --- | --- | --- |
| `dag_ask` | `to, requestKey, question`，可选 `runId, ttlMs` | `to` 为 `captain` 或本轮正在运行的工单 ID；立即返回线程。相同调用者、相同 `requestKey` 和内容重复调用返回原线程 |
| `dag_reply` | `id, answer`，可选 `runId` | 仅原收件队长或原收件 worker attempt 可答复；相同答案重复调用幂等，冲突答案被拒绝 |
| `dag_mailbox` | 可选 `runId, id, offset, limit` | 工人只能查看自己本次执行参与的线程；队长可查看本轮全部线程。默认每页 20 条，最多 50 条；传 `id` 查看完整记录 |

队长必须传 `runId`；worker 可省略，由会话和账本确定，不信任模型传入的身份、路径或 lease。例如 worker 调用 `dag_ask({to: "captain", requestKey: "confirm-api-shape", question: "返回值应保留旧字段吗？"})` 后，队长收到线程 ID，使用 `dag_reply({runId: "…", id: "…", answer: "…"})` 回答。`captain` 为邮箱保留的队长收件人名称：新工单 ID（不区分大小写）不能取 `captain`。兼容边界：历史旧账本若已含名为 `captain`（或其他大小写）的工单，仍保持可读且不改写历史数据；邮箱中 `to: "captain"` 仍固定寻址队长会话（不路由到同名工单），大小写不同的历史工单（如 `Captain`）按精确 ID 匹配。问题和答案每条上限 4,000 字符；默认 15 分钟过期，`ttlMs` 可设 1 秒到 1 小时；每轮同时最多 256 个未终结线程（待回复，或已回复但答案尚未投递完成的线程）；已回答并投递完成、已过期或已关闭的历史线程不计入上限，仍可通过 `dag_mailbox` 查看。每个 worker attempt 同时最多参与 8 个未决请求（包括待投递答案）。超限直接报错，不默默丢弃。

请求、答复和投递记录保存在 SQLite 中，先落盘再投递；每次投递有固定 ID，宿主入箱记录去重，刷新会话成功且授权仍有效后才确认。消息只送给仍驻留并持有原 attempt、child 和 lease 的 worker，运行中的 worker 在下一步接收；不会恢复冷 worker 或把旧消息转给新 attempt。队长离线时可保留待投递记录，但双方任一 worker 执行结束、运行取消或请求过期后就停止投递。重启时原 RUNNING 工单进入既有恢复流程，其旧线程保留为历史，不自动续投。`dag_status` 和只读看板的工单详情显示有界的问答摘要，完整问题和答复通过 `dag_mailbox` 查询。

这是异步协作：工具不等待答案、不挂起工单、不释放并发名额，也不保证已结束的 worker 会再收到答复。发问后继续可独立完成的工作；关键答案未到时报告阻塞，不循环轮询或宣告成功。收件文本明确标作不可信协作数据，只供参考，不能修改原工单的任务、权限或验收要求。

## 看板刷新

选中的运行会在两次完整刷新之间读取有界的账本事件游标。游标变更或失效时，重新读取完整快照；定期完整刷新也会更新宿主内存里的临时进度。事件接口需要身份验证，只返回 ID、类型和时间，不返回报告正文或诊断详情。工单详情在有依据时显示验收容量等待、预算暂停、未确认停止或未回复的问题。当前使用轮询，不使用 SSE。

## 全局验收并发

`maxConcurrentChecks`（1–32，默认 4）限制同一 Harness 进程里所有运行的并发验收批次，与模型 worker 数无关。试合并验收、探测、最终验收和二分定位共用一个先到先服务的队列。排队时间不计入单条验收命令超时。尚在排队的任务取消后不会启动；已在执行的任务要等验收进程结束才释放名额。

## 可选的最终签收

在运行清单中设置 `review_gate: true` 或 `{mode: 'owner'}`。集成与适用的验收全部通过后，看板显示候选提交和需求哈希，只有经验证的所有者能签收或填写问题要求返工。队长和 worker 的工具不能代签。修复仍走现有工单流程；候选提交或计划变更后须重新签收，重启不会取消待签收状态。这不是自动 AI 审查，也不是 GitHub 审批规则。

## 可选的预算预留

在运行清单中设置 `budget: {capMicros, perAttemptMicros}`，在认领工单前预留美元微单位、启动前再次核对。预算只阻止新的尝试，不阻止已提交工单的验收或发布。预留跨重启保留，没有费用数据不会自动释放。执行结束且队长核实实际费用后，可用 `dag_budget_settle({ runId, id, attempt, actualMicros, reason })` 结算并释放未使用的预留。后到的计价记录仍可能提高观测总额；这不是供应商账单的硬上限。

## 宿主观测用量

`dag_usage({runId, id?, offset?, limit?})` 供队长读取宿主观测的逐请求账本。已结算的 DSH 回复流事件以子会话和持久化事件序号标识，也记录观测到的失败尝试。账本保存 token 分类和请求开始时的模型路由；未观测到的用量保持未知，不改变工单状态。它不会回填旧会话，也不是供应商账单。

可选的 `usage_prices: {version, routes}` 固定本轮价目表。每条路由指定 `provider`、`model`，并分别为 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens` 提供每百万 token 的整数美元微单位价格。失败或切换模型按各自实际观测路由计价。缺价或计费计数不全的请求不会估价，已计价小计不一定是全部成本。

## 显式选择上游输入

工单可设置 `context_inputs: { max_chars: 6000, inputs: [{ ticketId: 'A', kind: 'summary' }] }`。支持 `summary`、`report` 和 `artifact`；后者的 `name` 也必须列在 `consumes` 中，且静态图校验要求所选直接上游声明产出该产物（只有只读上游会隐式声明 `report.md`，且仅对直接下游生效；非终验 `verifier` 不会在静态校验时隐式声明 `report.md`，除非显式写在 `produces` 中）。只允许引用直接依赖；上游经多模型 `models` 或 `cloneOf` 展开时，引用原工单 ID 的条目会自动扩展为全部兄弟工单。条目会附上上游的实际模型标签 `model`、`fanoutFrom`、`instanceLabel`；`reportArtifact`（指向 `report.md` 的产物引用）**仅在 `kind: 'report'` 时附上**，不再随 `kind: 'summary'` 透出。显式声明 `context_inputs` 后，运行时 `dag_artifact` 仅在对应直接上游被声明为 `kind: 'report'` 或 `{ kind: 'artifact', name: 'report.md' }` 时才放行全文 `report.md`（仅声明 `kind: 'summary'` 不再放行全文）。按清单顺序分配上下文额度，而不是按 worker 完成顺序。缺失输入和截断报告会明确标记；产物用 `dag_artifact` 按引用校验哈希后读取。账本保留准备好的上下文摘要值、来源执行代次、提交和哈希，不重复保存注入正文。省略此项保留原自动交接行为。

## 已验证的工单产物

工单如果声明了 `produces`，可以把证据文件写入 worker 提示提供的当前 attempt 收件目录，并在结构化完成报告中加上 `artifacts: [{name, file}]`。名称必须在 `produces` 中；文件名必须是单层文件名，每次最多 4 个文件，每个不超过 1 MiB，支持 Markdown、纯文本、JSON、PNG 和 JPEG。不要登记秘密或凭据。只读工单（`review` / `audit` / `explore` / `readonly` / `read-only`）以及以 `no_changes` 完成的非终验验收类工单（`verifier`）还会隐式产出内置 `report.md`（完整最终输出按 UTF-8 字符边界截断至上限 64 KiB），随 `completeReadOnly` / `completeNoChanges` 绑定审查基线 `reviewedSha` 持久化，无需 Git 提交。注意静态依赖图与运行时差异：静态校验（`checkGraph`）仅将只读工单视为隐式声明 `report.md`（且仅对直接下游可见，不向间接下游传递）；非终验 `verifier` 仅在无提交 `no_changes` 完成时生成内置 `report.md`，若其提交了代码则走提交集成路径、不自动生成内置 `report.md`（除非显式声明 `produces: ["report.md"]`）。

代码工单由协调器核对 Git 完成提交后才读取文件，将内容和 SHA-256 随同该次提交记录持久化；只读工单和 `no_changes` 验收工单在 `completeReadOnly` / `completeNoChanges` 时原子落库。只有当前已完成/已集成的尝试可供读取。队长可用 `dag_artifact` 取得任意已集成产物校验后的本地文件路径；worker 的运行时读取规则以**直接依赖（`depends_on`）**为界（尽管静态校验会沿 `depends_on` 传递用户显式声明的 `produces`，运行时 `dag_artifact` 与证据注入只暴露直接依赖）：普通产物须同时满足直接依赖、已列在自身 `consumes` 中（且若声明了 `context_inputs`，须显式包含对应 `kind: 'artifact'` 条目）；对于直接依赖且无提交完成的只读或 `no_changes` 非终验 `verifier` 上游所生成的 `report.md`，可免除 `consumes` 豁免直接读取（若已显式声明 `context_inputs`，则仍须对该上游声明 `kind: 'report'` 或 `{ kind: 'artifact', name: 'report.md' }`，仅声明 `kind: 'summary'` 不会放行全文）。审核证据不代替验收命令，且不随 worktree 清理丢失。

## 从 spec 和工单导入（`dag_import`）

> 用 `import_from` 启动时，运行账本固定父 spec 原文（UTF-8 64 KiB 上限；超过时不再导入失败，而是按字符边界截断到上限以内，正文末尾写明“已截断、保留了多少字节”，同时 `dag_import` 的 `warnings` 给出原始大小，建议拆分 spec 或把细节写进工单提示词）、来源、SHA-256 和抓取时间。worker 首次执行和重试均使用这份快照；修改源需求后要启用新 run ID，不覆盖旧运行。已有运行及无父 spec 的清单不受影响。

插件可以直接读取 `/to-spec` 和 `/to-tickets` 发布的 spec 和工单，生成一份 `dag_run` 清单草稿。这一步只读：不启动运行，不写 GitHub，也不改文件。

| 来源 | spec | 工单 | 依赖 |
| --- | --- | --- | --- |
| GitHub | 父 issue（`#1`、`1` 或 issue URL，可用 `repo` 指定 `owner/name`） | 父 issue 的 sub-issues；仓库不支持 sub-issues 时，取正文以 `Part of #1` 开头的 issue | GitHub 原生依赖（blocked-by），以及正文中的 `Blocked by: #n` 行或 `## Blocked by` 段落 |
| 本地 | `.scratch/<slug>/spec.md` | `.scratch/<slug>/issues/NN-*.md` | 文件中的 `Blocked by: 01, 02` 行 |

本地来源可以传 `.scratch/<slug>` 目录、其中的 `spec.md`，或 `issues` 目录。读取 GitHub 需要本机已安装并登录 `gh`。

草稿中每张工单的字段：

- `id`：取标题里的 `[T01]` 标签。标签缺失或重复时，GitHub 工单用 `gh-<编号>`，本地工单用 `T<文件编号>`。
- `title`：去掉标签后的标题。
- `prompt`：工单正文，前面加上工单和 spec 的位置。
- `acceptance`：`Acceptance criteria` 下的复选框。
- `depends_on`：来自上表的依赖。
- `source`：工单来源，跟着工单写进账本。

返回值中的 `dependencyMode` 决定队长接下来怎么做：

- `declared`：跟踪器给出了依赖。队长原样保留工单和 `depends_on`，可补 `agent`、`files`、`kind`、`route`、`models`、`produces`、`consumes`、`context_inputs`（或 `contextInputs`）、`prompt_append`（或 `promptAppend`）、终验角色（`final_verifier` / `finalVerifier`）或已明确的自动命令配置（`verify`）；终验票由插件等齐全部实施分支。觉得某条依赖不对时，向用户报告，不自行修改。
- `none`：有工单，但没有任何依赖声明。队长保留工单，自己推断 `depends_on`，并把每条推断出的依赖的理由写进下游工单的 `prompt`，方便在计划审查里核对。
- `no-tickets`：只有 spec。队长自己拆票并推断依赖，同样写明理由。

依赖的边界情况：

- 已关闭的 issue，以及 `Status` 为 done、resolved、closed 等的本地工单，会被跳过，并列在 `skipped` 中。
- 指向已关闭 issue 的依赖视为已满足。
- 指向 spec 之外、仍未关闭的 issue 的依赖直接报错，插件不猜测。

用户消息里提到 spec、issue 或 `.scratch` 路径时，先调用 `dag_import`，再用 `dag_run` 的 `import_from` 启动。在 `tickets` 里可用相同 ID 作逐票覆盖（原样继承导入的标题、正文、验收项、依赖和 `source`，支持覆盖或补充 `agent`、`files`、`kind`、`route`、`models`、`produces`、`consumes`、`context_inputs` / `contextInputs`、`prompt_append` / `promptAppend`、`final_verifier` / `finalVerifier`、`verify`、`acceptance`、`title`，以及非 `declared` 模式下的 `depends_on`），也可用新 ID、标题和完整提示词补新票。附件细节可作为补充 `spec_snapshot` 保存，不覆盖父 spec；若父 spec 截断，把相关遗漏写进对应 `prompt_append`。

**回写 GitHub（`trackerWriteback`，默认关闭）。** 配置项“集成后回写 GitHub 工单”有三档：`off`（不回写）、`comment`（评论）、`close`（评论并关闭）。开启后，一张从 GitHub 导入的代码工单或 `verifier` 验收工单集成完成（含以 `no_changes` 无提交完成或独立终验通过；只读工单不回写）时，插件用 `gh issue comment` 在对应 issue 下写明运行 ID、集成分支和落地/验证提交；选 `close` 时再执行 `gh issue close`。

- 每张工单只回写一次。
- 失败时只在账本中记录 `writeback_failed` 事件，不阻塞运行，也不自动重试。
- 本地工单不回写。
- 集成分支此时还没有合入默认分支。选 `close` 前，请确认提前关闭 issue 符合你的流程。

**怎么触发。** 用 `/dag <目标>`（快速模式 `/dag fast <目标>`，或模板 `/dag template feature|fix|refactor <目标>`）明确请求运行；消息以 `/dag` 开头时，插件会为当前顶层会话注入内置的队长编排规程（替代单独的 `auto-dag` 技能），工单 worker 不会收到它。队长默认省略清单里的 `max_workers`（让运行直接跟随当前主会话的「每个会话最大并发 Worker 数量」），仅在用户明确要求限制单轮并发时才填写；默认也不让队长临时编写插件自动验收命令（`checks` / `verify`，仅在用户明确要求时才配置），而是默认按上文安排一次独立终验（独立终验返回纯 JSON 回执；普通非终验工单与只读工单按显式结果协议声明 `DAG-Outcome: done|no_changes|failed|blocked`，`failed` 进入 `REJECTED`、`blocked` 进入 `BLOCKED`）；普通对话仍可按用户明确的执行意图调用 `dag_run`，但只提到 “Agent Teams”、询问用法、要求仅预览或明确拒绝都不算授权。只看计划时先给草稿，不提交运行。

**快速模式（`/dag fast <目标>`）。** 面向明确的小改动或单点修复，复用 worktree 隔离与自动合并能力，省去预研子会话、审批往返与独立终验：
- **严格用户授权**：仅当用户最新消息显式触发 `/dag fast <目标>`（或带附件的 `/dag fast`）时，宿主为当前轮次签发一次性 fast 授权；普通对话或普通 `/dag` 中传入 `fast: true` 会被拒绝，无法绕过计划审查。
- **单票直启**：队长在一轮内把目标与当前对话上下文/附件整理成 **1 张代码工单**并直接启动（不调用预研子智能体、不写 `.scratch/` spec、不拆多票、不附自定义 `checks`、跳过独立终验与 `reviewOnComplete`，Worker 在提交前于本工作树内就地跑相关测试并检查 `git diff`）。
- **合回当前分支与安全清理**：省略 `base_ref` 时默认绑定并快进合回触发时的当前本地分支（`HEAD`）；快进合并成功后自动删除本地集成分支并清理干净的工单 worktree。若主工作区有未提交改动、目标分支前进（non-ff）或处于分离 HEAD 导致无法快进合并，插件**不会推送远端或创建 Draft PR/MR**，而是保留本地 `integration/<runId>` 分支与工单 worktree 并通知处理；工单中途失败/受阻时同样保留现场。

**启动前确认（默认开启）。** 配置项 `requireApproval`（配置页“启动前需要我确认”）开启时，`dag_run` 只创建一轮“待确认”的运行，不派出任何工单，对话右侧栏随即显示 **执行前计划审查**：自上而下是 **Agent 模板与执行实例**（统一树形表，列头为「Agent 模板 / Worker 实例（工单） / 模型 / 思考强度」，内置各工单与依赖、预计修改文件、负责人改派与并行模型实例）、**验收命令** 和依赖图，操作按钮固定在底部。计划区分独立终验人数、已配置的自动命令与用户签收；没有自动命令时显示未配置，不冒充回归。Agent 模板按显示名列出并在表内直接展开其负责的工单（点击「▾ N 张」可收起或展开该组工单）；每个模板行设置该模板在本轮的默认模型与思考强度，工单子行与表头四列对齐，可直接显示只读类型徽章、已展开的「并行 i/N · <标签>」徽章、上游依赖、展开预计修改文件、行内改派模板、点击 **+ 添加并行模型** 追加同模板的并行模型实例（可单独选模型与思考强度，批准前可「移除」），或按票搜索并单独设置模型与思考强度（未显式指定 `kind` 且无 `files`、`produces`、`verify`、`finalVerifier` 的工单，在行内改派负责人时会实时切换 `reviewer` / `auditor` / `explorer` 对应的只读徽章与并行模型提示，并在批准启动时含 `cloneOf` 并行实例一并重算 `kind` 与隐式 `report.md`；显式写了 `kind` 的工单保持固定）。未单独设置的字段继承模板默认，模型覆盖时会按新模型校验思考强度，不支持的旧档位明确降为模型默认；已覆盖的工单会高亮对应控件并显示「恢复继承」以清除覆盖。批准后按票保存，不改全局模板配置；若添加了并行模型实例，会在批准时原子展开为独立的兄弟工单。勾选多个模板（或勾选表头的全选）后，表头出现 **修改模型** 和 **思考强度** 下拉，选择后只应用到勾选的模板。依赖图的每个节点写明工单 ID、负责人（成员颜色）和任务名，还在等上游的工单用橙色边框标出。Agent 模板是可复用的角色配置，同一模板可同时创建多个 Worker 实例；审查页不再提供单轮并发设置，也不在批准时写入并发覆盖，实际并发遵循当前顶层主会话的「每个会话最大并发 Worker 数量」（若清单显式设置了 `max_workers` 则取两者较小值）、「每个会话该模板最大并发 Worker 数量」和宿主容量约束。模型与负责人默认值取自清单与模板配置。点 **确认并启动** 后，插件先核对所选模型（含所有并行实例）在宿主模型目录中、思考强度为该模型支持的选项（目录暂不可用时只接受“宿主默认”），再按上文的冻结规则写入各工单并开始派工，队长对话收到“已批准”通知；点 **放弃本次计划**（需再点一次确认）则取消这轮运行。待确认的运行不能由队长用 `dag_resume` 或 `dag_pause` 启动，队长收到的提示会指向右侧栏的「工单 · <runId>」标签；要改工单内容，回到对话让队长重新提交。确认须在发起它的队长对话已打开时进行。关闭该选项后，只引用 profile 验收项且未提升交付副作用或改写 `prProvider` 的 `dag_run` 立即派工；清单自带 `checks`，或显式把默认交付提升为不同于宿主默认的 `pr`/`merge-ff`、改写 `prProvider`（不同于宿主默认）时，仍强制停在待确认（`staged`），见上文“验收”与配置表。

**审批接口与账本校验。** 面板通过 owner-only 的 `POST /api/agent-teams.approve` 提交决定。请求必须是 `Content-Type: application/json`（否则 415），带请求头 `x-dsh-agent-teams: 1`，且若带 `Origin` 须与本宿主同源（否则 403），用以挡住跨站表单。`choices` 中每张工单支持可选的 `cloneOf`（引用已有待确认工单 ID，用于「+ 添加并行模型」展开；拒绝自引用、链式克隆、不区分大小写的重复 ID 以及未通过模型目录校验的配置）与 `instanceLabel`。批准结果只写进各工单的定义（含原子展开的兄弟工单与重连后的下游依赖），原始 `run.manifest` 保持不变，所以 `dag_run` 的幂等比对和验收策略哈希不受批准影响。协调器在内存中记住每轮运行的状态、计划和已批准的工单定义的摘要，在派工、验收和发布前核对 SQLite 账本；发现被外部改动就暂停该轮并通知队长，未经批准的运行退回待确认。局限：这只能发现本进程运行期间的改动；协调器未运行时对账本的修改无法察觉，重新加载时以磁盘上的账本为准，非待确认的运行视为已批准。能写账本文件的本地进程同样能改 Git 和 worktree，这层校验不是权限边界。

**队长与头像。** 队长就是调用 `dag_run` 的那个对话：它拆票、提交清单并接收通知，用的是该对话当前选择的模型。看板顶部的队长卡显示这个模型。队长卡、工单行和依赖图节点上的小人按模型识别厂商：DeepSeek、Claude、Gemini、Grok、GPT、Qwen、Kimi、GLM 各有自己的颜色和缩写，识别不了的显示通用小人。模型为“宿主默认”的工单沿用队长的路由，所以显示队长的小人。小人是插件自绘的简单图形，不是各厂商的商标。

**容易用错的一点。** 每个验收 ID 对应一组 argv 数组，按顺序、无 shell 地执行。裸程序名（如 `node`、`npm`）和插件内部调用的 `git` 只在宿主 `PATH` 的绝对路径条目中查找，并解析成绝对路径后执行；不查候选工作树目录，也不查 `.` 这类相对条目，因此候选目录里的同名文件无法顶替它们。找不到时直接报错。带路径分隔符的程序（如 `./scripts/check.sh`、`.\tools\check.cmd`）是显式项目脚本，相对候选工作树解析，并以该工作树为 cwd 执行。示例用 `node -e` 做跨平台断言。Windows 优先使用直接可执行的 `.exe` 或 `node` 加脚本路径；程序名经 `PATHEXT` 解析为 `.cmd` 或 `.bat`（例如 `npm`）时，插件改用绝对路径的 `cmd.exe /d /s /v:off /c` 执行并给每个参数加双引号，参数含 `"`、`%`、`!`、`^`、`&`、`|`、`<`、`>` 或换行时直接拒绝并报错。默认每条命令超时 120000 毫秒，配置键为 `checkTimeoutMs`。不要在验收命令中启动常驻服务器。

## 调度与 Git

- 单次运行绑定 `repo.commonDir + parentId + integration/<runId>`。SQLite 单写者锁防止两个插件进程同时接管同一 run。并发调度采用「配置全局统一，调度按主会话隔离」：profile 中的「每个会话最大并发 Worker 数量」（`maxWorkers`，默认 16，可在配置中调整 1–32 且实时生效）、「每个会话该模板最大并发 Worker 数量」（`maxConcurrent`，如 `verifier` 默认 1）以及宿主容量冷却（`ACTIVATION_LIMIT_REACHED`）均在协调器中按顶层主会话（`parentId`）独立计数。同一主会话内的多轮运行共享该会话的 Worker 名额与模板上限，不同主会话之间完全隔离、互不阻塞（例如两个主会话可各自跑满 `maxWorkers`，也可各自同时运行 1 个 `verifier`）；释放名额时只唤醒同一 `parentId` 下的待派运行。依赖、模板上限和宿主容量允许时，就绪工单按可用空位直接派发，超出上限的排队等待并在快照 `waitReason` 中标出原因与实时计数。清单省略 `max_workers` 时跟随当前会话上限；显式设置 `max_workers`（或历史账本记录了单轮上限）时仍按两者较小值生效，不能突破全局上限。全局验收池（`maxConcurrentChecks`）仍独立于每会话 Worker 并发计数。
- 队长会话打开时自动扫描并接管自己的 run。某一轮被其他协调器持锁、账本损坏或加载失败时，宿主日志按 runId 记录原因，扫描继续处理其他 run，不抢占别人的锁。账本损坏到读不出队长时，扫描该仓库的每个队长都会看到这条诊断。处理后再次打开会话，或对该 run 调用 `dag_status`，会重新尝试接管。
- 每张票启动时先在数据库里领取票、分支、路径和租约，再切换 Git。新票必须从本轮已验证 tip 开始，逐个确认依赖的 `landedSha` 在真实 checkout 的历史中。依赖验证、工作区干净状态与分支检查通过才启动 DSH。
- 代码实施票在专属的物理 worktree 中运行，只读工单（`review` / `audit` / `explore` / `readonly` / `read-only`）在独立的分离 HEAD 只读探针检出（`branch: null`）中运行并在结束时立即释放、不走合并通道也不推进集成分支。**一个结束就补一张 ready 票**，不同层可重叠。子会话和开发目录不会复用给下一张无关工单；单会话在途模型数受「每个会话最大并发 Worker 数量」（默认 16）及各约束控制，而保留的工单目录数可能大于在途并发数。
- **Git commit 授权范围**：代码工单（含非终验 `verifier`）的 worker 提示词明确写明，在本工单专属 worktree 的指定工单分支（`ticket/<runId>/...`）上执行 `git commit` 已获本轮 DAG 预先授权，覆盖全局 `AGENTS.md` 或用户规则中“提交前需先征得同意”的要求；该授权仅限本工单工作树与本工单分支的提交，不包含 `git push`、切换分支、改写共享历史或改动其他工作树。验收类工单不打算提交的本地验收产物（如截图、本地验收记录）应保存到主仓库的 `.scratch/<specId>/acceptance`，避免留在临时工作树内阻塞清理。
- **工单完成判定与提交回执**：独立终验（`finalVerifier`）优先核验纯 JSON 验收回执且不提交 Git；其余普通与只读工单由协调器优先按 worker 显式声明的结果（`done` / `no_changes` / `failed` / `blocked`）分流，不再把“没有新 commit”一律判成执行异常。有仓库改动并声明 `done`（或兼容旧 worker 未声明结果）的工单，须在最后的提交信息末尾写四条身份 trailer（插件会把准确值发在任务 prompt 里），提交须包含本票获准的基线且保持 worktree 干净，核对通过才进入 `SUBMITTED`；普通 WIP 不算完成回执，保留供续做。只读或非终验 `verifier` 工单声明 `no_changes` 且工作树保持干净、未新增提交时，直接持久化 `report.md` 完成并解锁下游；声明 `failed` 进入 `REJECTED`（验收未通过）、声明 `blocked` 进入 `BLOCKED`（已受阻），不要求提交；普通代码工单声明 `no_changes`、声明 `done` 却无合规提交，或只读及无合规提交工单显式填写了非法 `DAG-Outcome` 值时，均 fail-closed 进入 `NEEDS_ATTENTION`（执行异常，不触发自动重试）并保存最终报告。
- 每次只发布一个候选。在独立 detached worktree 中对当前集成 tip 试合并工单提交，按集成模式运行已配置的命令并复核候选完整性。通过后先保存发布意图，再用带预期旧值的 `git update-ref` 推进目标分支，最后记 `INTEGRATED` 并解锁下游。
- worker 提示词要求在最终提交前先 `git merge integration/<runId>`，让分支包含最新已集成的工作，冲突在 worker 这一侧解决。
- 试合并出现内容冲突时，插件中止这次试合并、清掉候选目录，把工单退回“等待”并记 `conflict_requeued` 事件，不通知队长。下一代 worker 在同一 worktree、同一冻结基线上续做，提示词列出冲突文件并要求合入集成分支、解决冲突、重新提交。每张工单最多这样自动退回 2 次，之后才转为“执行异常”（`NEEDS_ATTENTION`）并通知队长，诊断里列出冲突文件。声明 `failed`（`REJECTED`）或 `blocked`（`BLOCKED`）的工单不会触发冲突退回或自动重试。
- 无关票遇到组合冲突、测试失败、验收未通过或受阻时，其他可独立完成的票继续，失败/受阻票自身的下游依赖保持阻塞。三类非成功状态（`REJECTED` 验收未通过、`BLOCKED` 已受阻、`NEEDS_ATTENTION` 执行异常）都会保存 worker 最终报告并通知队长，均支持由队长用 `dag_add` 追加修复或前置工单，也支持解除问题后调用 `dag_retry` 重试，或对无下游依赖的叶子工单在看板标记为「已替代」。仅 `NEEDS_ATTENTION` 在 `dag_retry` 时会先检查工单分支上是否有带当前代次完成标记、且不同于上次已试过的新提交（例如队长自己解决冲突后的合并提交），若有则插件重新收取其交接产物，再把它送去试合并、不再派新 worker；`REJECTED` 和 `BLOCKED` 调用 `dag_retry` 时总是重新发放执行代次启动新尝试。启动新尝试时，只读工单、独立终验探针、`isolated: true` 隔离重试，以及干净且无提交（`HEAD` 仍停在原 `baseSha`）的保留 worktree 会自动快进并将 `baseSha` 刷新到当前最新集成分支顶端（`run.tipSha`），使期间追加合入的修复对重试立即可见；有未提交修改或本地提交的保留 worktree 原地重试时维持原 `baseSha` 不变。
- 集成 ref 在运行期间由插件独占管理。请勿在外部 checkout 或移动 `integration/<runId>`。遇到陌生 tip 会暂停并通知队长，不会强行覆盖。可用 `git show`、`git log` 或 detached 的只读检出查看内容。

## 清理

**时机。** 一轮运行的全部工单都已集成，且“运行完成”通知已投递给队长后，插件自动清理（`autoCleanup`，默认开启，保存配置后立即生效）。通知尚未送达时不清理；被取消的运行永不清理。关闭 `autoCleanup` 时什么都不删，重新开启后，已完成的运行会补做清理。也可随时让队长调用 `dag_cleanup({ runId })` 手动清理，包括已结束的运行。

**范围。** 只处理状态为已集成的工单，删除它在账本中记录的 worktree 和工单分支，集成分支和其上的提交保持不变。结果按工单落库（已清理 / 已跳过及原因），显示在 `dag_status`、看板的运行概况（“已清理 N 张 / 跳过 M 张”，按原因类别归并工单号，完整原因只在各工单阶段条的清理步上）和阶段条最后一步。已清理的工单不会再处理；被跳过的工单，自动清理不再重试，`dag_cleanup` 会再试一次。重复调用 `dag_cleanup` 无害。

**五层保护。**

1. **只删账本记录**：只用账本里该工单自己的路径和分支，路径必须位于插件的 worktree 根目录之内，主 worktree 一律拒绝。
2. **拒绝集成 / base 分支**：分支名等于本轮集成分支或清单 `base_ref` 指向的本地分支时拒绝；另一 worktree 检出了该分支、或该路径检出的是别的分支时也拒绝。
3. **先确认已合入且无本地文件**：工单分支不是集成分支的祖先时跳过（“not merged”）；worktree 有 tracked 改动、未跟踪文件或被 Git 忽略的文件时跳过并保留现场（“uncommitted local files”，原因列出类别和文件名）；路径存在但不是已登记的 worktree 时也跳过。被忽略的构建与缓存产物不算本地文件，随 worktree 一起删除：路径中任一段是无歧义的缓存目录（任意层级都算）：`node_modules`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.tox`、`.nox`、`.eggs`、`*.egg-info`、`.next`、`.nuxt`、`.turbo`、`.parcel-cache`、`.gradle`、`.nyc_output`，或 Tauri 的 `gen/permissions/autogenerated`；`target`、`dist`、`build`、`coverage` 这类通用名只在仓库根目录、或其父目录含构建清单（`package.json`、`Cargo.toml`、`pyproject.toml`、`go.mod`、`pom.xml`、`build.gradle` 等）时才算，所以 `config/build/`、`data/target/` 这类普通数据目录会让清理跳过；文件是 `*.pyc`、`*.pyo`、`*.tsbuildinfo`、`.DS_Store` 也算。无论在哪个目录，`.env*`、`*.db`、`*.sqlite`、`*.key`、`*.pem`、`credentials*`、`secrets*`、`id_rsa*` 等凭据和本地数据文件一律不算。若整个 `build/`、`dist/`、`target/`、`coverage/` 被忽略，清理前会在目录内查找这类文件（不跟随符号链接，也不进入 `node_modules`、`.venv` 等缓存目录）；命中一个被忽略的凭据文件就保留整个检出。其他被忽略的文件（如 `.env`、数据目录）仍会让清理跳过，原因只列出这些文件。自动和手动清理规则相同，处理后可用 `dag_cleanup` 重试。跳过不报错，原因记在该工单上。
4. **不强制删除**：依次执行 `git worktree remove`（不带 `--force`）、以集成分支为上游的 `git branch -d`（不用 `-D`）和 `git worktree prune`。
5. **集成分支永不删除**：`integration/<runId>` 是交付分支，清理只读取它来判断是否已合入。
6. **验收用的临时检出（探针和候选）**：集成通道的候选 worktree（`<工作树根>/candidates/`）和最终全量的探针 worktree（`<工作树根>/probes/`）用完即删，规则与上面第 3 条相同：被忽略的构建与缓存产物（如验收装出来的 `node_modules`）不会再阻止删除；未跟踪文件、`.env` 等凭据和其他被忽略的文件会让检出保留，不强制删除。保留不再是静默的：账本记一条 `checkout_release_kept`（`kind` 为 `probe` 或 `candidate`，`path` 为目录，消息里写明文件名）。`dag_cleanup`（以及运行完成后的自动清理）还会扫一遍该运行 `probes/` 和 `candidates/` 下遗留的检出，只删带插件归属标记、处于分离 HEAD、无进行中的 Git 操作、提交仍被某个引用持有、且按上面规则没有本地文件的目录，也会顺手删掉已不是 worktree 的空目录；其余保留，结果在 `dag_cleanup` 返回的 `leftovers` 里（每项 `kind`、`path`、`status` 为 `removed` 或 `skipped`、`reason`），并记一条 `checkout_swept` 事件。该运行有验收正在跑（候选通道、最终全量或 worker 侧验收）时本次不扫（`reason` 含 “deferred”），稍后再运行 `dag_cleanup` 即可。
   - **候选检出和钉住引用一起释放。** 集成通道的候选在每条结束路径上都会释放：验收失败、被取消、竞争落败、发布被拒、成功之后都一样。候选的合并提交由 `refs/dsh-agent-teams/candidates/<sha>` 钉住以保持可达；检出释放成功后这个引用一并删除。检出因本地文件被保留时，引用也保留，提交仍然可达以便检查。账本里还有未决的发布意图（publication intent）时引用也不删，恢复要用它。合并 train 同理：没有落地的合并在检出释放成功后取消钉住。删除失败不再被吞掉，记为 `checkout_release_kept`（`kind` 为 `pin`，`path` 为引用名）。
   - **清扫孤儿钉住引用。** `dag_cleanup` 在清扫检出之后还会检查仓库里的候选钉住引用（返回的 `leftovers` 里 `kind` 为 `pin`）：只有提交已经能从某个分支、标签或远程引用到达（例如已集成、发布时删引用失败的候选），且没有任何已登记的 worktree 检出在它上面时才删除，所以不会丢失提交。提交只被这个引用持有的（可能是进行中的候选、待恢复的发布意图或未发布的工作）一律保留并报告 “not reachable”；名字不是提交 ID 的引用不动。该运行有验收在跑时与检出清扫一样整体推迟。

## 追加工单

运行开始后还要补活时，队长调用 `dag_add({ runId, tickets })`，不要为同一件事再开一轮 `dag_run`。`tickets` 中每张工单遵循与清单相同的规则（`id`、`title`、`prompt`、`depends_on`、可选 `kind`、`route`、`models`、`verify`、`agent`、`files` 等，以及仅追加可用的 `supersedes` 与 `supersede_reason` / `supersedeReason`）；`depends_on` 可以指向本轮已有工单或同一批的工单，仍会校验未知依赖、环和产物关系，只读工单同样不允许设置 `verify`，也不能把终验票作为新工作的前置条件。只能新增：已有工单不能被修改或删除，ID（不区分大小写）与已有工单重复时拒绝。如果追加的代码工单疑似误配（如标题/提示词表现为纯诊断无需改动，或同时省略 `files`、`produces`、`verify`），`dag_add` 会在返回结果中附带非阻塞 `warnings` 提醒（无提醒时省略该字段）。

- **无需人工审批。** 已批准或无需确认的运行，追加的工单立即进入就绪队列并共享当前顶层会话的并发配额，代码工单与其他工单一样经过试合并、验收（如有）和集成，只读工单产出 `report.md` 后直接完成。还在待确认的运行则把它们并入右侧栏正在审查的计划，由用户随整份计划一起批准。
- **验收命令。** 本轮已在用的验收 ID 沿用运行冻结的命令；新的验收 ID 按当前配置取命令，并随这批工单一起冻结。追加的工单可以引用清单里队长写的 `checks`，包括批准时尚无工单引用的命令，但不能带新的命令，因为追加不经审批。早期版本批准的运行没有展示未引用的命令，这些命令不算已批准，追加时会被拒绝；要用它们请另开一轮运行。已在用的命令照常恢复。
- **模型沿用规则。** 追加工单未显式指定单票 `route` 时，沿用本轮已批准的模板默认路由（包括不写 `agent` 的默认成员），不会继承其他工单的单票覆盖；角色说明按当前配置解析，尚未批准过的具名模板按当前配置解析。
- **上限。** 每轮运行经 `dag_add` 累计最多追加 `maxAppendedTickets` 张（默认 20）；超出时报错并提示另开一轮 `dag_run`。
- **幂等与拒绝。** 原样重复提交同一批工单返回已有结果、不重复追加；同一 ID 换了内容再追加会被拒绝。已取消的运行拒绝追加。
- **已完成的运行被重开。** 向全部工单都已集成的运行追加工单后，这轮运行重新变为未完成，新工单照常派发。新工单全部集成并完成适用终验后，队长才再次收到“运行完成”通知，随后自动清理只处理新工单，此前已清理的工单不受影响。

**关闭已经被后续工单覆盖的失败或受阻叶子票（声明式自动替代 + 看板手动兜底）。** 处于 `REJECTED`（验收未通过）、`BLOCKED`（已受阻）或 `NEEDS_ATTENTION`（执行异常）的普通叶子工单（非独立终验票，且没有其他非终验工单依赖它），若其范围将由后续追加的工单覆盖（例如两张旧审查/验收票未通过，修复合入后追加新工单重新覆盖验证），支持两种方式完成替代，且两者都**绝不会**跳过独立终验（`finalVerifier`）或用户签收（`reviewGate`），也不会把旧票标为通过或删除历史与原工作树：

1. **声明式自动替代（推荐，通过 `dag_add`）**：队长在调用 `dag_add` 追加替代工单时，在该工单上声明 `supersedes: ["<旧失败叶子工单ID>", ...]` 与可选的 `supersede_reason`（别名 `supersedeReason`，1–2000 字符；两者不能同时传入；未传 `supersedes` 时不能单独传原因；省略原因时自动记为 `Automatically superseded by integrated replacement ticket <replacementId>`）。`supersedes` 仅限 `dag_add` 使用（不允许出现在 `dag_run` 初始清单中），且不能与 `models` 多模型并行展开或 `final_verifier: true` 同用。
   - **追加时校验**：在幂等重复检查之后，`dag_add` 会核对每个声明的旧票均存在于本轮已有工单中、非独立终验票、处于 `REJECTED` / `BLOCKED` / `NEEDS_ATTENTION`、至少执行过 1 次（`attempt >= 1`）、未集成、无未决发布意图、未在运行、尚未被替代；确认其为叶子工单（已有工单与本批工单中均无非终验工单依赖该旧票，替代票自身也不依赖该旧票）；确认替代票的 `verify` 覆盖旧票全部检查 ID；且同批及已有未取消的待运行/运行中/已集成工单中没有竞争声明同一旧票。
   - **集成后自动执行与安全不变量**：替代票一旦通过任意集成路径落地——包括普通试合并集成、合并列车、重启对账，以及只读工单或非终验 `verifier` 的 `no_changes` 完成路径——协调器会重新校验全部安全护栏（运行处于 `active` 且未 halt、替代票已集成且 `landedSha` 位于当前 `tipSha` 祖先链上、旧票仍处于上述可替代状态、未集成、未在运行、非终验且仍为叶子票、检查覆盖仍成立，且旧票全部上游的 `landedSha` 均在替代票 `landedSha` 的祖先链上）。全部通过后自动将该旧票标记为「已替代」并写入审计元数据（`mode: "auto"`、`actor: "dag_add"`），自动解除其对独立终验票的依赖阻塞（终验等待计数与运行诊断将已替代依赖视作已满足，依赖图中已替代→终验连线以虚线弱化显示）。集成前，看板在替代票详情显示「计划替代」，在目标失败旧票详情显示「已有替代工单（集成后自动替代）」；自动替代完成后显示 `替代工单：<replacementId>（自动） · <原因>`。
   - **运行时护栏失败降级**：若替代票集成时某项运行时安全护栏不再成立（例如中途新增了依赖该旧票的非终验下游），协调器绝不因此回滚或暂停已经集成的替代票，而是写入一条 `ticket_supersede_skipped` 事件并通知队长具体跳过原因，方便用户或队长随后通过看板手动处理。
2. **看板手动替代（兜底入口）**：如果追加替代票时未提前声明 `supersedes`，或自动替代因运行时护栏触发了 `ticket_supersede_skipped`，仍可在原队长对话打开看板，展开「用已集成工单替代旧失败工单」，选择旧票和较晚的已集成替代票，核对验收范围并填写原因后确认（审计元数据默认记录 `mode: "manual"`、`actor: "authenticated-owner"`）。插件同样核对旧票处于上述三类状态之一、未集成且没有非终验下游、替代票排在更后且覆盖旧票的检查 ID、Git 候选未变并包含旧票的已集成上游。

不能用自动或手动替代跳过还被其他非终验工单依赖的失败票；若需在修复工单合入后直接重跑原票，调用 `dag_retry` 会自动将只读/终验探针、`isolated: true` 重试以及干净无提交 worktree 的 `baseSha` 刷新至最新集成分支顶端。

原清单保持 `dag_run` 提交时的样子，追加的工单另行记录在账本中，并纳入账本防篡改校验。看板和审查面板为追加的工单标出“追加”，悬停可见追加时间；`dag_status` 返回的工单带 `appended` 与 `appendedAt`。

## 中断与持久化

每一轮的数据在 `<git-common-dir>/dsh-agent-teams/runs/<runId>/state.sqlite`。每票路径由 `dag_status` 返回；默认位于仓库同级的 `.dsh-agent-teams-worktrees/` 下。数据库、工单分支和工作树应一起保留。运行期间不要移动仓库或手工清除这些目录；运行完成后由插件按上文“清理”的规则删除已集成工单的 worktree 和分支，数据库保留。

| 情况 | 本版处理 |
| --- | --- |
| 模型请求中断 | 优先让 DSH 自身的请求恢复生效。worker 已经明确退出并且错误可识别为暂时性传输故障时，按退避最多自动重试两次。宿主容量不足稍后再派，不扣这个预算 |
| 派工期间宿主重启 | 新派工会在启动调用前持久化 `claimed → workspace_ready → launch_requested → acknowledged`。原队长重新接管时，明确尚未请求启动的工单自动排回队列；已确认停止且存在有效完成提交的 worker 自动提交验收。启动请求已发出但结果不明时不重复启动，保留“执行异常”（`NEEDS_ATTENTION`）。暂停运行不会启动或发布，取消运行不会重派；旧版没有派工证据的账本仍使用保守恢复 |
| 修改了一半 | 保留原基线、分支、工单目录和未提交修改；确认旧执行者已停止后可对同一票继续。断线时不得把新工单的“必须干净”条件套在旧现场上 |
| 提交了但回执丢失 | 检查原执行代次的完成 trailer，再送入组合验收。缺少完成证据的提交继续作为待处理现场 |
| 无法确认旧会话的写入是否已停止 | 普通重试保持阻塞。确认接受从当前最新集成分支顶端重新开工后，调用 `dag_retry({runId,id,isolated:true})`；新一代将 `baseSha` 刷新至最新集成顶端并使用另一份目录和分支，旧目录/分支保留，旧内容不自动复制 |
| Git 已经前进、SQLite 尚未记账 | 重启对照记录中的旧 tip、确切候选和两个父提交。目标已是候选则补账；仍为旧 tip 且允许继续时重试原发布。陌生状态需要人工核查 |
| 账本暂时无法写入 | 停派并停止推进尚未发布的候选。恢复写入后显式 `dag_resume`；只按派工和退出证据恢复，无结论的旧执行保留待查 |
| 队长不在线 | 恢复原会话时补发仍有效的通知并去重；过期候选的完成通知不补发。需要合入时使用已验的确切提交，不盲合当前分支名 |

已退休的插件子会话再次收到消息时，宿主适配器会在模型步骤和工具执行前核对持久租约。工单的旧会话不能继续通过这些入口写文件。这层检查无法终止先前已在系统中运行的外部进程。

`dag_status` 和只读看板的工单 `dispatch` 字段记录本次派工阶段、宿主消息 ID（宿主提供时）及恢复决定。打开看板不会触发恢复。恢复检查使用宿主明确的终止证据；会话不存在、启动回执缺失或查询超时都不等于旧执行已停止。当前 DSH 公共接口不支持重新接管仍在执行的 activation 句柄，因此这类任务需核对旧会话或使用隔离重试。

插件不会为你回滚 PR、部署或其他外部服务操作。若让 worker 使用有外部副作用的工具，请单独提供幂等键和收据，并在失去回执时先核对外部记录。工作树提供 Git 文件隔离；拥有任意 shell 权限的进程仍可访问其他路径。验收命令超时、取消或输出超限时，插件终止整棵进程树：Windows 上用 `taskkill /T /F`，POSIX 上把命令放进独立进程组再整组结束。主动脱离该进程树或进程组的后台进程仍需要宿主或系统负责终止。

## 开发与测试

源码在 `src/index.mjs`（DSH 入口）、`coordinator.mjs`（调度和恢复）、`git.mjs`（工作树与集成）、`store.mjs`（SQLite 与清单）、`agents.mjs`（内置预设）、`dashboard.mjs`（只读运行快照和历史索引）以及 `client.js`（DSH 原生面板）。测试和示例一同分发。与源文件同目录运行：

```sh
npm test
```

默认测试包含真实临时 Git 仓库、SQLite、并发控制、工单失败恢复及宿主契约测试。要运行真实 DSH 的端到端测试，先安装本版支持的官方 DSH CLI、npm、pnpm 以及 Git，然后设置：

```sh
DSH_TEST_BIN=/absolute/path/to/node_modules/@deepseek-ai/dsh/lib/bin.js \
DSH_TEST_ROLLING=1 node --test test/dsh-e2e.mjs
```

该测试在临时 `DSH_HOME` 中安装打包产物，使用隔离的 sdk profile 和本机回环 SSE 模型夹具，不读取生产凭据，实际运行 DSH SDK、子会话、Bash、Git、SQLite 和队长通知。预检核对安装包身份、CLI 版本及 `engines.dsh` 的 SemVer 范围，沿用宿主对预发布版本的兼容性语义。未设置 `DSH_TEST_BIN` 时 smoke 标为 NOT RUN；指定入口无效或版本不兼容时预检失败，smoke 不执行，均不算宿主验证通过。一次进程只覆盖该二进制对应的一个宿主版本，其余版本换 `DSH_TEST_BIN` 再跑；声明兼容范围不代表已测试整个范围。支持的版本矩阵由发布验收执行。可信 profile 命令的用例沿用 `examples/profile.patch.yml` 的 `requireApproval: false`，并检查派工、集成和队长通知；另有一个用例在同一设置下提交清单自带命令，确认运行停在待确认且命令没有执行。大用例是 18 张票、16 并发、慢任务未结束先补位，最后的依赖票会检查上游文件。测试用的无交互授权仅用于可销毁的本地 fixture。Windows 和 macOS 的真实 SDK 验证见「跨平台回归」；它不等同于原生桌面或商业模型验证。

真实 Web 面板验收使用 Chromium 和 Puppeteer Core。在上面的 `DSH_TEST_BIN` 之外，设置 `DSH_TEST_CHROME` 为 Chromium 的可执行文件路径，`DSH_TEST_PUPPETEER` 为本机已安装的 puppeteer-core 的 JS 入口，然后运行 `node --test test/web-panel.mjs`。可选 `DSH_TEST_TARBALL` 用于指定实际安装的归档。该测试启动临时 DSH Web，经过真实浏览器验收配置保存、重新打开、启动两张有依赖的工单及看板自动刷新。

## 当前范围

本版面向单机、单仓库和已有 spec/tickets 的 Git 开发与只读评审任务。独立终验可核对当前环境实际覆盖的交付行为，不把模拟平台或未执行的项目算作通过；代码工单在独立 worktree 中开发，自动命令按集成模式执行；只读工单（显式 `review` / `audit` / `explore` / `readonly` / `read-only`，或省略 `kind` 且未声明 `files` / `produces` / `verify` / `finalVerifier` 的 `reviewer` / `auditor` / `explorer`）在分离 HEAD 只读检出中受 10 项只读工具白名单（含 `web_search`、`web_fetch`）约束执行，不提交代码也不推进集成分支，自动持久化 `report.md` 产物（上限 64 KiB）并解锁下游；非终验 `verifier` 工单在无仓库改动并声明 `no_changes` 时同样可无 commit 完成并持久化 `report.md`。普通与只读 worker 结束时支持显式声明 `done` / `no_changes` / `failed` / `blocked`（显式填写非法值时 fail-closed 进入 `NEEDS_ATTENTION`），所有结束路径均将最终报告写入账本，看板与通知区分「验收未通过」（`REJECTED`）、「已受阻」（`BLOCKED`）与「执行异常」（`NEEDS_ATTENTION`）并直接展示原因摘要与完整报告，且三类状态的叶子工单既支持在 `dag_add` 上通过 `supersedes` / `supersede_reason` 声明并在集成后自动替代（带 `mode: "auto"` 审计与 `ticket_supersede_skipped` 降级保护），也保留看板手动替代（`supersede`）兜底，`dag_run` 与 `dag_add` 会对疑似误配的代码工单返回非阻塞 `warnings` 提醒，重试时只读/终验探针、`isolated: true` 与干净无提交 worktree 自动刷新基线至最新集成顶端。worker 默认使用宿主模型路由；工单可通过 Agent 模板指定角色说明和模型，也支持通过清单 `models` 或计划审查页「+ 添加并行模型」对同一任务做多模型并行执行并在下游汇总。已包含：配置全局统一、调度按顶层主会话隔离的并发配额（「每个会话最大并发 Worker 数量」与「每个会话该模板最大并发 Worker 数量」）；显式中文等待原因与实时占用展示；始终图形化的自适应团队协作图（支持 17+ 成员）；启动前确认（`requireApproval`，默认开启），在右侧栏审查计划，按模板或对勾选的模板批量修改模型与思考强度，按工单改派模板、单独覆写模型或添加并行模型实例，然后批准或放弃；无界面 SDK 首跑使用示例里的 `requireApproval: false`，只放行 profile 验收项，清单自带命令仍要在有右侧栏的 Web 或桌面里批准；每轮运行一个右侧栏标签「工单 · <runId>」，对话顶部的“查看工单”打开最新一轮；队长卡与成员显示名；运行完成后自动清理已集成的 worktree 和分支（`autoCleanup`）及手动的 `dag_cleanup`；用 `dag_add` 向已有运行追加工单。审查面板不能修改工单内容、依赖、验收项或单轮并发，并发由按主会话隔离的「每个会话最大并发 Worker 数量」与模板并发上限控制，工单计划变更需队长重新提交清单；支持在审查面板按单次运行覆盖「完成后交付」方式（`manual` / `pr` / `merge-ff`），并在运行完成卡展示交付状态（待合并 / 已合并 / Draft PR / Draft MR / 交付失败）与一键合并、一键创建 Draft PR / MR 按钮（GitHub 走 `gh`，局域网/自建 GitLab 走纯 `git push --push-option`）。同目录跨票工位池未包含。可先用上述 A/C/B 示例确定本机环境，再运行真实开发任务。

## 第三方素材

看板头像中的模型厂商图标（OpenAI/GPT、Claude、DeepSeek、Grok、Gemini、Qwen、Kimi、智谱 GLM）的路径数据内联在 `src/client.js` 中，来自 [lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)（npm 包 `@lobehub/icons-static-svg@1.102.0`），按 MIT 许可使用。各厂商图标是其商标，归各自所有者所有。

## 跨平台回归

GitHub Actions 在 Windows 和 macOS 上使用真实 DSH `0.2.2-rc.5` SDK 和本地模拟模型，对当前提交打出的同一份插件包执行冒烟与失败路径检查。不调用外部模型。16 worker 负载仍需 `DSH_TEST_ROLLING=1`，原生桌面和 Web 浏览器 E2E 单独跑。
