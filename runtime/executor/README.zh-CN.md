# IssueRelay

[English](README.md) | 简体中文

IssueRelay 读取带指定标签的 GitHub 或 Gitee Issue，为每项任务建立独立的 Git worktree 和 Codex 会话，再把验证过的 PR 或答复回传给 Issue。后续评论可以唤醒原会话，继续处理同一项任务。

## 快速开始

准备 Linux、Node.js 24+、Git 2.38+、`flock` 和可连接的 Codex App Server Unix socket。GitHub 使用已登录的 `gh`，Gitee 使用已登录且支持 `gitee api` 的 Gitee CLI。建议为调度服务使用独立的系统账号和 Git checkout。

可以从 [GitHub Releases](https://github.com/BANG404/IssueRelay/releases) 下载包，也可以从源码构建。

```sh
git clone https://github.com/BANG404/IssueRelay.git
cd IssueRelay
npm ci
npm run build
node dist/issue-relay.js --help
```

将[配置示例](examples/config.example.json)复制到 `~/.config/issue-relay/config.json`，替换占位值。为目标仓库建立调度标签并填写 Codex 守护进程的 socket 路径。GitHub 支持同仓分支或个人 fork，具体字段见 [GitHub 配置](docs/operations.md#github-configuration)。

```sh
node dist/issue-relay.js check
node dist/issue-relay.js once
```

日常运行可用 `run`，也可用 `install` 启用 systemd 用户服务。通过发布包安装后，可直接运行 `issue-relay`。更多命令见[运维指南](docs/operations.md)。

## 交付流程

1. 调度器筛选符合标签规则的 Issue，并写入本地状态。
2. 每个任务基于已记录的上游提交创建 worktree，启动或恢复绑定的 Codex 会话。
3. 交付命令复跑检查，核验变更路径和测试证据，再核对远端 PR。
4. 调度器回传结果并保存回执。可信作者用 `/issue-relay` 开头回复，可以继续原会话。

GitHub 交付可将截图和 GIF 直接附到 PR，并为获准的受保护目标分支启用自动合并。见[操作指南](docs/operations.md#github-configuration)。Codex 端配置了 [TerminalHook](https://github.com/BANG404/Codex_Terminalhook) 时，长任务可以在原会话中接收完成回调。

开发检查运行 `npm test` 和 `npm run package:verify`。测试用临时 Git 仓库和模拟服务验证流程。[CI 与发布说明](docs/releases.md)记录了验证、打包和发布规则。

[MIT 许可证](LICENSE)
