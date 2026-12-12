# Δ DeltaSquad

[English](README.md) · [安装指南](docs/getting-started.md) · [命令参考](docs/cli.md) · [版本发布](https://github.com/Niklaus9527/DeltaSquad/releases)

**让你常用的 AI 编程工具分工协作，分别负责需求梳理、代码实现和独立审查。**

在终端里把任务交给 Lead。你确认需求、批准方案、验收结果。
Lead 把获批的任务交给 Builder 和 Auditor，再把实现、测试结果和审查意见汇总给你。
整个过程保存在同一个任务会话里。

以商品搜索为例，三个角色各有分工。

| 角色 | 在这次任务中做什么 |
| --- | --- |
| **α Lead** | 和你确认筛选条件如何组合，提出修改范围和测试方案。 |
| **β Builder** | 按获批方案实现筛选功能，运行测试。 |
| **γ Auditor** | 独立检查代码差异和测试，核对筛选结果为空时的行为。 |

每个角色在独立进程里工作，可以分别选择模型。三个角色可以共用一个 CLI。
为了获得不同视角，建议优先选用不同供应商的模型，尤其是负责实现和审查的两个角色。

## 在自己的项目里试一次

DeltaSquad 支持 macOS、Linux 和 Windows。普通终端通过
[Herdr Core](https://herdr.dev/core/)（`hc`）维持各个 Agent 进程。
配置向导会检查它和你选择的编程 CLI。请准备好对应的模型访问权限。
登录、数据处理和用量计费遵循所选服务的规则。

### 1. 安装并选择工具

已有 Node.js 20+ 和 npm 时，请下载 [v0.3.0 安装包](https://github.com/Niklaus9527/DeltaSquad/releases/download/v0.3.0/deltasquad-0.3.0.tgz)，
按[安装指南](docs/getting-started.md)核对 SHA-256 校验值，然后在下载目录执行下面的命令。
新机器也可以使用 [macOS、Linux 或 Windows 安装脚本](docs/getting-started.md)。

```sh
npm install -g ./deltasquad-0.3.0.tgz
dsq --version
```

确认版本为 `0.3.0` 再继续。如果显示其他版本，请先[检查命令路径](docs/troubleshooting.md#the-wrong-cli-runs-or-setup-reports-a-missing-tool)。

```sh
dsq setup
dsq doctor
```

首次使用建议选普通终端（Terminal），再选择预设或逐个指定角色的 CLI 和模型。
如需登录，请在对应的供应商 CLI 中完成。[配置与模型选择](docs/configuration.md)

### 2. 启动一个任务

请**在要修改的项目根目录打开终端**。DeltaSquad 会把当前目录作为工作区。

```sh
dsq start feature-search
```

终端先显示会话名和会话目录，然后连接到 Lead。
假设你的项目已有商品列表，可以直接提出这样的需求。

> 给商品列表加上关键词搜索和分类筛选，保留现有排序。
> 先和我确认需求，再提出设计和测试方案。实现后请独立的 Auditor 审查，最后交给我验收。

这类任务有三次需要你决定的时刻。先确认需求，再批准设计和测试方案，
最后检查代码差异、测试结果与审查报告。派工由 Lead 负责。
[完整协作示例](docs/workflow.md)介绍了每个阶段会留下什么记录。

### 3. 随时回来继续

在同一项目目录中，按需要选择一条命令。

| 我想做什么 | 命令 |
| --- | --- |
| 查找会话 | `dsq sessions` |
| 查看运行中的角色，找到审查文件所在目录 | `dsq status feature-search` |
| 从另一个终端连接到现有会话 | `dsq attach feature-search` |
| 恢复已保存的任务 | `dsq resume feature-search` |
| 结束这次任务的 Worker 和 Lead | `dsq stop feature-search --include-lead` |

关闭查看窗口会断开当前连接，Herdr Core 继续维持 Agent 进程。
你也可以通过 Herdr TUI 或桌面应用查看同一个会话。

## 会话为你保留什么

- **获批的任务说明。** Worker 收到交接、需求和设计的快照。
  已批准的文档发生变化后，需要重新确认相应内容才能派发新任务。
- **可以查询的派工记录。** 每次派工都有独立 ID。迟迟没收到回复时，
  先[查询原任务](docs/troubleshooting.md)，避免重复派工。
- **与项目分开的工作记录。** 需求、审批记录和报告保存在用户状态目录。
  启动会话不会在项目中创建工作流目录或生成仓库指令文件。

## 哪些事情需要你核对

建议同一棵工作树只用一个会话。v0.3.0 在单个会话内检查声明的文件范围是否冲突，
实际写入权限取决于所选 CLI 及运行环境。验收时请核对最终代码与测试、审查所覆盖的版本是否一致。
任务显示完成，表示已收到相应的结果回执。是否接受交付由你决定。
[角色契约](docs/workflow.md)要求提交、推送和发布另行取得授权。

## 文档导航

以下详细指南目前使用英文。

| 目标 | 文档 |
| --- | --- |
| 安装、升级或卸载 | [入门指南](docs/getting-started.md) |
| 从提出需求到审查验收 | [协作流程](docs/workflow.md) |
| 查命令或恢复会话 | [命令参考](docs/cli.md) · [故障排查](docs/troubleshooting.md) |
| 选择工具或接入新 CLI | [配置说明](docs/configuration.md) · [适配器](docs/adapters.md) |
| 理解架构或参与开发 | [架构设计](ARCHITECTURE.md) · [贡献指南](CONTRIBUTING.md) |

[MIT 许可证](LICENSE)
