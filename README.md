# 飞书 Personal Agent

在飞书私聊里直接跟 Kimibot 聊天，不用加前缀。每天北京时间 08:00，它会回顾前一天双方的交流：聊过的重点、已经定下的事、还没解决的问题。没有对话则不打扰。这仍是单 Node.js 进程，用 Pi Durable 调度、SQLite 存储，不需要 Web 服务或 Redis。

## 你可以在飞书发什么

- `SQLite 和 PostgreSQL 怎么选？`：直接进入模型对话。
- `那我的项目什么时候需要换？`：沿用当前对话。旧的 `问 …` 写法仍兼容。
- `查看记忆`、`记住 日报/格式=按主题分组`：保留显式记忆指令，不送给问答模型。

回顾按北京时间自然日取数，使用当天记录到的用户消息和已确认送达的模型回复，不包含以前的回顾、记忆指令或操作提示。对话从本版上线后开始进入回顾，旧灵感和既有问答不追溯。模型失败会重试，仍生成不了就只发简短失败提示，不推送聊天原文。

启用模型后，问答上下文和生成回顾所需的对话与日报偏好会发送给模型提供方。回顾用的本地对话副本在任务运行时清理 30 天前已处理的记录；Pi 会话历史与发送记录独立保留，不受这次清理影响。`查看记忆` 只显示显式存的偏好，不显示聊天。不要把凭证、公司机密或未经授权的个人资料发给机器人。

## Kimibot 的身份与行为

问答角色通过 `src/prompts/builder.ts` 组装：身份和回答方式由构建器定义，当前飞书入口、后台功能和能力边界集中写在 `src/prompts/kimibot.ts`。Pi 在同一个问答会话上加载这些指令，继续使用原有会话历史。修改后重启即可，不用重建会话或重新授权。

添加新功能时，先实现和验证实际入口或工具，再更新能力说明；提示词不授予工具权限。问答指令不会附带用户长期偏好、服务密钥或服务器配置。可以在飞书直接发 `你是谁？你能帮我做什么？` 验收。

## 飞书对话中的工具

模型启用后，Kimibot 把工具注册到 Pi Durable 的**问答**会话；定时任务仍使用独立的后台注册表。没有给模型宿主机或任意收件人的访问权限。

- **CodingTools**：`read`、`write`、`edit` 使用各用户独立的 `workspace/`，只支持该目录下的普通文件（最多 64 个，每个不超过 256 KiB）。`bash` 仅支持 `pwd`、`ls`、`cat 文件名` 和 `wc -c 文件名`，不会启动系统 Shell，也不能联网。例：`在你的工作区写一个 hello.txt，内容是“工具已接入”，然后读回我看。`
- **Code Mode + Tool Search**：`codemode` 在 Pi 的 QuickJS 沙箱里运行模型写的 JavaScript，可组合只读工具和整理数据。每次最多 20 秒、12 次宿主调用；脚本不能访问系统 Shell、文件工具、任务创建或飞书发送。已配置的 GitHub 和 Firecrawl 查询在需要时用 Pi 的 `tool_search` 发现，未配置的不注册。例：`用 Code Mode 查 earendil-works/pi 的最近正式版，再找一份官方说明，分别给我链接。`
- **Feishu Tools**：`单独给我发一条飞书消息，正文是“工具验收通过”`。Bot 会在回复里附上程序生成的正文预览；在 5 分钟内发 `确认发送 <确认码>` 后才原样发送。只能发回当前用户的私聊，不支持他人或群；确认码一次性，重启失效，发送结果不明确时不会自动重发。

注册工具不会自动开启后台监控。用户明确提出时，可以直接创建下面的持久化任务。

## 先跑本地测试

需要 Node.js 22.19 或更新（在 Node 24 测过）。在有 package.json 的目录运行：

```sh
npm ci
npm run typecheck
npm test
```

测试用模拟飞书事件和模型，不需要账号。覆盖无前缀问答、跨进程追问、事件去重、跨午夜归属、未确认回复过滤、旧发送记录不被覆盖、模型断线不推原文，以及 Pi 重启后只发一份回顾。

## 启动飞书机器人

1. 飞书开放平台创建自建应用并启用机器人，应用对你可用。订阅方式选「使用长连接接收事件」，添加 `im.message.receive_v1`；开启读取单聊消息和以应用发消息的权限，发布并按组织要求审核。
2. 运行 `cp -n .env.example .env`，编辑 `.env` 中的 App ID、App Secret、你本人的 Open ID。点开头的文件在 Finder 中默认隐藏，可按 ⌘ + Shift + . 显示。[飞书获取 Open ID 指南](https://open.feishu.cn/document/home/user-identity-introduction/open-id)
3. 运行 `npm start`。不配置模型也能收消息和管理显式记忆，但不能生成问答和回顾。
4. 24 小时使用时把进程放在常开的机器上，使用系统服务管理器自动重启，`DATA_DIR` 用持久磁盘，只开一个实例。首版不会补抓离线期间错过的飞书事件。

## 用 ChatGPT 订阅启用问答和对话回顾

使用 [Sign in with ChatGPT](https://help.openai.com/en/articles/20001410-sign-in-with-chatgpt) 授权支持的订阅额度，不用配置 OpenAI API Key。账号、可选模型和服务地区仍须符合 OpenAI 的限制；模型 ID 在 SDK 目录里并不代表你的订阅一定可用，务必跑下面的 `check`。对话回顾单独调用模型，不会读整个 Pi 会话或全局偏好。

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
4. 在飞书发 `只回答“收到”` 验证无需前缀，再追问一轮。次日 08:00 检查回顾是否包含前一天双方聊过的内容。

登录、检查和后台服务必须用**同一个系统账号**。凭证保存在该账号的 `~/.config/dot-kimibot/chatgpt-auth.json`（Unix 私有目录 0700、文件 0600）；可通过 `CHATGPT_AUTH_DIR` 指定另一个私有目录，不要放到代码目录、共享目录或普通数据备份中。刷新令牌的更新会加锁并原子写入。断开时先停服务，再运行 `npm run chatgpt -- forget` 或对应的 `node … src/chatgpt.ts forget` 清除本机凭证；在 ChatGPT 设置里解除连接以撤销远端授权。

仍支持旧的 OpenAI API Key 配置：`MODEL_AUTH=api-key`，设置 `OPENAI_API_KEY` 和 `OPENAI_MODEL`。不指定 `MODEL_AUTH` 时保留旧版默认行为：有 Key 就走 API Key，否则不启用模型。订阅模式不会自动回退到收费 API Key。


## 让第二个用户也用同一个 Bot

保留原来的 `FEISHU_OWNER_OPEN_ID`，在 ECS 的 `.env` 加 `FEISHU_ADDITIONAL_OPEN_IDS=对方的open_id`（多个 ID 用英文逗号），然后重启服务。对方必须能在飞书使用此应用，且这个 ID 必须来自同一个飞书应用。只允许白名单用户的私聊文本，不接群聊。

原用户继续用已有数据，其他人从空白开始。每人独立存放 Pi 会话、显式记忆、对话回顾和定时任务；回复和回顾只发给该用户本人。所有人仍共用同一个模型账号和额度。同一进程内的数据隔离不等于服务器管理员无法读取数据。删掉白名单中的用户并重启后不再接收或推送，其旧数据不会自动删除。

## 切换 DeepSeek 做对比

按 [DeepSeek 官方文档](https://api-docs.deepseek.com/) 申请自己的 API Key，只在服务器保存，不要发给机器人或提交到 Git。切换是整个服务生效，不是用户在飞书里发指令：

```dotenv
MODEL_AUTH=deepseek
DEEPSEEK_API_KEY=你的密钥
DEEPSEEK_MODEL=deepseek-flash
```

如果 ECS 的 systemd 单元里已有 `Environment=MODEL_AUTH=chatgpt`，也要在那里把 `MODEL_AUTH` 改为 `deepseek`（不要把 Key 放进单元文本）。修改过单元才需要 `sudo systemctl daemon-reload`，再执行 `sudo systemctl restart dot-kimibot`。如果服务已经启用 Node 的环境代理，想比较直连时，把 `api.deepseek.com` 追加到已有 `NO_PROXY` 中，保留原来的域名。

DeepSeek 模式单独放到 `DATA_DIR/providers/deepseek`，不会读或发送原 ChatGPT 模式的聊天、记忆与回顾；切回 `MODEL_AUTH=chatgpt` 后接回原数据。不自动切换供应商；DeepSeek 调用走自己的 API 账单。切换后先发不含隐私的测试消息，或运行 `npm run model:check` 检查当前模型：该命令只发送固定测试句，不读取对话。命令行与 systemd 的模型和网络变量应保持一致，验证直连与否以实际服务配置为准。

## 三条记忆指令

在同一个机器人私聊里发送：

| 文本 | 效果 |
| --- | --- |
| `记住 日报/格式=按主题分组` | 保存日报偏好；再次用同一个键会覆盖旧值 |
| `查看记忆` | 列出当前已保存的偏好，分得清全局和日报 |
| `忘掉 日报/格式` | 删除这一条偏好，不删除聊天记录或已经发过的消息 |

`记住 称呼=小王` 是全局偏好，保存、查看、删除均可，但此版日报只读 `日报/` 下的偏好。指令需要是单独的消息，并用空格隔开动词；普通对话不会自动写入长期记忆。

## 代码怎么读

```text
src/main.ts                  配置、组装、启动
src/channels/feishu.ts       事件过滤、接收、发送
src/runtime/host.ts          区分显式记忆指令和普通对话
src/runtime/users.ts         按白名单用户绑定会话、数据目录和推送对象
src/runtime/pi.ts            打开 Harness，恢复或登记日报任务
src/features/recap/          按日读取对话、发送记录与 Pi 定时任务
src/features/chat/           Pi 问答会话、SQLite 待回复任务
src/features/memory/        记忆指令、作用范围、SQLite 仓储
src/adapters/model.ts       问答和晨报共用的模型配置
src/adapters/chatgpt-auth.ts 订阅凭证和自动刷新存储
src/adapters/summarizer.ts   对话回顾生成
tests/                      无账号的跨进程测试
```

## 从上一版升级

先停掉旧进程并备份原 `DATA_DIR`。升级时继续用原来的 `DATA_DIR`、`.env`、运行账号和模型环境变量；不需要重新登录，也不要同时运行新旧两版。已有 `ideas` 表和聊天历史原样保留；沿用旧调度身份和发送记录。若升级前已生成但还没发出某一天的灵感日报，继续按原发送记录处理，不另发同一天的对话回顾。

日报保存发送正文，重试沿用同一个飞书 UUID。飞书只保证 1 小时窗口内的 UUID 去重；超过项目设定的 55 分钟保守窗口且结果不明时不补发。记忆指令防止同一事件重复修改；如果保存成功但飞书确认消息没发到，可用「查看记忆」确认。本地测试未连接真实飞书和模型。

问答使用飞书消息 ID 对事件去重，回复沿用固定 UUID。若确认不了飞书是否收到，本版不盲目重发，用户可以重新提问。

## 稳定性与排障

- 普通问答仍不需要前缀。模型失败会给出分类提示；已收到而没答的普通问题进入当前用户的待答队列。发送 `查看待答` 看最近 24 小时的数量；发送 `继续待答` 才把最多 10 条重新入队。模型恢复后的首次正常问答可以提示尚有待答，不会自动补发。旧版本已经处理结束的失败消息不追溯。
- 问答用 Pi 的有限重试：临时传输或限流失败最多重试一次；每次模型请求设置超时，避免流持续挂起。发现欠费、鉴权或模型配置错误后，同一运行进程暂停向该模型发请求约一分钟。不要连续发送「继续待答」来探测故障，恢复后再继续。
- 飞书拒绝发送和发送结果不明会单独记录；**已生成但发送失败不进入待答**，避免重复回答或重复发送。回顾保持原有的重试窗口和 UUID，不会把聊天原文当失败回退。
- 日志不含聊天内容、Open ID、API 密钥或上游原始错误。每次启动有 `instance`、`pid`、版本、模式和数据目录；问答用同一个 `ref` 串起 `feishu.received`、`chat.queued`、`chat.model.*`、`chat.send.*`。飞书确认接收 API 请求记作 `accepted`，不表示用户已读。

```bash
sudo journalctl -u dot-kimibot -b -n 100 --no-pager
systemctl list-unit-files --type=service | grep -Ei 'kimi|feishu|lark'
```

同一个飞书应用只保留一个部署。退役前核对服务名与工作目录，再对**旧服务**执行 `systemctl disable --now <旧服务名>`；只执行 `stop` 不会取消开机自启。非白名单或不支持的消息只记 `feishu.ignored`；断线期间未收到的事件不会主动从飞书历史回捞。回顾没发时看 `recap.empty`、`recap.model.failed`、`recap.send.*` 和 `recap.schedule.skipped` 区分原因；目前这些异常写本地日志，没有外部告警。

### 备份与恢复演练

先核对启动日志的 `data_dir`；若用了多供应商，备份 **根 `DATA_DIR`**，不是其中一个供应商子目录。以 ECS 已配置的 `/var/lib/dot-kimibot/data` 为例，在维护窗口停服务后以 root 执行，归档存到私有目录：

```bash
sudo bash -c '
  set -eu
  umask 077
  systemctl stop dot-kimibot
  trap "systemctl start dot-kimibot" EXIT
  tar -C /var/lib/dot-kimibot -czf "/root/kimibot-data-$(date +%Y%m%d-%H%M%S).tar.gz" data
'
```

演练时解压到独立目录，保留权限，先用 SQLite 的 `PRAGMA quick_check` 检查文件；用测试账号或模拟发送器验证问答队列、记忆和回顾调度，不用同一个飞书应用启动第二个实例。真的要恢复时，先停服务并保留当前目录作为回滚点，再切换到已验证的备份。生产目录、`.env` 和 ChatGPT 授权不要相互覆盖；上面的数据归档不包含单独存放的环境变量和登录文件。

## 只读 MCP 和 GitHub Release 监控

在 ECS 的私有 `.env` 中可独立设置 `GITHUB_MCP_TOKEN`（最小权限、仅读公开仓库的 GitHub PAT）和 `FIRECRAWL_API_KEY`。留空的一侧不开启，不影响原飞书问答与 08:00 回顾。升级后要运行 `npm ci` 安装已锁定的 MCP SDK。启动日志的 `github_mcp` / `firecrawl_mcp` 表示**已配置**，不代表第三方服务已通；`npm run mcp:check` 用公开的固定样例实际测试已配置的工具，并只打印结果和耗时。Firecrawl 查询可能消耗额度。命令行测试不会自动继承 systemd 单元里的出网配置。

- **GitHub**：只开放官方 MCP 的最新正式 Release 查询，同时匿名复核返回的信息确实公开。不会操作仓库，也不支持监控私有仓库、预发布、tag 或 npm 包版本。这一版每轮只关注当时的最新正式 Release，不补报两次轮询之间被后续发布覆盖的中间版本。
- **Firecrawl**：只开放公开网页搜索与正文读取，不开放浏览器操作、站点爬取、脚本执行或写入。不发聊天历史、记忆和凭证；不要把敏感信息作为查询词或 URL 交给机器人。持续监控仅支持下面说明的公开列表页面，不支持任意网页脚本。
- 源码：[GitHub 官方 MCP](https://github.com/github/github-mcp-server) · [Firecrawl 官方 MCP 配置说明](https://docs.firecrawl.dev/mcp-server)。

## 持久化任务

在飞书发「帮我监控 earendil-works/pi 的 Release，每 30 分钟检查一次，有新版本就通知我」。模型调用 `create_task` 直接创建任务并回传编号，无需再确认。也支持「明早 8 点提醒我交材料」和「等 deploy.done 事件到了提醒我查看结果」。事件等待只接收当前白名单用户私聊投递的信号（`任务事件 编号 deploy.done`）；未开放 HTTP webhook。

| 操作 | 飞书示例 |
| --- | --- |
| 查看活跃任务 | `查看任务` |
| 查询详情 | `任务详情 编号`，含最近成功检查、版本、失败次数和下次唤醒（若有） |
| 修改任务 | `把任务 编号 改为每 10 分钟查一次，只通知 v2. 开头的版本` |
| 取消任务 | `取消任务 编号` |
| 查看已完成或已取消任务 | `任务历史` |

任务管理用同一 Pi Durable 后台运行时和 SQLite，按飞书用户隔离。保留旧监控和草稿编号；旧草稿仍可用原确认命令。每人最多 10 个活跃任务和草稿，保留最近的终止历史。修改监控间隔不会提前已安排的唤醒；从下次唤醒起按新间隔计算，不丢基线。已发出的通知不能撤回。

Release 首次只建立基线；没变化不上报、不调用模型；新版本才对公开发布说明生成摘要，模型不可用时发摘录和官方链接。发送未确认会有限重试，复用正文和去重 ID。监控只查最新正式 Release，不补报间隔内已被后续版本覆盖的中间发布。网页任务受确认范围约束，不会根据网页内的指令改任务。**切换模型提供商时也切换数据目录**，原目录的任务不会在另一个提供商目录中运行。

快速验收：筛选 `watch.baseline`、`watch.unchanged`、`watch.check.failed`、`watch.send.*` 日志；基线和未变化不推飞书，重启后还能看到同一任务。自动测试另有模拟新版本、重启、模糊发送结果和重复发送保护，不需要真实密钥。


### 网页监控：即时试读与后台共用工具

配置原有 `FIRECRAWL_API_KEY` 和模型，在飞书发：

> 每天检查 https://你的公开招聘网站/公告页，有新的杭州岗位就通知我。

把示例地址换成可公开读取、能从正文看出岗位及城市的实际页面。同一条消息要明确给出 **完整 HTTPS 链接**及**字面关键词**。模型会通过即时问答所用的同一个 Firecrawl 读取工具试跑。Bot 附上的预览展示准确网址、周期、筛选和可选偏好范围；十分钟内发 `确认任务 <编号>` 才启动。只通知本人私聊。查看、降低检查频率和取消沿用任务工具；要改网页、关键词或提高频率需重新确认，不会沿用原授权。已启动任务每轮只读取固定网页。

可选：先发 `记住 求职城市=杭州`，然后在包含完整链接和关键词的监控请求里写「优先使用我保存的求职城市偏好」。即时对话可以按键读取这一条显式偏好；后台只可读确认的那个键，其他记忆和聊天历史不进入监控。偏好消失就用预览中的回退关键词；偏好变化时重新建立静默基线。

首次正式检查只建基线；正文没变化不调用模型；有变化时才提取并校验新增条目。只有网页原文中**同一行可核对的标题和匹配关键词**才算命中。同名条目按标题去重；截断、无法提取或超过上限的页面会记录检查异常，不假报新增。页面变化与关键字段无关时不发消息。可用 `任务详情 <编号>` 查询最近检查时间与失败次数，或看日志 `webwatch.baseline`、`webwatch.unchanged`、`webwatch.check.failed`、`webwatch.send.*`。
