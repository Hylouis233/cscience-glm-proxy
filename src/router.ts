/**
 * 路由判据 — 解析 Anthropic 请求, 判断是否含图片, 决定上游
 *
 * Anthropic /v1/messages body 形态:
 *   { model, messages: [{role, content: [block, ...]}], system, ... }
 *
 * content block 类型: text | image | tool_use | tool_result | thinking
 * image block: { type: "image", source: { type: "base64"|"url", media_type, data|url } }
 */

export type RouteTarget = 'zai' | 'minimax';

export interface RouteDecision {
  target: RouteTarget;
  reason: string;
}

/** 检测单个 content block 是否为图片 */
function isImageBlock(block: unknown): boolean {
  if (typeof block !== 'object' || block === null) return false;
  const b = block as Record<string, unknown>;
  return b.type === 'image';
}

/** 扫描请求 body, 判断是否含图片内容 */
export function routeRequest(body: unknown): RouteDecision {
  if (typeof body !== 'object' || body === null) {
    return { target: 'zai', reason: 'body 非 JSON 对象, 默认走 GLM' };
  }

  const req = body as { messages?: unknown[]; system?: unknown };
  const messages = req.messages;
  if (!Array.isArray(messages)) {
    return { target: 'zai', reason: '无 messages 数组, 默认走 GLM' };
  }

  // 扫描所有 message 的 content
  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null) continue;
    const content = (msg as Record<string, unknown>).content;
    if (!content) continue;

    // content 可以是 string (无图) 或 content block 数组
    if (Array.isArray(content)) {
      for (const block of content) {
        if (isImageBlock(block)) {
          return { target: 'minimax', reason: '检测到 image block, 路由到 MiniMax-M3' };
        }
      }
    }
  }

  // 也检查 system 字段 (理论上 system 不该含图, 但防御性扫描)
  if (Array.isArray(req.system)) {
    for (const block of req.system) {
      if (isImageBlock(block)) {
        return { target: 'minimax', reason: 'system 含 image block, 路由到 MiniMax-M3' };
      }
    }
  }

  return { target: 'zai', reason: '纯文本请求, 路由到 GLM-5.2' };
}
