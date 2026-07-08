/**
 * 极简日志 — 带级别过滤和请求追踪
 */
import type { Config } from './config.js';

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export class Logger {
  constructor(private level: Level) {}

  private log(level: Level, msg: string, extra?: unknown): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const ts = new Date().toISOString().slice(11, 23);
    const prefix = `[${ts}] [${level.toUpperCase()}]`;
    if (extra !== undefined) {
      console.log(prefix, msg, typeof extra === 'string' ? extra : JSON.stringify(extra));
    } else {
      console.log(prefix, msg);
    }
  }

  debug(msg: string, extra?: unknown): void { this.log('debug', msg, extra); }
  info(msg: string, extra?: unknown): void { this.log('info', msg, extra); }
  warn(msg: string, extra?: unknown): void { this.log('warn', msg, extra); }
  error(msg: string, extra?: unknown): void { this.log('error', msg, extra); }
}

export function createLogger(cfg: Config): Logger {
  return new Logger(cfg.logLevel);
}
