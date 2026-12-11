# Agent Teams 使用手册

使用 `/dag` 或与本插件配套的 `/auto-dag` 执行时，即使任务很小，实现、测试、独立验收和修复也要进 DAG。提交计划前可以用 `dag_preset_subagent` 作只读调查，只能读图文文件或搜索，不能运行命令或更改项目。调查结束后才提交计划；已提交过 DAG 的会话不再接受 DAG 外派工，新目标需要调查时请开新会话。普通开发对话不会被自动切换成 DAG。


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

**宿主配置。** 使用包含 `spawn`、agent、工作目录服务、持久化会话和 Session 查询的 profile，配置可用模型并授权本项目所需的文件与命令操作。测试验收命令在候选 worktree 中执行，依赖须在该环境可用。默认插件上限为 16，清单可设 1–32，实际受宿主 `maxActiveSubagents` 限制。桌面版使用独立的嵌入式宿主，先核对其版本。

## 运行进度

看板跟着对话走：队长对话发起 `dag_run` 后，对话顶部出现 **查看工单** 按钮，点它在右侧栏打开本对话最新一轮运行的标签页。对话里每次 `dag_run` 也会留下一张工单卡片，显示运行 ID、与看板一致的状态（待确认、运行中、已暂停、已取消、已完成或记录不可读取），以及当前快照里的工单数和负责成员；审批改派和追加工单在卡片重新读取后显示。读取失败时卡片标明旧快照，不把启动时的记录当成当前状态。卡片上的 **查看工单** 打开对应那一轮的标签；关掉右侧栏或重新打开会话后，卡片仍在原处。每轮运行有自己的标签，标题为“工单 · 运行 ID”，标签里只显示这一轮；再次打开同一轮会切回已有标签，新的一轮开始时会自动开一个新标签。依赖图排在工单列表前面，标签页内容可上下滚动。已派出的工单在依赖图节点、列表和详情卡上有 **查看对话** 按钮，点它打开该工单子会话的对话记录，查看实现过程。打开的标签页每 2 秒读取一次最新状态，对话顶部的“查看工单”入口每 5 秒检查一次是否有新运行；运行结束后放慢到每 30 秒一次。浏览器页面隐藏时暂停读取，重新显示时立即读一次。读取失败时保留上一次的内容并提示“数据可能已过期”，按指数退避重试，最长间隔 30 秒；运行记录返回 404 时停止自动刷新。也可点“刷新进度”。完成数按已合入本轮集成分支的工单计算。子会话刚提交、正在排队试合并或正在验收的工单仍计为进行中。

看板由几块面板组成：显示队长对话当前模型的队长卡；运行概况卡；按“进行中 / 等待 / 需要处理 / 已集成”分段的总进度；可收起、可筛选的工单列表；从左到右按依赖深度排列的工单依赖图。工单行、依赖图节点和详情卡用成员显示名（按成员颜色）标出负责人，而不是预设 ID：优先用预设的显示名，内置预设未存显示名时用内置中文名（架构 / 修复 / 实现者 / 前端 / 文书 / 验收员），都没有时显示预设 ID，未指定预设的工单显示“默认成员”。节点悬停可看到标题、状态、阶段和模型。点击节点可固定查看该工单的上游、下游、负责成员与模型，以及“工作树 → 启动 → 执行 → 回执 → 试合并 → 验收 → 集成 → 清理”阶段条（最后一步按该工单的清理结果显示已完成或已跳过，悬停可见跳过原因）；它的整条上下游链路会高亮，其余节点变暗。再次点击取消固定。未固定时，详情默认显示最需要关注的工单。

例如 A、C 同时开发、B 依赖两者时，先能看到 B 在等哪些上游；A 先合入，B 仍等 C。C 也合入后，B 才从当前集成提交开工。轮到验收时可查看当前检查 ID 及命令序号；遇到冲突或命令失败，可在工单中查看诊断，再回到原队长会话处理。

运行概况卡显示 **累计用时**：运行中每秒走动（页面本地计时，不增加读取请求），暂停、完成或取消后冻结，已暂停时标出“已暂停”。口径：从批准（无需批准时从启动）算起，不含待确认阶段（此时不显示）、暂停时间和完成后等待追加的时间；包含等待处理的时间，并在“用时分解”中单独列出。分解还列出工单工作合计、集成排队、验收、验收命令次数和冲突次数，账本无法得出的项显示“—”。工单列表每行的“执行信息”里有该工单的工作、排队、验收时长和尝试次数。

运行历史按 profile 保存索引。旧版创建的运行在原队长会话重新接管后出现在看板。宿主重启后，历史记录显示最后持久化的状态；打开看板只读取数据，不会自动恢复派工。

在「执行前计划审查 → 成员与模型」打开模型下拉框，可按模型或提供商的名称/ID 搜索。勾选多个成员后可使用同一个搜索框样式批量改模型，选中选项不会启动工单。

模型列表由宿主按 provider 并行读取并缓存 45 秒（读取失败只缓存 5 秒），单个 provider 超过 8 秒未响应就记入 `failures`，不影响其他 provider；确认并启动时会重新校验所选模型。页面读取超过 12 秒会提示超时，点“重试”重新读取。

## 图形配置面板

**插件 → 已安装 → dsh-agent-teams** 详情页是专门配置 Agent 预设的页面：最大 Agent 数量、启动前确认、预设列表，以及每个预设的模型、备选模型、推理强度和同时运行上限。已保存的预设显示为一行一个的列表，点“编辑”才展开该项，保存或丢弃修改后收起；点该组件的 **配置** 可以编辑下表全部设置，包括验收超时和验收命令。两处读写同一份 profile 配置。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| 最大 Agent 数量（并发工单数） | 16（可设 1–32） | 所有运行合计同时派发的工单 Agent 数，单次运行还受清单的 `max_workers` 和宿主容量约束 |
| 验收超时 | 120 秒 | 单条验收命令的时限；在配置文件中以毫秒保存为 `checkTimeoutMs` |
| 验收项 | 空 | 为每个 ID 填入可执行程序和参数，工单用 `verify` 引用。同一个 ID 可以依次执行多条命令 |
| 预设 Agent | 按工单需要多难的判断分三档，内置预设都不指定模型：高档 `architect`（架构：先定下游共用的接口、骨架与共享注册点）、`debugger`（修复：复现、定位根因、最小修复加回归测试；自动追加的 `fix-*` 工单也用它）；普通档 `implementer`（实现者，也负责给已有代码补测试）、`frontend`（前端）、`verifier`（验收员，同时运行上限 1，每项按 VERIFIED / PARTIAL / MISSING / NOT RUN 如实记录）；便宜档 `scribe`（文书：文档、注释、配置，以及照上游产出做的机械登记） | 每个预设有显示名、简介、角色说明、模型和推理强度，简介里写着建议的模型档位。模型与推理强度从宿主已配置的 provider 模型目录中选择，选“宿主默认”则沿用宿主路由。“同时运行上限”限制用该预设的工单最多同时跑几个，0 表示不单独限制。工单用 `agent` 引用预设 ID。所有 worker 共用的工程规则（改动尽量小、照仓库写法、只改声明的 `files`、修根因不放宽测试、只报告实际跑过的结果、同一问题失败 3 次就停下报告）写在 worker 公共提示词里，不在预设里重复 |
| `requireApproval` | 开启 | 配置页“启动前需要我确认”。开启时新运行先停在待确认。无界面示例把它设为 `false`，只立即放行 profile 里的验收项；清单自带 `checks` 仍须人工批准。实时生效 |
| `autoCleanup` | 开启 | 运行完成后自动删除已集成工单的 worktree 和分支，见下文“清理”。实时生效 |
| `maxAppendedTickets` | 20 | 单轮运行经 `dag_add` 累计最多追加的工单数，见下文“追加工单”。实时生效 |
| `trackerWriteback` | `off` | 从 GitHub 导入的工单集成后，是否在对应 issue 下评论（`comment`）或评论并关闭（`close`），见“从 spec 和工单导入”。实时生效 |
| `reviewOnComplete` | 关闭 | 配置页“完成后审查一轮”。一轮运行首次全部集成时，“运行完成”通知要求队长用 `code-review` 审查集成分支，并把要修的发现用 `dag_add` 追加为修复工单；修复集成后的完成通知会说明不再重复审查。实时生效 |
| `integrationMode` | `end` | 配置页“集成模式”。可选并已实现 `each`、`end`、`worker`、`worker-end`、`train`。见下文“集成模式” |
| `selectChecksByFiles` | 开启 | 配置页“按改动文件选验收命令”。打开时试合并后只运行负责文件与改动文件有交集的验收命令，见下文“集成模式” |
| `checkMeta` | 空 | 每个验收 ID 的元数据：`files`（负责的文件 glob 列表）和 `fast`（是否快测试）。只能在配置文件中编辑 |
| `maxFinalRepairs` | 2 | 只用于 `end`、`worker-end`：最终全量失败时一轮运行最多自动追加几张修复工单（0–10），超过后暂停运行。只能在配置文件中编辑 |
| `trainSize` | 4 | 只用于 `train`：一趟合并列车最多同时验收几张已提交的工单（2–16）。配置页选 B 合并列车时显示“合并列车长度” |

预设保存在配置键 `agents` 中。profile 一旦保存了自己的预设，就以保存的这一组为准，内置预设可以修改或删除，“补入内置预设”可以把缺少的内置项加回来。角色说明会写进工单提示词，只约束模型行为，不做文件范围检查；真正的把关仍是验收命令。冻结分两个时点：`dag_run` 时，所用预设的角色说明和模型按当时的配置冻结进这轮运行的清单；开启启动前确认时，用户点 **确认并启动** 的那一刻，插件再按当时的配置重新解析每张工单负责人的预设（取其角色说明），并把用户在审查面板上选定的模型和推理强度一起冻结进各工单的定义。计划中的预设若在这期间已从配置删除，仍沿用 `dag_run` 时冻结的那份。批准后再修改预设，只影响新的运行。同一 `runId` 在预设修改后重新提交，会因清单不同而被拒绝；用原清单重新提交（包括批准之后）则返回已有运行。同时运行上限例外：它和最大 Agent 数量一样实时生效，保存后立即用于后续派工，不中断已在运行的工单；某个预设满额时，只暂缓它的工单，其他就绪工单照常派发。

例如，可以添加一个名为 `git-check` 的验收项，将程序设为 `git`，参数分别设为 `diff`、`--check`、`HEAD^`、`HEAD`。程序和参数由 Git 候选工作树中的进程直接执行。请确认设置中的命令是你愿意在该仓库运行的。

用 `node --check` 做语法验收时要注意 Node 版本：对没有 `"type": "module"` 的 `.js` 文件，Node 22 遇到 ESM 语法错误时 `--check` 仍以 0 退出（不会判失败），Node 24 才以 1 退出。要在各版本上都可靠，请检查 `.mjs` 文件，或在 `package.json` 里声明 `"type": "module"`。

要配足 16 个并发，请同时在 **插件 → 子智能体 → 运行限制** 核对“子智能体并行数量上限”。插件表单只编辑本插件的字段。表单的修改在点击保存时写入当前 DSH profile。调低并发后，在途 worker 可以完成，后续工单等待容量。已打开的运行继续用原验收命令；新运行使用更新后的命令。宿主冷启动恢复旧运行时，若之前使用的命令已被修改，先恢复该组命令再继续。超时修改用于下一批开始的验收。

## 集成模式

默认是 A+F：`integrationMode: end` 加 `selectChecksByFiles: true`。每张工单试合并后只跑与改动文件相关的快验收，慢验收在全部工单集成后统一跑一次。选它的依据是 plane-bench 的真实 AI 对比（每种 1 轮）：集成通道占用 A+F 32 秒、A+E+F 40 秒、B 4 分钟，冲突在试合并时立即发现；A+E+F 先跑 worker 侧验收再试合并，7 次冲突白跑了 3 分 35 秒。代价是只有慢验收能发现的错误要到最终全量才暴露，由自动追加的修复工单修。慢验收经常失败的项目，可在配置页改回 `each` 或 `train`。

队长写清单时要为工单 `verify` 用到的每个验收 ID 写 `check_meta`：快验收（单元测试、lint、类型检查）标 `fast: true`，慢验收（端到端、soak、长基准）标 `fast: false`；`files` 宜宽不宜窄，匹配不到改动文件的命令会被跳过。一条都没标 `fast` 时，`end` 类模式的集成通道跑全部验收，不会出现不验收就集成的情况，这一轮的速度也就退回到 `each`。默认模式下队长提示词会写明这些要求。


`integrationMode`、`selectChecksByFiles`、`checkMeta`（`end`、`worker-end` 下还有 `maxFinalRepairs`，清单写法 `max_final_repairs`；`train` 下还有 `trainSize`，清单写法 `train_size`）在 `dag_run` 时冻结进这轮运行的清单，运行中途修改配置不影响它，`dag_add` 追加的工单也沿用冻结的那一份。清单也可以自己带：`"integration": {"mode": "each", "select_checks_by_files": true}` 和 `"check_meta": {"<验收 ID>": {"files": ["src/**"], "fast": true}}`，逐字段覆盖 profile 设置；`check_meta` 只能写工单 `verify` 用到的 ID。`integration` 只在模式不是 `each` 或打开了按文件选测试时写入（默认 A+F 下总会写入），`check_meta` 只在有非默认条目时写入；`each` 且关闭按文件选测试的 profile 生成的清单与 0.15 之前完全一致，没有 `integration` 字段的旧运行仍按 `each` 处理。同一 `runId` 在这些配置修改后重新提交，会因清单不同被拒绝，与预设的规则相同。

- **`each`**：每张工单试合并后跑完整的累计验收。0.15.2 及以前的默认。
- **按改动文件选测试（`selectChecksByFiles`）**：试合并后用 `git diff --name-only` 求出候选相对集成 tip 改了哪些文件。声明了 `files` 的验收命令只在有改动文件匹配其任一 glob 时运行；没有声明 `files` 的命令总是运行。所有命令都声明了 `files`、又有改动文件不被任何命令认领时，全部运行（全量兜底）；算不出改动文件时也全部运行。每次选择写一条 `checks_selected` 账本事件（运行、跳过的 ID 和兜底原因），看板的用时统计和 `benchmarks/report.mjs` 都会计入跳过次数。glob 支持 `**`、`*`、`?`、`{a,b}`，路径分隔符为 `/`，不带 `/` 的 glob 只匹配仓库根目录下的文件。单条 glob 最长 200 个字符，匹配用不回溯的实现，耗时只随路径长度和 glob 长度线性增长，所以 `*`、`**` 的个数不限，任何 glob 都不会卡住主线程。
- **`end`（A 先合并、最后测，默认）**：集成通道试合并后只跑 `checkMeta` 中 `fast: true` 的验收命令（开启按文件选测试时再按改动文件过滤）；清单里一条快验收都没有时跑全部累计验收。全部工单集成后，插件在一个临时的分离工作树（`<工作树根>/probes/`，带插件归属标记，用完只删自己的干净目录）里对集成 tip 跑一次全部累计验收（不按文件过滤）；通过才发“运行完成”。失败时按 `git rev-list --first-parent` 的合并点二分，只重跑失败的验收 ID，找到第一个失败的合并点，对合入它的工单自动追加修复工单 `fix-<工单>-<n>`（验收为原工单验收加失败的 ID；负责人是 `debugger` 预设，本轮已批准的工单里有 `debugger` 时沿用你给它选的模型，选的是宿主默认就用宿主默认；profile 没有 `debugger` 预设或它配置有误时，负责人同原工单；提示词带失败输出末尾），并通知队长；修复集成后再跑一次最终全量。自动修复超过 `maxFinalRepairs`、或定位不到工单时，运行暂停并给出诊断，队长可以 `dag_add` 修复工单后 `dag_resume`。宿主重启或恢复后，没跑完的最终全量会重新执行；`dag_cancel` 会中止正在跑的最终全量。账本事件：`final_verify_started`、`check_finished`（stage 为 `final`/`bisect`）、`bisect_step`、`final_verify_failed`、`final_verified`。
- **`worker`（E 验收在 worker 侧）**：“worker 侧”指插件在 worker 提交的那个 commit 上、离开串行集成通道执行验收，不是让 worker 自己报告——worker 自己报告的结果仍然不算数（见“工单与控制工具”）。工单提交后，插件立即在一个临时的分离工作树（`probes/`，同 `end`）里检出这次提交，跑累计验收（本工单加已集成工单的 `verify`；开启按文件选测试时，按“提交已包含的集成 tip（没有则用冻结基线）→ 提交”的改动文件过滤）。多张工单的 worker 侧验收并行，同时最多跑本轮并发数（`max_workers` / 批准时的并发）个，不占 worker 名额。结果写进账本事件 `worker_verify_finished`（命令事件 `check_finished` 的 stage 为 `worker`，记在该工单上），宿主重启后直接复用。失败时把工单退回原 worker 在原工作树续做，提示词带失败的验收 ID 和输出末尾（事件 `check_requeued`，与冲突退回分开计数，上限同 `maxConflictRetries`），超过上限进入“需要处理”。集成通道只接收 worker 侧对当前提交已通过的工单：试合并后跑 fast 验收（按文件选测试时再过滤）；worker 侧验收时的集成 tip 就是当前 tip 时不再跑慢验收，否则补跑全部累计验收（事件 `reverify`，按 tip..候选 的改动文件过滤）。worker 提示词会说明插件会在提交后立即跑这些验收，并要求提交前合入最新集成分支——这样 worker 侧验收覆盖的才是当前 tip，集成时不必补跑。
- **`worker-end`（A+E 验收在 worker 侧、最后全量）**：worker 侧验收同 `worker`；集成通道只做试合并和 fast 验收，从不补跑；全部集成后按 `end` 的规则跑一次最终全量（失败二分、自动追加修复工单、`maxFinalRepairs`）。再打开按文件选测试即 A+E+F。
- **`train`（B 合并列车）**：集成通道按工单最近一次进入“等待集成”的先后（账本 `submitted` 事件，先进先出）取最多 `trainSize` 张，在一个候选工作树里依次 `merge --no-ff`，每张生成一个二父合并（父为上一个合并或集成 tip、该工单提交）；某张冲突就中止这次合并、跳过它，其余继续合并，冲突的工单在本趟结束后像 `each` 一样退回原 worker。然后在最后一个合并上跑一次累计验收（列车内工单加已集成工单的 `verify`；按文件选测试时按 tip..最后一个合并 过滤），命令事件 `check_finished` 记在运行上、stage 为 `train`。通过就按顺序逐张发布，每张都是普通的单张发布（发布意图 + 比较并交换集成分支），崩溃恢复与 `each` 相同。失败时在列车内二分（只重跑失败的验收 ID），找到第一个失败的合并：它之前已确认通过的工单照常发布，出错的工单退回原 worker 续做（提示词带失败的验收和输出末尾，事件 `check_requeued`，上限 `maxConflictRetries`，超过进入“需要处理”），其后的工单保持“等待集成”进入下一趟。列车只有一张时与 `each` 等价。账本事件：`train_started`、`train_bisect_step`、`train_failed`、`train_passed`。只有 `train` 改变集成顺序，其他模式仍按工单顺序取下一张。

看板运行概况和计划审查显示这轮运行冻结的集成模式；`end`、`worker-end` 下最终全量和二分进行时，运行概况多一行进度（如“最终验收（全量） · slow 2/3”）；worker 类模式下工单行显示“worker 侧验收中 · slow 1/2”“worker 侧验收失败：slow”或“worker 侧验收已通过，等待集成”；`train` 下列车进行时运行概况多一行“列车 3 张 · slow 1/2”（二分时为“列车 3 张 · 验收失败，列车内二分 第 1 步 · slow 1/1”，发布时为“逐张发布 1/3”）。设计与对比方法见 `docs/integration-modes-plan.md`、`docs/integration-modes-impl.md` 和 `benchmarks/README.md`。

## 工单与控制工具

清单字段为 `spec_id`、`base_ref`、`max_workers`、`tickets[]`，可选清单级 `checks`。工单至少需要 `id` 和 `title`。建议显式填写 `prompt`、`acceptance`、`depends_on`，可选 `verify`、`files`、`produces`、`consumes`、`agent`、`source`（由 `dag_import` 填写的工单来源）和清单级 `external_inputs`。导入时校验重复、未知依赖、环、验收项、预设 Agent 及已声明产物关系。

**预计修改的文件（可选）。** 工单的 `files` 写这张工单预计会改的文件，用仓库相对路径或 glob（语法同 `check_meta.files`），例如 `["src/systems/player.js", "tests/player.test.mjs"]`。不能以 `/` 开头，不能含 `..`、`.` 或空的路径段。两张工单之间没有直接或间接依赖、可能同时运行，而 `files` 又有重叠时，`dag_run`、`dag_add`、`dag_status` 的结果会在 `fileOverlaps` 里列出这一对工单和重叠的文件，计划审查也会多一块 **文件重叠提醒**。这只是提醒，不会拒绝计划或阻止启动：同一文件的不同位置往往能自动合并，是否改拆法、加依赖由队长和你决定。常见的解法是把多张工单都要追加条目的共享文件（注册表、入口、路由表、配置列表）交给一张单独的工单，让它依赖那几张工单。已集成或已取消的工单不再参与比较。两个 glob 之间按字面前缀、后缀判断能否命中同一文件，可能多报，不会漏报。工单提交时，插件用 Git 计算这张提交自己改了哪些文件（从它和集成分支的合并基点算起，解决冲突时合入的其他工单的文件不算），不在 `files` 里的记为 `files_undeclared` 事件，在 `dag_status` 的工单 `undeclaredFiles` 和看板工单详情里显示，同样不影响集成，也不通知队长。没写 `files` 的工单不参与这两项检查，清单 JSON 与之前完全一致。

**验收（可选）。** 每张工单的 `verify` 可以留空或不写，表示这张工单没有本票专属的验收命令：它的候选仍会执行本轮已集成工单的累计回归检查（按 ID 去重），通过后试合并干净、复核候选即集成，适合文档这类没有本票命令能检查的工作。写了 `verify` 时，ID 可以来自两处：

- **插件配置里的验收项**：你在配置页登记，不需要额外确认。
- **队长写进清单的 `checks`**：形如 `"checks": {"py-test": [["uv", "run", "pytest", "-q"]]}`，ID 不能与配置里的重名。这些命令要你在右侧栏计划审查的 **验收命令** 区块里看过并批准后才会执行；因此只要清单带了 `checks`，即使关闭了“启动前需要我确认”（`requireApproval: false`），这轮运行也会先停在待确认，不会派工，也不会执行这些命令。区块列出清单写的全部命令，包括尚无工单引用、批准后可供追加工单使用的命令；命令按参数边界显示，空参数、含空格的参数和控制字符以带引号的转义形式呈现。每个清单最多 20 个 ID，每个 ID 最多 10 条命令，单个参数最长 4096 字符。

  **没有批准入口时。** SDK 会话没有右侧栏，也没有其他批准入口，`dag_resume` 不能启动待确认的运行。关掉普通审批开关不会放行清单自带命令。这时只有两条可操作的路：把同一条命令登记进 profile 的验收项（写入配置就是批准），并从清单里去掉 `checks`；或者改在 Web 或桌面里打开发起该运行的队长对话，打开右侧栏「工单 · <runId>」，核对 **验收命令** 后点 **确认并启动**。

验收命令由插件在候选工作树中执行，worker 自己报告的结果不算数。这一层防的是“声称测试通过”和“换成一条什么都不查的命令”，不是权限边界：worker 本身就能执行 shell 命令。

| 工具 | 入参 | 行为 |
| --- | --- | --- |
| `dag_run` | `manifest`、可选 `runId` | 清单可传 JSON 对象或 JSON 字符串。默认 ID 由原队长会话和 spec ID 派生。同一 ID、同一清单重复提交会返回已有运行 |
| `dag_status` | `runId` | 返回各票状态、执行代次、工作目录、分支、基线、成果 SHA、落地 SHA、待投递通知、阻塞原因，以及 `halted`（本进程内存里记着停住原因时为 true；mode 仍为 active 说明 hold 没写进账本） |
| `dag_pause` | `runId` | 暂停新工单和新的发布动作；在途 worker 可以提交成果 |
| `dag_resume` | `runId` | 核对发布记录和真实 Git 后继续就绪队列 |
| `dag_retry` | `runId, id`，可选 `isolated` | 对指定阻塞工单核对旧现场，接回带当前代次完成标记的新提交（包括队长解决冲突后的提交），否则启动新尝试。无法确认旧 worker 退出时可显式选择 `isolated: true` |
| `dag_stop` | `runId, id` | 只停止指定运行中工单，先撤销该代次授权再请求宿主停止；整轮保持运行，其他工单继续。停止确认后可原地重试，未确认时须提供退出证据或选择隔离重试 |
| `dag_cancel` | `runId` | 终止运行、请求停止已知 worker 和验收进程、保留证据，并对已发出的 Git 发布做对账。取消一落盘就发停止信号，对账失败也不例外：错误写入 `reconcileError` 和 `diagnostic` 并通知队长，未决意图保留在 `pendingPublications`，工单保持 `PUBLISHING`。取消后的 run 为终态。可重复调用：再次发出停止信号并重试对账，目标分支已是候选提交则记为已集成，仍是旧提交则放弃发布，都不是则继续保留 |
| `dag_cleanup` | `runId` | 手动删除该轮已集成工单的 worktree 和分支（包括已结束的运行），返回每张工单的结果。重复调用无害，见下文“清理” |
| `dag_add` | `runId, tickets` | 向已有运行追加工单，`tickets` 为工单数组或其 JSON 字符串。无需再次人工确认，但同样要通过验收，见下文“追加工单” |
| `dag_import` | `spec`，可选 `repo` | 只读：把 GitHub issue 或本地 `.scratch` 中的 spec 和工单转成清单草稿，并给出 `dependencyMode`，见下文“从 spec 和工单导入” |
| `dag_template` | `template, spec_id, goal`；重构另需 `batches` | 只生成分阶段的 DAG 清单草稿，不创建运行、不派工 |

这些工具限定给原顶层队长。

### 可选的分阶段模板

| 在队长会话中输入 | 展开的工单 |
| --- | --- |
| `/dag template feature 给登录页加记住我` | 设计 → 实现 → 验收 → 审查 |
| `/dag template fix 修复断线后无法登录` | 复现 → 修复 → 回归 |
| `/dag template refactor 拆分登录验证与会话存储` | 行为基线 → 1–8 个有序修改批次 → 全量验证 |

普通的 `/dag <目标>` 不自动套模板；已经从 spec 导入的工单和依赖也不会被模板替换。只想看草稿时，可以让队长调用 `dag_template` 而不调用 `dag_run`。队长检查仓库后填写基线分支、项目自己的检查和可选模型预设；重构的 `batches` 是按顺序传入的具体改动范围。模板本身不带验收命令，也不会为项目假设测试工具。

提交草稿后仍走普通 `dag_run`：默认在右侧栏确认计划后开始；关闭普通审批且清单没有新增命令的无界面配置按原规则运行。每阶段是一张普通工单，上一阶段集成后才派下一阶段。阶段记录随提交保存在 `.agent-teams/<spec_id>/<stage>.md`，下游工作树可直接读取。功能模板的“审查”是一张审查工单，不等同于需要所有者批准的最终审查门。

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

### 整轮阻塞诊断

运行侧栏会在已无其他可推进工单时列出阻塞根因、最新失败检查（有账本记录时）及受影响的下游。验收排队、重试冷却、并发限制、预算和最终签收分别显示；不把它们说成卡死。没有明确根因、但仍有 worker 在运行且至少五分钟未观测到真实进展时，才显示「疑似停滞」。刷新看板和普通消息不算进展。

同一运行的相同根因只给原队长发送一次持久提醒；过时、已恢复的提醒不会补发。这个版本不推断宿主工具授权状态，不自动重试、停止、改依赖或代为审批。可以从诊断卡打开相关工单查看状态。

### 工单交接报告

worker 的完成回复会在 Git 完成提交通过核对后，与 `SUBMITTED` 状态一起写入 SQLite 的 `worker_report` 事件。报告绑定运行、工单、执行代次、子会话及实际提交 SHA；过期 lease、错误代次或子会话不能保存报告。报告是成员自述，不能替代 Git 完成标记，也不能替代插件独立运行的验收。

报告可使用普通文本，或一个 JSON 对象：`summary` 为字符串，`changes`、`tests`、`risks`、`nextSteps` 为字符串数组。完整报告最多保留 4096 个字符；JSON 格式错误时保留有界原文，旧 worker 没有报告也可以正常完成。状态与只读看板展示本次提交报告及最多两份历史报告，工单详情可展开查看来源和文本。

新 worker 可以收到直接上游已集成、且提交身份仍匹配的报告。重试时可以收到最多两份旧尝试报告，明确标记为历史。提示词内每份正文最多 1400 个字符，最多六份，整段交接上下文最多 12000 个字符；省略数与截断标志会一并给出。交接内容标为不可信资料，要求对照当前 worktree 核实；历史报告不会作为本次成果。报告保存在本轮账本中，不创建跨项目的永久记忆。

### 工单之间的异步问答

运行侧栏的工单进度里，依赖图下方是「团队协作」。方向箭头只表示仍待回复的问题，答复后撤掉对应箭头；结束的成员节点和收发记录仍保留。点队长或成员节点查看本人的收发记录，再点同一节点收起。窄侧栏或较大的团队使用紧凑的成员选择器，重试前的历史执行仍可单独查看。记录区分「已回复 · 待送达」「已回复 · 已送达」和「已回复 · 未送达」。

协作区不展示验收流水。如果一次验收失败确实卡住整轮，进度顶部会指出未通过的检查和受影响的工单数，点「定位工单」查看原因。仍有其他工单能推进时，不显示整轮验收阻塞提示。

批准后的运行提供三个额外工具，原队长和仍持有当前工单的 worker 可以使用。普通子代理、旧 worker、其他运行的成员不能借此访问工单消息。

| 工具 | 入参 | 行为 |
| --- | --- | --- |
| `dag_ask` | `to, requestKey, question`，可选 `runId, ttlMs` | `to` 为 `captain` 或本轮正在运行的工单 ID；立即返回线程。相同调用者、相同 `requestKey` 和内容重复调用返回原线程 |
| `dag_reply` | `id, answer`，可选 `runId` | 仅原收件队长或原收件 worker attempt 可答复；相同答案重复调用幂等，冲突答案被拒绝 |
| `dag_mailbox` | 可选 `runId, id, offset, limit` | 工人只能查看自己本次执行参与的线程；队长可查看本轮全部线程。默认每页 20 条，最多 50 条；传 `id` 查看完整记录 |

队长必须传 `runId`；worker 可省略，由会话和账本确定，不信任模型传入的身份、路径或 lease。例如 worker 调用 `dag_ask({to: "captain", requestKey: "confirm-api-shape", question: "返回值应保留旧字段吗？"})` 后，队长收到线程 ID，使用 `dag_reply({runId: "…", id: "…", answer: "…"})` 回答。问题和答案每条上限 4,000 字符；默认 15 分钟过期，`ttlMs` 可设 1 秒到 1 小时；每轮同时最多 256 个未终结线程（待回复，或已回复但答案尚未投递完成的线程）；已回答并投递完成、已过期或已关闭的历史线程不计入上限，仍可通过 `dag_mailbox` 查看。每个 worker attempt 同时最多参与 8 个未决请求（包括待投递答案）。超限直接报错，不默默丢弃。

请求、答复和投递记录保存在 SQLite 中，先落盘再投递；每次投递有固定 ID，宿主入箱记录去重，刷新会话成功且授权仍有效后才确认。消息只送给仍驻留并持有原 attempt、child 和 lease 的 worker，运行中的 worker 在下一步接收；不会恢复冷 worker 或把旧消息转给新 attempt。队长离线时可保留待投递记录，但双方任一 worker 执行结束、运行取消或请求过期后就停止投递。重启时原 RUNNING 工单进入既有恢复流程，其旧线程保留为历史，不自动续投。`dag_status` 和只读看板的工单详情显示有界的问答摘要，完整问题和答复通过 `dag_mailbox` 查询。

这是异步协作：工具不等待答案、不挂起工单、不释放并发名额，也不保证已结束的 worker 会再收到答复。发问后继续可独立完成的工作；关键答案未到时报告阻塞，不循环轮询或宣告成功。收件文本明确标作不可信协作数据，只供参考，不能修改原工单的任务、权限或验收要求。

## 从 spec 和工单导入（`dag_import`）

> 用 `import_from` 启动时，运行账本固定父 spec 原文（UTF-8 64 KiB 上限；超过时不再导入失败，而是按字符边界截断到上限以内，正文末尾写明“已截断、保留了多少字节”，同时 `dag_import` 的 `warnings` 给出原始大小，建议拆分 spec 或把细节写进工单提示词）、来源、SHA-256 和抓取时间。worker 首次执行和重试均使用这份快照；修改源需求后要启用新 run ID，不覆盖旧运行。已有运行及无父 spec 的清单不受影响。

插件可以直接读取 `/to-spec` 和 `/to-tickets` 发布的 spec 和工单，生成一份 `dag_run` 清单草稿。这一步只读：不启动运行，不写 GitHub，也不改文件。

| 来源 | spec | 工单 | 依赖 |
| --- | --- | --- | --- |
| GitHub | 父 issue（`#1`、`1` 或 issue URL，可用 `repo` 指定 `owner/name`） | 父 issue 的 sub-issues；仓库不支持 sub-issues 时，取正文以 `Part of #1` 开头的 issue | GitHub 原生依赖（blocked-by），以及正文中的 `Blocked by: #n` 行或 `######### Dashboard event cursors

The selected run's board checks a bounded ledger cursor between full refreshes. A changed or invalid cursor triggers an authoritative snapshot; the full-refresh fallback also covers volatile host phases. Events are authenticated and include IDs, types and timing, not report bodies or diagnostic text. Ticket details identify check-capacity waits, budget holds, unconfirmed stops and unanswered questions when evidence is available. This first version uses cursor polling, not Server-Sent Events.

## Global verification capacity

Set profile `maxConcurrentChecks` (1–32, default 4) to limit automated check batches across all runs in that Harness process. This is independent of model workers. The lane, probes, final verification and bisection use one FIFO pool; queue wait is not part of the per-command timeout. Cancelled queued checks do not start, and active work retains its slot until the check runner settles.

## Optional final acceptance review

Set `review_gate: true` (or `{mode: 'owner'}`) on the run. After all integration and applicable checks pass, the dashboard displays the exact commit and requirement hash. The authenticated owner can accept that candidate or request changes with findings; worker/captain tools cannot submit the decision. Add fixes through the existing ticket path. A changed commit or plan requires a fresh review, and restarting does not clear the waiting state. This is a final owner gate, not an automatic AI reviewer or GitHub approval rule.

## Optional budget admission

Set `budget: {capMicros, perAttemptMicros}` on a run to reserve USD micros before claiming a worker and recheck before launch. This blocks new attempts, not verification or publishing already submitted work. Reservations survive restart. Missing cost never frees a reservation. Once an attempt has stopped and the captain has verified the actual charge, `dag_budget_settle({ runId, id, attempt, actualMicros, reason })` records it and releases any unused reservation. Later priced usage can still increase the observed total. This is admission control, not a guarantee that the provider invoice cannot exceed the cap.

## Observed request usage

`dag_usage({runId, id?, offset?, limit?})` reads the captain's host-observed per-request ledger. A settled DSH assistant-stream event is keyed by child session and durable event sequence, including failed attempts if the host reports them. The ledger records token buckets and the selected route at request start; missing observations remain unknown and cannot alter ticket state. It does not backfill old sessions and is not the provider bill.

Optional `usage_prices: {version, routes}` pins the run's price table. Each route names `provider`, `model`, and an integer USD micros per million tokens for each of `inputTokens`, `outputTokens`, `cacheReadTokens`, and `cacheWriteTokens`. A failure or fallback uses its own observed route. Usage with missing price or incomplete billable counters is unpriced. A priced subtotal is not necessarily the whole cost.

## Explicit upstream inputs

A ticket may set `context_inputs: { max_chars: 6000, inputs: [{ ticketId: 'A', kind: 'summary' }] }`. The supported kinds are `summary`, `report`, and `artifact` (with `name` also listed in `consumes`). Only direct dependencies may be selected. The list order, not worker completion order, determines the budget. Missing inputs and truncated reports are explicit; artifact content is retrieved by hash-checked reference via `dag_artifact`. The run ledger records the prepared context digest and source attempt, commits and hashes, not a duplicate of the injected text. Omitting the rule preserves legacy automatic handoffs.

## 已验证的工单产物

工单如果声明了 `produces`，可以把证据文件写入 worker 提示提供的当前 attempt 收件目录，并在结构化完成报告中加上 `artifacts: [{name, file}]`。名称必须在 `produces` 中；文件名必须是单层文件名，每次最多 4 个文件，每个不超过 1 MiB，支持 Markdown、纯文本、JSON、PNG 和 JPEG。不要登记秘密或凭据。

协调器核对 Git 完成提交后才读取文件，将内容和 SHA-256 随同该次提交记录持久化。只有当前已经集成的尝试可供读取。队长可用 `dag_artifact` 取得校验后的本地文件路径；worker 只能取得直接依赖中由自身 `consumes` 声明的产物。审核证据不代替验收命令，且不随 worktree 清理丢失。

## Blocked by` 段落 |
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

- `declared`：跟踪器给出了依赖。队长原样保留工单和 `depends_on`，只补 `verify`、`agent` 和清单 `checks`。觉得某条依赖不对时，向用户报告，不自行修改。
- `none`：有工单，但没有任何依赖声明。队长保留工单，自己推断 `depends_on`，并把每条推断出的依赖的理由写进下游工单的 `prompt`，方便在计划审查里核对。
- `no-tickets`：只有 spec。队长自己拆票并推断依赖，同样写明理由。

依赖的边界情况：

- 已关闭的 issue，以及 `Status` 为 done、resolved、closed 等的本地工单，会被跳过，并列在 `skipped` 中。
- 指向已关闭 issue 的依赖视为已满足。
- 指向 spec 之外、仍未关闭的 issue 的依赖直接报错，插件不猜测。

用户消息里提到 spec、issue 或 `.scratch` 路径时，队长提示词要求先调用 `dag_import`。之后照常走 `dag_run`、右侧栏审查和批准。

**回写 GitHub（`trackerWriteback`，默认关闭）。** 配置项“集成后回写 GitHub 工单”有三档：`off`（不回写）、`comment`（评论）、`close`（评论并关闭）。开启后，一张从 GitHub 导入的工单集成到本轮集成分支时，插件用 `gh issue comment` 在对应 issue 下写明运行 ID、集成分支和落地提交；选 `close` 时再执行 `gh issue close`。

- 每张工单只回写一次。
- 失败时只在账本中记录 `writeback_failed` 事件，不阻塞运行，也不自动重试。
- 本地工单不回写。
- 集成分支此时还没有合入默认分支。选 `close` 前，请确认提前关闭 issue 符合你的流程。

**怎么触发。** 用 `/dag <目标>`（或模板 `/dag template feature|fix|refactor <目标>`）明确请求运行；消息以 `/dag` 开头时，插件会为当前顶层会话注入内置的完整队长编排规程（替代单独的 `auto-dag` 技能），工单 worker 不会收到它。默认不让队长临时编写插件自动验收命令（`checks` / `verify`，仅在用户明确要求时才配置），而是对代码或行为改动默认在 DAG 末尾安排 1 张独立的 `verifier` 验收工单做真实候选验收；普通对话仍可按用户明确的执行意图调用 `dag_run`，但只提到 “Agent Teams”、询问用法、要求仅预览或明确拒绝都不算授权。只看计划时先给草稿，不提交运行。

**启动前确认（默认开启）。** 配置项 `requireApproval`（配置页“启动前需要我确认”）开启时，`dag_run` 只创建一轮“待确认”的运行，不派出任何工单，对话右侧栏随即显示 **执行前计划审查**：自上而下是步骤条、队长卡、**成员与模型**、**任务与依赖**、**验收命令** 和依赖图，操作按钮固定在底部。**验收命令** 区块逐条列出这轮要跑的命令、来源（队长编写或插件配置）和使用它的工单，并写明哪些工单没有本票专属验收命令（其候选仍执行已集成工单的累计回归检查）。成员就是负责工单的预设，按显示名列出并注明负责哪些工单；每个成员行设置该角色在本轮的默认模型与思考强度。点击「▸ N 张」展开工单，可按票搜索并单独设置模型和思考强度；未单独设置的字段继承角色默认，模型覆盖时会按新模型校验思考强度，不支持的旧档位明确降为模型默认。点击「恢复继承」清除该票的覆盖。批准后按票保存，不改全局预设，不增加 worker 数量。勾选几名成员（或勾选表头的全选）后，表头出现 **修改模型** 和 **推理强度** 下拉，选择后只应用到勾选的成员。任务每项一行，显示负责人和等待的上游；点开一行可以改它的负责人。依赖图的每个节点写明工单 ID、负责人（成员颜色）和任务名，还在等上游的工单用橙色边框标出。**并行** 区块显示并可修改“同时运行工单数”（1–32，默认取清单的 `max_workers`）；成员是角色模板，同一成员可以同时带多个 worker，这一项才决定这轮最多同时跑几张。修改后的值随批准写入账本，重启后保持，实际并发还受“最大 Agent 数量”和宿主容量约束。默认值取自清单与预设。点 **确认并启动** 后，插件先核对所选模型在宿主模型目录中、推理强度为该模型支持的选项（目录暂不可用时只接受“宿主默认”），再按上文的冻结规则写入各工单并开始派工，队长对话收到“已批准”通知；点 **放弃本次计划**（需再点一次确认）则取消这轮运行。待确认的运行不能由队长用 `dag_resume` 或 `dag_pause` 启动，队长收到的提示会指向右侧栏的「工单 · <runId>」标签；要改工单内容，回到对话让队长重新提交。确认须在发起它的队长对话已打开时进行。关闭该选项后，只引用 profile 验收项的 `dag_run` 立即派工。清单自带 `checks` 时仍然停在待确认，见上文“验收”。

**审批接口与账本校验。** 面板通过 owner-only 的 `POST /api/agent-teams.approve` 提交决定。请求必须是 `Content-Type: application/json`（否则 415），带请求头 `x-dsh-agent-teams: 1`，且若带 `Origin` 须与本宿主同源（否则 403），用以挡住跨站表单。批准结果只写进各工单的定义，原始清单保持不变，所以 `dag_run` 的幂等比对和验收策略哈希不受批准影响。协调器在内存中记住每轮运行的状态、计划和已批准的工单定义的摘要，在派工、验收和发布前核对 SQLite 账本；发现被外部改动就暂停该轮并通知队长，未经批准的运行退回待确认。局限：这只能发现本进程运行期间的改动；协调器未运行时对账本的修改无法察觉，重新加载时以磁盘上的账本为准，非待确认的运行视为已批准。能写账本文件的本地进程同样能改 Git 和 worktree，这层校验不是权限边界。

**队长与头像。** 队长就是调用 `dag_run` 的那个对话：它拆票、提交清单并接收通知，用的是该对话当前选择的模型。看板顶部的队长卡显示这个模型。队长卡、工单行和依赖图节点上的小人按模型识别厂商：DeepSeek、Claude、Gemini、Grok、GPT、Qwen、Kimi、GLM 各有自己的颜色和缩写，识别不了的显示通用小人。模型为“宿主默认”的工单沿用队长的路由，所以显示队长的小人。小人是插件自绘的简单图形，不是各厂商的商标。

**容易用错的一点。** 每个验收 ID 对应一组 argv 数组，按顺序、无 shell 地执行。裸程序名（如 `node`、`npm`）和插件内部调用的 `git` 只在宿主 `PATH` 的绝对路径条目中查找，并解析成绝对路径后执行；不查候选工作树目录，也不查 `.` 这类相对条目，因此候选目录里的同名文件无法顶替它们。找不到时直接报错。带路径分隔符的程序（如 `./scripts/check.sh`、`.\tools\check.cmd`）是显式项目脚本，相对候选工作树解析，并以该工作树为 cwd 执行。示例用 `node -e` 做跨平台断言。Windows 优先使用直接可执行的 `.exe` 或 `node` 加脚本路径；程序名经 `PATHEXT` 解析为 `.cmd` 或 `.bat`（例如 `npm`）时，插件改用绝对路径的 `cmd.exe /d /s /v:off /c` 执行并给每个参数加双引号，参数含 `"`、`%`、`!`、`^`、`&`、`|`、`<`、`>` 或换行时直接拒绝并报错。默认每条命令超时 120000 毫秒，配置键为 `checkTimeoutMs`。不要在验收命令中启动常驻服务器。

## 调度与 Git

- 单次运行绑定 `repo.commonDir + parentId + integration/<runId>`。SQLite 单写者锁防止两个插件进程同时接管同一 run。单一协调器内的所有 run 共用插件并发上限。
- 队长会话打开时自动扫描并接管自己的 run。某一轮被其他协调器持锁、账本损坏或加载失败时，宿主日志按 runId 记录原因，扫描继续处理其他 run，不抢占别人的锁。账本损坏到读不出队长时，扫描该仓库的每个队长都会看到这条诊断。处理后再次打开会话，或对该 run 调用 `dag_status`，会重新尝试接管。
- 每张票启动时先在数据库里领取票、分支、路径和租约，再切换 Git。新票必须从本轮已验证 tip 开始，逐个确认依赖的 `landedSha` 在真实 checkout 的历史中。依赖验证、工作区干净状态与分支检查通过才启动 DSH。
- 实施票在专属的物理 worktree 中运行。**一个结束就补一张 ready 票**，不同层可重叠。子会话和开发目录不会复用给下一张无关工单；在途模型数可以是 16，保留的工单目录数可能大于 16。
- Worker 在最后的提交信息末尾写四条身份 trailer，插件会把准确的值发在任务 prompt 里。提交需要包含本票获准的基线，并保持 worktree 干净。只有与本轮、本票、当前代次匹配的完成提交才进入 `SUBMITTED`。普通 WIP 保留供续做。
- 每次只发布一个候选。在独立 detached worktree 中对当前集成 tip 试合并工单提交，运行该票及所有已集成票声明的验收项（按 ID 去重），复核候选 HEAD 及干净状态。通过后先保存发布意图，再用带预期旧值的 `git update-ref` 推进目标分支，最后记 `INTEGRATED` 并解锁下游。
- worker 提示词要求在最终提交前先 `git merge integration/<runId>`，让分支包含最新已集成的工作，冲突在 worker 这一侧解决。
- 试合并出现内容冲突时，插件中止这次试合并、清掉候选目录，把工单退回“等待”并记 `conflict_requeued` 事件，不通知队长。下一代 worker 在同一 worktree、同一冻结基线上续做，提示词列出冲突文件并要求合入集成分支、解决冲突、重新提交。每张工单最多这样自动退回 2 次，之后才转为“需要处理”并通知队长，诊断里列出冲突文件。
- 无关票遇到组合冲突或测试失败时，其他可独立完成的票继续。失败票的状态含诊断和工作目录，修复时请针对工单分支提交改进。`dag_retry` 时，若工单分支上有带当前代次完成标记、且不同于上次已试过的提交（例如队长自己解决冲突后的合并提交），插件直接把它作为新的完成提交送去试合并，不再派新 worker；否则重新发放执行代次。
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

运行开始后还要补活时，队长调用 `dag_add({ runId, tickets })`，不要为同一件事再开一轮 `dag_run`。`tickets` 中每张工单遵循与清单相同的规则（`id`、`title`、`prompt`、`depends_on`、`verify`、可选 `agent` 等）；`depends_on` 可以指向本轮已有工单或同一批的工单，仍会校验未知依赖、环和产物关系。只能新增：已有工单不能被修改或删除，ID（不区分大小写）与已有工单重复时拒绝。

- **无需人工审批。** 已批准或无需确认的运行，追加的工单立即进入就绪队列，与其他工单一样经过试合并、验收（如有）和集成。还在待确认的运行则把它们并入右侧栏正在审查的计划，由用户随整份计划一起批准。
- **验收命令。** 本轮已在用的验收 ID 沿用运行冻结的命令；新的验收 ID 按当前配置取命令，并随这批工单一起冻结。追加的工单可以引用清单里队长写的 `checks`，包括批准时尚无工单引用的命令，但不能带新的命令，因为追加不经审批。早期版本批准的运行没有展示未引用的命令，这些命令不算已批准，追加时会被拒绝；要用它们请另开一轮运行。已在用的命令照常恢复。
- **模型沿用规则。** 追加工单的 `agent` 若是本轮已批准过的成员（预设），沿用用户为该成员选定的默认 provider、模型和推理强度，而不是任何单张工单的覆盖；角色说明按当前配置解析。其他预设按当前配置解析；不写 `agent` 的工单使用默认成员。
- **上限。** 每轮运行经 `dag_add` 累计最多追加 `maxAppendedTickets` 张（默认 20）；超出时报错并提示另开一轮 `dag_run`。
- **幂等与拒绝。** 原样重复提交同一批工单返回已有结果、不重复追加；同一 ID 换了内容再追加会被拒绝。已取消的运行拒绝追加。
- **已完成的运行被重开。** 向全部工单都已集成的运行追加工单后，这轮运行重新变为未完成，新工单照常派发。新工单全部集成后，队长再次收到“运行完成”通知，随后自动清理只处理新工单，此前已清理的工单不受影响。

**关闭已经被后续工单覆盖的失败票。** 例如两张旧验收票失败，但第三轮复测验证了更新的集成版本：在原队长对话打开看板，展开「用已集成工单替代旧失败工单」。选择旧票和较晚的已集成替代票，核对验收范围并填写原因，再确认。插件核对旧票未集成且没有下游、替代票覆盖旧票的检查 ID、Git 候选未变并包含旧票的已集成上游。它不会把旧票记为通过，也不删除历史或旧工作树；任何已配置的整轮最终检查和所有者签收仍照常。不能用这个入口跳过还被其他工单依赖的失败票。

原清单保持 `dag_run` 提交时的样子，追加的工单另行记录在账本中，并纳入账本防篡改校验。看板和审查面板为追加的工单标出“追加”，悬停可见追加时间；`dag_status` 返回的工单带 `appended` 与 `appendedAt`。

## 中断与持久化

每一轮的数据在 `<git-common-dir>/dsh-agent-teams/runs/<runId>/state.sqlite`。每票路径由 `dag_status` 返回；默认位于仓库同级的 `.dsh-agent-teams-worktrees/` 下。数据库、工单分支和工作树应一起保留。运行期间不要移动仓库或手工清除这些目录；运行完成后由插件按上文“清理”的规则删除已集成工单的 worktree 和分支，数据库保留。

| 情况 | 本版处理 |
| --- | --- |
| 模型请求中断 | 优先让 DSH 自身的请求恢复生效。worker 已经明确退出并且错误可识别为暂时性传输故障时，按退避最多自动重试两次。宿主容量不足稍后再派，不扣这个预算 |
| 派工期间宿主重启 | 新派工会在启动调用前持久化 `claimed → workspace_ready → launch_requested → acknowledged`。原队长重新接管时，明确尚未请求启动的工单自动排回队列；已确认停止且存在有效完成提交的 worker 自动提交验收。启动请求已发出但结果不明时不重复启动，保留“需要处理”。暂停运行不会启动或发布，取消运行不会重派；旧版没有派工证据的账本仍使用保守恢复 |
| 修改了一半 | 保留原基线、分支、工单目录和未提交修改；确认旧执行者已停止后可对同一票继续。断线时不得把新工单的“必须干净”条件套在旧现场上 |
| 提交了但回执丢失 | 检查原执行代次的完成 trailer，再送入组合验收。缺少完成证据的提交继续作为待处理现场 |
| 无法确认旧会话的写入是否已停止 | 普通重试保持阻塞。确认接受从冻结基线重新开工后，调用 `dag_retry({runId,id,isolated:true})`；新一代使用另一份目录和分支，旧目录/分支保留，旧内容不自动复制 |
| Git 已经前进、SQLite 尚未记账 | 重启对照记录中的旧 tip、确切候选和两个父提交。目标已是候选则补账；仍为旧 tip 且允许继续时重试原发布。陌生状态需要人工核查 |
| 队长不在线 | 通知与状态一起落库，带稳定事件 ID；在原会话恢复时重新投递并去重。宿主支持时使用持久 followup。队长可随时用 `dag_status` 查原有 run |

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

本版面向单机、单仓库和已有 spec/tickets 的 Git 开发任务。只读审核报告暂不作为独立的 DAG 节点；带 `verify` 的工单由可执行验收项把关；不带本票专属 `verify` 的工单，其候选仍执行本轮已集成工单的累计回归检查，通过后干净合并即集成。worker 默认使用宿主模型路由；工单可通过预设 Agent 指定角色说明和模型。已包含：启动前确认（`requireApproval`，默认开启），在右侧栏审查计划，按成员或对勾选的成员批量修改模型与推理强度，按工单改负责人，然后批准或放弃；无界面 SDK 首跑使用示例里的 `requireApproval: false`，只放行 profile 验收项，清单自带命令仍要在有右侧栏的 Web 或桌面里批准；每轮运行一个右侧栏标签「工单 · <runId>」，对话顶部的“查看工单”打开最新一轮；队长卡与成员显示名；每个预设的同时运行上限；运行完成后自动清理已集成的 worktree 和分支（`autoCleanup`）及手动的 `dag_cleanup`；用 `dag_add` 向已有运行追加工单。审查面板不能修改工单内容、依赖或验收项，这些仍需队长重新提交清单。专门的 LLM reviewer、同目录跨票工位池和自动发布 PR 均未包含。可先用上述 A/C/B 示例确定本机环境，再运行真实开发任务。

## 第三方素材

看板头像中的模型厂商图标（OpenAI/GPT、Claude、DeepSeek、Grok、Gemini、Qwen、Kimi、智谱 GLM）的路径数据内联在 `src/client.js` 中，来自 [lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)（npm 包 `@lobehub/icons-static-svg@1.102.0`），按 MIT 许可使用。各厂商图标是其商标，归各自所有者所有。

## 跨平台回归

GitHub Actions 在 Windows 和 macOS 上使用真实 DSH `0.2.2-rc.5` SDK 和本地模拟模型，对当前提交打出的同一份插件包执行冒烟与失败路径检查。不调用外部模型。16 worker 负载仍需 `DSH_TEST_ROLLING=1`，原生桌面和 Web 浏览器 E2E 单独跑。
