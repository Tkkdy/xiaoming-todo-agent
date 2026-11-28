# 本地开发指南

首次使用请按 [README 的本地启动与验收步骤](README.md) 安装依赖、选择模型并启动服务。下列示例在服务启动后，用第二个 PowerShell 窗口执行。

## 无密钥验证任务 API

下面的示例创建一条测试任务、将它标为完成、读回清单，最后按返回的 ID 删除这条测试任务。它会写入当前开发服务使用的清单。

```powershell
$base = "http://127.0.0.1:3000"
$json = "application/json; charset=utf-8"
$task = Invoke-RestMethod -Method Post -Uri "$base/api/tasks" -ContentType $json -Body '{"title":"接口测试：取样件"}'
Invoke-RestMethod -Method Patch -Uri "$base/api/tasks/$($task.id)" -ContentType $json -Body '{"done":true}'
Invoke-RestMethod -Uri "$base/api/tasks"
Invoke-RestMethod -Method Delete -Uri "$base/api/tasks/$($task.id)"
```

查看清单时，示例任务应保留创建时的 `id`，且 `done` 为 `true`。字段、参数限制和错误响应见[任务 API 定义](server/openapi.yaml)。

## 配置模型后验证聊天 API

```powershell
$history = @(Invoke-RestMethod "http://127.0.0.1:3000/api/session" | ForEach-Object { $_ })
$body = @{
    baseTurnId = if ($history.Count) { $history[-1].requestId } else { $null }
    requestId = [guid]::NewGuid().ToString()
    content = "看看全部"
    timeZone = "Asia/Shanghai"
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/session/turns" -ContentType "application/json; charset=utf-8" -Body $body
```

`baseTurnId` 是发送页面上最后一轮的请求编号；空会话传 null。旧页面发送时收到 409 和 stale 标志，要重新显示最新问题，让用户重新选择。服务明确返回 `outcome: not_committed` 时可编辑原文重新提交；丢回执时沿用原请求编号。响应的 `reply` 描述实际结果。每条新消息生成一个请求编号，重试同一条消息时原样重发同一个 `$body`。服务端会返回已保存的回执。同一编号配不同正文会返回 409。通过 `GET /api/session` 读取会话，通过 `GET /api/tasks` 核对任务。界面从服务恢复完整记录，模型使用最近 24 轮和当前清单。旧接口 `POST /api/chat` 仍接受 `messages`，需要幂等重试的旧客户端须发送相同的 `Idempotency-Key` 请求头。

## 从解压包验证 Windows 流程

在 Windows x64 构建发行包后，有 Edge 和 Playwright 的开发机可运行 `node verify-windows.mjs`。可通过 `XIAOMING_PLAYWRIGHT` 指定已安装的 Playwright 模块路径。默认使用本机预设模型，测试会解压到临时目录，调用真正的启动入口，在浏览器中刷新、停止并重开服务，模拟提交成功后回执丢失，再核对会话和清单。设置 `TODO_ACCEPTANCE_MODEL=live` 并提供 DeepSeek 环境变量可用付费真实模型复跑，结果写在 `dist/windows-smoke-*.json`。

## 代码入口

| 文件                                   | 职责                                                   |
| -------------------------------------- | ------------------------------------------------------ |
| [src/App.tsx](src/App.tsx)             | 展示聊天记录，提交本轮对话                             |
| [server/index.ts](server/index.ts)     | 将聊天与任务 API 接到同一份存储，启动服务              |
| [server/app.ts](server/app.ts)         | 校验聊天请求，挂载聊天与任务接口                       |
| [server/agent.ts](server/agent.ts)     | 解析中文请求中的操作，处理指代和澄清，根据执行结果回复 |
| [server/model.ts](server/model.ts)     | 选择 DeepSeek 或本机模型客户端                         |
| [server/tasks.ts](server/tasks.ts)     | 处理任务 API 请求和响应                                |
| [server/sqlite.ts](server/sqlite.ts)   | 保存任务、会话和回执，导入旧 JSON                      |
| [server/session.ts](server/session.ts) | 恢复上下文，按请求编号去重，原子提交任务和回复         |

## 开发检查

```sh
npm run typecheck
npm run lint
npm run fmt:check
npm run build
```

开发服务会监听服务端代码变化。修改前端 TSX 后，运行构建命令再刷新页面。预览构建产物时，先停止开发服务，再运行 `npm start`。如需更换端口，可在 `.env` 中设置 `PORT=3001`，重启后使用终端打印的地址。

清单按截止日期从早到晚排列，无日期的任务单独显示。「即将到期」为本地明天起七个日历日，「今天到期」「即将到期」「已逾期」仅含未完成任务。筛选只改变当前页面。

无需模型即可发送“明天上午九点提醒我交作业”“把交作业的提醒改到后天下午三点”“取消交作业的提醒”。请使用完整任务名。设置时找不到同名待办会新建；每条待办可有一个提醒，截止日期独立。完成或删除任务会取消待触发提醒。服务运行时，提醒自动进入聊天记录；只关浏览器也会保存。服务停止期间无法通知，重新启动后补发一次。仅提供聊天内提醒。
