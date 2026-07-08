/**
 * Z.AI 上游 — 反代到 https://api.z.ai/api/anthropic
 *
 * Z.AI 提供原生 Anthropic 协议端点, GLM-5.2 直接接收 /v1/messages 格式。
 * 因此文本路径零翻译: 只改 host、注入真实 key、可选 UA 伪装。
 *
 * ⚠️ 合规: Z.AI 限定此端点只供官方工具(Claude Code等)使用。
 *    SPOOF_UA=true 会伪装成 Claude Code, 属于灰色地带。
 */
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { URL } from 'node:url';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';

/** Claude Code SDK 的 User-Agent (用于 SPOOF_UA) */
const CLAUDE_CODE_UA = 'claude-cli/1.0.0 (external, cli)';

export function forwardToZai(
  clientReq: IncomingMessage,
  clientRes: ServerResponse,
  body: Buffer,
  cfg: Config,
  log: Logger,
  reqId: string
): void {
  // Z.AI 端点是 https://api.z.ai/api/anthropic + /v1/messages
  // 注意: 客户端发来的 clientReq.url 是 "/v1/messages" (绝对路径),
  // 不能用 new URL(path, base) — 它会替换 base 的 path。
  // 必须手动拼接 base + path。
  const basePath = cfg.zaiBaseUrl.replace(/\/+$/, ''); // 去尾部斜杠
  const clientPath = (clientReq.url ?? '/v1/messages').replace(/^\/+/, ''); // 去前导斜杠
  const targetUrl = new URL(`${basePath}/${clientPath}`);
  const isHttps = targetUrl.protocol === 'https:';
  const requester = isHttps ? httpsRequest : httpRequest;

  // 构建转发 headers
  const forwardHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': body.length.toString(),
    'anthropic-version': clientReq.headers['anthropic-version'] as string ?? '2023-06-01',
    // 注入真实 Z.AI key (覆盖客户端传来的占位 key)
    'x-api-key': cfg.zaiApiKey,
  };

  // 透传 anthropic-beta (如果客户端发了)
  const beta = clientReq.headers['anthropic-beta'];
  if (beta) forwardHeaders['anthropic-beta'] = beta as string;

  // 可选 UA 伪装
  if (cfg.spoofUa) {
    forwardHeaders['user-agent'] = CLAUDE_CODE_UA;
  } else if (clientReq.headers['user-agent']) {
    forwardHeaders['user-agent'] = clientReq.headers['user-agent'] as string;
  }

  const options = {
    hostname: targetUrl.hostname,
    port: targetUrl.port || (isHttps ? 443 : 80),
    path: targetUrl.pathname + targetUrl.search,
    method: clientReq.method ?? 'POST',
    headers: forwardHeaders,
  };

  log.info(`[${reqId}] → Z.AI ${options.method} ${targetUrl.href}`);

  const upstream = requester(options, (upstreamRes) => {
    log.info(`[${reqId}] ← Z.AI ${upstreamRes.statusCode}`);

    // 透传状态码和 headers
    clientRes.writeHead(upstreamRes.statusCode ?? 502, {
      'content-type': upstreamRes.headers['content-type'] ?? 'application/json',
      ...(upstreamRes.headers['transfer-encoding'] === 'chunked'
        ? { 'transfer-encoding': 'chunked' }
        : { 'content-length': upstreamRes.headers['content-length'] ?? '' }),
    });

    // 背靠背 pipe (SSE 或普通响应都适用)
    upstreamRes.pipe(clientRes);
    upstreamRes.on('error', (err) => {
      log.error(`[${reqId}] Z.AI 响应流错误: ${err.message}`);
      if (!clientRes.headersSent) clientRes.destroy();
    });
  });

  upstream.on('error', (err) => {
    log.error(`[${reqId}] Z.AI 请求失败: ${err.message}`);
    if (!clientRes.headersSent) {
      clientRes.writeHead(502, { 'content-type': 'application/json' });
      clientRes.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: `上游 Z.AI 连接失败: ${err.message}` },
      }));
    }
  });

  upstream.write(body);
  upstream.end();
}
