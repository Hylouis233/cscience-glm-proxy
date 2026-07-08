import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { URL } from 'node:url';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';

const CLAUDE_CODE_UA = 'claude-cli/1.0.0 (external, cli)';

export function forwardToZai(
  clientReq: IncomingMessage,
  clientRes: ServerResponse,
  body: Buffer,
  cfg: Config,
  log: Logger,
  reqId: string
): void {
  const basePath = cfg.zaiBaseUrl.replace(/\/+$/, '');
  const clientPath = (clientReq.url ?? '/v1/messages').replace(/^\/+/, '');
  const targetUrl = new URL(`${basePath}/${clientPath}`);
  const isHttps = targetUrl.protocol === 'https:';
  const requester = isHttps ? httpsRequest : httpRequest;

  const forwardHeaders: Record<string, string> = {
    'content-type': 'application/json',
    'content-length': body.length.toString(),
    'anthropic-version': clientReq.headers['anthropic-version'] as string ?? '2023-06-01',
    'x-api-key': cfg.zaiApiKey,
  };

  const beta = clientReq.headers['anthropic-beta'];
  if (beta) forwardHeaders['anthropic-beta'] = beta as string;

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

    clientRes.writeHead(upstreamRes.statusCode ?? 502, {
      'content-type': upstreamRes.headers['content-type'] ?? 'application/json',
      ...(upstreamRes.headers['transfer-encoding'] === 'chunked'
        ? { 'transfer-encoding': 'chunked' }
        : { 'content-length': upstreamRes.headers['content-length'] ?? '' }),
    });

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
        error: { type: 'api_error', message: `Z.AI 连接失败: ${err.message}` },
      }));
    }
  });

  upstream.write(body);
  upstream.end();
}
