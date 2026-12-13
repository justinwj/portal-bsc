import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnModuleDestroy, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common';
import { constants, promises as fs } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isAbsolute, join, resolve, posix, win32 } from 'node:path';
import { Request } from 'express';
import type { } from 'express-session';
import { CouchDbService, pendingUploadPageSize, type FileRecord, type UserRecord } from '../common/couchdb.service';
import { isAccessibleAccount } from '../common/account-state';
import { collectUsage, defaultPortalSettings, formatGB, parseStorageLimit, pendingUploadStates, validateManagedCharge, validatePortalSettings, validateStorageLimit } from '../common/quota-policy';
import { UsersService } from '../users/users.service';
import { sessionExpiry, transferLoginRequired, updateTransferSession } from '../common/transfer-session';
import { SessionUser } from '../common/roles';
import { UploadIntentDto, UploadPolicyDto } from './upload.dto';
import { uploadExtension, uploadExtensions, validateUploadContent } from './upload-types';
import type { DownloadFailure } from './download-transfer';
import { FileProject, isProjectId, ProjectId } from '../common/projects';
import { managedVisibility, ManagedVisibility } from '../common/file-visibility';
const POLICY = 'managed-upload-policy', STORAGE = 'managed-storage-registration', RECYCLE_POLICY = 'managed-recycle-policy';
const lifecycleStates = ['recycled', 'purging', 'purged'];
const completeStates = ['committed', ...lifecycleStates];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const idPattern = /^upload-[a-f0-9]{64}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const MiB = 1024 * 1024;

type UploadRequest = Request & { session?: any };

function reservationId(ownerId: string, key: string) {
  return 'upload-' + createHash('sha256').update(ownerId + '\0' + key).digest('hex');
}

function configuredChunkBytes() {
  const bytes = Number(process.env.PORTAL_UPLOAD_CHUNK_BYTES ?? 32 * MiB);
  if (!Number.isSafeInteger(bytes) || bytes < 16 * MiB || bytes > 64 * MiB) {
    throw new Error('PORTAL_UPLOAD_CHUNK_BYTES must be an integer between 16 and 64 MiB');
  }
  return bytes;
}
export interface ManagedFile {
  _id: string;
  _rev?: string;
  type: 'file';
  schemaVersion: 2;
  storageScope: 'portal-managed';
  storageId: string;
  accessModel: 'owner-acl-v1' | 'owner-acl-v2';
  uploadedByUserId: string;
  sharedWithUserIds: string[];
  shareVersions?: Record<string, number>;
  shareOwnerVersion?: number;
  storedFilename: string;
  originalFilename: string;
  project?: FileProject;
  title: string;
  description: string;
  visibility: ManagedVisibility;
  allowedRoles: [
  ];
  category: 'managed';
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  scanResult: 'not-scanned';
  recycle?: {
    version: 1;
    recycledAt: string;
    purge?: { requestedAt: string; username: string; ip?: string };
  };
  createdAt: string;
  updatedAt: string;
  upload: {
    state: string;
    declaredBytes: string;
    reservedBytes: string;
    fingerprint: string;
    sessionVersion: number;
    sessionDigest: string;
    expiresAt: string;
    auditOutbox: any[];
    chunks?: { version: 1; chunkBytes: number; offset: number };
    identity?: {
      dev: string;
      ino: string;
    };
  };
}
@Injectable()
export class ManagedStorage implements OnModuleDestroy {
  private readonly logger = new Logger(ManagedStorage.name);
  private root?: string;
  private identity?: {
    dev: bigint;
    ino: bigint;
  };
  private blocked = false;
  private stopping = false;
  private restartRequired = false;
  private uncertainHandles = new Set<fs.FileHandle>();
  private workers = new Map<string, {
    abort: () => void;
    done: Promise<void>;
  }>();
  constructor(private readonly database: CouchDbService, private readonly users: UsersService) { }
  get configured() { return process.env.PORTAL_UPLOADS_ENABLED === 'true'; }
  get extensions() { return uploadExtensions.join(', '); }
  get objectsRoot() {
    if (!this.root)
      throw new ServiceUnavailableException('Managed storage is unavailable'); return join(this.root, 'objects');
  }
  noteDownloadFailure(reason: DownloadFailure) {
    if (reason === 'transport_disconnected') {
      this.logger.debug('managed_download_interrupted operation=download reason=transport_disconnected');
      return;
    }
    this.block('download', reason);
  }
  private block(operation: string, reason: string) {
    if (this.blocked) return;
    this.blocked = true;
    this.logger.error(`managed_storage_blocked operation=${operation} reason=${reason}`);
  }
  private unavailable() { return new ServiceUnavailableException('Managed storage is unavailable or inconsistent. No quota or persistence fallback was used.'); }
  private async document(db: 'portal_users' | 'portal_files' | 'portal_audit', id: string) {
    try {
      return await this.database.getDocument(db, id);
    }
    catch {
      this.block('persistence', 'database_read_failed');
      throw this.unavailable();
    }
  }
  private async save(db: 'portal_users' | 'portal_files' | 'portal_audit', doc: any) {
    try {
      return await this.database.putDocument(db, doc);
    }
    catch {
      this.block('persistence', 'database_write_failed');
      throw this.unavailable();
    }
  }
  private valid(doc: any): asserts doc is ManagedFile {
    try {
      validateManagedCharge(doc);
      managedVisibility(doc);
    }
    catch {
      throw this.unavailable();
    }
    if (!doc || doc.type !== 'file' || doc.schemaVersion !== 2 || doc.storageScope !== 'portal-managed' || !['owner-acl-v1','owner-acl-v2'].includes(doc.accessModel) || (doc.accessModel === 'owner-acl-v1' && doc.visibility !== 'private' && doc.visibility !== undefined) || !idPattern.test(doc._id) || !uuid.test(doc.storedFilename)
      || doc.storageId !== process.env.PORTAL_UPLOADS_STORAGE_ID || !/^\d{1,16}$/.test(doc.upload?.reservedBytes) || !/^\d{1,16}$/.test(doc.upload?.declaredBytes)
      || !Number.isSafeInteger(doc.sizeBytes) || doc.sizeBytes < 0 || BigInt(doc.upload.declaredBytes) !== BigInt(doc.sizeBytes) || BigInt(doc.upload.reservedBytes) !== BigInt(doc.sizeBytes)
      || typeof doc.uploadedByUserId !== 'string' || !Array.isArray(doc.sharedWithUserIds) || doc.sharedWithUserIds.some((id: any) => typeof id !== 'string') || new Set(doc.sharedWithUserIds).size !== doc.sharedWithUserIds.length
      || (doc.accessModel === 'owner-acl-v2' && (!['all-members','selected-members','private'].includes(doc.visibility) || (doc.visibility !== 'selected-members' && doc.sharedWithUserIds.length !== 0)))
      || !Array.isArray(doc.upload.auditOutbox) || doc.upload.auditOutbox.length > 100)
      throw this.unavailable();
    if (doc.project !== undefined && (!doc.project || doc.project.version !== 1 || !isProjectId(doc.project.id))) throw this.unavailable();
    const chunks = doc.upload.chunks;
    if (chunks !== undefined && (!chunks || chunks.version !== 1 || !Number.isSafeInteger(chunks.chunkBytes)
      || chunks.chunkBytes < 16 * MiB || chunks.chunkBytes > 64 * MiB || !Number.isSafeInteger(chunks.offset)
      || chunks.offset < 0 || chunks.offset > doc.sizeBytes
      || (chunks.offset !== doc.sizeBytes && chunks.offset % chunks.chunkBytes !== 0)
      || (chunks.offset > 0 && !doc.upload.identity)
      || (['prepared', ...completeStates].includes(doc.upload.state) && chunks.offset !== doc.sizeBytes))) {
      throw this.unavailable();
    }
    const isLifecycle = lifecycleStates.includes(doc.upload.state), recycle = doc.recycle;
    if (isLifecycle !== (recycle !== undefined) || (isLifecycle && (!recycle || recycle.version !== 1
      || typeof recycle.recycledAt !== 'string' || !Number.isFinite(Date.parse(recycle.recycledAt))
      || !doc.upload.identity || (doc.upload.state !== 'recycled') !== (recycle.purge !== undefined)
      || (recycle.purge && (typeof recycle.purge.username !== 'string' || !Number.isFinite(Date.parse(recycle.purge.requestedAt))
        || (recycle.purge.ip !== undefined && typeof recycle.purge.ip !== 'string')))))) throw this.unavailable();
    if (completeStates.includes(doc.upload.state) && !sha256Pattern.test(doc.sha256))
      throw this.unavailable();
  }
  private async syncDirectory(path: string) {
    // Windows development does not certify directory-entry power-loss durability.
    if (process.platform === 'win32' && process.env.NODE_ENV !== 'production')
      return;
    const handle = await fs.open(path, constants.O_RDONLY);
    try {
      await handle.sync();
    }
    finally {
      await handle.close();
    }
  }
  private async roots() {
    if (!this.root || !this.identity)
      throw this.unavailable();
    for (const path of [this.root, ...['staging', 'objects', 'quarantine'].map(d => join(this.root!, d))]) {
      const info = await fs.lstat(path, { bigint: true });
      if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== this.identity.dev || await fs.realpath(path) !== path)
        throw this.unavailable();
      if (path === this.root && info.ino !== this.identity.ino)
        throw this.unavailable();
    }
    const marker = join(this.root, '.portal-storage.json'), info = await fs.lstat(marker);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024)
      throw this.unavailable();
    const data = JSON.parse(await fs.readFile(marker, 'utf8'));
    if (data.schemaVersion !== 1 || data.id !== process.env.PORTAL_UPLOADS_STORAGE_ID)
      throw this.unavailable();
  }
  private objectBudget() {
    const value = process.env.PORTAL_UPLOAD_MAX_OBJECTS_PER_USER ?? '1000'; if (!/^[1-9]\d{0,5}$/.test(value) || Number(value) > 100000)
      throw this.unavailable(); return Number(value);
  }
  private disjoint(first: string, second: string, platform = process.platform === 'win32' ? win32 : posix) {
    const apart = (from: string, to: string) => { const suffix = platform.relative(platform.resolve(from), platform.resolve(to)); return suffix === '..' || suffix.startsWith('..' + platform.sep) || platform.isAbsolute(suffix); };
    return apart(first, second) && apart(second, first);
  }
  async initialize(legacyRoot: string) {
    if (process.env.PORTAL_UPLOADS_ENABLED !== undefined && !['true', 'false'].includes(process.env.PORTAL_UPLOADS_ENABLED))
      throw Error('PORTAL_UPLOADS_ENABLED must be true or false');
    if (!this.configured)
      return;
    const configured = process.env.PORTAL_UPLOADS_DIR, id = process.env.PORTAL_UPLOADS_STORAGE_ID;
    if (!configured || !isAbsolute(configured) || !id || !uuid.test(id) || !/^([1-9]\d{0,15})$/.test(process.env.PORTAL_UPLOAD_MIN_FREE_BYTES ?? ''))
      throw Error('Explicit managed-storage directory, identity and free-space reserve are required');
    if (process.env.NODE_ENV === 'production' && process.platform !== 'linux')
      throw Error('Production managed storage requires the verified Linux filesystem backend');
    if (process.env.NODE_ENV === 'production' && (process.getuid?.() === 0 || process.getgid?.() === 0))
      throw Error('Managed storage requires a non-root application UID and GID');
    const nasHost = process.env.NAS_FILES_HOST_PATH, managedHost = process.env.PORTAL_UPLOADS_HOST_PATH;
    if (!nasHost || !managedHost)
      throw Error('Explicit verified legacy and managed host paths are required');
    const windows = (path: string) => /^[A-Za-z]:|^\\\\/.test(path), hostPath = windows(nasHost) ? win32 : posix;
    if (windows(nasHost) !== windows(managedHost) || !hostPath.isAbsolute(nasHost) || !hostPath.isAbsolute(managedHost))
      throw Error('Host storage paths must be explicit absolute paths');
    if (!this.disjoint(nasHost, managedHost, hostPath))
      throw Error('Legacy and managed host paths must be separate and non-overlapping');
    const root = resolve(configured);
    if (await fs.realpath(root) !== root)
      throw Error('Managed storage must not use symlink roots');
    const legacy = await fs.realpath(legacyRoot);
    if (!this.disjoint(root, legacy))
      throw Error('Managed and legacy storage must not overlap');
    if (!this.disjoint(root, await fs.realpath(process.cwd())))
      throw Error('Managed storage must not overlap the application checkout');
    this.root = root;
    const stat = await fs.lstat(root, { bigint: true });
    this.identity = { dev: stat.dev, ino: stat.ino };
    await this.roots();
    const legacyIdentity = await fs.stat(legacy, { bigint: true });
    if (stat.dev === legacyIdentity.dev && stat.ino === legacyIdentity.ino)
      throw Error('Legacy and managed roots must be separate storage directories');
    this.objectBudget();
    // Probe only the dedicated root; never create anything in the legacy mount.
    const key = randomUUID(), probe = join(root, 'staging', key), link = join(root, 'objects', key);
    let handle;
    try {
      handle = await fs.open(probe, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      await handle.writeFile('probe');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.link(probe, link);
      await fs.unlink(probe);
      await fs.unlink(link);
      await this.syncDirectory(join(root, 'staging'));
      await this.syncDirectory(join(root, 'objects'));
    }
    finally {
      await handle?.close();
    }
    await this.recover();
  }
  private async account(id: string, sessionVersion?: number) {
    const user = await this.users.findById(id); if (!isAccessibleAccount(user) || (sessionVersion !== undefined && (user.sessionVersion ?? 0) !== sessionVersion))
      throw new ForbiddenException('An active approved account and current login are required'); return user;
  }
  private async administrator(id: string) {
    const actor = await this.account(id); if (actor.role !== 'admin')
      throw new ForbiddenException('An active administrator is required'); return actor;
  }
  private async policy() {
    const p = await this.document('portal_users', POLICY); if (!p || p.confirmed !== true || p.schemaVersion !== 1 || !/^([1-9]\d{0,15})$/.test(p.maxFileBytes))
      throw new ConflictException('An administrator must confirm configured upload policies before uploads are enabled'); return p;
  }
  async settings(actorId: string) { await this.administrator(actorId); const policy = this.configured ? await this.document('portal_users', POLICY) : null; return { configured: this.configured, confirmed: policy?.confirmed === true, maxUploadGb: policy ? formatGB(BigInt(policy.maxFileBytes)) : '1', extensions: this.extensions }; }
  async configure(dto: UploadPolicyDto, actorId: string, context: any) {
    return this.users.coordinateStorage(async () => {
      const actor = await this.administrator(actorId);
      if (!this.configured || !this.root)
        throw new ConflictException('Provision managed storage before enabling uploads');
      await this.roots();
      const max = parseStorageLimit(dto.maxUploadGb);
      if (max.mode !== 'limited' || BigInt(max.bytes) <= 0n)
        throw new BadRequestException('The maximum upload must be a positive numeric GB limit');
      const old = await this.document('portal_users', POLICY), stored = await this.database.getPortalSettings();
      let policy = stored === null ? defaultPortalSettings() : validatePortalSettings(stored);
      if (dto.useRecommended === 'yes') {
        const previous = structuredClone(policy);
        policy = { ...policy, defaultUserQuota: policy.defaultUserQuota.mode === 'not-configured' ? { mode: 'limited', bytes: '10000000000' } : policy.defaultUserQuota, globalStorageQuota: policy.globalStorageQuota.mode === 'not-configured' ? { mode: 'limited', bytes: '100000000000' } : policy.globalStorageQuota };
        if (JSON.stringify(previous) !== JSON.stringify(policy)) {
          await this.database.savePortalSettings(policy);
          await this.database.logAudit('portal.settings_changed', { previous, next: policy, source: 'explicit-upload-confirmation' }, actor._id, actor.username, context.ip);
        }
      }
      if (policy.defaultUserQuota.mode === 'not-configured' || policy.globalStorageQuota.mode === 'not-configured')
        throw new ConflictException('Explicitly configure both quota policies or confirm the recommended values');
      const registration = await this.document('portal_users', STORAGE);
      if (registration && registration.storageId !== process.env.PORTAL_UPLOADS_STORAGE_ID)
        throw this.unavailable();
      if (!registration)
        await this.save('portal_users', { _id: STORAGE, type: 'managed-storage-registration', schemaVersion: 1, storageId: process.env.PORTAL_UPLOADS_STORAGE_ID });
      const next = { ...old, _id: POLICY, type: 'managed-upload-policy', schemaVersion: 1, confirmed: true, maxFileBytes: max.bytes, updatedAt: new Date().toISOString(), updatedBy: actor._id };
      await this.save('portal_users', next);
      try {
        await this.database.logAudit('upload.policy_changed', { previous: old ? { maxFileBytes: old.maxFileBytes, confirmed: old.confirmed } : null, next: { maxFileBytes: max.bytes, confirmed: true } }, actor._id, actor.username, context.ip);
      }
      catch {
        throw new ServiceUnavailableException('Upload policy changed, but its audit record could not be saved. Inspect persisted settings and contact an operator before retrying.');
      }
    });
  }
  private async ledger() {
    const files = await this.database.listFiles(), users = await this.users.listUsers();
    for (const file of files)
      if ((file as any).schemaVersion === 2)
        this.valid(file);
    const known = new Map<string, ManagedFile>();
    for (const f of files.filter((f: any) => f.schemaVersion === 2)) {
      if (known.has(f.storedFilename))
        throw this.unavailable();
      known.set(f.storedFilename, f as unknown as ManagedFile);
    }
    const objects = new Set<string>();
    for (const directory of ['staging', 'objects', 'quarantine']) {
      const entries = await fs.opendir(join(this.root!, directory));
      for await (const entry of entries) {
        const file = known.get(entry.name);
        if (!file || !entry.isFile() || directory === 'quarantine' || ['aborted', 'reserved', 'purged'].includes(file.upload.state) || (completeStates.includes(file.upload.state) && directory !== 'objects'))
          throw this.unavailable();
        const physical = await fs.lstat(join(this.root!, directory, entry.name), { bigint: true });
        if (!physical.isFile() || physical.isSymbolicLink() || physical.nlink !== 1n || physical.size > BigInt(file.sizeBytes) || (['prepared', ...completeStates].includes(file.upload.state) && physical.size !== BigInt(file.sizeBytes)))
          throw this.unavailable();
        if (directory === 'objects')
          objects.add(entry.name);
      }
    }
    for (const file of known.values())
      if (['committed', 'recycled'].includes(file.upload.state) && !objects.has(file.storedFilename))
        throw this.unavailable();
    // A legacy managed marker without storage provenance cannot authorize writes.
    if (files.some(f => f.storageScope === 'portal-managed' && (f as any).schemaVersion !== 2))
      throw this.unavailable();
    const charged = files.filter((f: any) => f.schemaVersion !== 2 || f.upload.state !== 'aborted');
    const usage = collectUsage(charged, users);
    if (!usage.complete || !usage.attributionComplete)
      throw this.unavailable();
    return { files: files as unknown as ManagedFile[], usage };
  }
  private fileSizeAllowed(bytes: bigint, defaultBytes: string, user: { maxFileSizeOverride?: unknown }) {
    if (user.maxFileSizeOverride == null) return bytes <= BigInt(defaultBytes);
    const limit = validateStorageLimit(user.maxFileSizeOverride);
    if (limit.mode === 'unlimited') return true;
    if (limit.mode === 'limited') return bytes <= BigInt(limit.bytes);
    throw this.unavailable();
  }

  private async capacity(user: any, extra: bigint) {
    const stored = await this.database.getPortalSettings(), policy = validatePortalSettings(stored), personal = user.storageQuotaOverride == null ? policy.defaultUserQuota : validateStorageLimit(user.storageQuotaOverride);
    if (policy.globalStorageQuota.mode === 'not-configured' || personal.mode === 'not-configured')
      throw new ConflictException('Configure the applicable global and user quotas before uploading');
    const { files, usage } = await this.ledger();
    if ((policy.globalStorageQuota.mode === 'limited' && usage.knownBytes + extra > BigInt(policy.globalStorageQuota.bytes)) || (personal.mode === 'limited' && (usage.perUser.get(user._id) ?? 0n) + extra > BigInt(personal.bytes)))
      throw new ConflictException('Insufficient managed-storage quota');
    await this.disk(files, extra);
    return files;
  }
  private async disk(files: ManagedFile[], extra: bigint) {
    let remaining = extra;
    for (const f of files.filter(f => f.schemaVersion === 2 && !['aborted', ...completeStates].includes(f.upload.state))) {
      let written = 0n;
      for (const directory of ['staging', 'objects']) {
        try {
          const s = await fs.lstat(join(this.root!, directory, f.storedFilename), { bigint: true });
          if (!s.isFile() || s.isSymbolicLink())
            throw this.unavailable();
          written = s.size;
          break;
        }
        catch (e: any) {
          if (e.code !== 'ENOENT')
            throw e;
        }
      }
      remaining += BigInt(f.upload.reservedBytes) > written ? BigInt(f.upload.reservedBytes) - written : 0n;
    }
    const disk = await fs.statfs(this.root!, { bigint: true });
    if (disk.bavail * disk.bsize < remaining + BigInt(process.env.PORTAL_UPLOAD_MIN_FREE_BYTES!) + 1048576n)
      throw new ServiceUnavailableException('Managed storage has insufficient free disk space');
  }
  async reserve(dto: UploadIntentDto, req: Request & {
    session?: any;
  }) {
    return this.users.coordinateStorage(async () => {
      try {
        if (!this.configured || !this.root || this.blocked || this.stopping)
          throw this.unavailable();
        await this.roots();
        const policy = await this.policy(), user = await this.account(req.session.user.id, req.session.user.sessionVersion ?? 0);
        for (const pending of await this.database.listFiles()) {
          const file = pending as unknown as ManagedFile;
          if (file.schemaVersion === 2 && !file.upload?.chunks && file.upload?.state === 'reserved' && new Date(file.upload.expiresAt).getTime() <= Date.now())
            await this.cleanup(file);
        }
        uploadExtension(dto.originalFilename);
        if (!/^(0|[1-9]\d{0,15})$/.test(dto.sizeBytes) || BigInt(dto.sizeBytes) > BigInt(Number.MAX_SAFE_INTEGER))
          throw new BadRequestException('Invalid exact byte size');
        const fields = [dto.originalFilename, dto.title, dto.description, dto.sizeBytes];
        const visibility = dto.visibility ?? 'all-members';
        const id = reservationId(user._id, dto.idempotencyKey);
        const fingerprint = createHash('sha256').update(JSON.stringify([...fields, visibility, ...(dto.protocol ? [dto.protocol] : []), ...(dto.projectId ? [dto.projectId] : [])])).digest('hex');
        const existing = await this.document('portal_files', id);
        if (existing) {
          this.valid(existing);
          const legacyFingerprint = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
          const legacyRetry = !dto.protocol && !dto.projectId && existing.upload.fingerprint === legacyFingerprint && (dto.visibility === undefined || dto.visibility === 'private');
          if (existing.upload.fingerprint !== fingerprint && !legacyRetry)
            throw new ConflictException('Retry key already belongs to a different upload');
          return this.uploadStatus(existing);
        }
        if (!this.fileSizeAllowed(BigInt(dto.sizeBytes), policy.maxFileBytes, user))
          throw new PayloadTooLargeException('File exceeds the configured maximum upload size');
        const files = await this.capacity(user, BigInt(dto.sizeBytes)), pending = files.filter(f => f.schemaVersion === 2 && !['aborted', ...completeStates].includes(f.upload.state));
        if (files.filter(f => f.schemaVersion === 2 && f.uploadedByUserId === user._id && !['aborted', 'purged'].includes(f.upload.state)).length >= this.objectBudget() || files.length >= 50000 || files.filter(f => f.uploadedByUserId === user._id).length >= 10000)
          throw new ConflictException('Managed object or retained journal capacity has been reached');
        if (pending.length >= 16 || pending.filter(f => f.uploadedByUserId === user._id).length >= 2)
          throw new ConflictException('Too many outstanding upload reservations');
        const now = new Date().toISOString();
        const file: ManagedFile = {
          _id: id, type: 'file', schemaVersion: 2, storageScope: 'portal-managed', storageId: process.env.PORTAL_UPLOADS_STORAGE_ID!, accessModel: 'owner-acl-v2', uploadedByUserId: user._id, sharedWithUserIds: [], shareOwnerVersion: user.sessionVersion ?? 0, storedFilename: randomUUID(), originalFilename: dto.originalFilename, title: dto.title, description: dto.description, visibility, allowedRoles: [], category: 'managed', mimeType: 'application/octet-stream', sizeBytes: Number(dto.sizeBytes), sha256: '', scanResult: 'not-scanned', createdAt: now, updatedAt: now,
          ...(dto.projectId ? { project: { version: 1, id: dto.projectId } } : {}),
          upload: { state: 'reserved', declaredBytes: dto.sizeBytes, reservedBytes: dto.sizeBytes, fingerprint, sessionVersion: user.sessionVersion ?? 0, sessionDigest: createHash('sha256').update(req.sessionID).digest('hex'), expiresAt: new Date(Date.now() + 600000).toISOString(), auditOutbox: [],
            ...(dto.protocol ? { chunks: { version: 1, chunkBytes: configuredChunkBytes(), offset: 0 } } : {}) }
        };
        await this.save('portal_files', file);
        await this.checkpoint('reserved', file);
        return this.uploadStatus(file);
      }
      catch (error) {
        if (error instanceof HttpException)
          throw error;
        this.block('reservation', 'admission_unverified');
        throw this.unavailable();
      }
    });
  }
  async status(id: string, userId: string, key?: string) {
    if (key !== undefined && (!uuid.test(key) || id !== reservationId(userId, key))) {
      throw new ForbiddenException('Sign in as the account that owns this upload queue');
    }
    const read = async () => {
      const doc = await this.document('portal_files', id);
      if (!doc && key !== undefined) {
        throw new NotFoundException({ statusCode: 404, message: 'Upload not found', code: 'UPLOAD_RESERVATION_ABSENT' });
      }
      if (!doc || doc.uploadedByUserId !== userId) throw new NotFoundException('Upload not found');
      this.valid(doc);
      if (doc.upload.state === 'aborted') {
        await this.roots();
        await this.assertUploadAbsent(doc);
      }
      return this.uploadStatus(doc);
    };
    // An already-started admission must settle before absence can be confirmed.
    return key === undefined ? read() : this.users.coordinateStorage(read);
  }
  async lookup(id: string) { return this.document('portal_files', id); }
  async canRead(file: FileRecord, user: SessionUser) {
    return this.checkReadAccess(file, user, id => this.users.findById(id), () => this.roots());
  }

  listingAccess(user: SessionUser, accounts: ReadonlyMap<string, UserRecord>) {
    let roots: Promise<void> | undefined;
    return (file: FileRecord) => this.checkReadAccess(file, user, id => accounts.get(id), () => roots ??= this.roots());
  }

  private async checkReadAccess(file: FileRecord, user: SessionUser,
    findAccount: (id: string) => UserRecord | null | undefined | Promise<UserRecord | null>, checkRoots: () => Promise<void>) {
    if (!this.root || file.schemaVersion !== 2)
      return false;
    this.valid(file);
    if (file.upload.state !== 'committed')
      return false;
    try {
      await checkRoots();
    }
    catch {
      throw this.unavailable();
    }
    const actor = await findAccount(user.id);
    if (!isAccessibleAccount(actor) || (actor.sessionVersion ?? 0) !== (user.sessionVersion ?? 0))
      return false;
    if (file.uploadedByUserId === user.id)
      return true;
    const owner = await findAccount(file.uploadedByUserId);
    if (!isAccessibleAccount(owner) || file.shareOwnerVersion !== (owner.sessionVersion ?? 0)) return false;
    const visibility = managedVisibility(file);
    return visibility === 'all-members' || (visibility === 'selected-members' && file.sharedWithUserIds.includes(user.id) && file.shareVersions?.[user.id] === (actor.sessionVersion ?? 0));
  }
  async auditAdministratorRead(file: any, user: SessionUser, context: {
    ip?: string;
    userAgent?: string;
  } = {}) {
    if (user.role !== 'admin' || file.uploadedByUserId === user.id)
      return;
    try {
      await this.database.logAudit('file.administrator_access', { fileId: file._id, ownerId: file.uploadedByUserId, authorization: managedVisibility(file) === 'all-members' ? 'all-members' : 'owner-granted-recipient', userAgent: context.userAgent?.slice(0, 256) }, user.id, user.username, context.ip);
    }
    catch {
      throw this.unavailable();
    }
  }
  async sharingPage(id: string, actorId: string) {
    const actor = await this.account(actorId), file = await this.document('portal_files', id);
    if (!file || file.uploadedByUserId !== actorId)
      throw new NotFoundException('File not found');
    this.valid(file);
    if (file.upload.state !== 'committed')
      throw new NotFoundException('File not found');
    const recipients = (await this.users.listUsers()).filter(u => isAccessibleAccount(u) && u._id !== actorId).map(u => ({ id: u._id, username: u.username, role: u.role, selected: file.sharedWithUserIds.includes(u._id!) && file.shareOwnerVersion === (actor.sessionVersion ?? 0) && file.shareVersions?.[u._id!] === (u.sessionVersion ?? 0) }));
    return { file: { _id: file._id, title: file.title, visibility: managedVisibility(file) }, recipients };
  }
  async share(id: string, recipientIds: string[], actorId: string, req: any, visibility?: ManagedVisibility) {
    return this.users.coordinateStorage(async () => {
      const actor = await this.account(actorId);
      let doc = await this.document('portal_files', id);
      if (!doc || doc.uploadedByUserId !== actorId)
        throw new NotFoundException('File not found');
      this.valid(doc);
      if (doc.upload.state !== 'committed')
        throw new NotFoundException('File not found');
      const mode = visibility ?? (recipientIds.length ? 'selected-members' : 'private');
      if (mode !== 'selected-members') recipientIds = [];
      const versions: Record<string, number> = {};
      for (const id of recipientIds) {
        const user = await this.users.findById(id);
        if (!isAccessibleAccount(user) || id === actorId)
          throw new BadRequestException('Recipients must be other active approved users');
        Object.defineProperty(versions, id, { value: user.sessionVersion ?? 0, enumerable: true });
      }
      doc = await this.deliver(doc);
      const previousVisibility = managedVisibility(doc);
      if (previousVisibility === mode && isDeepStrictEqual(doc.sharedWithUserIds, recipientIds) && isDeepStrictEqual(doc.shareVersions ?? {}, versions) && doc.shareOwnerVersion === (actor.sessionVersion ?? 0))
        return;
      const previous = [...doc.sharedWithUserIds];
      doc.sharedWithUserIds = [...recipientIds];
      doc.accessModel = 'owner-acl-v2';
      doc.visibility = mode;
      doc.shareVersions = versions;
      doc.shareOwnerVersion = actor.sessionVersion ?? 0;
      doc.updatedAt = new Date().toISOString();
      const visibilityEvent = visibility && (previousVisibility !== mode || mode !== 'selected-members');
      this.event(doc, visibilityEvent ? 'file.visibility_changed' : (recipientIds.length ? 'file.shared' : 'file.sharing_revoked'), actor, req, { previous, next: recipientIds, previousVisibility, visibility: mode });
      const saved = await this.save('portal_files', doc);
      try {
        await this.deliver(saved);
      }
      catch {
        throw new ServiceUnavailableException('Sharing change was saved, but its audit completion could not be verified. Inspect selected access before retrying.');
      }
    });
  }
  protected async checkpoint(_name: string, _file: ManagedFile): Promise<void> { }

  private async closeUploadHandle(handle: fs.FileHandle) {
    try {
      await handle.close();
    } catch (error) {
      this.block('upload', 'handle_close_failed');
      this.restartRequired = true;
      this.uncertainHandles.add(handle);
      throw error;
    }
  }
  private async liveSession(req: Request & {
    session?: any;
  }, file: ManagedFile) {
    if (!file.upload.chunks && createHash('sha256').update(req.sessionID).digest('hex') !== file.upload.sessionDigest)
      throw new ForbiddenException('Use the original current login for this upload');
    const version = file.upload.chunks ? req.session.user.sessionVersion ?? 0 : file.upload.sessionVersion;
    return this.currentSession(req, file.uploadedByUserId, version);
  }

  private async currentSession(req: UploadRequest, ownerId: string, version: number) {
    const current: any = await new Promise((resolve, reject) => req.sessionStore.get(req.sessionID, (error, session) => error ? reject(error) : resolve(session)));
    if (!current?.user || current.user.id !== ownerId || (current.user.sessionVersion ?? 0) !== version
      || !(sessionExpiry(current) > Date.now())) {
      throw transferLoginRequired();
    }
    return this.account(ownerId, version);
  }
  private async inspectUpload(handle: fs.FileHandle, size: number, name: string, req: UploadRequest, signal: AbortSignal) {
    const disconnected = new AbortController();
    const close = () => disconnected.abort();
    req.res?.once('close', close);
    try {
      if (req.res?.destroyed) close();
      return await validateUploadContent(handle, size, name, AbortSignal.any([signal, disconnected.signal]));
    } finally {
      req.res?.off('close', close);
    }
  }

  async receive(id: string, req: Request & {
    session?: any;
  }) {
    let file: ManagedFile, done!: () => void;
    const cancelled = new AbortController();
    const abort = () => { cancelled.abort(); req.destroy(); };
    const finished = new Promise<void>(resolve => { done = resolve; });
    await this.users.coordinateStorage(async () => {
      if (!this.root || this.blocked || this.stopping)
        throw this.unavailable();
      await this.roots();
      const doc = await this.document('portal_files', id);
      if (!doc || doc.uploadedByUserId !== req.session.user.id)
        throw new NotFoundException('Upload not found');
      this.valid(doc);
      file = doc;
      if (file.upload.chunks) throw new ConflictException('Use the resumable protocol for this reservation');
      await this.liveSession(req, file);
      if (file.upload.state === 'committed')
        throw new ConflictException('Upload already committed; inspect its status');
      if (file.upload.state !== 'reserved' || new Date(file.upload.expiresAt).getTime() <= Date.now())
        throw new ConflictException('Upload reservation expired or is already in use');
      if (req.headers['content-type'] !== 'application/octet-stream' || req.headers['content-encoding'])
        throw new BadRequestException('A raw uncompressed file body is required');
      if (this.workers.size >= 2 || [...this.workers.keys()].some(key => key.startsWith(file.uploadedByUserId + '\0')))
        throw new ConflictException('An upload is already active; try again later');
      if (file.sizeBytes > 0) await updateTransferSession(req, 'prepare');
      file.upload.state = 'receiving';
      file = await this.save('portal_files', file);
      this.workers.set(file.uploadedByUserId + '\0' + id, { abort, done: finished });
    });
    let handle: fs.FileHandle | undefined;
    const key = file!.uploadedByUserId + '\0' + id;
    const timer = setTimeout(abort, 3600000);
    timer.unref();
    req.setTimeout(60000, abort);
    try {
      await this.checkpoint('receiving', file!);
      const path = join(this.root!, 'staging', file!.storedFilename);
      handle = await fs.open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
      const created = await handle.stat({ bigint: true });
      if (!created.isFile() || created.nlink !== 1n)
        throw this.unavailable();
      file!.upload.identity = { dev: created.dev.toString(), ino: created.ino.toString() };
      file = await this.save('portal_files', file!);
      await this.checkpoint('created', file!);
      let length = 0;
      const hash = createHash('sha256');
      for await (const data of req) {
        const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (length + chunk.length > file!.sizeBytes)
          throw new BadRequestException('File body exceeds its declared size');
        length += chunk.length;
        hash.update(chunk);
        await handle.writeFile(chunk);
        await this.checkpoint('chunk', file!);
      }
      if (length !== file!.sizeBytes)
        throw new BadRequestException('Incomplete file body');
      file!.mimeType = await this.inspectUpload(handle, length, file!.originalFilename, req, cancelled.signal);
      file!.sha256 = hash.digest('hex');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.syncDirectory(join(this.root!, 'staging'));
      await this.checkpoint('synced', file!);
      file!.upload.state = 'prepared';
      file = await this.save('portal_files', file!);
      await this.checkpoint('prepared', file!);
      await this.users.coordinateStorage(async () => {
        await this.roots();
        await this.policy();
        const actor = await this.liveSession(req, file!);
        const max = await this.policy();
        if (!this.fileSizeAllowed(BigInt(file!.sizeBytes), max.maxFileBytes, actor))
          throw new ConflictException('The upload-size policy changed');
        await this.capacity(actor, 0n);
        file = await this.publishPrepared(file!, actor, req);
      });
      await this.users.coordinateStorage(() => this.deliver(file!));
      return { id, state: 'committed', acceptedBytes: file!.sizeBytes };
    }
    catch (error) {
      let closed = true;
      if (handle) {
        try {
          await this.closeUploadHandle(handle);
        }
        catch {
          closed = false;
        }
        handle = undefined;
      }
      // A failed acknowledgement may already have committed. Never delete that
      // object or infer absence from a transport failure.
      let cleaned = false;
      try {
        const current = await this.document('portal_files', id);
        if (current) {
          this.valid(current);
          if (!completeStates.includes(current.upload.state) && closed) {
            await this.users.coordinateStorage(() => this.cleanup(current));
            cleaned = true;
          }
        }
      }
      catch {
        this.block('upload', 'cleanup_unverified');
      }
      if (error instanceof BadRequestException || error instanceof ConflictException || error instanceof ForbiddenException)
        throw error;
      if (cleaned && !this.blocked && req.aborted && ['ECONNRESET', 'ABORT_ERR'].includes((error as any)?.code))
        throw new BadRequestException('Upload connection closed before completion');
      this.block('upload', 'transfer_unverified');
      throw this.unavailable();
    }
    finally {
      clearTimeout(timer);
      req.setTimeout(0);
      await handle?.close().catch(() => undefined);
      this.workers.delete(key);
      done();
    }
  }

  async assignProject(id: string, projectId: ProjectId | 'none', req: UploadRequest) {
    return this.users.coordinateStorage(async () => {
      if (!this.root || this.blocked || this.stopping) throw this.unavailable();
      await this.roots();
      const actor = await this.account(req.session.user.id, req.session.user.sessionVersion ?? 0);
      let file = await this.document('portal_files', id);
      if (!file || file.schemaVersion !== 2 || file.uploadedByUserId !== actor._id) throw new NotFoundException('File not found');
      this.valid(file);
      if (file.upload.state !== 'committed') throw new NotFoundException('File not found');
      file = await this.deliver(file);
      const previous = file.project?.id ?? 'none';
      if (previous === projectId) return;
      if (projectId === 'none') delete file.project;
      else file.project = { version: 1, id: projectId };
      file.updatedAt = new Date().toISOString();
      this.event(file, 'file.project_changed', actor, req, { previous, projectId });
      await this.deliver(await this.save('portal_files', file));
    });
  }


  async recycleRetentionDays() {
    const stored = await this.document('portal_users', RECYCLE_POLICY);
    if (!stored) return 30;
    if (stored.type !== 'recycle-policy' || stored.version !== 1 || !Number.isSafeInteger(stored.days)
      || stored.days < 1 || stored.days > 3650) throw this.unavailable();
    return stored.days as number;
  }

  async configureRecycle(days: number, req: UploadRequest) {
    return this.users.coordinateStorage(async () => {
      const actor = await this.administrator(req.session.user.id);
      const previous = await this.recycleRetentionDays();
      if (days === previous) return;
      const old = await this.document('portal_users', RECYCLE_POLICY);
      await this.save('portal_users', { ...old, _id: RECYCLE_POLICY, type: 'recycle-policy', version: 1, days });
      try {
        await this.database.logAudit('recycle.policy_changed', { previous, days }, actor._id, actor.username, req.ip);
      } catch {
        throw new ServiceUnavailableException('Retention was saved but audit completion could not be verified');
      }
    });
  }

  async recycledFiles(req: UploadRequest) {
    const owner = await this.account(req.session.user.id, req.session.user.sessionVersion ?? 0);
    const files: Array<{ id: string; title: string; size: number; recycledAt: string; pendingPurge: boolean }> = [];
    for (const record of await this.database.listFiles()) {
      if (record.schemaVersion !== 2 || record.uploadedByUserId !== owner._id) continue;
      const file = record as unknown as ManagedFile;
      if (!['recycled', 'purging'].includes(file.upload?.state)) continue;
      this.valid(file);
      files.push({ id: file._id, title: file.title, size: file.sizeBytes, recycledAt: file.recycle!.recycledAt,
        pendingPurge: file.upload.state === 'purging' });
    }
    return files;
  }

  async changeLifecycle(id: string, action: 'recycle' | 'restore' | 'purge', req: UploadRequest) {
    return this.users.coordinateStorage(async () => {
      if (!this.root || this.blocked || this.stopping) throw this.unavailable();
      await this.roots();
      const owner = req.session.user;
      const actor = await this.currentSession(req, owner.id, owner.sessionVersion ?? 0);
      let file = await this.document('portal_files', id);
      if (!file || file.schemaVersion !== 2 || file.uploadedByUserId !== actor._id) throw new NotFoundException('File not found');
      this.valid(file);
      if (this.workers.has(actor._id + '\0' + id)) throw new ConflictException('Wait for the upload to finish before changing its lifecycle');
      const expected = action === 'recycle' ? 'committed' : 'recycled';
      const next = action === 'recycle' ? 'recycled' : action === 'restore' ? 'committed' : 'purging';
      if (file.upload.state === 'purged' && action === 'purge') {
        await this.deliver(file);
        return;
      }
      if (file.upload.state !== expected) throw new NotFoundException('File not found');
      file = await this.deliver(file);
      try {
        await this.verifyLifecycleObject(file, action === 'restore');
      } catch {
        this.block('lifecycle', 'object_verification_failed');
        throw this.unavailable();
      }
      await this.currentSession(req, owner.id, owner.sessionVersion ?? 0);
      const now = new Date().toISOString();
      if (action === 'recycle') file.recycle = { version: 1, recycledAt: now };
      if (action === 'restore') delete file.recycle;
      if (action === 'purge') file.recycle!.purge = { requestedAt: now, username: actor.username, ...(req.ip ? { ip: req.ip } : {}) };
      file.upload.state = next;
      file.updatedAt = now;
      this.event(file, action === 'purge' ? 'file.purge_requested' : action === 'restore' ? 'file.restored' : 'file.recycled',
        actor, req, { sizeBytes: file.sizeBytes, sha256: file.sha256 });
      file = await this.save('portal_files', file);
      if (action !== 'purge') {
        await this.deliver(file);
        return;
      }
      try {
        await this.checkpoint('purge-recorded', file);
        await this.finishPurge(file);
      } catch {
        this.block('lifecycle', 'purge_unverified');
        throw this.unavailable();
      }
    });
  }

  private async verifyLifecycleObject(file: ManagedFile, verifyHash: boolean) {
    const target = join(this.root!, 'objects', file.storedFilename);
    const before = await fs.lstat(target, { bigint: true });
    if (before.isSymbolicLink() || !this.matchesIdentity(file, before) || before.nlink !== 1n
      || before.size !== BigInt(file.sizeBytes)) throw this.unavailable();
    if (!verifyHash) return;
    const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!this.matchesIdentity(file, opened) || opened.nlink !== 1n || opened.size !== before.size) throw this.unavailable();
      const hash = createHash('sha256');
      for await (const data of handle.createReadStream({ autoClose: false, start: 0 })) hash.update(data);
      const after = await handle.stat({ bigint: true });
      if (hash.digest('hex') !== file.sha256 || after.size !== opened.size
        || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) throw this.unavailable();
    } finally {
      await handle.close();
    }
  }

  private async finishPurge(file: ManagedFile) {
    this.valid(file);
    if (file.upload.state !== 'purging') throw this.unavailable();
    await this.roots();
    const directory = join(this.root!, 'objects');
    for (const alias of ['staging', 'quarantine']) {
      try {
        await fs.lstat(join(this.root!, alias, file.storedFilename));
        throw this.unavailable();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    try {
      await this.verifyLifecycleObject(file, false);
      await fs.unlink(join(directory, file.storedFilename));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await this.checkpoint('purge-unlinked', file);
    await this.syncDirectory(directory);
    file.upload.state = 'purged';
    file.updatedAt = new Date().toISOString();
    const purge = file.recycle!.purge!;
    this.event(file, 'file.purged', { _id: file.uploadedByUserId, username: purge.username },
      { ip: purge.ip }, { sizeBytes: file.sizeBytes, sha256: file.sha256 });
    await this.deliver(await this.save('portal_files', file));
  }

  private uploadStatus(file: ManagedFile) {
    const chunks = file.upload.chunks;
    return { id: file._id, state: file.upload.state, ...(chunks ? {
      protocol: 'chunks-v1', offset: chunks.offset, chunkBytes: chunks.chunkBytes,
    } : {}) };
  }

  private async ownedUpload(id: string, req: UploadRequest): Promise<ManagedFile> {
    if (!this.root || this.blocked || this.stopping) throw this.unavailable();
    await this.roots();
    const file = await this.document('portal_files', id);
    if (!file || file.uploadedByUserId !== req.session.user.id) throw new NotFoundException('Upload not found');
    this.valid(file);
    return file;
  }

  private async ownedChunkUpload(id: string, req: UploadRequest): Promise<ManagedFile> {
    const file = await this.ownedUpload(id, req);
    if (!file.upload.chunks) throw new ConflictException('This reservation does not use resumable chunks');
    return file;
  }

  private async checkChunkCapacity(file: ManagedFile, req: UploadRequest) {
    const actor = await this.liveSession(req, file);
    const policy = await this.policy();
    if (!this.fileSizeAllowed(BigInt(file.sizeBytes), policy.maxFileBytes, actor)) throw new ConflictException('The upload-size policy changed');
    await this.capacity(actor, 0n);
    return actor;
  }

  private matchesIdentity(file: ManagedFile, info: { dev: bigint; ino: bigint; isFile(): boolean }) {
    return info.isFile() && file.upload.identity?.dev === info.dev.toString()
      && file.upload.identity.ino === info.ino.toString();
  }

  private async openChunkStaging(file: ManagedFile) {
    const path = join(this.root!, 'staging', file.storedFilename);
    const flags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    if (file.upload.state === 'reserved') {
      file.upload.state = 'receiving';
      file = await this.save('portal_files', file);
    }
    const handle = file.upload.identity
      ? await fs.open(path, flags)
      : await fs.open(path, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const info = await handle.stat({ bigint: true }), offset = BigInt(file.upload.chunks!.offset);
      if (!info.isFile() || info.nlink !== 1n || info.size < offset || info.size > BigInt(file.sizeBytes)) {
        throw this.unavailable();
      }
      if (file.upload.identity) {
        if (!this.matchesIdentity(file, info)) throw this.unavailable();
        if (info.size !== offset) {
          await handle.truncate(Number(offset));
          await handle.sync();
        }
      } else {
        await handle.sync();
        await this.syncDirectory(join(this.root!, 'staging'));
        file.upload.identity = { dev: info.dev.toString(), ino: info.ino.toString() };
        file = await this.save('portal_files', file);
      }
      return { file, handle };
    } catch (error) {
      await this.closeUploadHandle(handle);
      throw error;
    }
  }

  private async withChunkWorker<T>(id: string, req: UploadRequest, run: (file: ManagedFile, signal: AbortSignal) => Promise<T>, finalizing = false) {
    let done!: () => void, active = false;
    const cancelled = new AbortController();
    const abort = () => { cancelled.abort(); req.destroy(); };
    const finished = new Promise<void>(resolve => { done = resolve; });
    const ownerPrefix = req.session.user.id + '\0';
    const key = ownerPrefix + id;
    const file = await this.users.coordinateStorage(async () => {
      const current = await this.ownedChunkUpload(id, req);
      await this.liveSession(req, current);
      if (['committed', 'aborted'].includes(current.upload.state)) return current;
      if (!['reserved', 'receiving'].includes(current.upload.state)) throw this.unavailable();
      if (this.workers.size >= 2 || [...this.workers.keys()].some(existing => existing.startsWith(ownerPrefix))) {
        throw new ConflictException('An upload is already active; try again later');
      }
      await this.checkChunkCapacity(current, req);
      this.workers.set(key, { abort, done: finished });
      active = true;
      return current;
    });
    const timer = setTimeout(abort, (finalizing ? 60 : 20) * 60 * 1000);
    timer.unref();
    if (finalizing) req.setTimeout(0);
    else req.setTimeout(60000, abort);
    try {
      return await run(file, cancelled.signal);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (req.aborted) throw new BadRequestException('The chunk connection closed before acknowledgement');
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') this.block('resumable_upload', 'transfer_unverified');
      throw this.unavailable();
    } finally {
      clearTimeout(timer);
      req.setTimeout(0);
      if (active) this.workers.delete(key);
      done();
    }
  }

  async receiveChunk(id: string, start: string, req: UploadRequest) {
    return this.withChunkWorker(id, req, async current => {
      if (!['reserved', 'receiving'].includes(current.upload.state)) throw new ConflictException('This upload is closed');
      const chunks = current.upload.chunks!;
      const digest = req.get('x-chunk-sha256');
      if (!digest || !sha256Pattern.test(digest) || !/^(0|[1-9]\d{0,15})$/.test(start)
        || req.get('content-type') !== 'application/octet-stream' || req.get('content-encoding')) {
        throw new BadRequestException('An exact offset, SHA-256 and raw uncompressed body are required');
      }
      const position = Number(start);
      if (!Number.isSafeInteger(position) || position > chunks.offset || position >= current.sizeBytes
        || position % chunks.chunkBytes !== 0) {
        throw new ConflictException('Chunk offset does not match an accepted boundary');
      }
      const length = Math.min(chunks.chunkBytes, current.sizeBytes - position);
      if (req.get('content-length') !== String(length)) throw new BadRequestException('Incorrect chunk length');
      const retry = position < chunks.offset;
      const { file, handle } = await this.openChunkStaging(current);
      try {
        const hash = createHash('sha256');
        let written = 0;
        for await (const data of req) {
          const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
          if (written + buffer.length > length) throw new BadRequestException('Chunk exceeds its declared size');
          hash.update(buffer);
          if (!retry) {
            let cursor = 0;
            while (cursor < buffer.length) {
              const { bytesWritten } = await handle.write(buffer, cursor, buffer.length - cursor, position + written + cursor);
              if (!bytesWritten) throw this.unavailable();
              cursor += bytesWritten;
            }
          }
          written += buffer.length;
        }
        if (written !== length || hash.digest('hex') !== digest) throw new BadRequestException('Chunk size or SHA-256 mismatch');
        if (retry) {
          const accepted = createHash('sha256');
          for await (const data of handle.createReadStream({ autoClose: false, start: position, end: position + length - 1 })) accepted.update(data);
          if (accepted.digest('hex') !== digest) throw new ConflictException('Accepted chunk has different content');
          return this.uploadStatus(file);
        }
        await handle.sync();
        await this.checkpoint('chunk-synced', file);
        const accepted = await this.users.coordinateStorage(async () => {
          await this.checkChunkCapacity(file, req);
          file.upload.chunks!.offset = position + length;
          return this.uploadStatus(await this.save('portal_files', file));
        });
        await updateTransferSession(req, 'progress');
        return accepted;
      } finally {
        await this.closeUploadHandle(handle);
      }
    });
  }

  async completeChunks(id: string, digest: string, req: UploadRequest) {
    return this.withChunkWorker(id, req, async (current, signal) => {
      if (current.upload.state === 'committed' && current.sha256 === digest) {
        await this.users.coordinateStorage(() => this.deliver(current));
        return this.uploadStatus(current);
      }
      if (!['reserved', 'receiving'].includes(current.upload.state) || current.upload.chunks!.offset !== current.sizeBytes) {
        throw new ConflictException('The entire upload must be accepted before completion');
      }
      if (current.sizeBytes > 0) await updateTransferSession(req, 'prepare');
      let { file, handle } = await this.openChunkStaging(current);
      try {
        const info = await handle.stat({ bigint: true });
        const hash = createHash('sha256');
        for await (const data of handle.createReadStream({ autoClose: false, start: 0 })) {
          if (this.stopping) throw this.unavailable();
          hash.update(data);
        }
        const verified = await handle.stat({ bigint: true });
        if (hash.digest('hex') !== digest) throw new BadRequestException('Completed file SHA-256 does not match');
        if (info.size !== verified.size || info.mtimeNs !== verified.mtimeNs || info.ctimeNs !== verified.ctimeNs) throw this.unavailable();
        file.mimeType = await this.inspectUpload(handle, file.sizeBytes, file.originalFilename, req, signal);
        file.sha256 = digest;
      } finally {
        await this.closeUploadHandle(handle);
      }
      const completed = await this.users.coordinateStorage(async () => {
        const actor = await this.checkChunkCapacity(file, req);
        file.upload.state = 'prepared';
        file = await this.save('portal_files', file);
        try {
          file = await this.publishPrepared(file, actor, req);
          await this.deliver(file);
          return this.uploadStatus(file);
        } catch (error) {
          this.block('resumable_upload', 'publication_unverified');
          throw error;
        }
      });
      await updateTransferSession(req, current.sizeBytes > 0 ? 'complete' : 'end');
      return completed;
    }, true);
  }

  async pendingUploads(req: UploadRequest) {
    const owner = await this.account(req.session.user.id, req.session.user.sessionVersion ?? 0);
    if (!this.configured) return { files: [], more: false };
    const records = await this.database.listPendingUploads(owner._id, process.env.PORTAL_UPLOADS_STORAGE_ID!)
      .catch(() => { throw new ServiceUnavailableException('Pending uploads are temporarily unavailable'); });
    const labels: Record<string, string> = { 'cleanup-pending': 'Cleanup pending', quarantined: 'Recovery required' };
    const files = records.slice(0, pendingUploadPageSize).map(record => {
      this.valid(record);
      const { state } = record.upload;
      if (record.uploadedByUserId !== owner._id || !pendingUploadStates.includes(state)) throw this.unavailable();
      const active = this.workers.has(owner._id + '\0' + record._id);
      const label = active ? 'Active transfer' : (labels[state] ?? 'Pending reservation');
      return { id: record._id, title: record.title, name: record.originalFilename, size: record.sizeBytes, state: label,
        active, canCancel: !active && state !== 'quarantined' };
    });
    return { files, more: records.length > pendingUploadPageSize };
  }

  async cancelUpload(id: string, req: UploadRequest) {
    return this.users.coordinateStorage(async () => {
      const file = await this.ownedUpload(id, req);
      const actor = req.session.user;
      await this.currentSession(req, actor.id, actor.sessionVersion ?? 0);
      if (completeStates.includes(file.upload.state)) throw new ConflictException('The file already completed. Use Files to manage it.');
      if (this.workers.has(file.uploadedByUserId + '\0' + id)) throw new ConflictException('Wait for the active upload operation before cancelling');
      try {
        if (file.upload.state === 'aborted') await this.assertUploadAbsent(file);
        else await this.cleanup(file);
      } catch {
        throw new ServiceUnavailableException('Could not verify upload cleanup. Check Pending uploads before retrying.');
      }
      return { id, state: 'aborted' };
    });
  }

  private async recoverChunks(file: ManagedFile) {
    if (file.upload.state === 'reserved') return;
    if (file.upload.state === 'prepared') {
      const source = join(this.root!, 'staging', file.storedFilename);
      const target = join(this.root!, 'objects', file.storedFilename);
      const stat = (path: string) => fs.lstat(path, { bigint: true }).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      const staging = await stat(source), object = await stat(target);
      const names = [staging, object].filter(info => info !== undefined);
      if (!names.length || names.some(info => !this.matchesIdentity(file, info)
        || info.nlink !== BigInt(names.length) || info.size !== BigInt(file.sizeBytes))) throw this.unavailable();
      if (object) {
        if (!staging) {
          await fs.link(target, source);
          await this.syncDirectory(join(this.root!, 'staging'));
        }
        await fs.unlink(target);
        await this.syncDirectory(join(this.root!, 'objects'));
      }
      file.upload.state = 'receiving';
      file = await this.save('portal_files', file);
    }
    const { handle } = await this.openChunkStaging(file);
    await this.closeUploadHandle(handle);
  }

  private async publishPrepared(file: ManagedFile, actor: any, req: UploadRequest) {
    const source = join(this.root!, 'staging', file.storedFilename), target = join(this.root!, 'objects', file.storedFilename), info = await fs.lstat(source, { bigint: true });
    if (!this.matchesIdentity(file, info) || info.nlink !== 1n || info.size !== BigInt(file.sizeBytes))
      throw this.unavailable();
    await fs.link(source, target);
    await this.syncDirectory(join(this.root!, 'objects'));
    await this.checkpoint('linked', file);
    await fs.unlink(source);
    await this.syncDirectory(join(this.root!, 'staging'));
    await this.checkpoint('promoted', file);
    const final = await fs.lstat(target, { bigint: true });
    if (final.ino !== info.ino || final.dev !== info.dev || final.nlink !== 1n)
      throw this.unavailable();
    file.upload.state = 'committed';
    file.updatedAt = new Date().toISOString();
    this.event(file, 'file.uploaded', actor, req, { sizeBytes: file.sizeBytes, sha256: file.sha256 });
    file = await this.save('portal_files', file);
    await this.checkpoint('committed', file);
    const verified = await this.document('portal_files', file._id);
    this.valid(verified);
    if (verified.upload.state !== 'committed' || verified.sha256 !== file.sha256)
      throw this.unavailable();
    return file;
  }

  private event(file: ManagedFile, event: string, actor: any, req: any, details: any) { file.upload.auditOutbox.push({ _id: 'upload-event-' + randomUUID(), type: 'audit', event, userId: actor._id, username: actor.username, ip: req.ip, createdAt: new Date().toISOString(), details: { fileId: file._id, ownerId: file.uploadedByUserId, ...details } }); }
  private async deliver(file: ManagedFile) {
    if (!file.upload.auditOutbox.length)
      return file;
    // Another queued operation may have already delivered these events. Reload
    // under the shared coordinator rather than saving a stale metadata revision.
    file = await this.document('portal_files', file._id);
    this.valid(file);
    if (!file.upload.auditOutbox.length)
      return file;
    for (const event of file.upload.auditOutbox) {
      const existing = await this.document('portal_audit', event._id);
      if (existing) {
        const { _rev, ...data } = existing;
        if (!isDeepStrictEqual(data, event))
          throw this.unavailable();
      }
      else
        await this.save('portal_audit', event);
    }
    // Delivery is durable before clearing the outbox. A lost clear response
    // replays the same IDs; it cannot create duplicate audit records.
    file.upload.auditOutbox = [];
    return this.save('portal_files', file);
  }
  private async assertUploadAbsent(file: ManagedFile) {
    for (const directory of ['staging', 'objects', 'quarantine']) {
      try {
        await fs.lstat(join(this.root!, directory, file.storedFilename));
        throw this.unavailable();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  private async cleanup(file: ManagedFile) {
    await this.roots();
    this.valid(file);
    if (completeStates.includes(file.upload.state))
      throw this.unavailable();
    // Validate every candidate before removing either alias. A collision is not
    // evidence that the existing destination belongs to this upload.
    const present = [];
    for (const directory of ['staging', 'objects']) {
      try {
        const info = await fs.lstat(join(this.root!, directory, file.storedFilename), { bigint: true });
        present.push(info);
        if (!file.upload.identity || !info.isFile() || info.isSymbolicLink() || info.dev.toString() !== file.upload.identity.dev || info.ino.toString() !== file.upload.identity.ino)
          throw this.unavailable();
      }
      catch (error: any) {
        if (error.code !== 'ENOENT')
          throw error;
      }
    }
    for (const info of present)
      if (info.nlink !== BigInt(present.length))
        throw this.unavailable();
    if (!present.length && file.upload.identity && file.upload.state !== 'cleanup-pending') {
      if (file.upload.state !== 'quarantined') {
        file.upload.state = 'quarantined';
        await this.save('portal_files', file);
      }
      throw this.unavailable();
    }
    if (file.upload.state !== 'cleanup-pending') {
      file.upload.state = 'cleanup-pending';
      file = await this.save('portal_files', file);
    }
    let links = BigInt(present.length);
    for (const directory of ['staging', 'objects']) {
      const path = join(this.root!, directory, file.storedFilename);
      try {
        const info = await fs.lstat(path, { bigint: true });
        if (!this.matchesIdentity(file, info) || info.nlink !== links) throw this.unavailable();
        await fs.unlink(path);
        links--;
      }
      catch (error: any) {
        if (error.code !== 'ENOENT')
          throw error;
      }
      await this.syncDirectory(join(this.root!, directory));
    }
    await this.assertUploadAbsent(file);
    file.upload.state = 'aborted';
    await this.save('portal_files', file);
    await this.checkpoint('cleaned', file);
  }
  async recover() {
    return this.users.coordinateStorage(async () => {
      if (!this.configured || !this.root)
        return;
      this.blocked = true;
      await this.roots();
      if (this.workers.size || this.restartRequired)
        throw this.unavailable();
      const registration = await this.document('portal_users', STORAGE);
      if (registration && registration.storageId !== process.env.PORTAL_UPLOADS_STORAGE_ID)
        throw this.unavailable();
      const files = await this.database.listFiles(), known = new Map<string, ManagedFile>();
      for (const entry of files) {
        if ((entry as any).schemaVersion !== 2)
          continue;
        const file = entry as unknown as ManagedFile;
        this.valid(file);
        if (known.has(file.storedFilename))
          throw this.unavailable();
        known.set(file.storedFilename, file);
      }
      for (const directory of ['staging', 'objects', 'quarantine']) {
        const iterator = await fs.opendir(join(this.root, directory));
        for await (const entry of iterator) {
          if (!known.has(entry.name) || !entry.isFile() || directory === 'quarantine')
            throw this.unavailable();
        }
      }
      for (const file of known.values()) {
        if (!registration)
          throw this.unavailable();
        if (['aborted', 'purged'].includes(file.upload.state)) {
          await this.assertUploadAbsent(file);
          if (file.upload.state === 'purged') await this.deliver(file);
        }
        else if (file.upload.state === 'purging') {
          await this.finishPurge(file);
        }
        else if (['committed', 'recycled'].includes(file.upload.state)) {
          const handle = await fs.open(join(this.root, 'objects', file.storedFilename), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
          try {
            const s = await handle.stat({ bigint: true });
            if (!s.isFile() || s.nlink !== 1n || s.size !== BigInt(file.sizeBytes)
                || (file.upload.state === 'recycled' && !this.matchesIdentity(file, s)))
              throw this.unavailable();
            const hash = createHash('sha256');
            for await (const chunk of handle.createReadStream({ autoClose: false }))
              hash.update(chunk);
            if (hash.digest('hex') !== file.sha256)
              throw this.unavailable();
          }
          finally {
            await handle.close();
          }
          await this.deliver(file);
        }
        else if (file.upload.chunks && ['reserved', 'receiving', 'prepared'].includes(file.upload.state))
          await this.recoverChunks(file);
        else if (file.upload.state !== 'aborted')
          await this.cleanup(file);
      }
      await this.ledger();
      this.blocked = false;
      this.logger.log('managed_storage_recovered operation=recovery reason=reconciliation_passed');
    }).catch(error => {
      this.logger.error('managed_storage_recovery_failed operation=recovery reason=reconciliation_failed');
      throw error;
    });
  }
  async onModuleDestroy() {
    this.stopping = true; for (const worker of this.workers.values())
      worker.abort(); await Promise.allSettled([...this.workers.values()].map(w => w.done)); await Promise.allSettled([...this.uncertainHandles].map(handle => handle.close()));
  }
}
