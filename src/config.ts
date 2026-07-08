/**
 * 配置加载 — 从环境变量/.env 读取, 启动时校验必填项
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface Config {
  zaiApiKey: string;
  minimaxApiKey: string;
  proxyPort: number;
  spoofUa: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  zaiBaseUrl: string;
  minimaxBaseUrl: string;
  minimaxModel: string;
  glmModel: string;
}

/** 加载 .env 文件到 process.env (不覆盖已存在的) */
function loadDotEnv(): void {
  try {
    const content = readFileSync(resolve(process.cwd(), '.env'), 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (val && !(key in process.env)) process.env[key] = val;
    }
  } catch {
    // .env 不存在, 跳过 (依赖已设置的环境变量)
  }
}

export function loadConfig(): Config {
  loadDotEnv();

  const config: Config = {
    zaiApiKey: process.env.ZAI_API_KEY ?? '',
    minimaxApiKey: process.env.MINIMAX_API_KEY ?? '',
    proxyPort: parseInt(process.env.PROXY_PORT ?? '8787', 10),
    spoofUa: process.env.SPOOF_UA === 'true',
    logLevel: (process.env.LOG_LEVEL as Config['logLevel']) ?? 'info',
    zaiBaseUrl: process.env.ZAI_BASE_URL ?? 'https://api.z.ai/api/anthropic',
    minimaxBaseUrl: process.env.MINIMAX_BASE_URL ?? 'https://api.minimax.io/v1',
    minimaxModel: process.env.MINIMAX_MODEL ?? 'MiniMax-M3',
    glmModel: process.env.GLM_MODEL ?? 'glm-5.2',
  };

  // 校验必填项
  const missing: string[] = [];
  if (!config.zaiApiKey) missing.push('ZAI_API_KEY');
  if (!config.minimaxApiKey) missing.push('MINIMAX_API_KEY');
  if (missing.length > 0) {
    console.error(`[config] 缺少必填配置: ${missing.join(', ')}`);
    console.error(`[config] 请创建 .env 文件 (参考 .env.example) 或设置环境变量`);
    process.exit(1);
  }

  if (config.spoofUa) {
    console.warn('');
    console.warn('┌─────────────────────────────────────────────────────────────┐');
    console.warn('│  ⚠️  UA 伪装已开启 (SPOOF_UA=true)                          │');
    console.warn('│  请求将伪装成 Claude Code 客户端。                          │');
    console.warn('│  这是 Z.AI 服务条款的灰色地带, 账号有被封风险。              │');
    console.warn('│  关闭: 设置 SPOOF_UA=false                                  │');
    console.warn('└─────────────────────────────────────────────────────────────┘');
    console.warn('');
  }

  return config;
}
