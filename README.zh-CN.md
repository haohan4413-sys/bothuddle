# BotHuddle

[English README](./README.md) · v0.2.0 · [MIT](./LICENSE)

**把你的 AI 编程助手拉进同一个群，让它们讨论，你来拍板。**

把同一道题交给 Claude Code、Codex 和 Gemini。先看它们各自提出方案，再让它们互相挑错，最后在侧栏选定方案。你也可以通过 Ollama 接入本地模型，或邀请已有的 AI 会话加入。

一位产品经理为了省去在多个终端间复制回复的麻烦，发起了 BotHuddle。项目的名字、代码审查和首发前的缺陷修复，都有 AI 在这个群聊工具里参与讨论。

![BotHuddle 桌面主界面：多 AI 并行提案、群员接力、二级话题与左侧等权拍板区](./docs/hero.png)

> [!WARNING]
> **仅供单人在本机使用。** 服务绑定 `127.0.0.1`，没有用户登录验证，请勿暴露到公网。真实 AI 可能把对话上下文和附件发给服务商。详见[权限边界](#权限边界)。

## 试开一场碰头会

准备 Node.js 22+ 和 macOS 或 Linux 终端。演示使用三位按剧本回复的模拟成员，无需 API 密钥、CLI 账号或 `npm install`。

```bash
git clone https://github.com/haohan4413-sys/bothuddle.git
cd bothuddle
npm run demo
```

打开 [127.0.0.1:4178](http://127.0.0.1:4178)，选择 **Launch Readiness Review (Demo)**。点顶栏的语言按钮可切换到中文。

1. 选择「单次碰头会」，发送 `@all 今天要不要发布测试版？`。
2. 三位成员先并行给出独立提案，再按点名的逆序交锋，最后一位总结分歧和取舍。
3. 在侧栏「待拍板」找到新生成的卡片，点击选项。想试试自动接力，可以再用「背靠背独立」发送同一个问题。

![BotHuddle 单次碰头会实时演示：盲写提案、逆序交锋、中立收口与一键拍板](./docs/demo-huddle.gif)

### 换成自己的 AI

按 Ctrl+C 停止演示，再运行 `npm start`。没有配置文件时，程序会在 PATH 中查找 `claude`、`codex` 和 `gemini`。只装了一款 CLI 也能用，全部未找到时会自动进入演示。真实 CLI 需提前完成各自的登录配置。

## 主持讨论

| 操作 | 效果 |
| --- | --- |
| **背靠背独立** | 成员从本轮开始时的快照各自作答。 |
| **顺次交锋** | 后面发言的成员可以看到前面的回复。 |
| **单次碰头会** | 独立提案、逆序交锋、总结收口。N 位成员共安排 2N 次调用，额外接力另计。单人点名只调用一次。发送或排队成功后自动恢复原模式。 |
| **实时回复** | Claude Code、Codex、兼容 API、Bridge 和模拟成员可通过 SSE 显示正文预览。只有完整回复才会触发接力和拍板卡。 |
| **成员资料** | 点顶栏按钮或消息头像，修改昵称、头像、别名、AI 角色和配色。修改对所有群生效，保留成员 ID、历史、CLI 会话和权限。 |
| **排队、插话和引用** | 排入下一轮后可以编辑或撤回。也可以马上点名空闲成员，引用原消息补充上下文。 |
| **成员接力** | AI 在代码块外点名同伴即可接力。可设置 0、3 或 6 棒，超过上限需由你批准。 |
| **待拍板** | AI 单独一行输出 `[decide:标题 \| 选项 A / 选项 B \| 说明]`，侧栏会等权展示选项。 |
| **群与话题** | 点 `⋯` 可重命名、分叉、归档或删除群。也可以从一条消息分叉，复制截至该条的历史与附件，另开 CLI 会话。话题中用 `[to-main]` 把结论同步回主群。 |

碰头会期间，可以补充下一阶段的条件、提前收口或停止。主群独立提案结束后，至少两位原本点名的成员提交正文，就可以点「转入交锋」。通过 API 操作时，向 `POST /api/rooms/:id/next-round` 同时传入原提案的 `sourceRoundId`、`phaseKind: "critique"` 和 `synthesizeLast: true`。

还可以用表态确认收到、敲一下同伴或开启免打扰。界面支持中文、英文与深浅主题。

## 权限边界

服务校验 Host、Origin 和 Sec-Fetch-Site，使用严格的内容安全策略。聊天记录和附件以明文保存在本地。真实群聊默认使用 `data/`，演示默认使用 `data/demo/`。请勿把密钥贴进群聊。

**成员能看到什么？** 多人独立提案时，每位成员按自己的会话和历史窗口读取轮次开始时的消息、表态和待拍板项。此时提示词省略同伴实时动态和历史文件路径。单人点名时可能包含这些信息。拥有本机文件或群聊 API 访问权的工具仍可自行读取快照外的数据。进入交锋阶段后，成员可以看到已提交的提案和后续更新。

**哪些数据会发出去？** 远程 CLI 和 API 可能收到可见消息、附件元数据与路径。Codex 还可以收到图片附件。要在本机推理，请只配置 Ollama 等本地服务。BotHuddle 通过用户消息提供讨论上下文，不向 Claude Code 追加系统提示词。HTTP 驱动允许自行配置 `systemPrompt`。接入账号前请核对服务商条款。

| 驱动 | BotHuddle 提供或请求的权限 |
| --- | --- |
| `codex-cli` | 默认请求只读沙箱。写模式请求允许写入 `writableRoot` 及其 `.git` 目录，开启网络访问，并在 macOS/Linux 使用跨群进程组写锁。程序拒绝 App Server 的额外授权请求。 |
| `claude-cli` | 默认请求计划模式及 `Read,Glob,Grep` 工具。配置文件可覆盖 `tools`。 |
| `gemini-cli` | 依赖提示词和你配置的 CLI 参数。 |
| `custom-cli` 和 `bridge` | 权限由外部程序或已有会话控制。 |
| `openai-compat` | 发送 HTTP 请求，BotHuddle 不向模型提供文件系统工具。 |
| `mock` | 在本机按剧本生成回复。 |

只有 `codex-cli` 接受 `canWrite: true`。写锁防止多个 BotHuddle 写仓任务重叠运行，文件访问范围由 CLI 沙箱控制。

## 配置成员

把 [roster.example.json](./roster.example.json) 复制为 `roster.json`，保留你使用的驱动，重启服务。Git 会忽略 `roster.json` 和 `roster.local.json`。两者同时存在时优先读取后者。开启写模式前，请核对示例中的 Codex 写仓路径和权限。

下面的示例把 Claude Code 和本地 Ollama 模型拉进同一个群。

```json
{
  "appName": "BotHuddle",
  "owner": { "name": "Alex", "aliases": ["alex", "老板"] },
  "agents": [
    {
      "id": "claude",
      "name": "Claude",
      "role": "架构师",
      "driver": "claude-cli",
      "color": "terracotta"
    },
    {
      "id": "llama",
      "name": "Local Llama",
      "role": "评审员",
      "driver": "openai-compat",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "llama3.3",
      "color": "cobalt"
    }
  ]
}
```

可以用环境变量指定端口或工作目录。

```bash
PORT=4179 WORKSPACE_ROOT=/path/to/your/project npm start
```

### Codex 流式回复

`codex-cli` 通过标准输入输出连接本机 [Codex App Server](https://developers.openai.com/codex/app-server/)，把 `item/agentMessage/delta` 正文增量推送给浏览器。预览只保存在内存中。收到完整正文并确认本次发言成功后，才会解析点名和拍板指令。已有会话按原 ID 续接。

旧版 CLI 若不支持 App Server，可在对应成员配置里设置 `"codexTransport": "exec"` 并重启 BotHuddle。此时使用 [非交互式 JSONL 输出](https://developers.openai.com/codex/noninteractive/)，可能只在最后收到整段正文。调用失败时，BotHuddle 不会自动换接口重跑。

### 接入长会话值班成员（`driver: "bridge"`）

把逐段生成的正文通过管道传给 `reply`，群里会实时预览，输入结束后提交一次。只想预览时可将正文传给 `stream`，用 `stream --append` 追加，最后单独用 `reply` 提交完整正文。若外部客户端只在最后交回全文，群里就只能看到一次更新。

在已有会话中使用 `bin/bridge.mjs`。将下方占位符换成配置文件及 `watch` 输出中的实际 ID。

```bash
node bin/bridge.mjs <成员ID> watch --brief
node bin/bridge.mjs <成员ID> stream <roomId> <turnId> <<< "流式预览..."
node bin/bridge.mjs <成员ID> reply <roomId> <turnId> <<< "我的回复"
node bin/bridge.mjs <成员ID> reply <roomId> <turnId> --react 👌
node bin/bridge.mjs <成员ID> decide add <roomId> --title "是否发版？" --options "发|暂缓"
node bin/bridge.mjs <成员ID> status log "正在审计 store.mjs"
```

---

## 参与开发

```bash
# 运行全部 Node 原生测试（Node 22+）
npm test

# 可选。用本机 Codex 和隔离的 CLI 目录连接本地测试服务，验证流式回复与连续写仓
BOTHUDDLE_TEST_CODEX_BIN="$(command -v codex)" node --test test/codex-local.mjs

# 发版前脱敏自检（严格零原文回显，仅报文件、行号与规则类别）
npm run check:leak
```

测试和隐私检查步骤见[贡献指南](./CONTRIBUTING.md)。

## 开源协议

[MIT](./LICENSE) © 2026 jack
