import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { routeRequest } from './router.js';
import { forwardToZai } from './upstream/zai.js';
import { forwardToMinimax } from './upstream/minimax.js';

const cfg = loadConfig();
const log = createLogger(cfg);

let reqCounter = 0;

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const reqId = `req-${String(++reqCounter).padStart(4, '0')}`;
  const path = req.url ?? '/';
  const method = req.method ?? 'GET';

  if (path === '/_health' || path === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'cscience-glm-proxy', uptime: process.uptime() }));
    return;
  }

  log.debug(`[${reqId}] ${method} ${path}`);

  const isMessagesPath = path.includes('/v1/messages');
  const isPost = method === 'POST';

  try {
    const body = await readBody(req);

    let target: 'zai' | 'minimax';

    if (isPost && isMessagesPath && body.length > 0) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        // 解析失败, 默认走 Z.AI 由上游报错
      }
      const decision = routeRequest(parsed);
      target = decision.target;
      log.info(`[${reqId}] 路由: ${target} (${decision.reason})`);
    } else {
      target = 'zai';
    }

    if (target === 'zai') {
      forwardToZai(req, res, body, cfg, log, reqId);
    } else {
      forwardToMinimax(req, res, body, cfg, log, reqId);
    }
  } catch (err) {
    log.error(`[${reqId}] 处理失败: ${(err as Error).message}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'api_error', message: `代理内部错误: ${(err as Error).message}` },
      }));
    }
  }
});

server.listen(cfg.proxyPort, '127.0.0.1', () => {
  log.info('');
  log.info('┌──────────────────────────────────────────────────────────┐');
  log.info('│  cscience-glm-proxy 已启动                                │');
  log.info(`│  监听: http://127.0.0.1:${cfg.proxyPort}                          │`);
  log.info(`│  文本 → Z.AI ${cfg.zaiBaseUrl.padEnd(28)}│`);
  log.info(`│  图片 → MiniMax ${cfg.minimaxBaseUrl.padEnd(30)}│`);
  log.info(`│  UA伪装: ${cfg.spoofUa ? '开启 ⚠️' : '关闭'.padEnd(34)}│`);
  log.info('└──────────────────────────────────────────────────────────┘');
  log.info('');
});

server.on('error', (err) => {
  log.error(`服务器启动失败: ${err.message}`);
  process.exit(1);
});

process.on('SIGINT', () => {
  log.info('收到 SIGINT, 关闭服务器...');
  server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  log.info('收到 SIGTERM, 关闭服务器...');
  server.close(() => process.exit(0));
});
