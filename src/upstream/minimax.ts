/**
 * MiniMax 上游 — Anthropic 请求翻译成 OpenAI 格式发给 MiniMax-M3
 *
 * MiniMax 没有 anthropic 原生端点 (实测 404), 必须走 OpenAI 兼容端点。
 * 图片请求在此完整翻译: Anthropic → OpenAI (请求), OpenAI → Anthropic (响应/SSE)。
 */
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { URL } from 'node:url';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import {
  translateRequestToOpenAI,
  translateResponseToAnthropic,
  translateOpenAIChunkToAnthropicSSE,
  createSSEState,
} from './translate.js';

/** 解析 SSE 行, 提取 data: payload */
function parseSSELine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  return trimmed.slice(5).trim();
}

export function forwardToMinimax(
  clientReq: IncomingMessage,
  clientRes: ServerResponse,
  body: Buffer,
  cfg: Config,
  log: Logger,
  reqId: string
): void {
  // 1. 解析 Anthropic 请求
  let anthropicBody: Record<string, unknown>;
  try {
    anthropicBody = JSON.parse(body.toString('utf8'));
  } catch {
    clientRes.writeHead(400, { 'content-type': 'application/json' });
    clientRes.end(JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: '请求 body 不是合法 JSON' },
    }));
    return;
  }

  const isStream = anthropicBody.stream === true;
  const requestModel = (anthropicBody.model as string) ?? cfg.glmModel;

  // 2. 翻译 Anthropic → OpenAI
  const openaiBody = translateRequestToOpenAI(
    anthropicBody as Parameters<typeof translateRequestToOpenAI>[0],
    cfg.minimaxModel
  );

  const openaiJson = JSON.stringify(openaiBody);
  // MiniMax OpenAI 端点: baseUrl + /chat/completions
  // baseUrl 已是 https://api.minimax.io/v1 (含 /v1), 拼接 /chat/completions
  const basePath = cfg.minimaxBaseUrl.replace(/\/+$/, '');
  const targetUrl = new URL(`${basePath}/chat/completions`);
  const isHttps = targetUrl.protocol === 'https:';
  const requester = isHttps ? httpsRequest : httpRequest;

  const forwardHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(openaiJson).toString(),
    'authorization': `Bearer ${cfg.minimaxApiKey}`,
  };

  const options = {
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: targetUrl.pathname,
    method: 'POST',
    headers: forwardHeaders,
  };

  log.info(`[${reqId}] → MiniMax POST ${targetUrl.href} (stream=${isStream}, model=${cfg.minimaxModel})`);

  const upstream = requester(options, (upstreamRes) => {
    log.info(`[${reqId}] ← MiniMax ${upstreamRes.statusCode}`);

    if (upstreamRes.statusCode && upstreamRes.statusCode >= 400) {
      // 错误: 收集后翻译成 Anthropic error 格式
      const chunks: Buffer[] = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        const errBody = Buffer.concat(chunks).toString('utf8');
        log.error(`[${reqId}] MiniMax 上游错误: ${errBody.slice(0, 500)}`);
        clientRes.writeHead(upstreamRes.statusCode ?? 502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'api_error',
            message: `MiniMax 上游返回 ${upstreamRes.statusCode}: ${errBody.slice(0, 1000)}`,
          },
        }));
      });
      return;
    }

    if (isStream) {
      // 流式: SSE 翻译 OpenAI chunk → Anthropic event
      clientRes.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        'connection': 'keep-alive',
      });

      const state = createSSEState(requestModel);
      let sseBuffer = '';

      upstreamRes.on('data', (chunk: Buffer) => {
        sseBuffer += chunk.toString('utf8');
        const lines = sseBuffer.split('\n');
        sseBuffer = lines.pop() ?? ''; // 保留最后不完整的行

        for (const line of lines) {
          const data = parseSSELine(line);
          if (data === null) continue;
          if (data === '[DONE]') continue;

          try {
            const openaiChunk = JSON.parse(data);
            const anthropicEvents = translateOpenAIChunkToAnthropicSSE(openaiChunk, state);
            if (anthropicEvents) clientRes.write(anthropicEvents);
          } catch {
            // 跳过无法解析的行
          }
        }
      });

      upstreamRes.on('end', () => {
        // 处理 buffer 里剩余的
        if (sseBuffer.trim()) {
          const data = parseSSELine(sseBuffer);
          if (data && data !== '[DONE]') {
            try {
              const openaiChunk = JSON.parse(data);
              const anthropicEvents = translateOpenAIChunkToAnthropicSSE(openaiChunk, state);
              if (anthropicEvents) clientRes.write(anthropicEvents);
            } catch { /* 忽略 */ }
          }
        }
        // 如果上游没发 finish_reason (异常中断), 确保发 message_stop
        if (!state.finished && state.started) {
          if (state.currentBlockType !== null) {
            clientRes.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: state.currentBlockIndex })}\n\n`);
          }
          clientRes.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n`);
          clientRes.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
        }
        clientRes.end();
      });

      upstreamRes.on('error', (err) => {
        log.error(`[${reqId}] MiniMax 流错误: ${err.message}`);
        clientRes.destroy();
      });

    } else {
      // 非流式: 收集完整响应后翻译
      const chunks: Buffer[] = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        try {
          const openaiResp = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const anthropicResp = translateResponseToAnthropic(openaiResp, requestModel);
          clientRes.writeHead(200, { 'content-type': 'application/json' });
          clientRes.end(JSON.stringify(anthropicResp));
        } catch (err) {
          log.error(`[${reqId}] MiniMax 响应翻译失败: ${(err as Error).message}`);
          clientRes.writeHead(502, { 'content-type': 'application/json' });
          clientRes.end(JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: `响应翻译失败: ${(err as Error).message}` },
          }));
        }
      });
    }
  });

  upstream.on('error', (err) => {
    log.error(`[${reqId}] MiniMax 请求失败: ${err.message}`);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: `上游 MiniMax 连接失败: ${err.message}` },
      }));
    }
  });

  upstream.write(openaiJson);
  upstream.end();
}
