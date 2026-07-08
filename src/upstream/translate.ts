/**
 * Anthropic ↔ OpenAI 协议翻译层
 *
 * 用于 MiniMax 分支: MiniMax 没有 anthropic 原生端点 (实测 404),
 * 必须走 OpenAI 兼容端点, 因此需要完整双向翻译。
 *
 * 翻译覆盖:
 *   请求方向 (Anthropic → OpenAI):
 *     - system 顶层字段 → messages[0] role=system
 *     - tool_use content block → tool_calls + arguments stringify
 *     - tool_result content block → role=tool message
 *     - input_schema → parameters
 *     - image source.{media_type,data} → image_url.url data URI
 *     - max_tokens 透传
 *
 *   响应方向 (OpenAI → Anthropic), 含 SSE 流式状态机:
 *     - OpenAI chunk.delta.content → content_block_delta(text_delta)
 *     - OpenAI chunk.delta.tool_calls → content_block_delta(input_json_delta)
 *     - OpenAI finish_reason → Anthropic stop_reason
 *     - 包装成 message_start / content_block 系列 / message_delta / message_stop 事件
 */

// ==================== 类型定义 (Anthropic 侧) ====================

interface AnthropicImageSource {
  type: 'base64' | 'url';
  media_type?: string;
  data?: string;
  url?: string;
}

interface AnthropicContentBlock {
  type: 'text' | 'image' | 'tool_use' | 'tool_result' | 'thinking';
  text?: string;
  thinking?: string;
  source?: AnthropicImageSource;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

interface AnthropicRequestBody {
  model: string;
  messages: AnthropicMessage[];
  system?: string | AnthropicContentBlock[];
  max_tokens: number;
  tools?: AnthropicTool[];
  tool_choice?: { type: string; name?: string };
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  stream?: boolean;
  [key: string]: unknown;
}

// ==================== 类型定义 (OpenAI 侧) ====================

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | unknown[];
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenAIRequestBody {
  model: string;
  messages: OpenAIMessage[];
  max_tokens?: number;
  tools?: OpenAITool[];
  tool_choice?: string | { type: string; function: { name: string } };
  temperature?: number;
  top_p?: number;
  stop?: string[];
  stream?: boolean;
}

// ==================== 请求翻译: Anthropic → OpenAI ====================

/** 把 Anthropic image source 转成 OpenAI image_url 格式 */
function imageSourceToDataUri(source: AnthropicImageSource): string {
  if (source.type === 'url' && source.url) {
    return source.url;
  }
  // base64 → data URI
  const mediaType = source.media_type ?? 'image/jpeg';
  return `data:${mediaType};base64,${source.data ?? ''}`;
}

/** 把 Anthropic content block 数组转成 OpenAI content (可能含 text + image_url 混排) */
function convertAssistantBlocksToToolCalls(blocks: AnthropicContentBlock[]): {
  content: string | null;
  tool_calls: NonNullable<OpenAIMessage['tool_calls']>;
} {
  let textParts: string[] = [];
  const toolCalls: NonNullable<OpenAIMessage['tool_calls']> = [];

  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? `call_${Math.random().toString(36).slice(2)}`,
        type: 'function',
        function: {
          name: block.name ?? '',
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
    // thinking blocks 在 OpenAI 侧无对应, 丢弃 (或可映射到 reasoning_content, 此处简化)
  }

  return {
    content: textParts.length > 0 ? textParts.join('\n') : null,
    tool_calls: toolCalls,
  };
}

/** 转换单个 Anthropic message 为一条或多条 OpenAI message */
function convertAnthropicMessage(msg: AnthropicMessage): OpenAIMessage[] {
  const results: OpenAIMessage[] = [];

  // content 是字符串的简单情况
  if (typeof msg.content === 'string') {
    results.push({ role: msg.role, content: msg.content });
    return results;
  }

  if (msg.role === 'assistant') {
    // assistant 的 tool_use → tool_calls
    const { content, tool_calls } = convertAssistantBlocksToToolCalls(msg.content);
    const m: OpenAIMessage = { role: 'assistant' };
    if (content !== null) m.content = content;
    if (tool_calls.length > 0) m.tool_calls = tool_calls;
    results.push(m);
    return results;
  }

  // user role: 分离 tool_result 和 其他内容(text/image)
  const toolResults: AnthropicContentBlock[] = [];
  const otherBlocks: AnthropicContentBlock[] = [];
  for (const block of msg.content) {
    if (block.type === 'tool_result') {
      toolResults.push(block);
    } else {
      otherBlocks.push(block);
    }
  }

  // tool_result → role=tool 消息 (每个 tool_result 一条)
  for (const tr of toolResults) {
    let resultContent = '';
    if (typeof tr.content === 'string') {
      resultContent = tr.content;
    } else if (Array.isArray(tr.content)) {
      resultContent = (tr.content as AnthropicContentBlock[])
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
    }
    results.push({
      role: 'tool',
      tool_call_id: tr.tool_use_id ?? '',
      content: resultContent,
    });
  }

  // 剩余的 text/image 块 → 一条 user message (content 数组)
  if (otherBlocks.length > 0) {
    const openaiContent: unknown[] = [];
    for (const block of otherBlocks) {
      if (block.type === 'text' && block.text) {
        openaiContent.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && block.source) {
        openaiContent.push({
          type: 'image_url',
          image_url: { url: imageSourceToDataUri(block.source) },
        });
      }
    }
    if (openaiContent.length > 0) {
      results.push({ role: 'user', content: openaiContent });
    }
  }

  return results;
}

/** 主入口: Anthropic /v1/messages body → OpenAI /v1/chat/completions body */
export function translateRequestToOpenAI(
  anthropicBody: AnthropicRequestBody,
  targetModel: string
): OpenAIRequestBody {
  const messages: OpenAIMessage[] = [];

  // 1. system 字段 → messages[0] role=system
  if (anthropicBody.system) {
    let systemText = '';
    if (typeof anthropicBody.system === 'string') {
      systemText = anthropicBody.system;
    } else if (Array.isArray(anthropicBody.system)) {
      systemText = anthropicBody.system
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
    }
    if (systemText) {
      messages.push({ role: 'system', content: systemText });
    }
  }

  // 2. 转换每条 Anthropic message (可能膨胀为多条 OpenAI message)
  for (const msg of anthropicBody.messages) {
    messages.push(...convertAnthropicMessage(msg));
  }

  // 3. 构建请求体
  const openaiBody: OpenAIRequestBody = {
    model: targetModel,
    messages,
    max_tokens: anthropicBody.max_tokens,
  };

  // 4. tools 翻译
  if (Array.isArray(anthropicBody.tools) && anthropicBody.tools.length > 0) {
    openaiBody.tools = anthropicBody.tools.map((t): OpenAITool => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.input_schema,
      },
    }));
  }

  // 5. tool_choice 翻译
  if (anthropicBody.tool_choice) {
    const tc = anthropicBody.tool_choice;
    if (tc.type === 'auto') openaiBody.tool_choice = 'auto';
    else if (tc.type === 'any') openaiBody.tool_choice = 'required';
    else if (tc.type === 'tool' && tc.name) {
      openaiBody.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }

  // 6. 可选参数透传
  if (anthropicBody.temperature !== undefined) openaiBody.temperature = anthropicBody.temperature;
  if (anthropicBody.top_p !== undefined) openaiBody.top_p = anthropicBody.top_p;
  if (Array.isArray(anthropicBody.stop_sequences)) openaiBody.stop = anthropicBody.stop_sequences;
  if (anthropicBody.stream) openaiBody.stream = true;

  return openaiBody;
}

// ==================== 响应翻译: OpenAI → Anthropic (非流式) ====================

/** finish_reason 映射到 stop_reason */
function mapStopReason(finishReason: string | null | undefined): string {
  switch (finishReason) {
    case 'stop': return 'end_turn';
    case 'tool_calls':
    case 'function_call': return 'tool_use';
    case 'length': return 'max_tokens';
    case 'content_filter': return 'end_turn';
    default: return 'end_turn';
  }
}

/**
 * 从 MiniMax-M3 的 content 里分离 <think>...</think> 推理内容。
 * MiniMax 把推理直接拼在正文前 (如 "<think>xxx</think>\n\n正文"),
 * 这会污染 Claude Science 显示。这里把它剥出来。
 *
 * 返回 { thinking, text } — thinking 可能为 null (无推理块)。
 */
function splitThinkTags(raw: string): { thinking: string | null; text: string } {
  // 匹配 <think>...</think> (含未闭合的 <think>, MiniMax 有时流式末尾不带闭合)
  const match = raw.match(/^[\s]*<think>([\s\S]*?)<\/think>[\s]*/);
  if (match) {
    return { thinking: match[1].trim(), text: raw.slice(match[0].length) };
  }
  // 未闭合的 <think> (流式中途或异常)
  const openMatch = raw.match(/^[\s]*<think>([\s\S]*)$/);
  if (openMatch) {
    return { thinking: openMatch[1].trim(), text: '' };
  }
  return { thinking: null, text: raw };
}

export function translateResponseToAnthropic(openaiResp: {
  id?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}, requestModel: string): Record<string, unknown> {
  const choice = openaiResp.choices?.[0];
  const msg = choice?.message;
  const content: AnthropicContentBlock[] = [];

  // text content — 分离 MiniMax 的 <think> 推理标签
  if (msg?.content) {
    const { thinking, text } = splitThinkTags(msg.content);
    // 推理内容作为 thinking block (在 text 之前)
    if (thinking) {
      content.push({ type: 'thinking', thinking });
    }
    if (text) {
      content.push({ type: 'text', text });
    }
  }

  // tool_calls → tool_use blocks
  if (msg?.tool_calls) {
    for (const tc of msg.tool_calls) {
      let input: unknown = {};
      try { input = JSON.parse(tc.function.arguments || '{}'); } catch { /* 保留空对象 */ }
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: tc.function.name,
        input,
      });
    }
  }

  const stopReason = mapStopReason(choice?.finish_reason);

  return {
    id: openaiResp.id ?? `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: requestModel,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: openaiResp.usage?.prompt_tokens ?? 0,
      output_tokens: openaiResp.usage?.completion_tokens ?? 0,
    },
  };
}

// ==================== SSE 流式翻译: OpenAI chunks → Anthropic events ====================

export interface AnthropicSSEState {
  messageId: string;
  model: string;
  /** 当前活跃的 content block 索引 + 类型 */
  currentBlockIndex: number;
  currentBlockType: 'text' | 'tool_use' | 'thinking' | null;
  /** tool_use 的累积参数 JSON (OpenAI 分片传来, 需拼接) */
  toolCallArgsBuffer: string;
  toolCallNames: Map<number, string>;
  toolCallIds: Map<number, string>;
  /** 是否已发过 message_start */
  started: boolean;
  /** 是否已结束 */
  finished: boolean;
  /** MiniMax <think> 标签流式解析状态 */
  thinkParseState: 'pending' | 'in_think' | 'after_think';
  thinkBuffer: string; // 累积未确定归属的文本
}

export function createSSEState(model: string): AnthropicSSEState {
  return {
    messageId: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    model,
    currentBlockIndex: -1,
    currentBlockType: null,
    toolCallArgsBuffer: '',
    toolCallNames: new Map(),
    toolCallIds: new Map(),
    started: false,
    finished: false,
    thinkParseState: 'pending',
    thinkBuffer: '',
  };
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** 开启一个新的 content block (关闭旧的), 返回 SSE 事件字符串 */
function openBlock(state: AnthropicSSEState, type: 'text' | 'thinking'): string {
  let out = '';
  if (state.currentBlockType !== null) {
    out += sseEvent('content_block_stop', { type: 'content_block_stop', index: state.currentBlockIndex });
  }
  state.currentBlockIndex++;
  state.currentBlockType = type;
  if (type === 'text') {
    out += sseEvent('content_block_start', {
      type: 'content_block_start', index: state.currentBlockIndex,
      content_block: { type: 'text', text: '' },
    });
  } else {
    // thinking block — 用 Anthropic 的 thinking_delta 形态
    out += sseEvent('content_block_start', {
      type: 'content_block_start', index: state.currentBlockIndex,
      content_block: { type: 'thinking', thinking: '' },
    });
  }
  return out;
}

/** 发一个 delta 事件 */
function emitDelta(state: AnthropicSSEState, text: string, isThinking: boolean): string {
  if (!text) return '';
  if (isThinking) {
    return sseEvent('content_block_delta', {
      type: 'content_block_delta', index: state.currentBlockIndex,
      delta: { type: 'thinking_delta', thinking: text },
    });
  }
  return sseEvent('content_block_delta', {
    type: 'content_block_delta', index: state.currentBlockIndex,
    delta: { type: 'text_delta', text },
  });
}

/**
 * MiniMax <think> 流式解析器。
 * 状态机: pending → (见 <think>) → in_think → (见 </think>) → after_think
 * 在 pending 时缓冲, 直到能确定内容归属。
 */
function handleThinkStream(chunk: string, state: AnthropicSSEState): string {
  let output = '';
  state.thinkBuffer += chunk;

  // 尚未确定是否有 <think> — 缓冲到能判断为止
  if (state.thinkParseState === 'pending') {
    const buf = state.thinkBuffer;
    // 还没出现 <think>, 且缓冲不够长, 继续等
    if (!buf.includes('<think>') && buf.length < 7) {
      return ''; // 继续缓冲
    }
    // 出现了 <think> 或缓冲已够长 (说明没有 think 块)
    const thinkStart = buf.indexOf('<think>');
    if (thinkStart === -1) {
      // 没有 think 块, 全是正文 — 作为 text 流式发出
      output += openBlock(state, 'text');
      output += emitDelta(state, buf, false);
      state.thinkBuffer = '';
      state.thinkParseState = 'after_think';
      return output;
    }
    // 有 think 块 — 先发 thinkStart 之前的正文 (如果有)
    if (thinkStart > 0) {
      const before = buf.slice(0, thinkStart).trim();
      if (before) {
        output += openBlock(state, 'text');
        output += emitDelta(state, before, false);
      }
    }
    // 开 thinking block, 发 <think> 之后的内容
    const afterOpen = buf.slice(thinkStart + 7);
    output += openBlock(state, 'thinking');
    // 检查 </think> 是否已到
    const closeIdx = afterOpen.indexOf('</think>');
    if (closeIdx === -1) {
      // 还在 thinking 中, 全部发出
      output += emitDelta(state, afterOpen, true);
      state.thinkBuffer = '';
      state.thinkParseState = 'in_think';
    } else {
      // </think> 已到, 发 thinking 部分, 切到 text
      output += emitDelta(state, afterOpen.slice(0, closeIdx), true);
      const afterClose = afterOpen.slice(closeIdx + 8).replace(/^\s+/, '');
      output += openBlock(state, 'text');
      if (afterClose) output += emitDelta(state, afterClose, false);
      state.thinkBuffer = '';
      state.thinkParseState = 'after_think';
    }
    return output;
  }

  // in_think 状态: 累积, 找 </think>
  if (state.thinkParseState === 'in_think') {
    const buf = state.thinkBuffer;
    const closeIdx = buf.indexOf('</think>');
    if (closeIdx === -1) {
      // 还没闭合, 但要防止把 "</think" 拆开 — 保留末尾可能的未完成标签
      const safeEnd = buf.length;
      let emit = buf;
      // 如果末尾可能是 "</think" 的前缀, 保留缓冲
      for (let i = Math.min(7, buf.length); i >= 1; i--) {
        if ('</think>'.startsWith(buf.slice(-i))) {
          emit = buf.slice(0, -i);
          break;
        }
      }
      output += emitDelta(state, emit, true);
      state.thinkBuffer = emit.length < buf.length ? buf.slice(emit.length) : '';
      return output;
    }
    // 找到 </think>
    output += emitDelta(state, buf.slice(0, closeIdx), true);
    const afterClose = buf.slice(closeIdx + 8).replace(/^\s+/, '');
    output += openBlock(state, 'text');
    if (afterClose) output += emitDelta(state, afterClose, false);
    state.thinkBuffer = '';
    state.thinkParseState = 'after_think';
    return output;
  }

  // after_think 状态: 纯正文, 直接流式
  const text = state.thinkBuffer;
  state.thinkBuffer = '';
  if (state.currentBlockType !== 'text') {
    output += openBlock(state, 'text');
  }
  output += emitDelta(state, text, false);
  return output;
}

/**
 * 把一个 OpenAI SSE chunk 翻译成 0-N 个 Anthropic SSE 事件。
 * 维护状态机, 处理 block 边界切换。
 */
export function translateOpenAIChunkToAnthropicSSE(
  chunk: {
    choices?: Array<{
      delta?: {
        content?: string | null;
        role?: string;
        tool_calls?: Array<{
          index: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
      finish_reason?: string | null;
    }>;
  },
  state: AnthropicSSEState
): string {
  let output = '';
  const choice = chunk.choices?.[0];
  const delta = choice?.delta;

  // 首次: 发 message_start
  if (!state.started) {
    state.started = true;
    output += sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: state.messageId,
        type: 'message',
        role: 'assistant',
        model: state.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  // 处理 text delta — 含 MiniMax <think> 标签流式解析
  // MiniMax-M3 把推理拼在正文前: "<think>推理</think>\n\n正文"
  // 流式分片到达, 需要状态机判断当前 chunk 属于 thinking 还是 text。
  if (delta?.content) {
    output += handleThinkStream(delta.content, state);
  }

  // 处理 tool_calls delta (OpenAI 分片传 tool name + arguments)
  if (delta?.tool_calls && delta.tool_calls.length > 0) {
    for (const tc of delta.tool_calls) {
      const tcIndex = tc.index;

      // 记录 tool name 和 id (第一个 chunk 带)
      if (tc.id) state.toolCallIds.set(tcIndex, tc.id);
      if (tc.function?.name) state.toolCallNames.set(tcIndex, tc.function.name);

      // 如果有 arguments 片段, 累积
      if (tc.function?.arguments) {
        // 如果当前不是 tool_use block 或不是同一个 tool call, 切换
        if (state.currentBlockType !== 'tool_use') {
          if (state.currentBlockType !== null) {
            output += sseEvent('content_block_stop', {
              type: 'content_block_stop',
              index: state.currentBlockIndex,
            });
          }
          state.currentBlockIndex++;
          state.currentBlockType = 'tool_use';
          output += sseEvent('content_block_start', {
            type: 'content_block_start',
            index: state.currentBlockIndex,
            content_block: {
              type: 'tool_use',
              id: tc.id ?? state.toolCallIds.get(tcIndex) ?? `toolu_${Date.now()}`,
              name: tc.function.name ?? state.toolCallNames.get(tcIndex) ?? '',
              input: {},
            },
          });
        }
        output += sseEvent('content_block_delta', {
          type: 'content_block_delta',
          index: state.currentBlockIndex,
          delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
        });
      }
    }
  }

  // 处理 finish_reason
  if (choice?.finish_reason && !state.finished) {
    // 关闭当前 block
    if (state.currentBlockType !== null) {
      output += sseEvent('content_block_stop', {
        type: 'content_block_stop',
        index: state.currentBlockIndex,
      });
    }
    const stopReason = mapStopReason(choice.finish_reason);
    output += sseEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 0 },
    });
    output += sseEvent('message_stop', { type: 'message_stop' });
    state.finished = true;
  }

  return output;
}

/** SSE 流的终止标记 */
export function sseDone(): string {
  return '';
  // Anthropic 不用 [DONE], message_stop 就是终点
}
