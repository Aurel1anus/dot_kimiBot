# 飞书 Personal Agent

早上 08:00（北京时间）回一份昨日日报。白天私聊机器人发文字即可，普通文字只进灵感收件箱。支持可查看、修改、删除的偏好，以及独立的 LLM 连续问答；仍然是单 Node.js 进程、Pi Durable 调度、SQLite 保存数据，不用 Web 服务或 Redis。

## 你可以在飞书发什么

- `想做一个检索论文引文的工具`：普通文字照旧进灵感收件箱，不立即回复。
- `问 SQLite 和 PostgreSQL 怎么选？`：模型回答，不进入晨报。
- `问 那我的项目什么时候需要换？`：沿用之前的问答上下文。每次都加「问」和一个空格，问号不是必需。
- `查看记忆` 等记忆指令照旧。

问答、灵感和长期偏好相互隔离。问答只用问答会话，不会自动读灵感、日报或偏好，也不使用外部工具。配置模型后，你的问答内容和当前会话上下文会发送给模型提供方。问答记录另存在 `DATA_DIR` 的 `chat-*.sqlite`，因此重启还能追问。它不是「记忆」表，`查看记忆` 不显示聊天记录；不建议把凭证、公司机密或未经授权的个人资料发给机器人。

## Kimibot 的身份与行为

问答角色通过 `src/prompts/builder.ts` 组装：身份和回答方式由构建器定义，当前飞书入口、后台功能和能力边界集中写在 `src/prompts/kimibot.ts`。Pi 在同一个问答会话上加载这些指令，继续使用原有会话历史。修改后重启即可，不用重建会话或重新授权。

添加新功能时，先实现和验证实际入口或工具，再更新能力说明；提示词不授予工具权限。本版不会把用户长期偏好、服务密钥或服务器配置塞进问答指令，也不会改变消息路由或日报内容。可以在飞书发 `问 你是谁？你能帮我做什么，哪些事现在还做不了？` 验收。

## 先跑本地测试

需要 Node.js 22.19 或更新（在 Node 24 测过）。在有 package.json 的目录运行：

```sh
npm ci
npm run typecheck
npm test
```

测试用模拟飞书事件和模拟发送，不用任何账号。它验证：只收自己的消息；普通消息不产生记忆；同键覆盖、查看和忘掉；重投命令不会覆盖新值；只把日报偏好传给总结；新进程从同一个 Pi 任务继续，最终只生成一份昨天的日报。另有模拟模型覆盖跨进程追问、问答去重、失败回复、无模型提示，以及等待模型时仍可收灵感。

## 启动飞书机器人

1. 飞书开放平台创建自建应用并启用机器人，应用对你可用。订阅方式选「使用长连接接收事件」，添加 `im.message.receive_v1`；开启读取单聊消息和以应用发消息的权限，发布并按组织要求审核。
2. 运行 `cp -n .env.example .env`，编辑 `.env` 中的 App ID、App Secret、你本人的 Open ID。点开头的文件在 Finder 中默认隐藏，可按 ⌘ + Shift + . 显示。[飞书获取 Open ID 指南](https://open.feishu.cn/document/home/user-identity-introduction/open-id)
3. 运行 `npm start`。不配置模型也可以运行：早上会回一份昨日原文清单；`问 …` 会提示如何配置模型。
4. 24 小时使用时把进程放在常开的机器上，使用系统服务管理器自动重启，`DATA_DIR` 用持久磁盘，只开一个实例。首版不会补抓离线期间错过的飞书事件。

## 用 ChatGPT 订阅启用问答和 AI 晨报

使用 [Sign in with ChatGPT](https://help.openai.com/en/articles/20001410-sign-in-with-chatgpt) 授权支持的订阅额度，不用配置 OpenAI API Key。账号、可选模型和服务地区仍须符合 OpenAI 的限制；模型 ID 在 SDK 目录里并不代表你的订阅一定可用，务必跑下面的 `check`。问答上下文和生成晨报所需的笔记与日报偏好会发送给 OpenAI；晨报不会读问答上下文，全局偏好不会传。

1. 更新代码后执行 `npm ci`，给原有 `.env` 加一行 `MODEL_AUTH=chatgpt`，`OPENAI_API_KEY` 留空。`OPENAI_MODEL` 可留空（本版默认 `gpt-5.4-mini`），也可指定订阅可用且 Pi 支持的模型。
2. 本地运行时，在项目目录执行 `npm run chatgpt -- login`，用同一台电脑的浏览器打开终端给出的链接，在 ChatGPT 确认授权。然后执行 `npm run chatgpt -- check`，成功后启动或重启机器人。
3. ECS 运行时，若你的服务沿用部署指南的 `kimibot` 账号，在你电脑的终端开一个 **SSH 本地转发**会话（替换登录用户和地址，端口非 22 时加 `-p 你的端口`）：

   ```sh
   ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:1455:127.0.0.1:1455 登录用户@服务器地址
   ```

   不要在 ECS 安全组里放行 1455。保持这个 SSH 窗口开着，在该窗口里执行：

   ```sh
   cd /opt/dot-kimibot
   sudo systemctl stop dot-kimibot  # 已安装 systemd 服务时才执行
   sudo -H -u kimibot /opt/dot-node24/bin/node --env-file=.env src/chatgpt.ts login
   sudo -H -u kimibot /opt/dot-node24/bin/node --env-file=.env src/chatgpt.ts check
   sudo systemctl start dot-kimibot
   ```

   用 **你电脑**的浏览器打开授权链接，回调通过 SSH 到 ECS。不要把授权链接、回调、Cookie 或令牌发给别人。检查失败也可以继续启动服务；把 `MODEL_AUTH=off` 可明确回到无模型模式。
4. 在飞书发 `问 只回答“收到”` 验证问答，再发一条普通文字验证次日 08:00 晨报。订阅登录失效或模型不可用时，聊天可能答不了，晨报会降级为昨日原文，灵感仍正常保存。

登录、检查和后台服务必须用**同一个系统账号**。凭证保存在该账号的 `~/.config/dot-kimibot/chatgpt-auth.json`（Unix 私有目录 0700、文件 0600）；可通过 `CHATGPT_AUTH_DIR` 指定另一个私有目录，不要放到代码目录、共享目录或普通数据备份中。刷新令牌的更新会加锁并原子写入。断开时先停服务，再运行 `npm run chatgpt -- forget` 或对应的 `node … src/chatgpt.ts forget` 清除本机凭证；在 ChatGPT 设置里解除连接以撤销远端授权。

仍支持旧的 OpenAI API Key 配置：`MODEL_AUTH=api-key`，设置 `OPENAI_API_KEY` 和 `OPENAI_MODEL`。不指定 `MODEL_AUTH` 时保留旧版默认行为：有 Key 就走 API Key，否则不启用模型。订阅模式不会自动回退到收费 API Key。


## 三条记忆指令

在同一个机器人私聊里发送：

| 文本 | 效果 |
| --- | --- |
| `记住 日报/格式=按主题分组` | 保存日报偏好；再次用同一个键会覆盖旧值 |
| `查看记忆` | 列出当前已保存的偏好，分得清全局和日报 |
| `忘掉 日报/格式` | 删除这一条偏好，不删除原始笔记或已经发过的消息 |

`记住 称呼=小王` 是全局偏好，保存、查看、删除均可，但此版日报只读 `日报/` 下的偏好。指令需要是单独的消息，并用空格隔开动词；直接发送一段灵感不会自动写入记忆。无模型的原文清单模式不应用生成偏好。没有笔记则不发日报。

## 代码怎么读

```text
src/main.ts                  配置、组装、启动
src/channels/feishu.ts       事件过滤、接收、发送
src/runtime/host.ts          分流普通文字、记忆指令与「问」
src/runtime/pi.ts            打开 Harness，恢复或登记日报任务
src/features/ideas/         业务规则、SQLite 仓储、Pi 日报任务
src/features/chat/           Pi 问答会话、SQLite 待回复任务
src/features/memory/        记忆指令、作用范围、SQLite 仓储
src/adapters/model.ts       问答和晨报共用的模型配置
src/adapters/chatgpt-auth.ts 订阅凭证和自动刷新存储
src/adapters/summarizer.ts   模型摘要或原文清单
tests/                      无账号的跨进程测试
```

## 从上一版升级

先停掉旧进程并备份旧 `data/`。新版本用同一配置，`DATA_DIR` 指向原来的数据目录（建议在 `.env` 填绝对路径），再 `npm start`。不要同时启动新旧两版。新版保留 `ideas`、`deliveries` 和原 Pi 任务标识，只在业务数据库新增问答表，并另建问答会话数据库；不会把旧灵感自动导入记忆。换到新目录时也可以只复制配置和数据，不复制旧 node_modules。

日报保存发送正文，重试沿用同一个飞书 UUID。飞书只保证 1 小时窗口内的 UUID 去重；超过项目设定的 55 分钟保守窗口且结果不明时不补发。记忆指令防止同一事件重复修改；如果保存成功但飞书确认消息没发到，可用「查看记忆」确认。本地测试未连接真实飞书和模型。

问答使用飞书消息 ID 对事件去重，回复沿用固定 UUID。若确认不了飞书是否收到，本版不盲目重发，用户可以重新提问。
