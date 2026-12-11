# DSH Agent Teams

DeepSeek Harness 的工单编排插件。队长拆票、排依赖，多个 Agent 在独立 Git worktree 里执行，不直接改当前工作分支。

## 开始用

1. 从 [GitHub Releases](https://github.com/inorilzy/dsh-agent-teams/releases/latest) 下载 `.tgz`（Windows 和 macOS 通用），在 DeepSeek Harness 的 **插件 → 添加插件** 中安装并启用。
2. 在已有 Git 提交的项目主对话输入 `/dag <目标>`。例如：`/dag 给模型下拉加搜索；先实现，集成后再做 Windows 和 macOS 验收。`
3. 默认先进入右侧 **执行前计划审查**。展开成员模板，可以逐张工单选择模型和思考强度；你点 **确认并启动** 后才派工。

**版本说明：** 当前 `main` 已把完整队长编排流程内置进 `/dag`，无需额外安装 Auto DAG skill。已发布的 [v0.22.7](https://github.com/inorilzy/dsh-agent-teams/releases/tag/v0.22.7) 也支持 `/dag`，但不包含这次内置的新流程，请看 [v0.22.7 使用手册](https://github.com/inorilzy/dsh-agent-teams/blob/v0.22.7/docs/user-guide.md)。

![Mac Mini 上的 DeepSeek Harness Web：执行前按模型名筛选](docs/images/model-search-macos.png)

[使用手册](docs/user-guide.md) · [更新记录](CHANGELOG.md)
