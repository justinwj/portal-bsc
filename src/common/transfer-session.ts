import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { Request } from 'express';

const minute = 60_000;
export const normalSessionAge = 60 * minute;
const preparationAge = 120 * minute;
const progressThreshold = 45 * minute;
type TransferAction = 'prepare' | 'progress' | 'complete' | 'end';

declare module 'express-session' {
  interface SessionData {
    transfer?: { preparationUsed: boolean; revision: number };
  }
}

export function sessionExpiry(session: { cookie?: { expires?: string | Date | null } } | undefined | null): number {
  return new Date(session?.cookie?.expires ?? 0).getTime();
}

export function transferLoginRequired() {
  return new ForbiddenException({ statusCode: 403, code: 'TRANSFER_AUTH_REQUIRED', message: 'The login expired or was revoked', error: 'Forbidden' });
}

export async function updateTransferSession(req: Request, action: TransferAction): Promise<number> {
  const session = req.session;
  const now = Date.now(), expiresAt = sessionExpiry(session);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) throw transferLoginRequired();

  const prior = session.transfer;
  let preparationUsed = prior?.preparationUsed === true;
  const normalEnd = Math.floor((now + normalSessionAge) / 1000) * 1000;
  let end = expiresAt;
  if (action === 'prepare') {
    if (preparationUsed) return expiresAt;
    preparationUsed = true;
    end = Math.floor((now + preparationAge) / 1000) * 1000;
  } else if (action === 'end') {
    end = Math.min(expiresAt, normalEnd);
    if (end === expiresAt) return expiresAt;
  } else {
    if (action === 'progress' && !preparationUsed && expiresAt - now > progressThreshold && expiresAt <= normalEnd) return expiresAt;
    preparationUsed = false;
    end = normalEnd;
  }

  session.transfer = { preparationUsed, revision: (prior?.revision ?? 0) + 1 };
  session.cookie.expires = new Date(end);
  session.cookie.originalMaxAge = normalSessionAge;
  // Express still signs and emits the cookie. Keep its deadline equal to the saved deadline.
  Object.defineProperty(session, 'touch', { configurable: true, value: () => session });
  try {
    await new Promise<void>((resolve, reject) => session.save(error => error ? reject(error) : resolve()));
  } catch (error) {
    // Suppress automatic Set-Cookie and resave for this request after a failed conditional write.
    delete (req as Partial<Request>).session;
    if (error instanceof SessionWriteConflict) throw transferLoginRequired();
    throw new ServiceUnavailableException('Transfer authentication could not be updated. Check your login and resume.');
  }
  req.res?.setHeader('X-Portal-Session-Expires', String(end));
  return end;
}

export class SessionWriteConflict extends Error {
  constructor() { super('The session expired, was revoked, or changed concurrently'); }
}
