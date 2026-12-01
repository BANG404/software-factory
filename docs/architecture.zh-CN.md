# Software Factory 多仓库工程审查架构

[English README and deployment guide](../README.md) · [可运行的配置示例](../deploy/config.example.yaml)

Software Factory 是多仓库工程审查平台。平台按仓库配置监听规则和审查范围，通过 K3s 编排审查任务，由宿主机上的 Codex daemon 分析固定版本的代码，再通过 GitHub CLI 将可发布的结果反馈到对应仓库的 Issue。

定时任务负责发起审查和生成审批材料。授权维护者可以批准、驳回或要求补充材料。批准绑定到具体的审查包，可用于发布报告或记录维护决策。平台的仓库写入范围限于 Issue，仓库维护者通过原有 PR 和 CI/CD 流程落实变更。

## 1. 组件与边界

```mermaid
flowchart LR
    GH[GitHub 仓库] -->|Webhook| Ingress[事件接收器]
    Rules[配置控制器] --> Ingress
    Rules --> Scheduler[定时调度器]
    Ingress --> Queue[(任务与审批数据库)]
    Scheduler --> Queue
    Queue --> Worker[审查 Worker]
    Worker --> Snapshot[快照与证据服务]
    Snapshot -->|代码和运行记录| GH
    Worker -->|mTLS| Bridge[宿主桥接服务]
    Bridge -->|本机控制套接字| Codex[Codex daemon]
    Worker --> Queue
    Maintainer[授权维护者] --> Approval[人工审批接口]
    Approval --> Queue
    Queue --> Publisher[Issue 发布器]
    Publisher -->|GitHub CLI| GH
```

| 组件 | 职责 |
| --- | --- |
| 事件接收器、定时调度器 | 在 K3s 内接收、验证并持久化事件，计算规则与调度窗口 |
| 配置控制器 | 校验、发布与回滚规则版本，管理仓库授权和生效状态 |
| PostgreSQL | 保存任务、租约、审批、证据索引、报告及待发布记录。需要长期保存大型证据时可接入限权的对象存储 |
| 审查 Worker、快照与证据服务 | 固定代码和提案版本，采集 CI 数据，运行获准的静态检查，编排 Codex 分批分析 |
| 宿主桥接服务、Codex daemon | 在专用宿主环境提供分析能力，通过鉴权接口接收结构化任务 |
| 人工审批接口、Issue 发布器 | 校验维护者权限，记录决策，对审查报告脱敏并投递到审批指定的仓库 |

组件通过版本化的事件、快照、审查报告和审批记录协作。第一版可合并部署部分组件。GitHub 是首个仓库提供方，其他提供方可实现相同的事件规范化、快照读取与反馈接口。

## 2. 注册仓库与分派规则

管理员选择仓库 URL，控制器通过 GitHub App 校验安装范围，绑定 GitHub 主机、稳定的 `repositoryId` 和 `installationId`。仓库改名时重新解析现名。仓库迁移、App 卸载或授权失效时暂停派发与发布，重新授权后再恢复。输入 URL 仅允许管理员批准的 GitHub 主机和 HTTPS 仓库路径，由服务生成规范化地址。

规则由可信配置源统一分派。每个仓库独立选择事件类型、分支或路径、定时周期、审查范围、提案来源和发布策略。规则采用声明式字段与可注册的检查器 ID，可在启用前用样例事件试算匹配结果。审查配置中的 `defaultModel` 指定默认 Codex 模型，`models` 按检查项覆盖。模型选择随任务绑定的配置版本保存。

以下示例说明规则层次，部署时使用仓库的完整配置示例。其中登记项需要 GitHub 仓库及 App 安装 ID，审批名单填写显式授权的登录名。

```yaml
schemaVersion: 1
profiles:
  changes:
    scope: diff
    checks: [code, ci-config, security-static]
    publication: on-findings
  engineering-audit:
    scope: full-tree
    checks: [code, proposals, ci-config, recent-workflows, cleanup, security-static]
    workflowLookbackDays: 30
    publication: after-human-approval
  docs-review:
    scope: diff
    checks: [cleanup]
    publication: on-findings
repositories:
  - url: https://github.com/example-owner/example-api
    ref: refs/heads/main
    events:
      - id: pr-code-changes
        type: pull_request
        actions: [opened, synchronize, reopened]
        baseRefs: [refs/heads/main]
        includePaths: ['src/**', '.github/workflows/**']
        profile: changes
    schedules:
      - id: weekly-engineering-audit
        cron: '0 9 * * 1'
        timeZone: Asia/Shanghai
        catchUpMinutes: 180
        profile: engineering-audit
    proposalSources:
      files: ['docs/proposals/**/*.md']
      issueLabels: [review-proposal]
    approval:
      roles: [maintainer, admin]
      quorum: 1
  - url: https://github.com/example-owner/example-docs
    ref: refs/heads/main
    events:
      - id: docs-main-changes
        type: push
        refs: [refs/heads/main]
        includePaths: ['docs/**']
        profile: docs-review
    schedules: []
```

分支和路径选择器分别匹配完整 Git ref 和仓库相对路径。对于 PR，`baseRefs` 匹配目标分支，审查范围固定在该次事件的 PR head 和比较基线。路径匹配由可信 Git 比较结果补全，比较失败时转为待解析状态并重试。一个事件可命中多条规则，各规则产生的任务独立计数和追踪。审查配置字段、检查器 ID、权限、调度表达式和时区均在生效前校验。

## 3. 接入、调度与执行

1. **Webhook。** 在 HTTPS 接口使用原始请求体校验 `X-Hub-Signature-256`，再检查事件、动作、安装和仓库授权。用主机和 `X-GitHub-Delivery` 唯一约束持久接收记录，同步绑定入库时的 `configVersion`，在 GitHub 的 10 秒时限内返回 2xx。使用该配置版本和 `(providerHost, deliveryId, ruleId)` 派发，过滤发布器自身产生的事件。授权运维流程在提供方保留窗口内对账和重投，遇到无法恢复的缺口时记录并报警。分支轮询可比较最后已知提交与当前提交，对可取得的范围发起补审。 [GitHub Webhook 最佳实践](https://docs.github.com/en/webhooks/using-webhooks/best-practices-for-using-webhooks) · [失败投递处理](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)
2. **定时审查。** 调度器按时区计算逻辑时间，使用 `(providerHost, repositoryId, scheduleId, scheduledTimeUTC)` 唯一约束。持久记录调度游标和配置生效区间，任务绑定逻辑时刻有效的 `configVersion`。恢复时在补跑窗口内补发最近一轮并记录跳过的轮次。同步记录计划时间、实际取证时间和实际解析到的提交 SHA。K3s CronJob 可定时唤醒调度器，任务去重和补跑仍由平台负责。 [Kubernetes CronJob](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/)
3. **固定输入。** Worker 领取有租期的任务后，依据任务绑定的配置版本解析目标提交、比较基线和提案版本，选择证据时间窗。首次解析成功即持久化提交 SHA、提案摘要、证据清单和实际采集时间。重试使用已记录的版本。目标提交不可读取或必需证据取不到时，记录失败或部分完成及原因。
4. **执行与恢复。** 任务依次进入排队、准备快照、审查、报告校验和审批或待发布状态，再记录发布结果。数据库保存单调递增的租约代次，状态更新必须匹配当前代次。仓库级并发配额和有上限的退避隔离慢仓库与外部限流。可恢复的失败从最近的持久化阶段继续，值班人员可在保留原始输入和决策记录的情况下重跑。

## 4. 定时审查与人工审批

全量审查围绕一次目标提交的**完整 Git 树**。先从版本树建立文件清单，再按模块和依赖关系切分代码，由专用检查器与 Codex 分工检查，最后汇总跨模块影响。记录每项检查适用的文件范围及其状态，包括已覆盖、经规则排除、暂不可读和未完成。对二进制、生成文件、子模块与 LFS 对象记录取证策略与边界。任何必需范围缺失时，报告显示部分完成及文件或模块缺口。 [Git 版本树](https://git-scm.com/docs/git-ls-tree)

| 检查 | 审查输入与输出 |
| --- | --- |
| 完整仓库代码 | 入口、模块边界、依赖、测试和文档一起检查。输出问题位置、影响范围、变更建议与验证方式 |
| 用户优化方案 | 读取配置允许的仓库提案文件和维护者登记的 Issue。记录作者、来源、快照摘要和版本，评估可行性、兼容性、迁移成本、验证与回滚。提案内容与审批权限分别校验 |
| CI/CD 配置 | 静态检查触发条件、权限、外部依赖、缓存、产物和部署门禁，关联具体版本与工作流路径 |
| 近期工作流 | 根据设定窗口统计排队时间、运行时长中位数和 P95、失败与重试比例，定位重复任务或慢步骤。附运行 ID、尝试次数、样本数和时间区间，缺权限或采集不全时注明范围 |
| 旧代码和文档 | 查找废弃入口、无引用模块、重叠文档和过期操作步骤。结合调用、构建、发布与历史证据，标明误删风险和迁移验证项 |
| 安全静态检查 | 检查依赖公告、密钥误提交、静态代码、IaC 与工作流配置。记录规则和修复方向，限制敏感证据访问 |

CI 运行数据通过 GitHub Actions API 分页采集。时间过滤命中结果上限时缩短查询区间，保留仍未覆盖的窗口。默认使用已有运行记录和静态证据评估 CI/CD。 [GitHub Actions 工作流运行接口](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository) · [GitHub Actions 安全指南](https://docs.github.com/en/actions/reference/security/secure-use)

审批材料包含仓库及提交 SHA、配置版本、审查覆盖率、提案版本、分级发现、证据位置、建议处理顺序和验证方式。每条代码发现以固定版本的文件路径和行号为证据。CI 发现使用固定运行记录。Codex 生成的建议经结构校验，并核对引用是否存在于快照或采集记录。

审查完成后，系统为定时报告自动创建待审批记录。维护者通过审批接口选择批准、驳回或要求补查，并记录身份、时间和理由。审批绑定不可变的审查包摘要，包括全量报告、提案版本、目标仓库、受众和脱敏后的 Issue 载荷摘要。部分完成的报告标明缺口，维护者可批准发布阶段性结果。绑定的内容变更时需要重新审批。目标分支已移动时标记 `stale`，可以保留历史报告，当前分支结论需要重新审查。发布之前再检查现行仓库授权、报告受众和安全限制。

## 5. K3s 与宿主 Codex daemon

默认 `native-worktree` 模式运行 `codex exec --worktree --cd <root>`，由 Codex 在专用 `CODEX_HOME/worktrees` 中创建并登记 worktree。宿主可通过 `REVIEW_CODEX_PROJECTS_FILE` 指定绝对路径的 JSON 文件，将 GitHub 仓库数字 ID 映射到经管理员确认的本机 Git 根目录。桥接服务在启动时读取映射，并在启动审查批次前校验本机 `HEAD` 与批次提交完全一致。未映射的仓库每批使用独立的空种子仓库。该命令在 CLI 进程内运行 App Server，审查历史独立于常驻 daemon。桥接服务在收到成功退出和结束事件后记录结果，仅回收由自身管理、已登记且干净的 worktree。启动结果无法确认时保留现场。使用 `REVIEW_CODEX_MODE=daemon` 可切换到常驻 App Server 模式。 [宿主双模式部署](../deploy/host/README.md#worktree-lifecycle)

生产基线采用 Linux K3s 和专用 Linux 宿主或虚机。K3s Worker 使用 mTLS 调用宿主桥接服务。桥接服务在宿主侧用 `codex app-server proxy` 经标准输入输出转发到本机控制套接字，由专用服务账号运行的 `codex app-server daemon` 管理 Codex。桥接接口接收审查和批次 ID、已授权的仓库 ID、固定提交 SHA、检查类型、限长脱敏证据，以及可选模型和截止时间。宿主基于可信空 Git 提交为每个会话创建独立的 detached worktree，再将其作为 Codex 会话和轮次的工作目录。会话和任务结果持久化，待恢复任务保留原 worktree。守护进程路径与凭据按宿主环境配置。Windows 宿主需单独验证本机套接字、子进程和沙箱行为。 [宿主安装示例](../deploy/host/README.md) · [K3s 安装要求](https://docs.k3s.io/installation/requirements) · [Codex daemon](https://github.com/openai/codex/blob/main/codex-rs/app-server-daemon/README.md)

桥接服务固定 Codex 版本，并在上线前用该版本生成的协议和契约测试验证兼容性。完成 `initialize` / `initialized` 握手后，以 `thread/start` 创建持久会话，用 `turn/start` 提交分批审查，并以 `outputSchema` 约束结果。桥接服务将任务与 `threadId`、`turnId` 持久关联，收到 `turn/completed` 后按终态校验和提取报告。断线先通过 `thread/read`、`thread/turns/list` 和 `thread/items/list` 对账，需要继续订阅时调用 `thread/resume`。启动结果未知时保持待对账状态。无法恢复的运行按只读审查任务策略受控重建，结果按原任务去重。 [Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)

### 隔离与权限

- 宿主以专用服务身份运行。Pod 只持有桥接鉴权凭据。控制套接字留在本机，桥接凭据、工作区和 Codex 用户配置独立于个人会话。宿主防火墙、mTLS、逐仓库授权和 K3s 网络策略共同限制访问。 [Kubernetes 网络策略](https://kubernetes.io/docs/concepts/services-networking/network-policies/)
- 从 Git 对象构建只读审查数据，验证路径、链接、大小和内容摘要。Codex 接收脱敏后的限长证据。通过证据通道传入的 `AGENTS.md`、脚本、工作流、日志和 Issue 正文均作为分析数据。启用本机项目映射时，管理员需要校验对应工作区的代码、项目指令、Git 配置和上级目录，并限制其写入权限。宿主保留只读沙箱及审批、hooks、插件、外部工具和命令执行限制。Daemon 桥接校验 Codex 加载的指令来源和会话权限。项目验证命令由仓库已有的 CI/CD 执行。 [Codex 指令加载规则](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- 数据按仓库及信任级别隔离。配置允许进入模型的文件范围和数据分类，密钥检测在本地完成，原始密钥与受限证据留在授权渠道。检查快照、模型输出、应用日志和 Issue 的脱敏规则，记录保留期限、访问与删除行为。
- GitHub App 仅安装到选中的仓库。快照服务使用短时、仓库限定的 `Contents: read` 凭据。订阅 PR 事件需要 `Pull requests: read`，CI 采集按需申请 `Actions: read` 或 `Checks: read`，读取提案 Issue 使用 `Issues: read`。发布器另取仓库限定的 `Issues: write` 凭据。审查 Worker 和 Codex 通过证据服务获取授权数据。 [GitHub App 安装令牌](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) · [PR 事件权限](https://docs.github.com/en/webhooks/webhook-events-and-payloads#pull_request)

## 6. GitHub Issue 反馈

发布器使用 GitHub CLI 的 `gh api` 调用 Issues REST API。创建时读取返回的 Issue ID 和编号，后续更新使用已记录的编号。传入显式 GitHub 主机和经注册解析的仓库，使用固定参数和临时 JSON 请求体，短时令牌仅注入子进程环境。普通事件审查可配置为有发现时发布，定时审查经人工批准发布。同一逻辑报告在所属仓库有一个 Issue，定时报告按调度轮次保留。正文包含版本、覆盖情况、优先级、证据链接、建议和审批决策。公开 Issue 只使用经审查的公开证据，敏感结果进入限权审查记录。 [GitHub CLI API 命令](https://cli.github.com/manual/gh_api) · [GitHub CLI 环境变量](https://cli.github.com/manual/gh_help_environment) · [Issues REST API](https://docs.github.com/en/rest/issues/issues#create-an-issue)

```bash
gh api --hostname github.com --method POST repos/example-owner/example-api/issues \
  --input approved-report.json --jq '{id, number, html_url}'
```

发布条件满足时，在同一数据库事务内完成状态转换并写入待发布记录。对于人工审批，最后一票有效批准和待发布记录同时提交，且发布器只使用审批绑定的载荷。记录以仓库和报告标识去重，正文附带用于对账的稳定标记。对同一报告串行提交，更新仅修改机器人拥有的正文，并拒绝用旧版本覆盖较新的批准版本。若 `POST` 已发出但超时或中途退出，先按仓库、发布身份和标记分页核对已打开及已关闭的 Issue。无法确认是否创建时保留待对账状态，由维护者处理。Issue 关闭后保留其编号和维护者决定。限流时按 GitHub 返回的重试时间延期。拟发布报告先校验标签、受众和 Markdown 渲染，过滤受限代码、令牌、私密链接及无意提及。 [GitHub REST API 最佳实践](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)

注册时检查仓库中由 `issues` 触发的自动化。启用写入前预览报告并确认影响，必要时由维护者为现有工作流添加发布身份过滤，再用测试 Issue 验证。 [GitHub Actions 的 Issue 事件](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issues)

## 7. 热更新与业务连续性

| 更新对象 | 生效与回滚方式 |
| --- | --- |
| 仓库、规则、定时计划、审查配置 | 校验完整候选配置和权限，生成不可变版本，原子切换数据库中的活动版本。新任务使用新版本，运行中任务保留旧版本。撤销授权或安全隔离属于即时生效的控制，发布前重新校验。配置有误时保持或恢复上一有效版本 |
| K3s 应用镜像 | 多副本 Deployment 使用 readiness、`maxUnavailable: 0` 和 `maxSurge: 1`。Worker 终止前停止领新任务并排空队列中的本机工作，超时则由持久状态和租约恢复。数据库迁移采用向后兼容的扩展、迁移、清理顺序。探针或小流量验证失败时回滚镜像和活动配置 |
| 宿主桥接服务与 Codex 版本 | 新旧宿主运行池并行。候选池先验证协议、沙箱和审查结果，再接收新任务。旧池保留会话直至排空，出现回归时把新任务路由回旧池。禁用脱离发布流程的 daemon 自动更新。单宿主维护期间入口继续接收和排队，审查执行有等待窗口 |
| 凭据与证书 | 动态读取带版本的密钥引用。证书和 Webhook 密钥按支持的重叠窗口切换，撤销或过期时停止对应调用并保留待处理任务 |

业务规则建议由版本化配置源和控制器发布。若从 Kubernetes ConfigMap 读取配置，挂载目录并监听文件重读，放入同一校验和原子切换流程。ConfigMap 文件投影是最终一致的，环境变量和 `subPath` 挂载不支持此类自动更新。 [Kubernetes ConfigMap](https://kubernetes.io/docs/concepts/configuration/configmap/) · [Kubernetes Deployment](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)

审查系统独立于仓库的构建、部署和分支保护。发布与审查故障在平台自身排队、报警和恢复。审查平台在单宿主故障时保持接单，需要审查执行连续的环境应配置双宿主、健康路由和持久存储。持续记录入队延迟、任务积压、租约回收、覆盖率、审批等待、待对账 Issue、桥接健康及配置版本。

## 8. 实施与验收

1. 接通两个功能和规则不同的测试仓库，验证仓库登记、Webhook 验签与重投、固定提交审查、Issue 发布及跨仓权限隔离。
2. 加入定时全仓审查和人工审批。用含提案、近期 CI 失败及待清理文档的仓库检验覆盖清单、证据引用、审批驳回和批准路径，以及部分完成与过期报告的状态。
3. 部署至 K3s 并连接专用宿主。在线切换规则，验证在途任务记录旧版本，新任务读取新版本，非法规则被拒绝。滚动升级时持续注入 Webhook 和定时事件，验证原有 CI/CD 正常运行、平台事件可对账、定时轮次和 Issue 无重复。
4. 注入宿主断开、Worker 被重启、GitHub 限流和 Issue 创建回执丢失等故障。核对证据恢复、租约回收、待发布对账和凭据隔离，验证宿主切换及配置回滚。

查看 [英文部署指南](../README.md) 了解运行配置、审批接口及验证命令。Software Factory 以 [MIT 许可证](../LICENSE) 开源。
