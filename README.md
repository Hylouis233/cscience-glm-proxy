# cscience-glm-proxy

把 [cscience](https://github.com/Haleclipse/cscience)（Claude Science BYOK）接入 **智谱 GLM-5.2**（文本/代码）+ **MiniMax-M3**（多模态）的本地代理。

## 工作原理

```
Claude Science (cscience)
    │  发出 Anthropic /v1/messages 请求
    │  ANTHROPIC_BASE_URL=http://127.0.0.1:8787
    ▼
┌─────────────────────────────────────────────────────┐
│  cscience-glm-proxy (本项目)                          │
│                                                       │
│  请求 body 含图片?                                    │
│    ├─ 否 → 反代 Z.AI anthropic 端点                   │
│    │       GLM-5.2 处理 (零翻译, 原生 Anthropic 协议)  │
│    └─ 是 → 翻译成 OpenAI 格式发给 MiniMax-M3          │
│            (完整 Anthropic↔OpenAI 双向翻译)           │
└─────────────────────────────────────────────────────┘
    │                        │
    ▼                        ▼
api.z.ai/api/anthropic    api.minimaxi.com/v1
(GLM-5.2, 纯文本)         (MiniMax-M3, 多模态)
```

### 设计依据（实测验证）

| 决策 | 依据 |
|------|------|
| 文本走 Z.AI anthropic 端点 | 智谱官方提供 `api.z.ai/api/anthropic` 原生 Anthropic 协议端点，GLM-5.2 直接接收 `/v1/messages`，**零翻译**。来源：[Z.AI FAQ](https://docs.z.ai/devpack/faq)、[Tool Integration](https://docs.z.ai/devpack/tool/others) |
| 图片走 MiniMax OpenAI 端点 | GLM-5.2 是**纯文本模型不支持图片**；MiniMax-M3 支持图片。但 MiniMax **无 anthropic 原生端点**（实测 404），只能走 OpenAI 端点 + 完整协议翻译 |
| 为什么用代理而非 fork cscience | cscience 内部硬编码 Anthropic 协议，改源码换模型不可能。所有集成通过 `ANTHROPIC_BASE_URL` 指向代理 + `OPERON_MODELS` 注入模型 ID 完成 |

## 安装与配置

### 前置依赖

- **Node.js** >= 20
- **bun** >= 1.1（cscience 启动器强制依赖）
- **Z.AI API key**（GLM Coding Plan，含 GLM-5.2 配额）
- **MiniMax API key**（含 MiniMax-M3）

### 1. 安装 cscience

```bash
npm install -g @cometix/cscience
```

### 2. 安装本代理

```bash
cd cscience-glm-proxy
npm install
npm run build
```

### 3. 配置 API key

```bash
cp .env.example .env
```

编辑 `.env`，填入 key：

```env
ZAI_API_KEY=<你的 Z.AI Coding Plan key>
MINIMAX_API_KEY=<你的 MiniMax key>
```

如果用 MiniMax **国内版**（`api.minimaxi.com`），确保：
```env
MINIMAX_BASE_URL=https://api.minimaxi.com/v1
```
国际版则用 `https://api.minimax.io/v1`。

### 4. 验证上游可用

```bash
npm run test:zai      # 测试 GLM-5.2 文本
npm run test:minimax  # 测试 MiniMax-M3
```

两个都返回 `✓ 端点可用` 即可继续。

### 5. 配置 cscience 指向代理

编辑 `~/.claude-science/byok.env`：

```env
ANTHROPIC_BASE_URL=http://127.0.0.1:8787
ANTHROPIC_API_KEY=placeholder-nonempty-value
OPERON_MODELS=glm-5.2:GLM-5.2,MiniMax-M3:MiniMax-M3
NO_AUTO_UPDATE=1
```

> `ANTHROPIC_API_KEY` 只需非空占位值（cscience 启动器校验用），代理会用 `.env` 里的真实 key 覆盖。
> `OPERON_MODELS` 让 cscience 跳过 `/v1/models` 调用直接用这个列表（cscience 的 P8 补丁）。

## 启动

```bash
# 终端 1：启动代理
cd cscience-glm-proxy
npm start                # 或 npm run dev (开发模式)

# 终端 2：启动 Claude Science
cscience
```

代理启动后会打印配置摘要和 byok.env 配置提示。

## 功能特性

### 路由
- 扫描请求 `messages[].content`，含 `type:"image"` block → MiniMax-M3
- 纯文本/代码 → GLM-5.2

### 协议翻译（MiniMax 分支）
MiniMax 无 anthropic 端点，代理做完整双向翻译：
- **请求方向**（Anthropic → OpenAI）：`system` 字段提取、`tool_use`/`tool_result` 重组、`input_schema`→`parameters`、image `source`→`image_url` data URI
- **响应方向**（OpenAI → Anthropic）：非流式 JSON 转换 + SSE 流式事件状态机（`message_start`→`content_block_*`→`message_delta`→`message_stop`）

### `<think>` 标签清洗
MiniMax-M3 会把推理过程以 `<think>...</think>` 标签拼在正文前。代理在两个层面清洗：
- **非流式**：分离为 Anthropic `thinking` block + `text` block
- **流式**：状态机实时解析 `<think>` 标签边界，把推理路由到 `thinking_delta`，正文路由到 `text_delta`

### UA 伪装（默认开启）
`SPOOF_UA=true` 时，发往 Z.AI 的请求会伪装成 Claude Code 客户端（`claude-cli/1.0.0`）的 User-Agent。

## ⚠️ 合规警告：UA 伪装

Z.AI 官方限制 `api.z.ai/api/anthropic` 端点只能给官方支持的工具（Claude Code、Goose、Cline）使用。cscience 是第三方包装层。

`SPOOF_UA=true`（本项目默认）会把请求伪装成 Claude Code 客户端，降低被拒概率。**这是 Z.AI 服务条款的灰色地带，账号有被封风险。**

关闭方法：在 `.env` 里设 `SPOOF_UA=false`。

代理启动时若检测到 `SPOOF_UA=true` 会打印醒目警告框。

## 项目结构

```
cscience-glm-proxy/
├── src/
│   ├── server.ts              # HTTP 代理主入口
│   ├── router.ts              # 路由判据（检测 image block）
│   ├── config.ts              # 配置加载 + 必填校验
│   ├── logger.ts              # 极简日志
│   ├── probe.ts               # 上游探测工具 (npm run test:zai/minimax)
│   └── upstream/
│       ├── zai.ts             # Z.AI 反代（零翻译 + UA 伪装）
│       ├── minimax.ts         # MiniMax 反代（调翻译层）
│       └── translate.ts       # Anthropic↔OpenAI 翻译 + SSE 状态机 + <think> 清洗
├── .env.example               # 配置模板（含合规警告）
├── .gitignore                 # .env 等敏感文件已排除
├── package.json
├── tsconfig.json
└── README.md
```

## 常用命令

```bash
npm run build           # 编译 TypeScript
npm start               # 启动代理（生产）
npm run dev             # 启动代理（开发, tsx 热加载）
npm run test:zai        # 探测 Z.AI GLM-5.2
npm run test:minimax    # 探测 MiniMax-M3
```

健康检查：`curl http://127.0.0.1:8787/_health`

## 端点参考

| 服务 | 端点 | 用途 |
|------|------|------|
| Z.AI anthropic | `https://api.z.ai/api/anthropic/v1/messages` | GLM-5.2 文本/代码（本项目文本路径） |
| Z.AI OpenAI (Coding Plan) | `https://api.z.ai/api/coding/paas/v4/chat/completions` | Coding Plan 的 OpenAI 入口 |
| 智谱国内站 | `https://open.bigmodel.cn/api/paas/v4/chat/completions` | 国内站 OpenAI |
| MiniMax 国际版 | `https://api.minimax.io/v1/chat/completions` | 国际版多模态 |
| MiniMax 国内版 | `https://api.minimaxi.com/v1/chat/completions` | 国内版多模态（本项目默认） |

## 已知限制

- 仅实现了 Claude Science 实际会用的请求子集（messages + tools + streaming）
- Anthropic 的 prompt caching（`cache_control`）字段透传给 Z.AI，MiniMax 侧忽略
- 工具调用的 SSE 翻译假设单个 assistant turn 内的 tool_calls 顺序到达
- 极小/透明图片 MiniMax-M3 可能识别不了（模型局限，非代理问题）
- `thinking` block 的 SSE 流式采用简化状态机，复杂嵌套场景未充分测试

## 回滚

代理是独立进程，停掉即可。把 `~/.claude-science/byok.env` 的 `ANTHROPIC_BASE_URL` 删掉或改回默认，cscience 恢复原生 Anthropic 行为。

## License

MIT
