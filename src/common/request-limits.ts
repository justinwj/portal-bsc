import type { Application, Request } from 'express';
import { ipKeyGenerator, MemoryStore, rateLimit } from 'express-rate-limit';
import { isIP } from 'node:net';

const proxySetting = 'portal rate-limit proxy addresses';
const quarterHour = 900_000;

export function requestRateLimitKey(req: Request): string {
  const peer = req.socket.remoteAddress ?? '';
  const proxies: ReadonlySet<string> | undefined = req.app.get(proxySetting);
  const forwarded = req.headers['x-forwarded-for'];
  if (peer && proxies?.has(ipKeyGenerator(peer, 128)) && typeof forwarded === 'string'
    && isIP(forwarded) && !forwarded.includes('%')) {
    // Tailscale assigns stable per-device addresses within this shared ULA prefix.
    // Other IPv6 traffic retains the package's default /56 aggregation.
    return ipKeyGenerator(forwarded, ipKeyGenerator(forwarded, 48) === 'fd7a:115c:a1e0::/48' ? 128 : 56);
  }
  return peer ? ipKeyGenerator(peer) : 'unknown-peer';
}

function requestClass(req: Request) {
  const { method, path } = req;
  if (method === 'PUT' && /^\/uploads\/upload-[a-f0-9]{64}\/chunks\/(0|[1-9]\d{0,15})\/?$/i.test(path)) return 'chunk';
  if (method === 'POST' && /^\/login\/?$/i.test(path)) return 'login';
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) || /^\/download(?:\/|$)/i.test(path)) return 'sensitive';
  return 'browse';
}

export function installRequestLimits(app: Application, proxyAddresses: readonly string[] = []) {
  app.set(proxySetting, new Set(proxyAddresses.filter(address => isIP(address)).map(address => ipKeyGenerator(address, 128))));
  const stores: MemoryStore[] = [];
  const limiter = (limit: number, windowMs: number) => {
    const store = new MemoryStore();
    stores.push(store);
    return rateLimit({ limit, windowMs, store, keyGenerator: requestRateLimitKey, standardHeaders: true, legacyHeaders: false });
  };
  const limits = {
    browse: limiter(1000, quarterHour),
    login: limiter(30, quarterHour),
    sensitive: limiter(100, quarterHour),
    chunk: limiter(120, 60_000),
  };
  app.use((req, res, next) => limits[requestClass(req)](req, res, next));
  return { shutdown: () => stores.forEach(store => store.shutdown()) };
}
