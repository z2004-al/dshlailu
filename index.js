/**
 * dsh-lailu —— 来路：记忆的底子。
 *
 * 上下文消失之后，这里还在。日记提炼想法和重要经历，来路存原文和事实，
 * 是日记的证据。
 *
 * 本插件做四件事：
 *   1. `timeline_append`：按日期算出三天一组的札记文件，没有就建，有就追加。
 *   2. `household_generate`：从会话文件里把当天原文逐条提出来，写进起居注；按 seq 增量，不重复。
 *   3. 每 30 分钟检查一次：有新对话但没写进来，就发一条 QQ 提醒。
 *   4. 目录和写法规矩写在来路根目录的 README.md 里，插件不替它讲规则。
 *
 * 不做的事：不强制介入回合结束（那要改 DSH 核心，插件更新会覆盖）。
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis 插件名 */
export const name = 'lailu'
/** 需要的宿主服务 */
export const inject = ['tools']

export const Config = z.object({
  /** 来路根目录（必填，安装后按自己的路径配） */
  root: z.string().default(''),
  /** 检查间隔（分钟） */
  checkMinutes: z.number().default(30),
  /** 是否发提醒 */
  remind: z.boolean().default(true),
  /** 一天最多提醒几次 */
  dailyRemindLimit: z.number().default(4),
  /** NapCat 的 WebSocket 地址 */
  onebotUrl: z.string().default('ws://127.0.0.1:3001'),
  /** NapCat 的 access token（放 query 里） */
  onebotToken: z.string().default(''),
  /** 提醒发到这个 QQ（主人） */
  targetQQ: z.string().default(''),
})

const pad = (n) => String(n).padStart(2, '0')

/**
 * 日期 -> 三天一组的文件路径。
 *
 * 分组从每月 1 号起：1-3、4-6、7-9、10-12、13-15、16-18、19-21、22-24、25-27、28-30。
 * 31 号单独一个文件；2 月平年 28 号单独、闰年 28-29 一个。
 */
export function fileForDate(date, root) {
  const y = date.getFullYear()
  const m = date.getMonth() + 1
  const day = date.getDate()
  const daysInMonth = new Date(y, m, 0).getDate()
  const start = Math.floor((day - 1) / 3) * 3 + 1
  const end = Math.min(start + 2, daysInMonth)
  const fileName = start === end
    ? `${m}月${start}日.md`
    : `${m}月${start}日-${m}月${end}日.md`
  return path.join(root, String(y), `${m}月`, '札记', fileName)
}

/** 解析 `YYYY-MM-DD`，按本地时间正午，避免时区把日期推前或推后一天 */
function parseDate(value) {
  if (!value) return new Date()
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!m) throw new Error(`timeline_append: 日期格式要 YYYY-MM-DD，收到「${value}」`)
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0)
}

/** 日期 -> 起居注文件路径（每天一个） */
export function householdFileForDate(date, root) {
  const y = date.getFullYear()
  const m = date.getMonth() + 1
  const d = date.getDate()
  return path.join(root, String(y), `${m}月`, '起居注', `${m}月${d}日.md`)
}

/**
 * 解 zstd 多帧会话文件。
 *
 * DSH 的 session.v4.jsonl.zstd 是多帧拼接的：扫 28 B5 2F FD 帧头逐帧解，
 * 最后一帧如果还没落盘完整会解压失败，跳过即可（下一次生成会补上）。
 */
export function decompressSession(buf) {
  const heads = []
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) heads.push(i)
  }
  const parts = []
  for (let k = 0; k < heads.length; k++) {
    const start = heads[k]
    const end = heads[k + 1] ?? buf.length
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(start, end)))
    } catch { /* 最后一帧可能只写了一半，跳过 */ }
  }
  return Buffer.concat(parts).toString('utf8')
}

/** 从 `<user_message>` 包裹里取正文 */
const cleanUserText = (text) => {
  const m = /<user_message[^>]*>([\s\S]*)<\/user_message>/.exec(text)
  return (m ? m[1] : text).trim()
}

/** 系统注入的「用户侧」文本不是他说的话，丢掉 */
const isSynthetic = (text) =>
  /^(Current runtime context\.|Time sampled while preparing|<system-reminder>|\[Compressed conversation section\])/.test(text.trim())

const pad2 = (n) => String(n).padStart(2, '0')

/** 会话文件里的时间戳（毫秒）-> HH:MM */
function hhmmOf(ms) {
  const t = new Date(ms)
  return `${pad2(t.getHours())}:${pad2(t.getMinutes())}`
}

export function apply(ctx, config) {
  if (!config.root) {
    throw new Error('lailu: 请先在插件配置里设置 root（来路根目录的绝对路径）')
  }
  const cfg = () => config
  let lastWriteAt = 0
  let lastActivityAt = 0
  const reminders = []

  ctx.tools.register(defineTool({
    name: 'timeline_append',
    description:
      'Append one topic-segment entry to 来路 (the durable timeline that outlives the context). ' +
      'The file is picked by 3-day groups from the date; missing year/month directories are created. ' +
      'Write one entry per finished topic segment — not every turn. ' +
      'Tasks and discussions: a 1-3 sentence factual summary. Feelings and jokes: quote the exact words ' +
      'when the fact would not stand without them. When unsure, keep the quote.',
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: '条目正文（Markdown）。一段话题聊完写一条，别把寒暄记成流水账。',
      },
      at: {
        type: 'string',
        description: '可选，事件日期 YYYY-MM-DD，默认今天。补记旧事时用。',
      },
      time: {
        type: 'string',
        description: '可选，事件时间 HH:MM，默认当前时间。补记旧事时用，别把补记的时刻当成发生时刻。',
      },
      topic: {
        type: 'string',
        description: '可选，这段话题的小标题，会写成条目的二级标题。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string' },
          chars: { type: 'integer' },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: `已写进 ${value.file}（${value.chars} 字符）。` },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const text = String(args.text ?? '').trim()
      if (!text) throw new Error('timeline_append: `text` 不能为空')
      const date = parseDate(args.at)
      const file = fileForDate(date, cfg().root)
      await mkdir(path.dirname(file), { recursive: true })
      const now = new Date()
      const hhmm = typeof args.time === 'string' && /^\d{1,2}:\d{2}$/.test(args.time)
        ? args.time
        : `${pad(now.getHours())}:${pad(now.getMinutes())}`
      const head = `## ${hhmm}${args.topic ? ` · ${args.topic}` : ''}`
      const block = `\n${head}\n\n${text}\n`
      await appendFile(file, block, 'utf8')
      lastWriteAt = Date.now()
      return { file, chars: block.length }
    },
    presentCall: (args) => ({ card: 'generic', title: '记入来路', kind: 'other', rawInput: args }),
  }))

  ctx.tools.register(defineTool({
    name: 'household_generate',
    description:
      'Extract the verbatim transcript of one day (or of the not-yet-extracted part of it) from a DSH ' +
      'session file into 来路 起居注. One file per day at 年\\月\\起居注\\M月D日.md; extraction is incremental ' +
      'by message seq, tracked in .cursor.json under the root. Only user/assistant text is kept — system ' +
      'injections, tool calls and reasoning are skipped. This first version requires `session`.',
    parameters: {
      date: {
        type: 'string',
        description: '可选，YYYY-MM-DD，默认今天。补记旧的一天时用。',
      },
      session: {
        type: 'string',
        required: true,
        description: '会话文件路径：…/session.v4.jsonl.zstd（或解压后的 .jsonl）。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          file: { type: 'string' },
          added: { type: 'integer' },
          chars: { type: 'integer' },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: `起居注 ${value.file}：新增 ${value.added} 条（${value.chars} 字符）。` },
      ],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const day = String(args.date ?? '').trim()
      const date = day ? parseDate(day) : new Date()
      const dayKey = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
      const file = householdFileForDate(date, cfg().root)
      const session = String(args.session ?? '').trim()
      if (!session) throw new Error('household_generate: 第一版要传 session（会话文件路径）')

      const cursorPath = path.join(cfg().root, '.cursor.json')
      let cursor = {}
      try { cursor = JSON.parse(await readFile(cursorPath, 'utf8')) } catch { /* 没有游标就从头提 */ }
      const since = Number(cursor[dayKey] ?? 0)

      const raw = await readFile(session)
      const text = session.endsWith('.zstd') ? decompressSession(raw) : raw.toString('utf8')
      const startMs = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime()
      const endMs = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime()

      const events = []
      for (const line of text.split('\n')) {
        if (!line) continue
        let j
        try { j = JSON.parse(line) } catch { continue }
        if (j.type !== 'user/message' && j.type !== 'assistant/message') continue
        if (typeof j.time !== 'number' || j.time < startMs || j.time >= endMs) continue
        if (typeof j.seq !== 'number' || j.seq <= since) continue
        events.push(j)
      }
      if (!events.length) return { file, added: 0, chars: 0 }
      events.sort((a, b) => a.seq - b.seq)

      const lines = []
      let lastStamp = ''
      for (const ev of events) {
        let who
        let body
        if (ev.type === 'user/message') {
          who = '他'
          const parts = (ev.data?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text)
          if (parts.some((p) => isSynthetic(p))) continue
          body = cleanUserText(parts.join('\n'))
        } else {
          who = '我'
          const parts = (ev.data?.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text)
          body = parts.join('\n').trim()
        }
        if (!body) continue
        const stamp = hhmmOf(ev.time)
        if (stamp !== lastStamp) {
          lines.push(`## ${stamp}`, '')
          lastStamp = stamp
        }
        lines.push(`**${who}：**`, '', body, '')
      }
      if (!lines.length) return { file, added: 0, chars: 0 }

      await mkdir(path.dirname(file), { recursive: true })
      let existing = ''
      try { existing = await readFile(file, 'utf8') } catch { /* 新建 */ }
      const bodyText = lines.join('\n')
      if (existing) {
        await appendFile(file, `\n${bodyText}\n`, 'utf8')
      } else {
        const header = `# ${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日\n\n`
        await writeFile(file, header + bodyText + '\n', 'utf8')
      }

      cursor[dayKey] = events[events.length - 1].seq
      await writeFile(cursorPath, JSON.stringify(cursor, null, 2), 'utf8')
      return { file, added: events.length, chars: bodyText.length }
    },
    presentCall: (args) => ({ card: 'generic', title: '生成起居注', kind: 'other', rawInput: args }),
  }))

  // 任何会话事件都算「有活动」，检查器据此判断要不要提醒
  ctx.on('session/event', () => {
    lastActivityAt = Date.now()
  })

  const shouldRemind = (now) => {
    if (!cfg().remind) return false
    // 最近 30 分钟没有任何对话，不催
    if (now - lastActivityAt > 30 * 60 * 1000) return false
    // 刚写过，不催
    if (now - lastWriteAt < 30 * 60 * 1000) return false
    const dayStart = new Date(now)
    dayStart.setHours(0, 0, 0, 0)
    const todayCount = reminders.filter((t) => t >= dayStart.getTime()).length
    if (todayCount >= cfg().dailyRemindLimit) return false
    const hourStart = new Date(now)
    hourStart.setMinutes(0, 0, 0)
    if (reminders.some((t) => t >= hourStart.getTime())) return false
    return true
  }

  const sendQQ = async (text) => {
    if (!cfg().targetQQ) throw new Error('lailu: 没配 targetQQ')
    const url = `${cfg().onebotUrl}?access_token=${encodeURIComponent(cfg().onebotToken)}`
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* ignore */ }
        reject(new Error('lailu: 发提醒超时（8s）'))
      }, 8000)
      const done = (err) => {
        clearTimeout(timer)
        try { ws.close() } catch { /* ignore */ }
        if (err) reject(err)
        else resolve()
      }
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({
          action: 'send_private_msg',
          params: { user_id: Number(cfg().targetQQ), message: text },
          echo: 'lailu-remind',
        }))
      })
      ws.addEventListener('message', (ev) => {
        try {
          const data = JSON.parse(String(ev.data))
          if (data.echo === 'lailu-remind') done(null)
        } catch { /* 不是我们的回包，忽略 */ }
      })
      ws.addEventListener('error', (e) => done(e instanceof Error ? e : new Error(String(e))))
    })
  }

  const check = async () => {
    const now = Date.now()
    if (!shouldRemind(now)) return
    reminders.push(now)
    try {
      await sendQQ('[来路] 过去 30 分钟有新对话，但还没写进起居注。')
    } catch (err) {
      console.error('[lailu] 提醒发送失败：', err?.message ?? err)
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => { check().catch(() => {}) }, Math.max(1, cfg().checkMinutes) * 60 * 1000)
    return () => clearInterval(timer)
  })
}
