import 'dotenv/config';
import app from './server';
import { startTelegramPolling } from './telegram-polling';
import { logger } from './utils/logger';

const PORT = parseInt(process.env.PORT ?? '3000', 10);

function start(): void {
  app.listen(PORT, () => {
    logger.info('');
    logger.info('  Bedrock proxy running');
    logger.info(`  http://localhost:${PORT}`);
    logger.info('');
    logger.info('  To use with Claude Code:');
    logger.info(`    export ANTHROPIC_BASE_URL=http://localhost:${PORT}`);
    logger.info('    export ANTHROPIC_API_KEY=dummy');
    logger.info('    claude');
    logger.info('');
  });

  // Inbound Telegram chat is a separate opt-in from outbound proxy forwarding.
  if (process.env.TELEGRAM_POLLING_ENABLED === 'true') {
    startTelegramPolling().catch((error) => {
      console.error('[Telegram] Fatal polling error:', error);
    });
  }
}

start();

// Handle shutdown gracefully
process.on('SIGINT', () => {
  logger.info('\n[Telegram] Shutting down...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.info('\n[Telegram] Shutting down...');
  process.exit(0);
}); 
