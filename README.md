# qflarebot-plugin-muse-bridge

QFlareBot 插件：把 QQ 私聊与群 @ 消息排队进 D1，暴露 HTTP 接口供外部 Agent（Muse 本体）取消息、回消息。插件不调用任何 LLM，大脑在外部；没消息时零唤醒、零 token。

0.2.0 起群聊非 @ 消息静默存入上下文表（不入队、不唤醒），`GET /api/messages` 返回群 @ 消息时附带 `context`（该群最近上文，默认 30 条，`contextLimit` 可调，`storeContext` 可关）。上下文保留 7 天、每群最多 200 条，cron 每日清理。

0.1.0 已用官方 `@qqbot/plugin-cli` 构建验证（`npm run sync` 通过，`tsc --noEmit` 通过，2026-12-12）；0.2.0 本地仅做 TS 语法检查，正式构建验证待推仓后由面板构建确认。

## 接口（挂在 https://qqbot.spz.loc.cc/p/muse-bridge 下）

| 接口 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/pending/count` | 公开（可关） | 只回 `{pending, latestId}`，不回内容；供无密钥唤醒探测 |
| `GET /api/messages?limit=5` | Bearer | 取并认领待处理消息（认领 10 分钟未回自动放回） |
| `POST /api/reply` `{id, text}` | Bearer | 回复队列消息：窗口内被动回复（群 5 分钟/私聊 60 分钟，带 messageId+msgSeq），过期或失败自动主动发送兜底（群里 @ 提问者） |
| `POST /api/ack` `{id}` | Bearer | 不回复直接结案 |
| `POST /api/send` `{scene, targetId, text}` | Bearer | 主动发消息（群需群主开「机器人主动在群聊内发言」） |

鉴权二选一：插件配置 `bridgeToken`（writeOnly，面板不回显）作 `Authorization: Bearer <token>`；或面板细粒度 API 令牌（`qfb_…`，debug scope 即可覆盖插件 admin 路由，但本插件路由是 public + 自验 token，细粒度令牌走 `authenticated` 通道同样放行）。

长回复自动按 1200 字分片；被动回复最多 5 片，超出部分走主动发送。

## 安装（只支持公开 GitHub 仓库）

QFlareBot 安装插件只认公开 GitHub 仓库（匿名读 manifest + 匿名下载源码，私有仓库 404）。所以：

1. 在用户 GitHub 建公开仓库 `qflarebot-plugin-muse-bridge`，把本目录文件推上去（`src/index.ts`、`package.json`、`tsconfig.json`、`manifest.json`、本 README）。代码里没有任何密钥，公开无妨。
2. 面板 https://qqbot.spz.loc.cc → 插件 → 安装插件，粘贴仓库链接，预检确认后安装，等构建上线（几分钟）。
3. 面板 → 插件 → Muse 桥接 → 配置：填 `bridgeToken`（自己生成长随机串；同一串之后存 Muse Secure Vault 给自定义连接器用，不进聊天、不进代码）。`groupAtOnly` 保持开，`publicCount` 按唤醒方案决定。
4. 群里用：机器人拉进用户是群主的群，手机 QQ 里开「机器人主动在群聊内发言」（超时兜底用）；想要上文上下文，群主还要在 QQ 群设置里把机器人消息范围开为「全部消息」，否则非 @ 消息根本不会推到 Worker、存不下上文。
5. 验证：QQ 私聊机器人发一条 → `GET /api/pending/count` 应为 1 → 带 token `GET /api/messages` 取到 → `POST /api/reply` 回一条，QQ 里应收到。

更新插件：推新 commit 后面板「检查全部更新」→ 更新选中（安装钉 commit，不自动跟随）。

## Muse 侧唤醒方案（零空转）

目标：没消息时模型零唤醒；有消息时尽快醒。

- **探测层（不耗模型 token）**：Muse hooks 的 detector 脚本定时（建议 15–30 秒）`GET /api/pending/count`，`pending>0` 且 `latestId` 比上次大才触发唤醒。计数接口公开、无密钥，detector 里不放任何 secret，只暴露「有几条待处理」这一信息。
- **唤醒后**：Muse 经自定义连接器（Secure Vault 存 bridgeToken，Bearer 头）调 `GET /api/messages` 认领 → 生成回复 → `POST /api/reply`。处理完再查一次计数，有新消息继续，没有就睡。
- **延迟构成**：探测间隔平均半个周期（15–30 秒间隔 → 平均 8–15 秒）+ 唤醒生成数秒。想更快就缩短探测间隔，代价是 Worker 请求数（免费版 10 万/天，30 秒一次约 2880/天，无压力；5 秒一次约 17280/天，也够）。
- **未核实**：hooks detector 的最小轮询间隔、唤醒后能否直达指定旁聊、VM 休眠/重启后 detector 是否自动恢复——需装好后实测。备选：cron 每分钟查计数（有消息才真正跑模型，但 cron 本身每分钟唤醒一次 agent 仍耗少量 token，不如 hooks）。
- **防重复/防丢**：认领超时自动放回；回复成功才标 done；message_id 唯一约束防 QQ 重推重复入队。

## 风险与注意

- 公开计数接口会暴露「机器人有几条待处理消息」，不暴露内容/发送者；介意可在配置关 `publicCount`，但 hooks 无密钥就探测不了（需改走带 token 的连接器轮询，唤醒方式要重新评估）。
- 主动发送受平台频控（单关系 20 QPM、1000 条/天）且群里需群主开主动发言；被动窗口内回复不耗主动额度，优先走被动。
- 插件与框架同 isolate 无沙箱，`permissions` 仅展示；本插件只用 D1 + 发消息。
- D1 写入：每条入队消息 1 行 + 状态更新，量级远低于免费版 10 万行/天；命令消息（如 /sid）被框架先消费，不入队。
- 附件只存 URL 元数据，Muse 侧能否读图/文件取决于连接器与模型，未实测。
