/**
 * 探测工具 — 用真实 key 测试上游端点是否可用
 *
 * 用法:
 *   npm run test:zai      测试 Z.AI GLM-5.2 (文本)
 *   npm run test:minimax  测试 MiniMax-M3 (文本 + 图片)
 */
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { request as httpsRequest } from 'node:https';
import { URL } from 'node:url';

const cfg = loadConfig();
const log = createLogger(cfg);
const target = process.argv[2] ?? 'zai';

function post(url: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = JSON.stringify(body);
    const req = httpsRequest({
      hostname: u.hostname,
      path: u.pathname,
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload).toString() },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function probeZai() {
  log.info('=== 探测 Z.AI anthropic 端点 (GLM-5.2 文本) ===');
  const result = await post(
    `${cfg.zaiBaseUrl}/v1/messages`,
    {
      'x-api-key': cfg.zaiApiKey,
      'anthropic-version': '2023-06-01',
    },
    {
      model: cfg.glmModel,
      max_tokens: 32,
      messages: [{ role: 'user', content: '回复一个字: 好' }],
    }
  );
  log.info(`HTTP ${result.status}`);
  log.info(`响应: ${result.body.slice(0, 800)}`);
  if (result.status === 200) {
    log.info('✓ Z.AI 端点可用');
  } else {
    log.error('✗ Z.AI 端点返回错误 — 检查 key / 订阅 / UA 伪装设置');
  }
}

async function probeMinimax() {
  log.info('=== 探测 MiniMax OpenAI 端点 (MiniMax-M3 文本) ===');
  const result = await post(
    `${cfg.minimaxBaseUrl}/chat/completions`,
    { 'authorization': `Bearer ${cfg.minimaxApiKey}` },
    {
      model: cfg.minimaxModel,
      max_tokens: 32,
      messages: [{ role: 'user', content: '回复一个字: 好' }],
    }
  );
  log.info(`HTTP ${result.status}`);
  log.info(`响应: ${result.body.slice(0, 800)}`);
  if (result.status === 200) {
    log.info('✓ MiniMax 文本端点可用');
  } else {
    log.error('✗ MiniMax 端点返回错误 — 检查 key / 国际版 vs 国内版');
  }
}

if (target === 'zai') {
  probeZai().catch((e) => { log.error(e.message); process.exit(1); });
} else if (target === 'minimax') {
  probeMinimax().catch((e) => { log.error(e.message); process.exit(1); });
} else {
  log.error(`未知探测目标: ${target}. 用 zai 或 minimax`);
  process.exit(1);
}
