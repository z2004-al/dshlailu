# 来路

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 的记忆插件。

上下文会消失，来路不会。它做三件事：

1. **`timeline_append`** — 把一段聊完的话题按日期写进「札记」（三天一个文件）。
2. **`household_generate`** — 把某天的对话原文从 DSH 会话文件里逐条提出来，写进「起居注」（一天一个文件），按消息 seq 增量，不重复。
3. **没落盘提醒** — 每 30 分钟检查一次，过去半小时有新对话但还没写进起居注，就发一条 QQ 消息提醒（可选）。

札记是自己写的，提炼想法和重要经历；起居注是机器挖的，保留原话。两者是「想法」和「证据」的关系。

## 安装

需要有 DSH 环境（插件跑在 DSH 进程里，依赖宿主提供的 `@deepseek-ai/schemastery` 和 `@deepseek-ai/dsh-tools`）。

```bash
dsh plugin --profile <你的 profile> add "file:<本目录绝对路径>"
```

装完在 profile 的 `cordis.patch.yml` 里配置（或直接改本目录的 `cordis.patch.yml` 再装）：

```yaml
- insert:
    - id: lailu
      name: dsh-lailu
      config:
        root: "D:\\你的来路目录"
        checkMinutes: 30
        remind: false
```

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `root` | 无，必填 | 来路根目录的绝对路径 |
| `checkMinutes` | `30` | 没落盘提醒的检查间隔（分钟） |
| `remind` | `true` | 是否发 QQ 提醒 |
| `dailyRemindLimit` | `4` | 一天最多提醒几次 |
| `onebotUrl` | `ws://127.0.0.1:3001` | OneBot / NapCat 的 WebSocket 地址 |
| `onebotToken` | 空 | NapCat 的 access token（放 query 里） |
| `targetQQ` | 空 | 提醒发给哪个 QQ 号 |

不发提醒的话，`remind: false`，后面四项不用填。

## 目录结构

```
<root>/
  2026/
    11月/
      札记/
        11月25日-11月27日.md     ← timeline_append 写这里
      起居注/
        11月25日.md              ← household_generate 写这里
  .cursor.json                   ← household_generate 的增量游标
```

札记分组从每月 1 号起，三天一组：1–3、4–6、……、28–30；31 号单独一个文件，2 月平年 28 号单独、闰年 28–29 一个。

## 和 soul-md 怎么配合

`soul-md`（`dsh-soul-md`）管的是「常驻记忆」——core、topic、日记。来路管的是「底料」——札记和起居注。

一套常见的用法：

- core 里放十几条原则和关系；topic 放细节，按需读。
- 日记（`soul-md` 的）写想法，札记（来路的）写当天发生的事。
- 想不起某件事，先翻 `topic` 里的时间线索引，再去 `<root>/<年>/<月>/起居注/` 里找原话。

## 已知限制

- `household_generate` 第一版要手动传会话文件路径（`session.v4.jsonl.zstd`），还没有自动发现会话的入口。
- 会话文件是多帧 zstd，最后一帧如果还没写完会跳过——下一次生成会补上。
- 提醒只在 DSH 进程活着的时候跑，没有系统级定时器。

## License

MIT
