import type { Request } from 'express';
import { MemoryStore, type SessionData } from 'express-session';
import RedisStore from 'connect-redis';
import { createClient } from 'redis';
import { sessionExpiry, SessionWriteConflict } from './transfer-session';

const snapshots = new WeakMap<SessionData, string>();
const compareAndSet = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[3])",
  'return 1',
].join('\n');

type Saved = (error?: unknown) => void;

function stillValid(data: SessionData | null | undefined) {
  return !!data && sessionExpiry(data) > Date.now();
}

export class PortalRedisSessionStore extends RedisStore {
  constructor(private readonly redis: ReturnType<typeof createClient>) {
    super({ client: redis, disableTouch: true });
  }

  createSession(req: Request, data: SessionData) {
    const expected = JSON.stringify(data);
    const session = super.createSession(req, data);
    snapshots.set(session, expected);
    return session;
  }

  async get(sid: string, callback: (error?: unknown, data?: SessionData) => void = () => {}) {
    return super.get(sid, (error?: unknown, data?: SessionData) => callback(error, stillValid(data) ? data : undefined));
  }

  async set(sid: string, record: SessionData, callback: Saved = () => {}) {
    const expected = snapshots.get(record);
    if (expected === undefined) return super.set(sid, record, callback);
    try {
      if (!stillValid(JSON.parse(expected)) || !stillValid(record)) throw new SessionWriteConflict();
      const replacement = JSON.stringify(record);
      const saved = await this.redis.eval(compareAndSet, {
        keys: [this.prefix + sid], arguments: [expected, replacement, String(sessionExpiry(record))],
      });
      if (saved !== 1) throw new SessionWriteConflict();
      snapshots.set(record, replacement);
    } catch (error) {
      return callback(error);
    }
    callback();
  }
}

export class PortalMemorySessionStore extends MemoryStore {
  declare sessions: Record<string, string>;

  createSession(req: Request, data: SessionData) {
    const expected = JSON.stringify(data);
    const session = super.createSession(req, data);
    snapshots.set(session, expected);
    return session;
  }

  get(sid: string, callback: (error?: unknown, data?: SessionData) => void) {
    super.get(sid, (error, data) => callback(error, stillValid(data) ? data ?? undefined : undefined));
  }

  set(sid: string, record: SessionData, callback?: Saved) {
    const expected = snapshots.get(record);
    if (expected !== undefined) {
      if (this.sessions[sid] !== expected || !stillValid(JSON.parse(expected)) || !stillValid(record)) {
        callback?.(new SessionWriteConflict());
        return;
      }
      snapshots.set(record, JSON.stringify(record));
    }
    super.set(sid, record, callback);
  }

  touch(_sid: string, _record: SessionData, callback?: Saved) {
    callback?.();
  }
}
