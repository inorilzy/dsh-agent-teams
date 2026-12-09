# DSH Agent Teams

在 DeepSeek Harness 里把 Git 项目拆成有依赖的工单，由队长派给多个 Agent 并行执行。工单用独立 Git worktree，不直接改当前工作分支。

## 怎么触发

在已有 Git 提交的项目里，打开一个主对话，按需选择一种方式：

| 你想做什么 | 在对话里输入 |
| --- | --- |
| 直接用插件组队执行 | `/dag <目标>` |
| 先梳理需求、按你的要求拆票，再交给插件执行（推荐） | 安装 [Auto DAG skill](https://github.com/inorilzy/LZY-skills/tree/main/auto-dag) 后，输入 `/auto-dag <目标>` |

例如：`/auto-dag 给模型下拉加搜索；前后端能并行就并行，全部集成后再做 Windows 和 macOS 验证。`

**Auto DAG 负责编排，Agent Teams 负责执行。** 不用两条命令都输入。默认开启启动审批：计划出来后，在右侧「执行前计划审查」里核对工单和依赖；可展开成员模板，为每张工单单独选模型和思考强度。点「确认并启动」才派工。

[安装插件（Windows / macOS）](https://github.com/inorilzy/dsh-agent-teams/releases/latest) · [使用手册](docs/user-guide.md) · [更新记录](CHANGELOG.md)
