import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { isAccessibleAccount } from './common/account-state';
import { CouchDbService } from './common/couchdb.service';
import { isProjectId, projectLabels } from './common/projects';
import { collectUsage, formatGB, remainingBytes, storageLabel, validateStorageLimit, type StorageLimit } from './common/quota-policy';
import { SessionUser, UserRole } from './common/roles';
import { FilesService } from './files/files.service';
import { QuotaService } from './users/quota.service';
import { UsersService } from './users/users.service';

interface StorageUsage {
  total: bigint;
  committedBytes: bigint;
  reservedBytes: bigint;
  recycledBytes: bigint;
}

const zeroUsage = { committedBytes: 0n, reservedBytes: 0n, recycledBytes: 0n, pendingUploads: 0 };
const unavailable = { text: 'Unavailable' };

function displayBytes(bytes: bigint) {
  const text = bytes < 1_000_000n ? bytes + (bytes === 1n ? ' byte' : ' bytes')
    : bytes < 1_000_000_000n ? formatGB(bytes * 1000n) + ' MB' : formatGB(bytes) + ' GB';
  return { text, bytes: bytes.toString() };
}

function storageOverview(limit: StorageLimit | undefined, usage: StorageUsage | undefined) {
  const warnings: string[] = [];
  if (!usage) warnings.push('Storage accounting is incomplete. Usage and remaining quota cannot be verified.');
  if (!limit) warnings.push('The quota policy is unavailable or invalid.');

  const finiteLimit = limit?.mode === 'limited' ? BigInt(limit.bytes) : undefined;
  const limitValue = finiteLimit !== undefined ? displayBytes(finiteLimit) : limit ? { text: storageLabel(limit) } : unavailable;
  let remaining = limitValue;
  if (limit?.mode === 'limited') {
    remaining = usage ? displayBytes(BigInt(remainingBytes(limit, usage.total, true))) : unavailable;
  }

  let progress: { percent: string; value: number } | undefined;
  if (usage && finiteLimit !== undefined) {
    if (usage.total > finiteLimit) warnings.push('Over quota');
    else if (usage.total === finiteLimit) warnings.push('At the quota limit');
    if (finiteLimit > 0n) {
      const points = usage.total * 10_000n / finiteLimit;
      const fraction = (points % 100n).toString().padStart(2, '0').replace(/0+$/, '');
      const percent = points === 0n && usage.total > 0n ? 'Less than 0.01'
        : (points / 100n).toString() + (fraction ? '.' + fraction : '');
      progress = { percent, value: points >= 10_000n ? 100 : Number(points) / 100 };
    }
  }
  return {
    metrics: [
      { key: 'limit', label: 'Quota', ...limitValue },
      { key: 'used', label: 'Used storage', ...(usage ? displayBytes(usage.total) : unavailable) },
      { key: 'committed', label: 'Committed', ...(usage ? displayBytes(usage.committedBytes) : unavailable) },
      { key: 'reserved', label: 'Reserved / uncertain', ...(usage ? displayBytes(usage.reservedBytes) : unavailable) },
      { key: 'recycled', label: 'Recycled', ...(usage ? displayBytes(usage.recycledBytes) : unavailable) },
      { key: 'remaining', label: 'Remaining quota', ...remaining },
    ],
    warnings, progress,
  };
}

@Injectable()
export class DashboardService {
  private readonly quotas: QuotaService;

  constructor(database: CouchDbService, private readonly files: FilesService, private readonly users: UsersService) {
    this.quotas = new QuotaService(database);
  }

  async overview(user: SessionUser, context: { ip?: string; userAgent?: string }) {
    const [files, users, policy] = await Promise.all([
      this.files.listAllFiles(), this.users.listUsers(), this.quotas.load().catch(() => undefined),
    ]).catch(() => { throw new ServiceUnavailableException('Dashboard records are temporarily unavailable.'); });

    const accounts = new Map(users.filter(account => account._id).map(account => [account._id!, account]));
    const current = accounts.get(user.id);
    if (!current || !isAccessibleAccount(current) || current.role !== user.role
      || (current.sessionVersion ?? 0) !== (user.sessionVersion ?? 0)) {
      throw new UnauthorizedException('Account is unavailable or requires a new login');
    }

    const usage = collectUsage(files, users);
    const owner = usage.perUserBreakdown.get(user.id) ?? zeroUsage;
    const personalComplete = usage.complete && usage.attributionComplete;
    let personalLimit = policy?.defaultUserQuota;
    if (current.storageQuotaOverride != null) {
      try { personalLimit = validateStorageLimit(current.storageQuotaOverride); }
      catch { personalLimit = undefined; }
    }
    const personal = storageOverview(personalLimit, personalComplete ? { ...owner, total: usage.perUser.get(user.id) ?? 0n } : undefined);
    const uploads = {
      count: personalComplete ? owner.pendingUploads.toString() : 'Unavailable',
      hasReservations: personalComplete && owner.pendingUploads > 0,
    };
    const recent = await this.files.recentFilesForUser(user, files, accounts, context).then(items => items.map(file => ({
      title: file.title || file.originalFilename || 'Untitled file',
      href: '/files/' + encodeURIComponent(file._id!),
      size: Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0 ? displayBytes(BigInt(file.sizeBytes)).text : 'Size unavailable',
      project: isProjectId(file.project?.id) ? projectLabels[file.project.id] : undefined,
      visibility: file.accessCategory ?? (file.visibility === 'public' ? 'All signed-in users' : 'Role-restricted'),
      added: new Date(file.createdAt!).toISOString().slice(0, 10),
    })), () => undefined);

    let administrator;
    if (user.role === UserRole.ADMIN) {
      const active = users.filter(isAccessibleAccount).length;
      const pending = users.filter(account => !account.closedAt && account.registration?.status === 'pending').length;
      const warnings: string[] = [];
      if (!usage.attributionComplete) warnings.push('Some managed storage has no verified owner.');
      if (policy?.maxActiveUsers.mode === 'limited' && active > policy.maxActiveUsers.count) {
        warnings.push('Active accounts exceed the configured capacity.');
      }
      administrator = {
        storage: storageOverview(policy?.globalStorageQuota, usage.complete ? {
          total: usage.knownBytes, committedBytes: usage.committedBytes,
          reservedBytes: usage.reservedBytes, recycledBytes: usage.recycledBytes,
        } : undefined),
        active, pending, warnings,
      };
    }
    return { personal, uploads, recent, recentUnavailable: recent === undefined, administrator };
  }
}
