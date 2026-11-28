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
$body = @{
    messages = @(@{ role = "user"; content = "看看全部" })
    timeZone = "Asia/Shanghai"
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:3000/api/chat" -ContentType "application/json; charset=utf-8" -Body $body
```

响应的 `reply` 应描述当前清单。测试多轮指代时，把前面的用户消息和小明的实际回复按顺序放入 `messages`，最后追加本轮用户消息。浏览器会自动传入本地时区，供“今天到期”等查询使用。

## 代码入口

| 文件                                         | 职责                                                   |
| -------------------------------------------- | ------------------------------------------------------ |
| [src/App.tsx](src/App.tsx)                   | 展示聊天记录，提交本轮对话                             |
| [server/index.ts](server/index.ts)           | 将聊天与任务 API 接到同一份存储，启动服务              |
| [server/app.ts](server/app.ts)               | 校验聊天请求，挂载聊天与任务接口                       |
| [server/agent.ts](server/agent.ts)           | 解析中文请求中的操作，处理指代和澄清，根据执行结果回复 |
| [server/model.ts](server/model.ts)           | 选择 DeepSeek 或本机模型客户端                         |
| [server/tasks.ts](server/tasks.ts)           | 处理任务 API 请求和响应                                |
| [server/task-store.ts](server/task-store.ts) | 将本轮改动一起保存到本地 JSON 清单                     |

## 开发检查

```sh
npm run typecheck
npm run lint
npm run fmt:check
npm run build
```

开发服务会监听服务端代码变化。修改前端 TSX 后，运行构建命令再刷新页面。预览构建产物时，先停止开发服务，再运行 `npm start`。如需更换端口，可在 `.env` 中设置 `PORT=3001`，重启后使用终端打印的地址。
