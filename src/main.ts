import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import * as session from 'express-session';
import * as helmet from 'helmet';
import { lookup } from 'node:dns/promises';
import { join } from 'path';
import { createClient } from 'redis';
import { AppModule } from './app.module';
import { attachCsrfToken, csrfMiddleware } from './common/csrf';
import { CouchDbService } from './common/couchdb.service';
import { installRequestLimits } from './common/request-limits';
import { configureViews } from './common/views';
import { FilesService } from './files/files.service';
import { PortalMemorySessionStore, PortalRedisSessionStore } from './common/portal-session-store';
import { normalSessionAge } from './common/transfer-session';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  const isProduction = process.env.NODE_ENV === 'production';
  const sessionSecret = process.env.SESSION_SECRET ?? (isProduction ? undefined : 'development-session-secret');
  const redisUrl = process.env.REDIS_URL ?? (isProduction ? undefined : 'redis://localhost:6379');

  if (isProduction && !sessionSecret) {
    throw new Error('SESSION_SECRET must be set in production');
  }
  if (isProduction && !redisUrl) {
    throw new Error('REDIS_URL must be set in production');
  }

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet.default());
  // The production project already gives its sole trusted reverse proxy the nginx service name.
  const proxyAddresses = isProduction
    ? await lookup('nginx', { all: true }).then(records => records.map(record => record.address), () => {
      console.warn('Portal rate limit: nginx could not be resolved. Using socket peer addresses.');
      return [];
    })
    : [];
  installRequestLimits(app.getHttpAdapter().getInstance(), proxyAddresses);

  const redisConnectTimeout = 5000;
  const redisClient = createClient({ url: redisUrl, socket: { connectTimeout: redisConnectTimeout } });
  redisClient.on('error', (error) => {
    console.error('Redis client error:', error);
  });

  const allowMemoryFallback = !isProduction && process.env.ALLOW_IN_MEMORY_SESSION_STORE === 'true';
  if (!allowMemoryFallback) {
    let connectionDeadline: ReturnType<typeof setTimeout>;
    try {
      // The client's reconnect loop can otherwise keep startup pending indefinitely.
      await Promise.race([
        redisClient.connect(),
        new Promise<never>((_resolve, reject) => {
          connectionDeadline = setTimeout(
            () => reject(new Error(`Redis connection timed out after ${redisConnectTimeout}ms`)),
            redisConnectTimeout,
          );
        }),
      ]);
    } catch (error) {
      if (redisClient.isOpen) redisClient.destroy();
      throw new Error(`Redis session store failed to initialize: ${(error as Error).message}`);
    } finally {
      clearTimeout(connectionDeadline);
    }
  }

  const sessionStore = allowMemoryFallback ? new PortalMemorySessionStore() : new PortalRedisSessionStore(redisClient);

  app.use(
    session.default({
      secret: sessionSecret || 'portal-bsc-session-secret',
      resave: false,
      saveUninitialized: false,
      store: sessionStore,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: normalSessionAge,
      },
      proxy: true,
    }),
  );

  app.use(require('express').urlencoded({ extended: false }));
  app.use((req: any, res: any, next: any) => attachCsrfToken(req, res, next));
  app.use((req: any, res: any, next: any) => {
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
      return csrfMiddleware(req, res, next);
    }
    return next();
  });

  app.useStaticAssets(join(process.cwd(), 'public'));
  configureViews(app);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  const couchDbService = app.get(CouchDbService);
  await couchDbService.initialize();

  await app.get(FilesService).initializeStorage();

  await app.listen(port, '0.0.0.0');
  console.log(`Portal-BSC listening on http://0.0.0.0:${port}`);
}

bootstrap();
