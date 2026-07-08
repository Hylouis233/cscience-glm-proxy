export type RouteTarget = 'zai' | 'minimax';

export interface RouteDecision {
  target: RouteTarget;
  reason: string;
}

function isImageBlock(block: unknown): boolean {
  if (typeof block !== 'object' || block === null) return false;
  return (block as Record<string, unknown>).type === 'image';
}

export function routeRequest(body: unknown): RouteDecision {
  if (typeof body !== 'object' || body === null) {
    return { target: 'zai', reason: 'body 非 JSON 对象' };
  }

  const req = body as { messages?: unknown[]; system?: unknown };
  const messages = req.messages;
  if (!Array.isArray(messages)) {
    return { target: 'zai', reason: '无 messages 数组' };
  }

  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null) continue;
    const content = (msg as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (isImageBlock(block)) {
          return { target: 'minimax', reason: '检测到 image block' };
        }
      }
    }
  }

  if (Array.isArray(req.system)) {
    for (const block of req.system) {
      if (isImageBlock(block)) {
        return { target: 'minimax', reason: 'system 含 image block' };
      }
    }
  }

  return { target: 'zai', reason: '纯文本请求' };
}
