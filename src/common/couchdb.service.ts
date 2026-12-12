import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { UserRole } from './roles';
import { couchDbConnection } from '../config/couchdb.configuration';
import { pendingUploadStates, type PortalSettings, type StorageLimit } from './quota-policy';

export const pendingUploadPageSize = 16;
const pendingUploadIndex = 'pending-uploads-v1';
const pendingUploadSelector = { type: 'file', schemaVersion: 2, 'upload.state': { $in: pendingUploadStates } };

const nano = require('nano');

export interface UserRecord {
  _id?: string;
  type: 'user';
  username: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  isActive: boolean;
  // Legacy records/sessions use zero. Every status transition revokes old cookies.
  sessionVersion?: number;
  registration?: { status: 'pending' | 'approved' | 'rejected'; requestedAt: string; decidedAt?: string; decidedBy?: string };
  deletionRequests?: { id: string; status: 'pending' | 'approved' | 'rejected'; requestedAt: string; decidedAt?: string; decidedBy?: string }[];
  closedAt?: string;
  storageQuotaOverride?: StorageLimit | null;
  maxFileSizeOverride?: StorageLimit | null;
  createdAt: string;
  updatedAt: string;
}

import type { FileProject } from './projects';

export interface FileRecord {
  _id?: string;
  type: 'file';
  title: string;
  description: string;
  storedFilename: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  category: string;
  visibility: 'public' | 'private' | 'all-members' | 'selected-members';
  allowedRoles: UserRole[];
  uploadedByUserId: string;
  // Existing NAS records remain outside Portal-managed accounting unless
  // explicitly classified by a future approved upload/metadata workflow.
  storageScope?: 'portal-managed' | 'external-nas';
  schemaVersion?: number;
  accessModel?: string;
  project?: FileProject;
  sharedWithUserIds?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AuditRecord {
  _id?: string;
  type: 'audit';
  event: string;
  userId?: string;
  username?: string;
  ip?: string;
  details?: Record<string, any>;
  createdAt: string;
}

export interface DownloadRecord {
  _id?: string;
  type: 'download';
  userId: string;
  fileId: string;
  fileTitle: string;
  createdAt: string;
}

@Injectable()
export class CouchDbService {
  private readonly logger = new Logger(CouchDbService.name);
  private readonly inMemory = {
    users: new Map<string, UserRecord>(),
    files: new Map<string, FileRecord>(),
    audits: new Map<string, AuditRecord>(),
    downloads: new Map<string, DownloadRecord>(),
  };
  private db?: any;
  private initialized = false;
  private memoryPortalSettings: PortalSettings | null = null;

  // Managed storage always requires a real database, even in development.
  // A timeout is not absence; async/batch acknowledgement is not durability.
  async getDocument(database: 'portal_users' | 'portal_files' | 'portal_audit', id: string): Promise<any | null> {
    if (!this.db) throw new Error('Persistent CouchDB is required for managed storage');
    try { return await this.db.use(database).get(id); }
    catch (error: any) { if (error.statusCode === 404) return null; throw error; }
  }

  async putDocument(database: 'portal_users' | 'portal_files' | 'portal_audit', document: any): Promise<any> {
    if (!this.db) throw new Error('Persistent CouchDB is required for managed storage');
    return new Promise((resolve, reject) => this.db.use(database).insert(document, (error: any, result: any, headers: any) => {
      if (error) return reject(error);
      if (headers?.statusCode !== 201 || result?.ok !== true || result.id !== document._id || !result.rev) {
        return reject(new Error('Managed storage write did not receive a durable acknowledgement'));
      }
      resolve({ ...document, _rev: result.rev });
    }));
  }

  constructor() {
    try {
      const connection = couchDbConnection();
      const client = nano({ url: connection.url, requestDefaults: { auth: connection.auth, timeout: 5000 } });
      this.db = client.db;
    } catch (error) {
      if (process.env.NODE_ENV === 'production') throw error;
      this.logger.warn('CouchDB unavailable, using in-memory fallback store only for local development');
    }
  }

  async initialize(options: { allowMemoryFallback?: boolean } = {}) {
    const allowMemoryFallback = process.env.NODE_ENV !== 'production' && options.allowMemoryFallback !== false;
    if (this.initialized) {
      if (!this.db && !allowMemoryFallback) throw new Error('Persistent CouchDB is required');
      return;
    }

    if (!this.db) {
      if (!allowMemoryFallback) {
        throw new Error('Persistent CouchDB is required');
      }
      this.initialized = true;
      return;
    }

    try {
      await this.ensureDatabases();
    } catch (error: any) {
      if (!allowMemoryFallback) {
        throw new Error(`CouchDB readiness check failed: ${error?.message ?? String(error)}`);
      }
      this.logger.warn(`CouchDB unavailable in local mode: ${error?.message ?? String(error)}`);
      this.db = undefined;
    }
    // Failed persistent initialization must remain retryable, never marked ready.
    this.initialized = true;
  }

  private async ensureDatabases() {
    if (!this.db) return;
    const names = ['portal_users', 'portal_files', 'portal_audit', 'portal_downloads'];
    for (const name of names) {
      try {
        await this.db.get(name);
      } catch (error: any) {
        if (error.statusCode === 404) {
          await this.db.create(name);
        } else {
          throw error;
        }
      }
    }
    if (process.env.PORTAL_UPLOADS_ENABLED === 'true') {
      await this.db.use('portal_files').createIndex({
        ddoc: pendingUploadIndex, name: pendingUploadIndex,
        index: { fields: ['uploadedByUserId', 'storageId'], partial_filter_selector: pendingUploadSelector },
      });
    }
  }

  async createUser(user: Omit<UserRecord, '_id' | 'createdAt' | 'updatedAt'>): Promise<UserRecord> {
    if (this.db) {
      const doc = {
        ...user,
        _id: randomUUID(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await this.db.use('portal_users').insert(doc);
      return doc;
    }
    const doc: UserRecord = {
      ...user,
      _id: randomUUID(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.inMemory.users.set(doc._id, doc);
    return doc;
  }

  async listUsers(): Promise<UserRecord[]> {
    if (this.db) {
      const result = await this.db.use('portal_users').list({ include_docs: true });
      return (result.rows || []).map((row: any) => row.doc).filter(Boolean);
    }
    return Array.from(this.inMemory.users.values());
  }

  async findUserByUsername(username: string): Promise<UserRecord | null> {
    if (this.db) {
      const result = await this.db.use('portal_users').list({ include_docs: true });
      const doc = (result.rows || [])
        .map((row: any) => row.doc)
        .find((row: any) => row && row.username && row.username === username);
      return doc || null;
    }
    return Array.from(this.inMemory.users.values()).find((user) => user.username === username) || null;
  }

  async findUserById(id: string): Promise<UserRecord | null> {
    if (this.db) {
      try {
        const user = await this.db.use('portal_users').get(id);
        return user || null;
      } catch {
        return null;
      }
    }
    return this.inMemory.users.get(id) || null;
  }

  async saveUser(user: UserRecord): Promise<UserRecord> {
    if (this.db) {
      const db = this.db.use('portal_users');
      const next = { ...user, updatedAt: new Date().toISOString() };
      const current = await db.get(user._id);
      await db.insert({ ...current, ...next, _rev: current._rev });
      return { ...next, _rev: current._rev } as UserRecord;
    }
    this.inMemory.users.set(user._id, { ...user, updatedAt: new Date().toISOString() });
    return this.inMemory.users.get(user._id)!;
  }

  async getPortalSettings(): Promise<PortalSettings | null> {
    if (!this.db) return this.memoryPortalSettings ? structuredClone(this.memoryPortalSettings) : null;
    try { return await this.db.use('portal_users').get('portal-settings'); }
    catch (error: any) { if (error.statusCode === 404) return null; throw error; }
  }

  async savePortalSettings(settings: PortalSettings): Promise<PortalSettings> {
    if (!this.db) { this.memoryPortalSettings = structuredClone(settings); return structuredClone(settings); }
    const db = this.db.use('portal_users');
    let current: any;
    try { current = await db.get('portal-settings'); }
    catch (error: any) { if (error.statusCode !== 404) throw error; }
    await db.insert({ ...settings, _id: 'portal-settings', _rev: current?._rev });
    return structuredClone(settings);
  }

  async listFiles(): Promise<FileRecord[]> {
    if (this.db) {
      const result = await this.db.use('portal_files').list({ include_docs: true });
      return (result.rows || []).map((row: any) => row.doc).filter(Boolean);
    }
    return Array.from(this.inMemory.files.values());
  }

  async listPendingUploads(ownerId: string, storageId: string): Promise<FileRecord[]> {
    if (!this.db) throw new Error('Persistent CouchDB is required for pending uploads');
    const result = await this.db.use('portal_files').find({
      selector: { ...pendingUploadSelector, uploadedByUserId: ownerId, storageId },
      use_index: [pendingUploadIndex, pendingUploadIndex], allow_fallback: false, limit: pendingUploadPageSize + 1,
    });
    if (result.warning || !Array.isArray(result.docs)) throw new Error('Pending upload index could not be verified');
    return result.docs;
  }

  async findFileById(id: string): Promise<FileRecord | null> {
    if (this.db) {
      try {
        return await this.db.use('portal_files').get(id);
      } catch {
        return null;
      }
    }
    return this.inMemory.files.get(id) || null;
  }

  async createFile(file: Omit<FileRecord, '_id' | 'createdAt' | 'updatedAt'>): Promise<FileRecord> {
    if (this.db) {
      const doc = {
        ...file,
        _id: randomUUID(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await this.db.use('portal_files').insert(doc);
      return doc;
    }
    const doc: FileRecord = {
      ...file,
      _id: randomUUID(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.inMemory.files.set(doc._id, doc);
    return doc;
  }

  async logAudit(event: string, details: Record<string, any> = {}, userId?: string, username?: string, ip?: string): Promise<AuditRecord> {
    const doc: AuditRecord = {
      _id: randomUUID(),
      type: 'audit',
      event,
      userId,
      username,
      ip,
      details,
      createdAt: new Date().toISOString(),
    };
    if (this.db) {
      await this.db.use('portal_audit').insert(doc);
      return doc;
    }
    this.inMemory.audits.set(doc._id, doc);
    return doc;
  }

  async listUserAudits(userId: string): Promise<AuditRecord[]> {
    const docs = this.db
      ? (await this.db.use('portal_audit').list({ include_docs: true })).rows.map((row: any) => row.doc)
      : Array.from(this.inMemory.audits.values());
    return docs.filter((doc: AuditRecord) => doc?.type === 'audit' && doc.details?.targetUserId === userId)
      .sort((a: AuditRecord, b: AuditRecord) => b.createdAt.localeCompare(a.createdAt)).slice(0, 100);
  }

  async logDownload(userId: string, fileId: string, fileTitle: string, ip?: string): Promise<DownloadRecord> {
    const doc: DownloadRecord = {
      _id: randomUUID(),
      type: 'download',
      userId,
      fileId,
      fileTitle,
      createdAt: new Date().toISOString(),
    };
    const storedDoc = ip ? { ...doc, ip } : doc;
    if (this.db) {
      await this.db.use('portal_downloads').insert(storedDoc);
      return doc;
    }
    this.inMemory.downloads.set(doc._id, doc);
    return doc;
  }
}
