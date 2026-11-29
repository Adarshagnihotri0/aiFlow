import 'dotenv/config';
import { Pool } from 'pg';
import app from './server';
import { startTelegramPolling } from './telegram-polling';
import { postgresTraceSink, setTraceSink } from './tracing';
import { logger } from './utils/logger';

const PORT = parseInt(process.env.PORT ?? '3000', 10);
// Loopback by default: the proxy spends your provider keys. To reach it from your phone or
// another machine (the LAN clipboard, say), set HOST=0.0.0.0 together with PROXY_API_KEY.
const HOST = process.env.HOST ?? '127.0.0.1';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

if (!LOOPBACK.has(HOST) && !process.env.PROXY_API_KEY) {
  logger.warn('listening beyond localhost without PROXY_API_KEY: anyone who can reach this port can use your provider keys', { HOST });
}

// Execution traces go to Postgres when DATABASE_URL is set (run migrations/ first).
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5 }) : undefined;
if (pool) {
  pool.on('error', (error) => logger.warn('postgres pool error', { error: String(error) }));
  setTraceSink(postgresTraceSink(pool));
}

const server = app.listen(PORT, HOST, () => {
  logger.info(`aiFlow listening on http://${HOST}:${PORT}`, { traces: Boolean(pool), auth: Boolean(process.env.PROXY_API_KEY) });
  logger.info(
    `Claude Code: export ANTHROPIC_BASE_URL=http://localhost:${PORT} ANTHROPIC_API_KEY=${process.env.PROXY_API_KEY ? '<PROXY_API_KEY>' : 'dummy'}`,
  );
});

// Inbound Telegram chat is a separate opt-in from outbound proxy forwarding.
if (process.env.TELEGRAM_POLLING_ENABLED === 'true') {
  startTelegramPolling().catch((error: unknown) => {
    logger.error('Telegram polling stopped', { error: String(error) });
  });
}

function shutdown(signal: string): void {
  logger.info(`${signal}: shutting down`);
  server.close(() => {
    void (pool?.end() ?? Promise.resolve()).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
