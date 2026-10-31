import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';

/**
 * Without these, ANY unhandled rejection anywhere in the process — not just
 * in request-handling code — takes the entire server down, including ones
 * from a background subsystem's own internal machinery that this app never
 * had a call stack frame on to begin with. Confirmed live 2026-10-31: BullMQ's
 * LockManager renews a running job's lock on its own internal timer
 * (Timeout._onTimeout -> LockManager.extendLocks); when a lock-renewal
 * happened to miss its window (see extractions.constants.ts's
 * resolveExtractionWorkerOptions doc comment for why a long-running VOUCHERS
 * job made that likelier), the resulting "could not renew lock" rejection had
 * no app-level .catch() anywhere in its chain — it's BullMQ's own internal
 * timer, not something this codebase calls directly — so Node's default
 * behavior (crash the process) took down the whole server, killing every
 * OTHER in-flight request/job along with it, not just the one job whose lock
 * slipped. Logging and continuing here matches this project's existing
 * "background/audit failures are best-effort, never the source of truth"
 * philosophy (see TallyExtractionServiceBase.createJob/finishJob) — just
 * applied at the process level for failures no in-app try/catch can reach.
 */
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection (process kept running):', reason);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception (process kept running):', err);
});

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: false });
  const config = app.get(ConfigService);
  const logger = new Logger('Bootstrap');

  const globalPrefix = config.get<string>('globalPrefix', 'api');
  if (globalPrefix) {
    app.setGlobalPrefix(globalPrefix);
  }

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown properties
      forbidNonWhitelisted: true, // 400 on unexpected properties
      transform: true, // coerce query/body into DTO types
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  // Enable graceful shutdown so RedisModule.onApplicationShutdown / PrismaService close cleanly.
  app.enableShutdownHooks();
  app.enableCors();

  // Raw `ws` instead of the default socket.io adapter — agents speak plain
  // WebSocket (see src/agent/), not the socket.io handshake/framing protocol.
  app.useWebSocketAdapter(new WsAdapter(app));

  const port = config.get<number>('port', 3000);
  await app.listen(port);

  const tally = config.get<{ baseUrl: string }>('tally');
  logger.log(`API listening on http://localhost:${port}/${globalPrefix}`);
  logger.log(`Configured Tally endpoint: ${tally?.baseUrl}`);
  logger.log(`Probe connectivity: GET http://localhost:${port}/${globalPrefix}/tally/probe`);
}

bootstrap().catch((err) => {
  console.error('Fatal bootstrap error:', err);
  process.exit(1);
});
