# dsh-agent-teams

DeepSeek Harness 的工单编排插件。把 Git 项目里的工单按依赖并行派给 Agent：每张开发工单有独立 worktree，验收通过后才合入本轮集成分支，原工作分支不会被自动改动。

## 安装

1. 从 [GitHub Releases](https://github.com/inorilzy/dsh-agent-teams/releases/latest) 下载插件 `.tgz`。Windows 和 macOS 使用同一种格式，不是独立应用安装包。
2. 打开 DeepSeek Harness 的 **插件 → 添加插件**，粘贴 Release 下载链接，或选择下载到本地的 `.tgz`。安装后启用 `dsh-agent-teams`；如果宿主要求重启，重启后确认它已启用。升级前请先结束活动工单。
3. 建议使用 DSH `0.2.2-rc.5`（Windows/macOS SDK 回归使用此版本）、Git 2.43+。如用 CLI 独立运行，Node.js 需为 `^22.19.0 || >=24`。

## 开始用

1. 在已有提交的 Git 项目里，把 [示例清单](examples/hello.json) 或自己的工单清单发给队长，并请它调用 `dag_run`。跑示例前，在插件的 **配置** 页点 **补入示例验收项 → 保存配置**。
2. 点 **查看工单 → 执行前计划审查**。在 **成员与模型** 打开下拉框，可按模型或提供商搜索；勾选成员后也可以批量换模型。换模型不会启动工单。
3. 点击 **确认并启动**。在看板跟踪 worktree、执行和验收进度；完成后检查 `integration/<runId>`，再按你的 Git 流程合入。

![Mac mini 上的 DeepSeek Harness Web：待确认工单的模型下拉框按 flash 筛选](docs/images/model-search-macos.png)

*Mac mini 实测，使用隔离的 DSH Web 环境和模拟模型。*

[使用手册：配置、工单模板、控制命令和验收](docs/user-guide.md) · [更新记录](CHANGELOG.md)
