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

  const openaiBody = translateRequestToOpenAI(
    anthropicBody as Parameters<typeof translateRequestToOpenAI>[0],
    cfg.minimaxModel,
  );

  const openaiJson = JSON.stringify(openaiBody);
  const basePath = cfg.minimaxBaseUrl.replace(/\/+$/, '');
  const targetUrl = new URL(`${basePath}/chat/completions`);
  const isHttps = targetUrl.protocol === 'https:';
  const requester = isHttps ? httpsRequest : httpRequest;

  const options = {
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: targetUrl.pathname,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(openaiJson).toString(),
      'authorization': `Bearer ${cfg.minimaxApiKey}`,
    },
  };

  log.info(`[${reqId}] → MiniMax POST ${targetUrl.href} (stream=${isStream}, model=${cfg.minimaxModel})`);

  const upstream = requester(options, (upstreamRes) => {
    log.info(`[${reqId}] ← MiniMax ${upstreamRes.statusCode}`);

    if (upstreamRes.statusCode && upstreamRes.statusCode >= 400) {
      const chunks: Buffer[] = [];
      upstreamRes.on('data', (c) => chunks.push(c));
      upstreamRes.on('end', () => {
        const errBody = Buffer.concat(chunks).toString('utf8');
        log.error(`[${reqId}] MiniMax 上游错误: ${errBody.slice(0, 500)}`);
        clientRes.writeHead(upstreamRes.statusCode ?? 502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: `MiniMax 返回 ${upstreamRes.statusCode}: ${errBody.slice(0, 1000)}` },
        }));
      });
      return;
    }

    if (isStream) {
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
        sseBuffer = lines.pop() ?? '';

        for (const line of lines) {
          const data = parseSSELine(line);
          if (data === null || data === '[DONE]') continue;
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
        if (sseBuffer.trim()) {
          const data = parseSSELine(sseBuffer);
          if (data && data !== '[DONE]') {
            try {
              const openaiChunk = JSON.parse(data);
              const anthropicEvents = translateOpenAIChunkToAnthropicSSE(openaiChunk, state);
              if (anthropicEvents) clientRes.write(anthropicEvents);
            } catch {
              // 忽略
            }
          }
        }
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
        error: { type: 'api_error', message: `MiniMax 连接失败: ${err.message}` },
      }));
    }
  });

  upstream.write(openaiJson);
  upstream.end();
}
