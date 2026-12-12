// qflarebot-plugin-muse-bridge
// 把 QQ 私聊与群 @ 消息排队进 D1，暴露带鉴权的 HTTP 接口，
// 供外部 Agent（Muse）取消息、生成回复、再经本插件发回 QQ。
// 群聊非 @ 消息静默存入上下文表（不入队、不唤醒），@ 消息取回时附带最近上文。
// 本插件不调用任何 LLM；大脑在外部。代码里不含任何密钥：
// 鉴权 token 由面板插件配置（writeOnly）注入，或用面板细粒度 API 令牌走 auth:'admin' 通道。

import { definePlugin } from '@qqbot/sdk'
import type { PluginContext, RouteInput, Session } from '@qqbot/sdk'

interface Config {
  /** 外部 Agent 调接口用的 Bearer token；面板里填，writeOnly 不回显。留空则只认面板登录态/细粒度令牌 */
  bridgeToken: string
  /** 是否允许未鉴权查询待处理计数（只暴露数量，不暴露内容；供无密钥的唤醒探测用） */
  publicCount: boolean
  /** 群消息是否只收 @ 机器人的（默认 true：非 @ 只存上下文不入队；关掉则全量群消息都入队，烧外部 Agent token，慎开） */
  groupAtOnly: boolean
  /** 是否静默保存群聊上文供 @ 时带上下文（默认 true；旧配置缺失时也按 true） */
  storeContext: boolean
  /** @ 消息附带的上文条数（默认 30，0 表示不带） */
  contextLimit: number
}

interface QueueRow {
  id: number
  scene: string
  target_id: string
  user_id: string
  user_name: string
  group_nickname: string | null
  content: string
  attachments: string
  message_id: string | null
  ts: number
  status: string
  reply_count: number
}

const PASSIVE_WINDOW_MS: Record<string, number> = {
  group: 5 * 60_000, // 群被动回复 5 分钟
  c2c: 60 * 60_000, // 私聊被动回复 60 分钟
}
const MAX_PASSIVE_CHUNKS = 5
const CHUNK_CHARS = 1200
const CLAIM_TIMEOUT_MS = 10 * 60_000
const CONTEXT_KEEP_PER_GROUP = 200 // 每群上下文保留上限，cron 清理时裁剪
const CONTEXT_RETENTION_MS = 7 * 24 * 3600_000

interface ContextRow {
  user_id: string
  user_name: string
  group_nickname: string | null
  content: string
  ts: number
}

function contextLimitOf(ctx: PluginContext<Config>): number {
  const n = Number(ctx.config.contextLimit ?? 30)
  if (!Number.isFinite(n)) return 30
  return Math.min(100, Math.max(0, Math.floor(n)))
}

function storeContextEnabled(ctx: PluginContext<Config>): boolean {
  return ctx.config.storeContext !== false // 旧配置没有该字段时默认开
}

async function ensureTable(ctx: PluginContext<Config>) {
  await ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS {queue} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scene TEXT NOT NULL,
      target_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL DEFAULT '',
      group_nickname TEXT,
      content TEXT NOT NULL,
      attachments TEXT NOT NULL DEFAULT '[]',
      message_id TEXT UNIQUE,
      ts INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      claimed_at INTEGER,
      reply_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS {queue_status} ON {queue}(status, id);
    CREATE TABLE IF NOT EXISTS {context} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL DEFAULT '',
      group_nickname TEXT,
      content TEXT NOT NULL,
      message_id TEXT UNIQUE,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS {context_target_ts} ON {context}(target_id, ts, id)
  `)
}

async function storeContext(ctx: PluginContext<Config>, session: Session, content: string) {
  if (!storeContextEnabled(ctx)) return
  await ctx.db.run(
    `INSERT OR IGNORE INTO {context}
       (target_id, user_id, user_name, group_nickname, content, message_id, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    session.targetId,
    session.userId,
    session.userName ?? '',
    session.groupNickname ?? null,
    content,
    session.messageId ?? null,
    session.timestamp || Date.now(),
  )
}

async function enqueue(ctx: PluginContext<Config>, session: Session) {
  let content = (session.displayContent ?? session.content ?? '').trim()
  if (!content && !(session.attachments?.length)) {
    // 空 @（只 @ 机器人没说话）也入队，让 Muse 结合上文自然回应；
    // 非 @ 的空消息仍过滤。
    if (!session.atMe) return
    content = '（只 @ 了你，没说话）'
  }
  await ensureTable(ctx)
  if (session.scene === 'group') {
    // 群消息一律静默存上文（含 @ 别人的，@ 我的也存，后续 @ 时能接上）；
    // 是否入队另行判断，存上文本身不触发唤醒计数。
    if (content) await storeContext(ctx, session, content)
    if (!session.atMe && ctx.config.groupAtOnly) return // 非 @：只存上文
    if (session.addressedToOthers && !session.atMe) return
  }
  await ctx.db.run(
    `INSERT OR IGNORE INTO {queue}
       (scene, target_id, user_id, user_name, group_nickname, content, attachments, message_id, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    session.scene,
    session.targetId,
    session.userId,
    session.userName ?? '',
    session.groupNickname ?? null,
    content,
    JSON.stringify(session.attachments ?? []),
    session.messageId ?? null,
    session.timestamp || Date.now(),
  )
}

function authorized(input: RouteInput<Config>): boolean {
  if (input.authenticated) return true // 面板登录态 / 细粒度 API 令牌（debug 等 scope）
  const token = input.ctx.config.bridgeToken
  if (!token) return false
  const header = input.request.headers.get('authorization') ?? ''
  return header === `Bearer ${token}`
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

// <qqbot-at-user id="..."/> 艾特标记只在 markdown 消息里生效，
// 纯文本发送会被 QQ 原样显示（2026-12-12 实测）。含标记时改走 markdown，
// 并带一份去掉标记的纯文本作 markdown 被拒时的降级兜底。
const AT_USER_RE = /<qqbot-at-user\s+id="[^"]+"\s*\/>/
function outgoing(text: string): string | { markdown: { content: string }; text: string } {
  if (!AT_USER_RE.test(text)) return text
  return { markdown: { content: text }, text: text.replace(/<qqbot-at-user\s+id="[^"]+"\s*\/>\s*/g, '') }
}

function chunkText(text: string): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest.length > CHUNK_CHARS) {
    let cut = rest.lastIndexOf('\n', CHUNK_CHARS)
    if (cut < CHUNK_CHARS / 2) cut = CHUNK_CHARS
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks.length ? chunks : ['（空回复）']
}

export default definePlugin<Config>({
  name: 'muse-bridge',
  displayName: 'Muse 桥接',
  description: '私聊与群 @ 消息入队，外部 Agent（Muse）经 HTTP 接口取消息并回消息',
  permissions: ['db', 'proactive', 'net'],
  configSchema: {
    type: 'object',
    properties: {
      bridgeToken: {
        type: 'string',
        title: '桥接 Token',
        writeOnly: true,
        description: '外部 Agent 调用接口的 Bearer token，自己生成一串长随机字符串填进来；留空则只认面板令牌',
      },
      publicCount: { type: 'boolean', title: '公开待处理计数', default: true },
      groupAtOnly: {
        type: 'boolean',
        title: '群消息只收 @ 我的',
        default: true,
        description: '开：非 @ 群消息只静默存上文不入队；关：全量群消息都入队（烧 token，慎开）',
      },
      storeContext: {
        type: 'boolean',
        title: '静默保存群聊上文',
        default: true,
        description: '群消息存入上下文表，@ 机器人时把最近上文一起给外部 Agent；需群主在 QQ 群设置里把机器人消息范围开为全部',
      },
      contextLimit: {
        type: 'number',
        title: '@ 时附带上文条数',
        default: 30,
        description: '取消息时每条群 @ 附带该群最近多少条上文（0 表示不带，上限 100）',
      },
    },
  },
  defaultConfig: { bridgeToken: '', publicCount: true, groupAtOnly: true, storeContext: true, contextLimit: 30 },

  hooks: {
    async onInstall(ctx) {
      await ensureTable(ctx)
    },
  },

  // 命令消息先被 commands 消费（block 默认 true），不会进这里；
  // /sid 等内置命令照常工作，其余私聊/@ 消息入队等外部 Agent。
  events: {
    'qq.c2c.message': async ({ session, ctx }) => {
      await enqueue(ctx, session)
    },
    'qq.group.at_message': async ({ session, ctx }) => {
      await enqueue(ctx, session)
    },
    'qq.group.message': async ({ session, ctx }) => {
      await enqueue(ctx, session)
    },
  },

  cron: {
    cleanup: {
      cron: '17 3 * * *', // UTC 03:17，删 7 天前已完成/失败的记录，防队列无限涨
      async handler({ ctx }) {
        await ensureTable(ctx)
        const cutoff = Date.now() - CONTEXT_RETENTION_MS
        await ctx.db.run(
          `DELETE FROM {queue} WHERE status IN ('done','failed') AND ts < ?`,
          cutoff,
        )
        // 上下文：删 7 天前的，再按群裁到最近 CONTEXT_KEEP_PER_GROUP 条防无限涨
        await ctx.db.run(`DELETE FROM {context} WHERE ts < ?`, cutoff)
        await ctx.db.run(
          `DELETE FROM {context} WHERE id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY ts DESC, id DESC) AS rn
               FROM {context}
             ) WHERE rn > ?
           )`,
          CONTEXT_KEEP_PER_GROUP,
        )
      },
    },
  },

  routes: [
    {
      // 唤醒探测：只回数量与最新 id，不回内容。publicCount 关掉时需鉴权。
      method: 'GET',
      path: '/api/pending/count',
      handler: async (input) => {
        if (!input.ctx.config.publicCount && !authorized(input)) return json({ error: 'unauthorized' }, 401)
        await ensureTable(input.ctx)
        const row = await input.ctx.db.first<{ n: number; latest: number | null }>(
          `SELECT COUNT(*) AS n, MAX(id) AS latest FROM {queue} WHERE status = 'pending'`,
        )
        return json({ pending: row?.n ?? 0, latestId: row?.latest ?? 0 })
      },
    },
    {
      // 取消息并认领（pending -> claimed）；认领超时未回的自动放回 pending。
      method: 'GET',
      path: '/api/messages',
      handler: async (input) => {
        if (!authorized(input)) return json({ error: 'unauthorized' }, 401)
        const ctx = input.ctx
        await ensureTable(ctx)
        const now = Date.now()
        await ctx.db.run(
          `UPDATE {queue} SET status = 'pending', claimed_at = NULL
           WHERE status = 'claimed' AND claimed_at < ?`,
          now - CLAIM_TIMEOUT_MS,
        )
        const limit = Math.min(20, Math.max(1, Number(new URL(input.request.url).searchParams.get('limit') ?? 5) || 5))
        const rows = await ctx.db.all<QueueRow>(
          `SELECT * FROM {queue} WHERE status = 'pending' ORDER BY id ASC LIMIT ?`,
          limit,
        )
        for (const row of rows) {
          await ctx.db.run(`UPDATE {queue} SET status = 'claimed', claimed_at = ? WHERE id = ?`, now, row.id)
        }
        const ctxLimit = storeContextEnabled(ctx) ? contextLimitOf(ctx) : 0
        const messages = []
        for (const r of rows) {
          // 群消息附带该群最近上文（不含当前这条、只取它之前的），按时间正序；私聊为空数组
          let context: { userId: string; userName: string; groupNickname: string | null; content: string; ts: number }[] = []
          if (r.scene === 'group' && ctxLimit > 0) {
            const ctxRows = await ctx.db.all<ContextRow>(
              `SELECT user_id, user_name, group_nickname, content, ts FROM {context}
               WHERE target_id = ? AND ts <= ?
                 AND (message_id IS NULL OR message_id != ?)
                 AND NOT (ts = ? AND user_id = ? AND content = ?)
               ORDER BY ts DESC, id DESC LIMIT ?`,
              r.target_id,
              r.ts,
              r.message_id ?? '',
              r.ts,
              r.user_id,
              r.content,
              ctxLimit,
            )
            context = ctxRows.reverse().map((c) => ({
              userId: c.user_id,
              userName: c.user_name,
              groupNickname: c.group_nickname,
              content: c.content,
              ts: c.ts,
            }))
          }
          messages.push({
            id: r.id,
            scene: r.scene,
            targetId: r.target_id,
            userId: r.user_id,
            userName: r.user_name,
            groupNickname: r.group_nickname,
            content: r.content,
            attachments: JSON.parse(r.attachments || '[]'),
            messageId: r.message_id,
            ts: r.ts,
            passiveUntil: r.ts + (PASSIVE_WINDOW_MS[r.scene] ?? 0),
            context,
          })
        }
        return json({ messages })
      },
    },
    {
      // 回复一条队列消息：窗口内走被动回复（带 messageId），过期/失败走主动发送兜底。
      method: 'POST',
      path: '/api/reply',
      handler: async (input) => {
        if (!authorized(input)) return json({ error: 'unauthorized' }, 401)
        const ctx = input.ctx
        const body = (await input.request.json().catch(() => null)) as { id?: number; text?: string } | null
        if (!body?.id || !body.text?.trim()) return json({ error: 'need id and text' }, 400)
        await ensureTable(ctx)
        const row = await ctx.db.first<QueueRow>(`SELECT * FROM {queue} WHERE id = ?`, body.id)
        if (!row) return json({ error: 'not found' }, 404)
        if (row.status === 'done') return json({ error: 'already replied' }, 409)

        const target = { scene: row.scene as 'group' | 'c2c', id: row.target_id }
        const chunks = chunkText(body.text)
        const inWindow = Date.now() - row.ts < (PASSIVE_WINDOW_MS[row.scene] ?? 0)
        let mode: 'passive' | 'proactive' = 'proactive'
        let lastError: string | undefined
        let sent = 0

        for (let i = 0; i < chunks.length; i++) {
          const text = chunks[i]!
          let result
          if (inWindow && row.message_id && i < MAX_PASSIVE_CHUNKS) {
            result = await ctx.api.sendMessage(target, outgoing(text), {
              messageId: row.message_id,
              msgSeq: row.reply_count + i + 1,
            })
            if (result.ok) mode = 'passive'
          }
          if (!result?.ok) {
            // 主动兜底：群里 @ 提问者，免得不知道回谁（需群主开主动发言）
            const prefix = row.scene === 'group' && i === 0 ? `<qqbot-at-user id="${row.user_id}" /> ` : ''
            result = await ctx.api.sendMessage(target, outgoing(prefix + text))
            if (result.ok && mode !== 'passive') mode = 'proactive'
          }
          if (!result.ok) {
            lastError = result.error ?? `status ${result.status}`
            break
          }
          sent++
        }

        const ok = sent === chunks.length
        await ctx.db.run(
          `UPDATE {queue} SET status = ?, reply_count = reply_count + ? WHERE id = ?`,
          ok ? 'done' : 'failed',
          sent,
          row.id,
        )
        return json({ ok, mode, sent, chunks: chunks.length, error: lastError }, ok ? 200 : 502)
      },
    },
    {
      // 不回复直接结案（如判定为噪音消息）
      method: 'POST',
      path: '/api/ack',
      handler: async (input) => {
        if (!authorized(input)) return json({ error: 'unauthorized' }, 401)
        const body = (await input.request.json().catch(() => null)) as { id?: number } | null
        if (!body?.id) return json({ error: 'need id' }, 400)
        await ensureTable(input.ctx)
        await input.ctx.db.run(`UPDATE {queue} SET status = 'done' WHERE id = ? AND status != 'done'`, body.id)
        return json({ ok: true })
      },
    },
    {
      // 外部 Agent 主动发消息（群需群主开主动发言；受平台频控）
      method: 'POST',
      path: '/api/send',
      handler: async (input) => {
        if (!authorized(input)) return json({ error: 'unauthorized' }, 401)
        const body = (await input.request.json().catch(() => null)) as
          | { scene?: string; targetId?: string; text?: string }
          | null
        if (!body?.targetId || !body.text?.trim() || (body.scene !== 'group' && body.scene !== 'c2c')) {
          return json({ error: 'need scene(group|c2c), targetId, text' }, 400)
        }
        let sent = 0
        let lastError: string | undefined
        for (const text of chunkText(body.text)) {
          const result = await input.ctx.api.sendMessage(
            { scene: body.scene, id: body.targetId },
            outgoing(text),
          )
          if (!result.ok) {
            lastError = result.error ?? `status ${result.status}`
            break
          }
          sent++
        }
        return json({ ok: !lastError, sent, error: lastError }, lastError ? 502 : 200)
      },
    },
  ],
})
