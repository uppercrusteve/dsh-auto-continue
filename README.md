[![CI](https://github.com/uppercrusteve/dsh-auto-continue/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/uppercrusteve/dsh-auto-continue/actions/workflows/ci.yml)

# 自动继续（Auto continue）

这个本地 DSH 插件只在主对话的 Agent 回合因**错误（`error`）**结束时，等 Agent 回到空闲后把“继续”作为一条普通的用户消息发回原对话，重试这一轮。**一旦得到一轮正常答完（`completed`）的回答，就终止继续**。

## 做法

- 监听 `session/event` 的 `turn/end`，只在停止原因是 `error` 时记下待重试；正常完成、受阻（`blocked`）、用户取消、token 上限、`interrupted`、`forked` 等非错误停止不会自动继续。
- 等同一个 Agent 回到 `idle`（没有待处理输入）时，用公开的 `agent.followup()` 发一条文本为“继续”的用户消息。
- 每次错误只排队一条“继续”；如果继续后正常答完，就停止；如果继续后再次出错，就再重试一次。
- 错误结束后、尚未空闲之前如果又来了更新的一轮并正常答完，旧的待重试会被清除，不会在之后误触发。
- 自动“继续”使用 `auto-continue` 消息来源，在 Chat 中显示为“收到执行请求”的自动触发行，不和用户手动输入的气泡混淆。
- 默认跳过 subagent 会话，防止把父级等待的委派无限延长。

## 开关

```text
/autocontinue status
/autocontinue off
/autocontinue on
```

`off` 会取消仍在收件箱中、由本插件排队的“继续”；已经开始的当前轮次会跑完。`on` 后，下一次任务出错会再次自动发送。开关状态只保存在当前 Host 进程：插件重载或 DSH 重启后，恢复为 `enabledByDefault`（默认配置为 `true`）。
`/autocontinue status` 会同时报告当前开关、继续文案、是否包含子代理。

## 边界

- 只有 `turn/end` 的 `reason.kind === 'error'` 会触发；正常的回答结束后不再自动续轮。
- 如果重试后仍然出错，每次错误都会再发一条“继续”，所以持续性错误仍会连续产生模型调用。要彻底停下用 `/autocontinue off`。
- 以前会无限继续的 `blocked` 停止现在不会触发；用户按停止键取消（`aborted`）也不会触发。
- 等待审批或 `ask_user_question` 回答时，回合仍在进行，不算停止，不会发送“继续”。
- 进程退出或 Agent 被释放时无法从已关闭的进程再发消息；若当前 profile 启用了官方 `session-auto-resume`，它负责重启后继续被中断的会话。
- 在 `cordis.patch.yml` 可改 `enabledByDefault`、`continueText`、`includeSubagents`。把 `includeSubagents` 改为 `true` 会连子代理也继续，需注意委派调用不会自行结束。
- 插件没有额外依赖，使用 Host 现有的 `agents`、`sessions` 和 `commands` 服务。

## 安装

- 要求：DSH `0.3.0-rc.4`（`package.json` 声明 `engines.dsh: ^0.3.0-rc.4`）；更新版本的 DSH 可能需要调整。
- 这是一个本地 bundle，没有 npm 运行时依赖。在 DSH 的 **Plugins / 插件** 页面或通过插件管理器的 `install_bundle` 指向本仓库目录安装；卸载或重装也在插件页面完成。
- 配置项在 `cordis.patch.yml`：`enabledByDefault`、`continueText`、`includeSubagents`。

## 测试

```bash
node --test test/auto-continue.test.mjs
```

测试只使用 Node 内置的 `node:test` 与伪造的 Host 接口，不需要启动 DSH。已验证环境：Node.js 24（Windows）。

GitHub Actions 的 CI workflow 在 `ubuntu-24.04` 上对 Node 20 / 22 / 24 分别执行 `node --check index.js` 与同一组 11 个单测；不启动 DSH Host，也不访问网络。

## 许可

[MIT](LICENSE)
