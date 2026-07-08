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

function imageSourceToDataUri(source: AnthropicImageSource): string {
  if (source.type === 'url' && source.url) return source.url;
  return `data:${source.media_type ?? 'image/jpeg'};base64,${source.data ?? ''}`;
}

function convertAssistantBlocksToToolCalls(blocks: AnthropicContentBlock[]): {
  content: string | null;
  tool_calls: NonNullable<OpenAIMessage['tool_calls']>;
} {
  const textParts: string[] = [];
  const toolCalls: NonNullable<OpenAIMessage['tool_calls']> = [];

  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? `call_${Math.random().toString(36).slice(2)}`,
        type: 'function',
        function: { name: block.name ?? '', arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }

  return { content: textParts.length > 0 ? textParts.join('\n') : null, tool_calls: toolCalls };
}

function convertAnthropicMessage(msg: AnthropicMessage): OpenAIMessage[] {
  const results: OpenAIMessage[] = [];

  if (typeof msg.content === 'string') {
    results.push({ role: msg.role, content: msg.content });
    return results;
  }

  if (msg.role === 'assistant') {
    const { content, tool_calls } = convertAssistantBlocksToToolCalls(msg.content);
    const m: OpenAIMessage = { role: 'assistant' };
    if (content !== null) m.content = content;
    if (tool_calls.length > 0) m.tool_calls = tool_calls;
    results.push(m);
    return results;
  }

  const toolResults: AnthropicContentBlock[] = [];
  const otherBlocks: AnthropicContentBlock[] = [];
  for (const block of msg.content) {
    (block.type === 'tool_result' ? toolResults : otherBlocks).push(block);
  }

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
    results.push({ role: 'tool', tool_call_id: tr.tool_use_id ?? '', content: resultContent });
  }

  if (otherBlocks.length > 0) {
    const openaiContent: unknown[] = [];
    for (const block of otherBlocks) {
      if (block.type === 'text' && block.text) {
        openaiContent.push({ type: 'text', text: block.text });
      } else if (block.type === 'image' && block.source) {
        openaiContent.push({ type: 'image_url', image_url: { url: imageSourceToDataUri(block.source) } });
      }
    }
    if (openaiContent.length > 0) results.push({ role: 'user', content: openaiContent });
  }

  return results;
}

export function translateRequestToOpenAI(
  anthropicBody: AnthropicRequestBody,
  targetModel: string,
): OpenAIRequestBody {
  const messages: OpenAIMessage[] = [];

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
    if (systemText) messages.push({ role: 'system', content: systemText });
  }

  for (const msg of anthropicBody.messages) {
    messages.push(...convertAnthropicMessage(msg));
  }

  const openaiBody: OpenAIRequestBody = {
    model: targetModel,
    messages,
    max_tokens: anthropicBody.max_tokens,
  };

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

  if (anthropicBody.tool_choice) {
    const tc = anthropicBody.tool_choice;
    if (tc.type === 'auto') openaiBody.tool_choice = 'auto';
    else if (tc.type === 'any') openaiBody.tool_choice = 'required';
    else if (tc.type === 'tool' && tc.name) {
      openaiBody.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }

  if (anthropicBody.temperature !== undefined) openaiBody.temperature = anthropicBody.temperature;
  if (anthropicBody.top_p !== undefined) openaiBody.top_p = anthropicBody.top_p;
  if (Array.isArray(anthropicBody.stop_sequences)) openaiBody.stop = anthropicBody.stop_sequences;
  if (anthropicBody.stream) openaiBody.stream = true;

  return openaiBody;
}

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

function splitThinkTags(raw: string): { thinking: string | null; text: string } {
  const match = raw.match(/^[\s]*<think>([\s\S]*?)<\/think>[\s]*/);
  if (match) return { thinking: match[1].trim(), text: raw.slice(match[0].length) };
  const openMatch = raw.match(/^[\s]*<think>([\s\S]*)$/);
  if (openMatch) return { thinking: openMatch[1].trim(), text: '' };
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

  if (msg?.content) {
    const { thinking, text } = splitThinkTags(msg.content);
    if (thinking) content.push({ type: 'thinking', thinking });
    if (text) content.push({ type: 'text', text });
  }

  if (msg?.tool_calls) {
    for (const tc of msg.tool_calls) {
      let input: unknown = {};
      try { input = JSON.parse(tc.function.arguments || '{}'); } catch { /* 空对象 */ }
      content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
    }
  }

  return {
    id: openaiResp.id ?? `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: requestModel,
    content,
    stop_reason: mapStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: openaiResp.usage?.prompt_tokens ?? 0,
      output_tokens: openaiResp.usage?.completion_tokens ?? 0,
    },
  };
}

export interface AnthropicSSEState {
  messageId: string;
  model: string;
  currentBlockIndex: number;
  currentBlockType: 'text' | 'tool_use' | 'thinking' | null;
  toolCallArgsBuffer: string;
  toolCallNames: Map<number, string>;
  toolCallIds: Map<number, string>;
  started: boolean;
  finished: boolean;
  thinkParseState: 'pending' | 'in_think' | 'after_think';
  thinkBuffer: string;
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

function openBlock(state: AnthropicSSEState, type: 'text' | 'thinking'): string {
  let out = '';
  if (state.currentBlockType !== null) {
    out += sseEvent('content_block_stop', { type: 'content_block_stop', index: state.currentBlockIndex });
  }
  state.currentBlockIndex++;
  state.currentBlockType = type;
  const block = type === 'text'
    ? { type: 'text', text: '' }
    : { type: 'thinking', thinking: '' };
  out += sseEvent('content_block_start', {
    type: 'content_block_start', index: state.currentBlockIndex, content_block: block,
  });
  return out;
}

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

function handleThinkStream(chunk: string, state: AnthropicSSEState): string {
  let output = '';
  state.thinkBuffer += chunk;

  if (state.thinkParseState === 'pending') {
    const buf = state.thinkBuffer;
    if (!buf.includes('<think>') && buf.length < 7) return '';

    const thinkStart = buf.indexOf('<think>');
    if (thinkStart === -1) {
      output += openBlock(state, 'text');
      output += emitDelta(state, buf, false);
      state.thinkBuffer = '';
      state.thinkParseState = 'after_think';
      return output;
    }

    if (thinkStart > 0) {
      const before = buf.slice(0, thinkStart).trim();
      if (before) {
        output += openBlock(state, 'text');
        output += emitDelta(state, before, false);
      }
    }

    const afterOpen = buf.slice(thinkStart + 7);
    output += openBlock(state, 'thinking');
    const closeIdx = afterOpen.indexOf('</think>');
    if (closeIdx === -1) {
      output += emitDelta(state, afterOpen, true);
      state.thinkBuffer = '';
      state.thinkParseState = 'in_think';
    } else {
      output += emitDelta(state, afterOpen.slice(0, closeIdx), true);
      const afterClose = afterOpen.slice(closeIdx + 8).replace(/^\s+/, '');
      output += openBlock(state, 'text');
      if (afterClose) output += emitDelta(state, afterClose, false);
      state.thinkBuffer = '';
      state.thinkParseState = 'after_think';
    }
    return output;
  }

  if (state.thinkParseState === 'in_think') {
    const buf = state.thinkBuffer;
    const closeIdx = buf.indexOf('</think>');
    if (closeIdx === -1) {
      let emit = buf;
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
    output += emitDelta(state, buf.slice(0, closeIdx), true);
    const afterClose = buf.slice(closeIdx + 8).replace(/^\s+/, '');
    output += openBlock(state, 'text');
    if (afterClose) output += emitDelta(state, afterClose, false);
    state.thinkBuffer = '';
    state.thinkParseState = 'after_think';
    return output;
  }

  const text = state.thinkBuffer;
  state.thinkBuffer = '';
  if (state.currentBlockType !== 'text') output += openBlock(state, 'text');
  output += emitDelta(state, text, false);
  return output;
}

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
  state: AnthropicSSEState,
): string {
  let output = '';
  const choice = chunk.choices?.[0];
  const delta = choice?.delta;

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

  if (delta?.content) {
    output += handleThinkStream(delta.content, state);
  }

  if (delta?.tool_calls && delta.tool_calls.length > 0) {
    for (const tc of delta.tool_calls) {
      const tcIndex = tc.index;
      if (tc.id) state.toolCallIds.set(tcIndex, tc.id);
      if (tc.function?.name) state.toolCallNames.set(tcIndex, tc.function.name);

      if (tc.function?.arguments) {
        if (state.currentBlockType !== 'tool_use') {
          if (state.currentBlockType !== null) {
            output += sseEvent('content_block_stop', { type: 'content_block_stop', index: state.currentBlockIndex });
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

  if (choice?.finish_reason && !state.finished) {
    if (state.currentBlockType !== null) {
      output += sseEvent('content_block_stop', { type: 'content_block_stop', index: state.currentBlockIndex });
    }
    output += sseEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: mapStopReason(choice.finish_reason), stop_sequence: null },
      usage: { output_tokens: 0 },
    });
    output += sseEvent('message_stop', { type: 'message_stop' });
    state.finished = true;
  }

  return output;
}
