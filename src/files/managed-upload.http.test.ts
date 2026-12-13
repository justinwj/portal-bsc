import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, link, symlink, stat } from 'node:fs/promises';
import { promises as filesystem } from 'node:fs';
import { mock } from 'node:test';
import { request as httpRequest } from 'node:http';
import { PassThrough } from 'node:stream';
import { within } from '../../test/integration/support';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import session from 'express-session';
import bcrypt from 'bcrypt';
import { AppModule } from '../app.module';
import { CouchDbService } from '../common/couchdb.service';
import { FilesService } from './files.service';
import { attachCsrfToken, csrfMiddleware } from '../common/csrf';
import { configureViews } from '../common/views';
import { PortalMemorySessionStore } from '../common/portal-session-store';
import { ManagedStorage } from './managed-storage.service';
import { UsersService } from '../users/users.service';
import { tiffDocument, heicDocument } from '../../test/fixtures/documents';
import { projectArchive, projectFixtures } from '../../test/fixtures/projects';

// Only the external database is replaced. Routes, guards, sessions, CSRF,
// validation, filesystem operations and streamed HTTP bodies are real.
class UploadStore {
  users = new Map<string, any>(); files = new Map<string, any>(); docs = new Map<string, any>(); audits: any[] = []; downloads:any[]=[];
  settings: any = { type:'portal-settings',schemaVersion:1,maxActiveUsers:{mode:'unlimited'},defaultUserQuota:{mode:'limited',bytes:'10000000000'},globalStorageQuota:{mode:'limited',bytes:'100000000000'} };
  failRead = false; failWrite = false; failAudit = false; failAuditWrite=false;
  afterWrite?: (database:string,document:any)=>void;
  completedDownload?:()=>void;
  async listUsers(){return structuredClone([...this.users.values()]);}
  async findUserById(id:string){return structuredClone(this.users.get(id)??null);}
  async findUserByUsername(name:string){return (await this.listUsers()).find(u=>u.username===name)??null;}
  async saveUser(u:any){this.users.set(u._id,structuredClone(u));return structuredClone(u);}
  async listFiles(){if(this.failRead)throw Error('private-db-read');return structuredClone([...this.files.values()]);}
  async listPendingUploads(ownerId: string, storageId: string) {
    return (await this.listFiles()).filter(file => file.uploadedByUserId === ownerId && file.storageId === storageId
      && ['reserved', 'receiving', 'prepared', 'cleanup-pending', 'quarantined'].includes(file.upload.state)).slice(0, 17);
  }
  async findFileById(id:string){return structuredClone(this.files.get(id)??null);}
  async getPortalSettings(){if(this.failRead)throw Error('private-db-read');return structuredClone(this.settings);}
  async savePortalSettings(s:any){this.settings=structuredClone(s);return s;}
  async getDocument(database:string,id:string){if(this.failRead)throw Error('private-db-read');return structuredClone((database==='portal_files'?this.files:this.docs).get(id)??null);}
  async putDocument(database:string,doc:any){
    if(this.failWrite||(database==='portal_audit'&&this.failAuditWrite))throw Error('private-db-write');const map=database==='portal_files'?this.files:this.docs,current=map.get(doc._id);
    if(current?._rev!==doc._rev)throw Object.assign(Error('conflict'),{statusCode:409});
    const next={...structuredClone(doc),_rev:String(Number(current?._rev??0)+1)};map.set(doc._id,next);this.afterWrite?.(database,next);return structuredClone(next);
  }
  async logAudit(event:string,details:any,userId?:string,username?:string,ip?:string){if(this.failAudit)throw Error('private-audit');const e={event,details,userId,username,ip,createdAt:new Date().toISOString()};this.audits.push(e);if(event==='file.download')this.completedDownload?.();return e;}
  async logDownload(userId:string,fileId:string,fileTitle:string,ip:string){this.downloads.push({userId,fileId,fileTitle,ip});}
}
describe('managed upload admission and streaming HTTP',{concurrency:false},()=>{
  let app:NestExpressApplication,store:UploadStore,root:string,nas:string,url:string;
  let failDownloadTransport: (() => void) | undefined;
  let transportFailurePath: string | undefined;
  const original={...process.env},password='UploadPassword123';
  beforeEach(async()=>{
    const temporary=await mkdtemp(join(tmpdir(),'portal-upload-test-'));
    root=await filesystem.realpath(temporary);
    if(root!==temporary)console.log('Canonicalized disposable temporary storage root',JSON.stringify({temporary,canonical:root}));
    nas=join(root,'legacy');await mkdir(nas);await writeFile(join(nas,'sentinel.txt'),'legacy unchanged');
    const managed=join(root,'managed');await mkdir(managed);for(const d of ['staging','objects','quarantine'])await mkdir(join(managed,d));
    Object.assign(process.env,{NODE_ENV:'test',ALLOW_IN_MEMORY_SESSION_STORE:'true',NAS_FILES_DIR:nas,NAS_FILES_HOST_PATH:nas,PORTAL_UPLOADS_ENABLED:'true',PORTAL_UPLOADS_DIR:managed,PORTAL_UPLOADS_HOST_PATH:managed,PORTAL_UPLOADS_STORAGE_ID:randomUUID(),PORTAL_UPLOAD_MIN_FREE_BYTES:'1'});
    await writeFile(join(managed,'.portal-storage.json'),JSON.stringify({schemaVersion:1,id:process.env.PORTAL_UPLOADS_STORAGE_ID}));
    store=new UploadStore();const hash=await bcrypt.hash(password,4);for(const role of ['owner','member','admin'])store.users.set(role,{_id:role,type:'user',username:role,email:`${role}@example.test`,role:role==='admin'?'admin':'member',isActive:true,passwordHash:hash,sessionVersion:0});
    app=await NestFactory.create<NestExpressApplication>({module:AppModule,providers:[{provide:CouchDbService,useValue:store}]},{logger:false,abortOnError:false});
    app.use(session({secret:randomUUID(),resave:false,saveUninitialized:false,cookie:{maxAge:3600000},store:new PortalMemorySessionStore()}));app.use(express.urlencoded({extended:false}));app.use(attachCsrfToken);app.use(csrfMiddleware);configureViews(app);
    failDownloadTransport = undefined;
    transportFailurePath = undefined;
    app.use('/download', (req: express.Request, res: express.Response, next: express.NextFunction) => {
      if (req.path === transportFailurePath) {
        failDownloadTransport = () => res.socket?.destroy(Object.assign(Error('fixture broken pipe'), { code: 'EPIPE' }));
      }
      next();
    });
    app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));
    await app.get(FilesService).initializeStorage();await app.listen(0,'127.0.0.1');url=await app.getUrl();
  });
  afterEach(async()=>{mock.restoreAll();await app?.close();if(root)await rm(root,{recursive:true,force:true});for(const k of Object.keys(process.env))if(!(k in original))delete process.env[k];Object.assign(process.env,original);});
  function browser(){let cookie='';return {get cookie(){return cookie;},async request(path:string,body?:any,method=body===undefined?'GET':'POST',csrf?:string){
    const raw=Buffer.isBuffer(body);const r=await fetch(url+path,{method,headers:{cookie,...(body!==undefined?{'content-type':raw?'application/octet-stream':'application/json'}:{}),...(csrf===undefined?{}:{'x-csrf-token':csrf})},body:body===undefined?undefined:raw?new Uint8Array(body):JSON.stringify(body),redirect:'manual'});
    if(r.headers.get('set-cookie'))cookie=r.headers.get('set-cookie')!.split(';')[0];return{status:r.status,headers:r.headers,body:await r.text()};
  }};}
  function token(html:string){const t=/name="_csrf" value="([a-f0-9]{64})"/.exec(html)?.[1];assert.ok(t,html);return t;}
  async function actor(name='owner'){const client=browser(),csrf=token((await client.request('/login')).body);assert.equal((await client.request('/login',{username:name,password},'POST',csrf)).status,302);return{client,csrf:token((await client.request('/')).body)};}
  async function confirm(){const a=await actor('admin');const r=await a.client.request('/admin/settings/uploads',{maxUploadGb:'1',confirm:'yes'},'POST',a.csrf);assert.equal(r.status,303,r.body);}
  async function intent(a:Awaited<ReturnType<typeof actor>>,bytes=3,name='sample.txt',key=randomUUID()){
    return a.client.request('/uploads/intents',{visibility:'private',originalFilename:name,title:'Private title',description:'Private description',sizeBytes:String(bytes),idempotencyKey:key},'POST',a.csrf);
  }
  async function upload(a:Awaited<ReturnType<typeof actor>>,data:Buffer=Buffer.from('abc'),name='sample.txt'){
    const r=await intent(a,data.length,name);assert.equal(r.status,201,r.body);const id=JSON.parse(r.body).id;
    const done=await a.client.request(`/uploads/${id}/content`,data,'PUT',a.csrf);assert.equal(done.status,200,done.body);return id;
  }
  const confirmationChecked=(html:string)=>/name="confirm"[^>]*\bchecked\b/.test(html);
  async function collaborationUpload(a:Awaited<ReturnType<typeof actor>>,visibility?:string,key=randomUUID()){
    const r=await a.client.request('/uploads/intents',{originalFilename:'collaboration.txt',title:'Collaboration fixture',description:'Managed test',sizeBytes:'3',idempotencyKey:key,...(visibility===undefined?{}:{visibility})},'POST',a.csrf);
    assert.equal(r.status,201,r.body);const id=JSON.parse(r.body).id;
    assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,200);return id;
  }
  async function navigation(path:string,cookie='',accept='text/html'){
    return fetch(url+path,{headers:{cookie,Accept:accept},redirect:'manual'});
  }








  it('7N renews one-hour authentication for advancing chunks across a multi-hour queue', async () => {
    const minute = 60_000;
    let now = Math.floor(Date.now() / 1000) * 1000;
    mock.method(Date, 'now', () => now);
    await confirm();
    const owner = await actor();
    const initial = now;
    const expires = (headers: Headers) => Date.parse(/Expires=([^;]+)/i.exec(headers.get('set-cookie') ?? '')?.[1] ?? '');
    for (let i = 0; i < 4; i++) {
      const entry = await owner.client.request('/uploads/intents', { title: 'Queue file ' + i, originalFilename: 'queued.txt',
        description: '', sizeBytes: '3', protocol: 'chunks-v1', idempotencyKey: randomUUID() }, 'POST', owner.csrf);
      assert.equal(entry.status, 201, entry.body);
      const { id } = JSON.parse(entry.body);
      now += 40 * minute;
      const chunk = () => fetch(url + '/uploads/' + id + '/chunks/0', {
        method: 'PUT', headers: { cookie: owner.client.cookie, 'x-csrf-token': owner.csrf, 'content-type': 'application/octet-stream',
          'x-chunk-sha256': createHash('sha256').update('abc').digest('hex') }, body: 'abc',
      });
      const accepted = await chunk();
      assert.equal(accepted.status, 200, await accepted.clone().text());
      assert.equal(expires(accepted.headers), now + 60 * minute);
      assert.equal((await accepted.json() as any).offset, 3);
      now += 16 * minute;
      const replay = await chunk();
      assert.equal(replay.status, 200, await replay.clone().text());
      assert.equal(replay.headers.get('set-cookie'), null, 'Already acknowledged bytes must not renew the login');
      now += minute;
      const completion = await owner.client.request('/uploads/' + id + '/complete',
        { sha256: createHash('sha256').update('abc').digest('hex') }, 'POST', owner.csrf);
      assert.equal(completion.status, 200, completion.body);
      assert.equal(expires(completion.headers), now + 60 * minute);
    }
    assert.ok(now - initial > 150 * minute);
    now += 59 * minute;
    const context = await owner.client.request('/uploads/session');
    assert.equal(context.status, 200);
    assert.equal(context.headers.get('set-cookie'), null);
    now += 2 * minute;
    assert.equal((await owner.client.request('/uploads/session')).status, 401);
  });

  it('7N grants one bounded local preparation window and preserves idle expiry', async () => {
    const minute = 60_000;
    let now = Math.floor(Date.now() / 1000) * 1000;
    mock.method(Date, 'now', () => now);
    await confirm();
    const owner = await actor(), idle = await actor('member');
    const started = now;
    const prepare = () => owner.client.request('/uploads/session/prepare', {}, 'POST', owner.csrf);
    assert.equal((await owner.client.request('/uploads/session/prepare', {}, 'POST', 'wrong')).status, 403);
    const planned = await prepare();
    assert.equal(planned.status, 200, planned.body);
    assert.equal(JSON.parse(planned.body).expiresAt, started + 120 * minute);
    now += 70 * minute;
    assert.equal((await idle.client.request('/')).status, 401);
    const duplicate = await prepare();
    assert.equal(JSON.parse(duplicate.body).expiresAt, started + 120 * minute);
    assert.equal(duplicate.headers.get('set-cookie'), null);
    now += 51 * minute;
    assert.equal((await owner.client.request('/uploads/session')).status, 401);
    assert.equal(store.files.size, 0, 'Hash preparation must not create any reservations');
  });

  it('7N ending a preparation restores at most one hour and does not mint a new preparation credit', async () => {
    const minute = 60_000;
    let now = Math.floor(Date.now() / 1000) * 1000;
    mock.method(Date, 'now', () => now);
    await confirm();
    const owner = await actor();
    const postSession = (action: string) => owner.client.request('/uploads/session/' + action, {}, 'POST', owner.csrf);
    assert.equal((await postSession('prepare')).status, 200);
    now += 5 * minute;
    const finished = await postSession('end');
    assert.equal(finished.status, 200, finished.body);
    assert.equal(JSON.parse(finished.body).expiresAt, now + 60 * minute);
    now += 50 * minute;
    assert.equal(JSON.parse((await postSession('prepare')).body).expiresAt, now + 10 * minute);
    assert.equal(JSON.parse((await postSession('end')).body).expiresAt, now + 10 * minute);
    now += 11 * minute;
    assert.equal((await owner.client.request('/uploads/session')).status, 401);
  });

  it('7N a verified original-protocol publication returns to one hour and replenishes preparation credit', async () => {
    const minute = 60_000;
    let now = Math.floor(Date.now() / 1000) * 1000;
    mock.method(Date, 'now', () => now);
    await confirm();
    const owner = await actor(), entry = await intent(owner, 3);
    assert.equal(entry.status, 201, entry.body);
    const id = JSON.parse(entry.body).id;
    const published = await owner.client.request('/uploads/' + id + '/content', Buffer.from('abc'), 'PUT', owner.csrf);
    assert.equal(published.status, 200, published.body);
    assert.equal(JSON.parse((await owner.client.request('/uploads/session')).body).expiresAt, now + 60 * minute);
    now += minute;
    const next = await owner.client.request('/uploads/session/prepare', {}, 'POST', owner.csrf);
    assert.equal(next.status, 200, next.body);
    assert.equal(JSON.parse(next.body).expiresAt, now + 120 * minute);
  });

  it('7N a fresh login by the same owner reconciles progress after revocation with a new CSRF token', async () => {
    await confirm();
    const first = await actor(), other = await actor('member');
    const entry = await first.client.request('/uploads/intents', { title: 'Revocation recovery', originalFilename: 'resume.txt',
      description: '', sizeBytes: '3', protocol: 'chunks-v1', idempotencyKey: randomUUID() }, 'POST', first.csrf);
    assert.equal(entry.status, 201, entry.body);
    const id = JSON.parse(entry.body).id, sha256 = createHash('sha256').update('abc').digest('hex');
    const accepted = await fetch(url + '/uploads/' + id + '/chunks/0', {
      method: 'PUT', headers: { cookie: first.client.cookie, 'x-csrf-token': first.csrf, 'content-type': 'application/octet-stream',
        'x-chunk-sha256': sha256 }, body: 'abc',
    });
    assert.equal(accepted.status, 200);
    store.users.get('owner').sessionVersion++;
    assert.equal((await first.client.request('/uploads/session')).status, 401);
    assert.equal((await other.client.request('/uploads/' + id)).status, 404);
    assert.equal((await other.client.request('/uploads/' + id, undefined, 'DELETE', other.csrf)).status, 404);
    const fresh = await actor();
    const context = await fresh.client.request('/uploads/session');
    assert.equal(context.status, 200, context.body);
    assert.match(context.headers.get('cache-control') ?? '', /no-store/);
    assert.equal(JSON.parse(context.body).ownerId, 'owner');
    assert.notEqual(JSON.parse(context.body).csrfToken, first.csrf);
    assert.equal(JSON.parse((await fresh.client.request('/uploads/' + id)).body).offset, 3);
    const complete = '/uploads/' + id + '/complete';
    assert.equal((await fresh.client.request(complete, { sha256 }, 'POST', first.csrf)).status, 403);
    const completed = await fresh.client.request(complete, { sha256 }, 'POST', JSON.parse(context.body).csrfToken);
    assert.equal(completed.status, 200, completed.body);
    assert.equal(store.files.get(id).upload.sessionVersion, 0, 'Recovery must not rewrite the reservation version');
    assert.equal(store.files.get(id).upload.state, 'committed');
  });


  it('7N an authorized download can finish after expiry and revocation while each new request must authorize', async () => {
    await confirm();
    const owner = await actor(), id = await upload(owner, Buffer.from('abcdef'));
    let now = Date.now();
    mock.method(Date, 'now', () => now);
    const download = new PassThrough();
    const stream = mock.method(app.get(FilesService), 'readFileStream',
      async () => ({ stream: download as unknown as Awaited<ReturnType<FilesService['readFileStream']>>['stream'], size: 6 }));
    try {
      const receiving = fetch(url + '/download/' + id, { headers: { cookie: owner.client.cookie } });
      download.write('abc');
      const response = await within(receiving, 5000, 'Download headers did not arrive');
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      assert.equal(Buffer.from((await reader.read()).value!).toString(), 'abc');
      store.users.get('owner').sessionVersion++;
      now += 61 * 60_000;
      assert.equal((await fetch(url + '/download/' + id, {
        headers: { cookie: owner.client.cookie, range: 'bytes=3-' },
      })).status, 401);
      download.end('def');
      assert.equal(Buffer.from((await reader.read()).value!).toString(), 'def');
      assert.equal((await reader.read()).done, true);
    } finally {
      download.destroy();
      stream.mock.restore();
    }
    const fresh = await actor();
    const recovered = await fetch(url + '/download/' + id, { headers: { cookie: fresh.client.cookie, range: 'bytes=3-' } });
    assert.equal(recovered.status, 200, 'Existing Portal downloads restart from byte zero even with Range');
    assert.equal(recovered.headers.get('content-range'), null);
    assert.equal(await recovered.text(), 'abcdef');
  });

  // Keep the real descriptor and its first buffered read. Holding subsequent reads
  // gives both ends of the live HTTP response a deterministic interruption point.
  function holdDownloadSource(id: string) {
    const service = app.get(FilesService);
    const open = service.readFileStream.bind(service);
    type DownloadStream = Awaited<ReturnType<FilesService['readFileStream']>>['stream'];
    let stream!: DownloadStream;
    let closed!: () => void;
    const done = new Promise<void>(resolve => { closed = resolve; });
    mock.method(service, 'readFileStream', async (file: Parameters<FilesService['readFileStream']>[0]) => {
      const result = await open(file);
      if (file._id === id) {
        stream = result.stream;
        stream.once('close', closed);
        mock.method(stream, '_read', () => undefined);
      }
      return result;
    });
    return { get stream() { return stream; }, done };
  }

  async function firstDownloadChunk(owner: Awaited<ReturnType<typeof actor>>, id: string) {
    let request: ReturnType<typeof httpRequest> | undefined;
    const first = new Promise<{ response: import('node:http').IncomingMessage; bytes: Buffer }>((resolve, reject) => {
      request = httpRequest(url + '/download/' + id, { headers: { cookie: owner.client.cookie } }, response => {
        response.on('error', reject);
        response.once('data', bytes => resolve({ response, bytes }));
      });
      request.on('error', reject);
      request.end();
    });
    try {
      return await within(first, 5000, 'Live download did not start');
    } catch (error) {
      request?.destroy();
      throw error;
    }
  }

  for (const disconnect of ['client-close', 'proxy-reset', 'broken-pipe'] as const) {
    it('7N-R3 permits unrelated uploads after managed download ' + disconnect, async () => {
      await confirm();
      const owner = await actor(), member = await actor('member');
      const note = mock.method(Logger.prototype, 'debug', () => undefined);
      const bytes = Buffer.alloc(128 * 1024, 65);
      const interrupted = await upload(owner, bytes, 'interrupted.txt');
      const other = await upload(member, Buffer.from('healthy'), 'independent.txt');
      const held = holdDownloadSource(interrupted);
      if (disconnect === 'broken-pipe') transportFailurePath = '/' + interrupted;
      let waitForCompleted!: () => void;
      const audited = new Promise<void>(resolve => { waitForCompleted = resolve; });
      store.completedDownload = waitForCompleted;
      const { response, bytes: prefix } = await firstDownloadChunk(owner, interrupted);
      try {
        assert.equal(response.statusCode, 200);
        assert.ok(prefix.length < bytes.length);
        const independent = member.client.request('/download/' + other);
        if (disconnect === 'client-close') response.destroy();
        else if (disconnect === 'proxy-reset') response.socket.resetAndDestroy();
        else {
          // Fail the server's response socket at the HTTP boundary, after a real write.
          assert.ok(failDownloadTransport);
          failDownloadTransport();
        }
        await within(held.done, 5000, 'Disconnected response did not close the source');
        assert.equal((await independent).body, 'healthy');
        await within(audited, 5000, 'The independent download was not audited');
        const next = await intent(member, 3, 'after-disconnect.txt');
        assert.equal(next.status, 201, next.body);
        assert.ok(store.audits.some(event => event.event === 'file.download_started' && event.details.fileId === interrupted));
        assert.deepEqual(store.downloads.map(event => event.fileId), [other]);
        assert.ok(note.mock.calls.some(call => String(call.arguments[0]).includes('transport_disconnected')));
      } finally {
        response.destroy();
        held.stream.destroy();
      }
    });
  }

  for (const code of ['EIO', 'ECONNRESET', 'premature-close'] as const) {
    it('7N-R3 blocks storage for managed source failure ' + code, async () => {
      await confirm();
      const owner = await actor(), other = await actor('member');
      const logs = mock.method(Logger.prototype, 'error', () => undefined);
      const id = await upload(owner, Buffer.alloc(128 * 1024, 65));
      const held = holdDownloadSource(id);
      const { response } = await firstDownloadChunk(owner, id);
      const terminated = new Promise<void>(resolve => response.once('close', resolve));
      try {
        held.stream.destroy(code === 'premature-close' ? undefined : Object.assign(Error('private-source-detail'), { code }));
        await within(terminated, 5000, 'Source failure did not terminate the client response');
        await within(held.done, 5000, 'Failed source stayed open');
        assert.equal(response.complete, false);
        assert.equal(store.downloads.length, 0);
        assert.equal((await intent(other)).status, 503);
        assert.equal((await intent(other)).status, 503);
        const transitions = logs.mock.calls.map(call => String(call.arguments[0])).filter(message => message.includes('managed_storage_blocked'));
        assert.equal(transitions.length, 1);
        assert.match(transitions[0], /operation=download reason=source_failure/);
        assert.doesNotMatch(transitions[0], /private-source-detail|sample\.txt/);
      } finally {
        response.destroy();
        held.stream.destroy();
      }
    });
  }

  it('7N-R3 preserves source I/O failure during a concurrent response cancellation', async () => {
    await confirm();
    const owner = await actor(), member = await actor('member');
    const logs = mock.method(Logger.prototype, 'error', () => undefined);
    const id = await upload(owner, Buffer.alloc(128 * 1024, 65));
    const held = holdDownloadSource(id);
    const { response } = await firstDownloadChunk(owner, id);
    const close = held.stream._destroy.bind(held.stream);
    mock.method(held.stream, '_destroy', (error: Error | null, callback: (error?: Error | null) => void) => {
      close(error, () => callback(Object.assign(Error('fixture pending read failed'), { code: 'EIO' })));
    });
    try {
      response.destroy();
      await within(held.done, 5000, 'Disconnected source did not settle');
      assert.equal((await intent(member)).status, 503);
      assert.match(logs.mock.calls.map(call => String(call.arguments[0])).join('\n'), /operation=download reason=source_failure/);
      assert.equal(store.downloads.length, 0);
    } finally {
      response.destroy();
      held.stream.destroy();
    }
  });

  it('7N-R3 stops a changed payload before sending the final bytes and latches an integrity failure', async () => {
    await confirm();
    const owner = await actor();
    const logs = mock.method(Logger.prototype, 'error', () => undefined);
    const bytes = Buffer.alloc(128 * 1024, 65);
    const id = await upload(owner, bytes);
    const held = holdDownloadSource(id);
    const { response, bytes: prefix } = await firstDownloadChunk(owner, id);
    let delivered = prefix.length;
    response.on('data', chunk => { delivered += chunk.length; });
    const terminated = new Promise<void>(resolve => response.once('close', resolve));
    try {
      // Simulate changed bytes in the second read, after the genuine preflight hash.
      held.stream.push(Buffer.alloc(bytes.length - held.stream.bytesRead, 66));
      held.stream.push(null);
      await within(terminated, 5000, 'Corrupt transfer did not terminate');
      assert.ok(delivered < bytes.length);
      assert.equal(response.complete, false);
      assert.equal(store.downloads.length, 0);
      assert.equal((await intent(owner)).status, 503);
      assert.match(logs.mock.calls.map(call => String(call.arguments[0])).join('\n'), /operation=download reason=integrity_mismatch/);
    } finally {
      response.destroy();
      held.stream.destroy();
    }
  });

  for (const damage of ['size', 'hard-link', 'identity-swap'] as const) {
    it('7N-R3 refuses managed downloads with an unexpected ' + damage, async () => {
      await confirm();
      const owner = await actor();
      const id = await upload(owner), path = join(process.env.PORTAL_UPLOADS_DIR!, 'objects', store.files.get(id).storedFilename);
      const original = join(root, 'original-object');
      if (damage === 'size') await writeFile(path, 'too long');
      else if (damage === 'hard-link') await link(path, original);
      else {
        const actualOpen = filesystem.open.bind(filesystem);
        mock.method(filesystem, 'open', async (target: string, flags: number) => {
          if (target === path) {
            await filesystem.rename(path, original);
            await writeFile(path, 'abc');
          }
          return actualOpen(target, flags);
        });
      }
      const r = await owner.client.request('/download/' + id);
      assert.equal(r.status, damage === 'identity-swap' ? 404 : 500);
      assert.doesNotMatch(r.body, /original-object|portal-upload-test/);
      assert.equal(store.downloads.length, 0);
      assert.equal((await intent(owner)).status, 503);
    });
  }

  it('7N-R3 refuses admission after an uncertain reservation write until recovery', async () => {
    await confirm();
    const owner = await actor();
    const logs = mock.method(Logger.prototype, 'error', () => undefined);
    store.afterWrite = (database, document) => {
      if (database === 'portal_files' && document.upload.state === 'reserved') throw Error('private-write-ack');
    };
    const rejected = await intent(owner);
    assert.equal(rejected.status, 503);
    assert.doesNotMatch(rejected.body, /private-write-ack/);
    assert.equal(store.files.size, 1);
    assert.equal([...store.files.values()][0].upload.state, 'reserved');
    store.afterWrite = undefined;
    assert.equal((await intent(owner)).status, 503);
    assert.match(logs.mock.calls.map(call => String(call.arguments[0])).join('\n'), /managed_storage_blocked.*operation=.*reason=database_write_failed/);
    const recovery = mock.method(Logger.prototype, 'log', () => undefined);
    await app.get(ManagedStorage).recover();
    assert.match(recovery.mock.calls.map(call => String(call.arguments[0])).join('\n'), /managed_storage_recovered.*operation=recovery/);
    assert.equal([...store.files.values()][0].upload.state, 'aborted');
    assert.equal((await intent(owner)).status, 201);
  });

  it('7N-R3 leaves storage available after an isolated download audit failure', async () => {
    await confirm();
    const owner = await actor(), id = await upload(owner);
    const persistAudit = store.logAudit.bind(store);
    let failedEvent = 'file.download_started';
    let completionFailed!: () => void;
    const completion = new Promise<void>(resolve => { completionFailed = resolve; });
    const logs = mock.method(Logger.prototype, 'error', (message: string) => {
      if (message.includes('stage=completion')) completionFailed();
    });
    mock.method(store, 'logAudit', async (event: string, details: any, userId?: string, username?: string, ip?: string) => {
      if (event === failedEvent) throw Error('private-download-audit-detail');
      return persistAudit(event, details, userId, username, ip);
    });
    const denied = await owner.client.request('/download/' + id);
    assert.equal(denied.status, 503);
    assert.equal(denied.headers.get('content-disposition'), null);
    assert.doesNotMatch(denied.body, /private-download-audit-detail/);
    assert.equal(store.downloads.length, 0);
    failedEvent = 'file.download';
    const delivered = await owner.client.request('/download/' + id);
    assert.equal(delivered.status, 200);
    assert.equal(delivered.body, 'abc');
    await within(completion, 5000, 'Completion audit failure was not recorded in diagnostics');
    assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(call => call.arguments)), /private-download-audit-detail/);
    assert.equal((await intent(owner)).status, 201);
  });

  function dashboardMetric(body: string, section: string, key: string) {
    const card = new RegExp('<section[^>]*id="' + section + '"[^>]*>([\\s\\S]*?)</section>').exec(body)?.[1];
    assert.ok(card, 'Dashboard section missing: ' + section);
    const metric = new RegExp('<dd data-metric="' + key + '"(?: data-bytes="(\\d+)")?>([^<]*)</dd>').exec(card);
    assert.ok(metric, 'Missing metric: ' + key);
    return { bytes: metric[1], text: metric[2] };
  }

  it('7M shows exact personal categories and only authorized recent files, regardless of URL parameters', async () => {
    await confirm();
    const member = await actor('member'), owner = await actor();
    const own = await upload(member, Buffer.from('abc'), 'member-owned.txt');
    const backup = await upload(member, Buffer.from('trash'), 'member-recycled.txt');
    assert.equal((await member.client.request('/files/' + backup + '/recycle', { confirm: 'yes' }, 'POST', member.csrf)).status, 303);
    const pendingUpload = await intent(member, 7, 'unpublished-member.txt');
    assert.equal(pendingUpload.status, 201, pendingUpload.body);
    const publicId = await collaborationUpload(owner, 'all-members');
    const privateId = await upload(owner, Buffer.from('no'), 'owner-hidden.txt');
    const selected = await upload(owner, Buffer.from('yes'), 'member-granted.txt');
    assert.equal((await owner.client.request('/files/' + selected + '/sharing', { recipientIds: ['member'] }, 'POST', owner.csrf)).status, 303);
    store.files.get(publicId).createdAt = '2026-04-02T00:00:00.000Z';
    store.files.get(publicId).project = { version: 1, id: 'invsys' };
    store.users.get('member').storageQuotaOverride = { mode: 'limited', bytes: '1000000001' };

    const response = await member.client.request('/?role=admin&userId=owner');
    assert.equal(response.status, 200, response.body);
    assert.match(response.headers.get('cache-control') ?? '', /private.*no-store/);
    assert.doesNotMatch(response.body, /administrator-overview|Active approved accounts|Pending registrations|owner-hidden\.txt|member-recycled\.txt|unpublished-member\.txt/);
    assert.doesNotMatch(response.body, new RegExp(privateId));
    assert.equal(dashboardMetric(response.body, 'personal-storage', 'limit').bytes, '1000000001');
    assert.equal(dashboardMetric(response.body, 'personal-storage', 'used').bytes, '15');
    assert.equal(dashboardMetric(response.body, 'personal-storage', 'committed').bytes, '3');
    assert.equal(dashboardMetric(response.body, 'personal-storage', 'reserved').bytes, '7');
    assert.equal(dashboardMetric(response.body, 'personal-storage', 'recycled').bytes, '5');
    assert.equal(dashboardMetric(response.body, 'personal-storage', 'remaining').bytes, '999999986');
    assert.match(response.body, /data-upload-count>1</);
    assert.match(response.body, /reservations count against your quota/i);
    const recent = response.body.split('id="recent-files"')[1]?.split('</section>')[0] ?? '';
    for (const id of [own, publicId, selected]) assert.ok(recent.includes('/files/' + id));
    assert.match(recent, /invSys/);
    assert.match(recent, /Selected members/);
    for (const path of ['/uploads/pending', '/uploads', '/files', '/projects/invsys', '/recycle-bin']) {
      assert.ok(response.body.includes('href="' + path + '"'), path);
      assert.equal((await member.client.request(path)).status, 200, path);
    }
    assert.equal((await member.client.request('/admin/settings')).status, 403);
    store.users.get('owner').sessionVersion++;
    const afterRevocation = await member.client.request('/');
    assert.match(afterRevocation.body, new RegExp('/files/' + own));
    assert.doesNotMatch(afterRevocation.body, new RegExp(selected + '|' + publicId));
  });

  it('7M lets administrators see aggregates and audits only the authorized managed file entries shown', async () => {
    await confirm();
    const owner = await actor(), admin = await actor('admin');
    const open = await collaborationUpload(owner, 'all-members');
    const privateId = await upload(owner, Buffer.from('secret'), 'owner-secret-name.txt');
    const administrativeGrant = await upload(owner, Buffer.from('grant'), 'administrator-grant.txt');
    assert.equal((await owner.client.request('/files/' + administrativeGrant + '/sharing', { recipientIds: ['admin'] }, 'POST', owner.csrf)).status, 303);
    const pending = { ...store.users.get('owner'), _id: 'undecided', username: 'undecided', isActive: false, registration: { status: 'pending' } };
    store.users.set(pending._id, pending);
    store.files.set('legacy-roles', { _id: 'legacy-roles', type: 'file', title: 'Legacy other-owner private title',
      uploadedByUserId: 'owner', sizeBytes: 29, visibility: 'private', allowedRoles: ['admin'], createdAt: '2026-10-01T00:00:00Z' });
    const prev = store.audits.length;
    const page = await admin.client.request('/');
    assert.equal(page.status, 200, page.body);
    assert.match(page.body, /id="administrator-overview"/);
    assert.match(page.body, /data-active-count>3</);
    assert.match(page.body, /data-registration-count>1</);
    assert.equal(dashboardMetric(page.body, 'global-storage', 'used').bytes, '14');
    assert.equal(dashboardMetric(page.body, 'global-storage', 'limit').bytes, '100000000000');
    assert.equal(dashboardMetric(page.body, 'global-storage', 'remaining').bytes, '99999999986');
    assert.equal(dashboardMetric(page.body, 'personal-storage', 'used').bytes, '0');
    assert.doesNotMatch(page.body, /owner-secret-name|Legacy other-owner private title|Private description|passwordHash|undecided/);
    assert.doesNotMatch(page.body, new RegExp(privateId));
    const audit = store.audits.slice(prev).filter(event => event.event === 'file.administrator_access');
    assert.deepEqual(audit.map(event => event.details.fileId).sort(), [open, administrativeGrant].sort());
    assert.ok(audit.every(event => event.userId === 'admin'));
    for (const path of ['/admin/settings', '/admin/settings/uploads', '/admin/users']) {
      assert.ok(page.body.includes('href="' + path + '"'), path);
      assert.equal((await admin.client.request(path)).status, 200, path);
    }

    store.failAudit = true;
    const denied = await admin.client.request('/');
    assert.equal(denied.status, 200);
    assert.match(denied.body, /Recent files are temporarily unavailable/i);
    assert.doesNotMatch(denied.body, /Collaboration fixture|administrator-grant\.txt|private-audit/);
  });

  it('7M presents unrestricted, unconfigured, zero and over-quota policies without a false percentage', async () => {
    await confirm();
    const owner = await actor();
    await upload(owner, Buffer.from('abc'), 'charged.txt');
    const account = store.users.get('owner');
    for (const mode of ['unlimited', 'not-configured']) {
      account.storageQuotaOverride = { mode };
      const response = await owner.client.request('/');
      const label = mode === 'unlimited' ? 'Unlimited' : 'Not configured';
      assert.equal(dashboardMetric(response.body, 'personal-storage', 'limit').text, label);
      assert.equal(dashboardMetric(response.body, 'personal-storage', 'remaining').text, label);
      assert.doesNotMatch(response.body, /<progress/);
    }
    account.storageQuotaOverride = { mode: 'limited', bytes: '0' };
    const blocked = await owner.client.request('/');
    assert.equal(dashboardMetric(blocked.body, 'personal-storage', 'remaining').bytes, '0');
    assert.match(blocked.body, /Over quota/);
    assert.doesNotMatch(blocked.body, /<progress/);
    account.storageQuotaOverride = { mode: 'limited', bytes: '2' };
    const over = await owner.client.request('/');
    assert.match(over.body, /150% used/);
    assert.match(over.body, /<progress[^>]*value="100"[^>]*>/);
    assert.equal(dashboardMetric(over.body, 'personal-storage', 'remaining').bytes, '0');
  });

  it('7M withholds incomplete totals and never falls back for an invalid quota policy', async () => {
    await confirm();
    const owner = await actor(), admin = await actor('admin');
    const id = await upload(owner, Buffer.from('abc'), 'valid-committed.txt');
    store.files.set('broken-private-ledger-id', { _id: 'broken-private-ledger-id', type: 'file', title: 'Hidden warning record',
      storageScope: 'portal-managed', uploadedByUserId: 'owner', sizeBytes: -9 });
    for (const a of [owner, admin]) {
      const response = await a.client.request('/');
      assert.equal(response.status, 200, response.body);
      assert.equal(dashboardMetric(response.body, 'personal-storage', 'used').text, 'Unavailable');
      assert.equal(dashboardMetric(response.body, 'personal-storage', 'remaining').bytes, undefined);
      assert.match(response.body, /accounting is incomplete/i);
      assert.doesNotMatch(response.body, /Hidden warning record|broken-private-ledger-id|<progress/);
      if (a === admin) assert.equal(dashboardMetric(response.body, 'global-storage', 'used').text, 'Unavailable');
    }

    store.files.delete('broken-private-ledger-id');
    store.users.get('owner').storageQuotaOverride = { mode: 'unlimited', bytes: 'unsupported' };
    const invalidOverride = await owner.client.request('/');
    assert.equal(dashboardMetric(invalidOverride.body, 'personal-storage', 'limit').text, 'Unavailable');
    assert.equal(dashboardMetric(invalidOverride.body, 'personal-storage', 'remaining').text, 'Unavailable');
    assert.equal(dashboardMetric(invalidOverride.body, 'personal-storage', 'used').bytes, '3');
    assert.match(invalidOverride.body, new RegExp('/files/' + id));
    store.settings.defaultUserQuota = { mode: 'unlimited', bytes: 'unsupported' };
    const invalidPolicy = await admin.client.request('/');
    assert.equal(dashboardMetric(invalidPolicy.body, 'global-storage', 'limit').text, 'Unavailable');
    assert.equal(dashboardMetric(invalidPolicy.body, 'global-storage', 'used').bytes, '3');
    assert.doesNotMatch(invalidPolicy.body, /<progress/);
    store.failRead = true;
    const unavailable = await owner.client.request('/');
    assert.equal(unavailable.status, 503);
    assert.doesNotMatch(unavailable.body, /private-db|Unlimited|valid-committed/);
  });

  it('7M builds a bounded recent list from one file snapshot and one account snapshot on a larger ledger', async t => {
    await confirm();
    const owner = await actor(), member = await actor('member');
    const seed = await collaborationUpload(owner, 'all-members');
    const model = store.files.get(seed);
    model.createdAt = '2026-01-01T00:00:00Z';
    for (let i = 0; i < 400; i++) {
      const id = 'synthetic-account-' + i;
      store.users.set(id, { ...store.users.get('member'), _id: id, username: id });
    }
    const count = 12_000;
    const now = Date.parse('2026-08-01T00:00:00Z');
    for (let i = 0; i < count; i++) {
      const id = 'upload-' + createHash('sha256').update('dashboard-' + i).digest('hex');
      store.files.set(id, { ...model, _id: id, storedFilename: randomUUID(), title: 'Synthetic record #' + i + '#',
        createdAt: new Date(now + i * 1000).toISOString(), visibility: i % 2 === 0 ? 'all-members' : 'private' });
    }
    const files = mock.method(store, 'listFiles');
    const users = mock.method(store, 'listUsers');
    const singleUser = mock.method(store, 'findUserById');
    const start = performance.now();
    const page = await member.client.request('/');
    const elapsed = performance.now() - start;
    assert.equal(page.status, 200, page.body);
    assert.equal(files.mock.callCount(), 1);
    assert.equal(users.mock.callCount(), 1);
    assert.equal(singleUser.mock.callCount(), 1, 'The guard is the only per-account lookup');
    const recent = page.body.split('id="recent-files"')[1]?.split('</section>')[0] ?? '';
    const shown = [...recent.matchAll(/Synthetic record #(\d+)#/g)].map(match => +match[1]);
    assert.deepEqual(shown, [11998, 11996, 11994, 11992, 11990, 11988, 11986, 11984]);
    t.diagnostic('12,001 records and 403 accounts: ' + elapsed.toFixed(1) + ' ms HTTP response, ' + Buffer.byteLength(page.body) + ' bytes HTML');
  });

  it('7L-R1 only confirms reservation absence for the authenticated queue owner', async () => {
    const owner = await actor(), other = await actor('member');
    const key = randomUUID();
    const id = 'upload-' + createHash('sha256').update('owner\0' + key).digest('hex');
    const check = (cookie: string, requestKey: string = key) => fetch(url + '/uploads/' + id, {
      headers: { cookie, 'x-upload-key': requestKey }, redirect: 'manual',
    });
    assert.equal((await check('')).status, 401);
    assert.equal((await check(other.client.cookie)).status, 403);
    assert.equal((await check(owner.client.cookie, randomUUID())).status, 403);
    const ordinaryStatus = await owner.client.request('/uploads/' + id);
    assert.equal(ordinaryStatus.status, 404);
    assert.equal(JSON.parse(ordinaryStatus.body).code, undefined);
    const missing = await check(owner.client.cookie);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { statusCode: 404, message: 'Upload not found', code: 'UPLOAD_RESERVATION_ABSENT' });
    store.failRead = true;
    assert.equal((await check(owner.client.cookie)).status, 503);
    assert.equal(store.files.size, 0);
  });

  it('7L-R1 checks for absence after an in-flight reservation has settled', async () => {
    await confirm();
    const owner = await actor(), key = randomUUID();
    const id = 'upload-' + createHash('sha256').update('owner\0' + key).digest('hex');
    let beginWrite!: () => void, unblock!: () => void;
    const writing = new Promise<void>(resolve => { beginWrite = resolve; });
    const unblocked = new Promise<void>(resolve => { unblock = resolve; });
    const putDocument = store.putDocument.bind(store);
    mock.method(store, 'putDocument', async (database: string, doc: any) => {
      if (database === 'portal_files' && doc._id === id) {
        beginWrite();
        await unblocked;
      }
      return putDocument(database, doc);
    });
    const reserving = intent(owner, 3, 'sample.txt', key);
    let checking: Promise<Response> | undefined;
    try {
      await within(writing, 5000, 'Reservation did not reach its write');
      checking = fetch(url + '/uploads/' + id, { headers: { cookie: owner.client.cookie, 'x-upload-key': key } });
      const premature = await Promise.race([checking.then(response => response.status),
        new Promise(resolve => setTimeout(resolve, 150, undefined))]);
      assert.equal(premature, undefined, 'Status answered before the reservation finished');
    } finally {
      unblock();
      const result = await reserving;
      assert.equal(result.status, 201, result.body);
    }
    const status = await checking;
    assert.equal(status.status, 200);
    assert.equal((await status.json() as { id: string }).id, id);
  });


  it('7L-R3 discovers owner reservations and releases charge only after verified cleanup', async () => {
    await confirm();
    const owner = await actor(), other = await actor('member');
    const reserve = (account: typeof owner, title: string, sizeBytes = '3') => account.client.request('/uploads/intents', {
      title, originalFilename: 'sample.txt', description: '', sizeBytes, idempotencyKey: randomUUID(), protocol: 'chunks-v1',
    }, 'POST', account.csrf);
    const draft = await reserve(owner, 'Owner draft');
    const { id } = JSON.parse(draft.body);
    assert.equal(draft.status, 201, draft.body);
    assert.equal((await reserve(other, 'Other user draft')).status, 201);
    const completed = await upload(owner, Buffer.from('done'), 'completed.txt');
    const body = Buffer.from('abc');
    const response = await fetch(url + '/uploads/' + id + '/chunks/0', {
      method: 'PUT', headers: { cookie: owner.client.cookie, 'x-csrf-token': owner.csrf, 'content-type': 'application/octet-stream',
        'x-chunk-sha256': createHash('sha256').update(body).digest('hex') }, body: new Uint8Array(body),
    });
    assert.equal(response.status, 200, await response.text());
    const staged = join(root, 'managed', 'staging', store.files.get(id).storedFilename);
    store.settings.defaultUserQuota = { mode: 'limited', bytes: '7' };
    store.settings.globalStorageQuota = { mode: 'limited', bytes: '10' };
    const fresh = await actor(), page = await fresh.client.request('/uploads/pending');
    assert.equal(page.status, 200, page.body);
    assert.match(page.headers.get('cache-control')!, /no-store/);
    assert.match(page.body, /Owner draft/);
    assert.doesNotMatch(page.body, new RegExp('Other user draft|' + completed));
    assert.equal((await browser().request('/uploads/pending')).status, 401);
    const cancelPath = '/uploads/' + id + '/cancel';
    assert.equal((await other.client.request(cancelPath, { confirm: 'yes' }, 'POST', other.csrf)).status, 404);
    assert.equal((await fresh.client.request(cancelPath, { confirm: 'yes' }, 'POST')).status, 403);
    assert.equal((await fresh.client.request(cancelPath, {}, 'POST', fresh.csrf)).status, 400);
    assert.equal((await fresh.client.request('/uploads/' + completed + '/cancel', { confirm: 'yes' }, 'POST', fresh.csrf)).status, 409);
    assert.equal((await fresh.client.request('/download/' + completed)).body, 'done');

    const unlink = filesystem.unlink.bind(filesystem);
    const fault = mock.method(filesystem, 'unlink', async path => {
      if (path === staged) throw Object.assign(Error('private fixture fault'), { code: 'EACCES' });
      return unlink(path);
    });
    const failed = await fresh.client.request(cancelPath, { confirm: 'yes' }, 'POST', fresh.csrf);
    assert.equal(failed.status, 503, failed.body);
    assert.doesNotMatch(failed.body, /storage released|private fixture/);
    assert.equal(store.files.get(id).upload.state, 'cleanup-pending');
    assert.equal((await readFile(staged)).toString(), 'abc');
    assert.match((await fresh.client.request('/uploads/pending')).body, /Cleanup pending/);
    assert.equal((await reserve(fresh, 'Too early', '1')).status, 409);
    fault.mock.restore();

    const cancelled = await fresh.client.request(cancelPath, { confirm: 'yes' }, 'POST', fresh.csrf);
    assert.equal(cancelled.status, 200, cancelled.body);
    assert.match(cancelled.body, /Cancelled.*storage released/);
    assert.equal(store.files.get(id).upload.state, 'aborted');
    await assert.rejects(stat(staged), { code: 'ENOENT' });
    assert.equal((await fresh.client.request('/download/' + id)).status, 404);
    const revision = store.files.get(id)._rev;
    assert.equal((await fresh.client.request(cancelPath, { confirm: 'yes' }, 'POST', fresh.csrf)).status, 200);
    assert.equal(store.files.get(id)._rev, revision);
    assert.equal((await reserve(other, 'Global quota is free', '3')).status, 201);
  });

  it('7L-R3 refuses to cancel through an active chunk worker and reports the active reservation', async () => {
    await confirm();
    const owner = await actor(), storage = app.get(ManagedStorage) as unknown as { checkpoint(name: string): Promise<void> };
    const result = await owner.client.request('/uploads/intents', { title: 'Active draft', originalFilename: 'active.txt',
      description: '', sizeBytes: '3', idempotencyKey: randomUUID(), protocol: 'chunks-v1' }, 'POST', owner.csrf);
    const { id } = JSON.parse(result.body);
    assert.equal(result.status, 201);
    let reached!: () => void, release!: () => void;
    const writing = new Promise<void>(resolve => { reached = resolve; });
    const finishing = new Promise<void>(resolve => { release = resolve; });
    mock.method(storage, 'checkpoint', async (name: string) => {
      if (name === 'chunk-synced') { reached(); await finishing; }
    });
    const chunk = fetch(url + '/uploads/' + id + '/chunks/0', {
      method: 'PUT', headers: { cookie: owner.client.cookie, 'x-csrf-token': owner.csrf, 'content-type': 'application/octet-stream',
        'x-chunk-sha256': createHash('sha256').update('abc').digest('hex') }, body: new Uint8Array(Buffer.from('abc')),
    });
    const cancel = () => owner.client.request('/uploads/' + id, undefined, 'DELETE', owner.csrf);
    try {
      await within(writing, 5000, 'Chunk did not reach its acknowledgement boundary');
      const view = await owner.client.request('/uploads/pending');
      assert.equal(view.status, 200);
      assert.match(view.body, /Active transfer/);
      assert.equal((await cancel()).status, 409);
      assert.equal(store.files.get(id).upload.state, 'receiving');
    } finally {
      release();
      await chunk;
    }
    assert.equal((await cancel()).status, 200);
    assert.equal(store.files.get(id).upload.state, 'aborted');
  });

  it('7L-R3 does not confirm cancellation for an aborted journal with unexpected physical bytes', async () => {
    await confirm();
    const owner = await actor();
    const reserved = await owner.client.request('/uploads/intents', { title: 'Unexpected bytes', originalFilename: 'pending.txt',
      description: '', sizeBytes: '3', idempotencyKey: randomUUID(), protocol: 'chunks-v1' }, 'POST', owner.csrf);
    const { id } = JSON.parse(reserved.body);
    assert.equal(reserved.status, 201);
    assert.equal((await owner.client.request('/uploads/' + id, undefined, 'DELETE', owner.csrf)).status, 200);
    const staged = join(root, 'managed', 'staging', store.files.get(id).storedFilename);
    await writeFile(staged, 'unrelated bytes');
    assert.equal((await owner.client.request('/uploads/' + id, undefined, 'DELETE', owner.csrf)).status, 503);
    assert.equal((await readFile(staged)).toString(), 'unrelated bytes');
  });

  it('7L-R3 keeps an incomplete upload charged when an unexpected quarantine alias remains', async () => {
    await confirm();
    const owner = await actor();
    const result = await intent(owner, 3);
    const { id } = JSON.parse(result.body);
    assert.equal(result.status, 201);
    const path = join(root, 'managed', 'quarantine', store.files.get(id).storedFilename);
    await writeFile(path, 'unverified quarantine data');
    const cancel = await owner.client.request('/uploads/' + id, undefined, 'DELETE', owner.csrf);
    assert.equal(cancel.status, 503, cancel.body);
    assert.notEqual(store.files.get(id).upload.state, 'aborted');
    assert.equal((await readFile(path)).toString(), 'unverified quarantine data');
  });

  it('7L-R3 cancels an unused original-protocol reservation from a new owner login', async () => {
    await confirm();
    const initial = await actor(), result = await intent(initial, 3, 'original-protocol.txt');
    assert.equal(result.status, 201, result.body);
    const { id } = JSON.parse(result.body);
    assert.equal(store.files.get(id).upload.chunks, undefined);
    const owner = await actor(), page = await owner.client.request('/uploads/pending');
    assert.match(page.body, /original-protocol\.txt/);
    const cancelled = await owner.client.request('/uploads/' + id + '/cancel', { confirm: 'yes' }, 'POST', owner.csrf);
    assert.equal(cancelled.status, 200, cancelled.body);
    assert.equal(store.files.get(id).upload.state, 'aborted');
  });

  for (const protocol of ['original', 'chunks-v1']) it('7L-R3 refuses cancellation when a ' + protocol + ' handle may still be open', async () => {
    await confirm();
    const owner = await actor(), storage = app.get(ManagedStorage);
    const reserved = await owner.client.request('/uploads/intents', {
      title: 'Uncertain handle', originalFilename: 'uncertain.txt', description: '',
      sizeBytes: protocol === 'original' ? '4' : '3', idempotencyKey: randomUUID(),
      ...(protocol === 'chunks-v1' ? { protocol } : {}),
    }, 'POST', owner.csrf);
    assert.equal(reserved.status, 201);
    const { id } = JSON.parse(reserved.body);
    const staged = join(root, 'managed', 'staging', store.files.get(id).storedFilename);
    const actualOpen = filesystem.open.bind(filesystem);
    let release: (() => Promise<void>) | undefined;
    mock.method(filesystem, 'open', async (path: any, flags: any, mode?: any) => {
      const handle = await actualOpen(path, flags, mode);
      if (path === staged && !release) {
        release = handle.close.bind(handle);
        mock.method(handle, 'close', async () => { throw Object.assign(Error('uncertain close'), { code: 'EIO' }); });
      }
      return handle;
    });
    try {
      const body = Buffer.from('abc');
      const chunk = protocol === 'chunks-v1';
      const write = await fetch(url + '/uploads/' + id + (chunk ? '/chunks/0' : '/content'), {
        method: 'PUT', headers: { cookie: owner.client.cookie, 'x-csrf-token': owner.csrf, 'content-type': 'application/octet-stream',
          'x-chunk-sha256': createHash('sha256').update(body).digest('hex') }, body: new Uint8Array(body),
      });
      assert.equal(write.status, chunk ? 503 : 400);
      assert.ok(release);
      const cancellation = await owner.client.request('/uploads/' + id, undefined, 'DELETE', owner.csrf);
      assert.equal(cancellation.status, 503, cancellation.body);
      assert.equal(store.files.get(id).upload.state, 'receiving');
      await assert.rejects(storage.recover());
      assert.equal((await readFile(staged)).toString(), 'abc');
    } finally {
      mock.restoreAll();
      await release?.();
    }
  });

  it('7K shutdown interrupts ZIP inspection and retains the acknowledged resumable reservation', async () => {
    const { writeGeneratedZip } = await import('../../test/fixtures/generated-zip');
    const fixture = join(root, 'shutdown-archive.zip');
    await writeGeneratedZip(fixture, 10_001);
    const data = await readFile(fixture);
    const sha256 = createHash('sha256').update(data).digest('hex');
    await confirm();
    const owner = await actor();
    const reservation = await owner.client.request('/uploads/intents', {
      originalFilename: 'shutdown.zip', title: 'Shutdown fixture', description: '', sizeBytes: String(data.length),
      idempotencyKey: randomUUID(), protocol: 'chunks-v1',
    }, 'POST', owner.csrf);
    assert.equal(reservation.status, 201, reservation.body);
    const { id } = JSON.parse(reservation.body);
    const chunk = await fetch(url + '/uploads/' + id + '/chunks/0', {
      method: 'PUT', headers: { cookie: owner.client.cookie, 'x-csrf-token': owner.csrf,
        'content-type': 'application/octet-stream', 'x-chunk-sha256': sha256 },
      body: new Uint8Array(data),
    });
    assert.equal(chunk.status, 200);
    const file = store.files.get(id);
    const staging = join(root, 'managed', 'staging', file.storedFilename);
    let entered!: () => void, unblock!: () => void;
    const inspecting = new Promise<void>(resolve => { entered = resolve; });
    const blockedRead = new Promise<void>(resolve => { unblock = resolve; });
    const actualOpen = filesystem.open.bind(filesystem);
    mock.method(filesystem, 'open', async (path: string, flags: string | number, mode?: number) => {
      const handle = await actualOpen(path, flags, mode);
      if (path === staging) {
        const read = handle.read.bind(handle);
        mock.method(handle, 'read', async (buffer: Buffer, offset: number, length: number, position: number) => {
          if (position === data.length - 65_557 && length === 65_557) {
            entered();
            await blockedRead;
          }
          return read(buffer, offset, length, position);
        });
      }
      return handle;
    });
    const completion = owner.client.request('/uploads/' + id + '/complete', { sha256 }, 'POST', owner.csrf)
      .then(response => response.status, () => 'closed');
    try {
      await within(inspecting, 5000, 'ZIP inspection reached its directory read');
      const stopped = app.get(ManagedStorage).onModuleDestroy();
      unblock();
      await within(stopped, 5000, 'Shutdown drained the archive validator');
      assert.ok([400, 'closed'].includes(await completion));
      const retained = store.files.get(id);
      assert.equal(retained.upload.state, 'receiving');
      assert.equal(retained.upload.chunks.offset, data.length);
      assert.equal((await stat(staging)).size, data.length);
      await assert.rejects(stat(join(root, 'managed', 'objects', file.storedFilename)), { code: 'ENOENT' });
    } finally {
      unblock();
    }
  });
  it('7J keeps resumable reservations charged when disk headroom, quota or owner access changes', async () => {
    await confirm();
    const owner = await actor();
    const reservation = await owner.client.request('/uploads/intents', {
      originalFilename: 'limits.txt', title: 'Pending', description: '', sizeBytes: '3',
      idempotencyKey: randomUUID(), protocol: 'chunks-v1',
    }, 'POST', owner.csrf);
    const id = JSON.parse(reservation.body).id;
    const chunk = async (a: typeof owner) => fetch(url + '/uploads/' + id + '/chunks/0', {
      method: 'PUT', headers: { cookie: a.client.cookie, 'x-csrf-token': a.csrf, 'content-type': 'application/octet-stream',
        'x-chunk-sha256': createHash('sha256').update('abc').digest('hex') }, body: new Uint8Array(Buffer.from('abc')),
    });
    const disk = mock.method(filesystem, 'statfs', async () => ({ bavail: 0n, bsize: 1n }));
    assert.equal((await chunk(owner)).status, 503);
    disk.mock.restore();
    const original = store.settings.globalStorageQuota;
    store.settings.globalStorageQuota = { mode: 'limited', bytes: '2' };
    assert.equal((await chunk(owner)).status, 409);
    assert.equal(store.files.get(id).upload.reservedBytes, '3');
    store.settings.globalStorageQuota = original;
    store.users.get('owner').isActive = false;
    assert.equal((await chunk(owner)).status, 401);
    store.users.get('owner').isActive = true;
    const fresh = await actor();
    assert.equal((await chunk(fresh)).status, 200);
    assert.equal((await fresh.client.request('/uploads/' + id, undefined, 'DELETE', fresh.csrf)).status, 200);
    assert.equal(store.files.get(id).upload.state, 'aborted');
    assert.deepEqual(await readdir(join(root, 'managed', 'staging')), []);
  });
  it('7J applies administrator-only retention, and refuses to purge a replaced object', async () => {
    await confirm();
    const owner = await actor(), admin = await actor('admin');
    const setDays = (a: typeof owner) => a.client.request('/admin/settings/recycle', { days: '45' }, 'POST', a.csrf);
    assert.equal((await setDays(owner)).status, 403);
    assert.equal((await setDays(admin)).status, 303);
    assert.match((await owner.client.request('/recycle-bin')).body, /45 days/);
    const id = await upload(owner);
    await owner.client.request('/files/' + id + '/recycle', { confirm: 'yes' }, 'POST', owner.csrf);
    const object = join(root, 'managed', 'objects', store.files.get(id).storedFilename);
    await filesystem.rename(object, join(root, 'original-fixture'));
    await writeFile(object, 'xyz');
    const response = await owner.client.request('/recycle-bin/' + id + '/purge', { confirm: 'yes' }, 'POST', owner.csrf);
    assert.equal(response.status, 503, response.body);
    assert.equal(store.files.get(id).upload.state, 'recycled');
    assert.equal(await readFile(object, 'utf8'), 'xyz');
  });
  it('7J hides recycled files, retains their charge, and restores current ACLs without rewriting grants', async () => {
    await confirm();
    const owner = await actor(), member = await actor('member'), admin = await actor('admin');
    const id = await upload(owner);
    await owner.client.request('/files/' + id + '/sharing', {
      visibility: 'selected-members', recipientIds: ['member'],
    }, 'POST', owner.csrf);
    const file = structuredClone(store.files.get(id));
    const recycle = (a: typeof owner, confirm: string) =>
      a.client.request('/files/' + id + '/recycle', { confirm }, 'POST', a.csrf);
    assert.equal((await recycle(admin, 'yes')).status, 404);
    assert.equal((await recycle(owner, 'no')).status, 400);
    assert.equal((await recycle(owner, 'yes')).status, 303);
    assert.equal((await owner.client.request('/files/' + id)).status, 404);
    assert.equal((await member.client.request('/download/' + id)).status, 404);
    assert.match((await owner.client.request('/recycle-bin')).body, /Private title/);
    assert.doesNotMatch((await admin.client.request('/recycle-bin')).body, /Private title/);
    assert.equal(await readFile(join(root, 'managed', 'objects', file.storedFilename), 'utf8'), 'abc');
    store.users.get('member').sessionVersion++;
    const fresh = await actor('member');
    assert.equal((await owner.client.request('/recycle-bin/' + id + '/restore', { confirm: 'yes' }, 'POST', owner.csrf)).status, 303);
    assert.equal((await fresh.client.request('/download/' + id)).status, 404);
    assert.deepEqual(store.files.get(id).shareVersions, file.shareVersions);
    assert.equal(store.files.get(id).sha256, file.sha256);
    assert.equal((await owner.client.request('/download/' + id)).body, 'abc');
  });
  it('7J retains quota after an interrupted purge and recovers its verified disposition and audit', async () => {
    await confirm();
    const owner = await actor(), admin = await actor('admin');
    const id = await upload(owner);
    assert.equal((await owner.client.request('/files/' + id + '/recycle', { confirm: 'yes' }, 'POST', owner.csrf)).status, 303);
    const ownerQuota = () => admin.client.request('/admin/settings');
    assert.match((await ownerQuota()).body, /Recycled bytes: 3/);
    assert.equal((await admin.client.request('/recycle-bin/' + id + '/purge', { confirm: 'yes' }, 'POST', admin.csrf)).status, 404);
    const storage = app.get(ManagedStorage);
    const failure = mock.method(storage as any, 'checkpoint', async (name: string) => {
      if (name === 'purge-unlinked') throw new Error('simulated process interruption');
    });
    const interrupted = await owner.client.request('/recycle-bin/' + id + '/purge', { confirm: 'yes' }, 'POST', owner.csrf);
    assert.equal(interrupted.status, 503, interrupted.body);
    assert.equal(store.files.get(id).upload.state, 'purging');
    assert.match((await ownerQuota()).body, /Recycled bytes: 3/);
    failure.mock.restore();
    await storage.recover();
    assert.equal(store.files.get(id).upload.state, 'purged');
    assert.match((await ownerQuota()).body, /Recycled bytes: 0/);
    assert.equal((await owner.client.request('/download/' + id)).status, 404);
    assert.equal([...store.docs.values()].filter(event => event.event === 'file.purged' && event.details.fileId === id).length, 1);
  });
  it('7J invSys filters projects by visibility and permits only owner association', async () => {
    await confirm();
    const owner = await actor(), member = await actor('member');
    const id = await upload(owner);
    assert.equal((await navigation('/projects/invsys')).headers.get('location'), '/login');
    const assign = (a: typeof owner, projectId: string) =>
      a.client.request('/files/' + id + '/project', { projectId }, 'POST', a.csrf);
    assert.equal((await assign(member, 'invsys')).status, 404);
    assert.equal((await assign(owner, 'invsys')).status, 303);
    assert.match((await owner.client.request('/projects/invsys')).body, /Private title/);
    assert.doesNotMatch((await member.client.request('/projects/invsys')).body, /Private title/);
    assert.match((await owner.client.request('/files/' + id)).body, /Project<\/dt><dd>invSys/);
    assert.equal((await owner.client.request('/files/' + id + '/sharing', {
      visibility: 'selected-members', recipientIds: ['member'],
    }, 'POST', owner.csrf)).status, 303);
    assert.match((await member.client.request('/projects/invsys')).body, /Private title/);
    assert.equal((await assign(owner, 'none')).status, 303);
    assert.doesNotMatch((await member.client.request('/projects/invsys')).body, /Private title/);
    assert.equal((await member.client.request('/download/' + id)).body, 'abc');
    const reservation = await owner.client.request('/uploads/intents', {
      originalFilename: 'project.txt', title: 'Shared project upload', description: '', sizeBytes: '3',
      idempotencyKey: randomUUID(), projectId: 'invsys',
    }, 'POST', owner.csrf);
    assert.equal(reservation.status, 201);
    const uploadId = JSON.parse(reservation.body).id;
    assert.equal((await owner.client.request('/uploads/' + uploadId + '/content', Buffer.from('abc'), 'PUT', owner.csrf)).status, 200);
    assert.match((await member.client.request('/projects/invsys')).body, /Shared project upload/);
  });
  it('7J applies an individual maximum in decimal GB and reads 200 GB as exact bytes', async () => {
    await confirm();
    store.settings.defaultUserQuota = { mode: 'limited', bytes: '250000000000' };
    store.settings.globalStorageQuota = { mode: 'limited', bytes: '300000000000' };
    mock.method(filesystem, 'statfs', async () => ({ bavail: 700000000000n, bsize: 1n }));
    const admin = await actor('admin');
    const owner = await actor();
    const override = await admin.client.request('/admin/settings/users/owner/file-limit',
      { quotaGb: '200.000000001' }, 'POST', admin.csrf);
    assert.equal(override.status, 303, override.body);
    const reserve = (sizeBytes: string) => owner.client.request('/uploads/intents', {
      originalFilename: 'large.txt', title: 'Large', description: '', sizeBytes, idempotencyKey: randomUUID(), protocol: 'chunks-v1',
    }, 'POST', owner.csrf);
    assert.equal((await reserve('200000000002')).status, 413);
    const accepted = await reserve('200000000001');
    assert.equal(accepted.status, 201, accepted.body);
    const { id } = JSON.parse(accepted.body);
    assert.equal(store.files.get(id).upload.reservedBytes, '200000000001');
    assert.equal((await owner.client.request('/uploads/' + id, undefined, 'DELETE', owner.csrf)).status, 200);
    assert.equal(store.files.get(id).upload.state, 'aborted');
  });
  it('7J resumes verified chunks across logins and rejects unfinished and tampered uploads', async () => {
    await confirm();
    const owner = await actor();
    const data = Buffer.from('chunked fixture');
    const sha256 = createHash('sha256').update(data).digest('hex');
    const response = await owner.client.request('/uploads/intents', {
      originalFilename: 'resumable.txt', title: 'Resumable', description: '', sizeBytes: String(data.length),
      idempotencyKey: randomUUID(), protocol: 'chunks-v1',
    }, 'POST', owner.csrf);
    assert.equal(response.status, 201, response.body);
    const { id, offset, chunkBytes } = JSON.parse(response.body);
    assert.equal(offset, 0);
    assert.equal(chunkBytes, 32 * 1024 * 1024);
    const member = await actor('member');
    assert.equal((await member.client.request('/files/' + id)).status, 404);
    const chunk = async (a: typeof owner, start: number, hash: string) =>
      fetch(url + '/uploads/' + id + '/chunks/' + start, { method: 'PUT',
        headers: { cookie: a.client.cookie, 'x-csrf-token': a.csrf, 'content-type': 'application/octet-stream', 'x-chunk-sha256': hash },
        body: new Uint8Array(data) });
    assert.equal((await chunk(member, 0, sha256)).status, 404);
    assert.equal((await chunk(owner, 1, sha256)).status, 409);
    assert.equal((await chunk(owner, 0, '0'.repeat(64))).status, 400);
    const renewed = await actor();
    const accepted = await chunk(renewed, 0, sha256);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.equal((await accepted.json()).offset, data.length);
    assert.equal((await chunk(owner, 0, sha256)).status, 200);
    assert.equal((await renewed.client.request('/uploads/' + id + '/complete', { sha256: '0'.repeat(64) }, 'POST', renewed.csrf)).status, 400);
    const finished = await renewed.client.request('/uploads/' + id + '/complete', { sha256 }, 'POST', renewed.csrf);
    assert.equal(finished.status, 200, finished.body);
    assert.equal((await member.client.request('/download/' + id)).body, data.toString());
  });
  it('7I policy: persisted confirmation stays checked after submit, refresh and a new administrator session',async()=>{
    await confirm();const snapshot=structuredClone(store.settings);
    for(const a of [await actor('admin'),await actor('admin')]){
      const page=await a.client.request('/admin/settings/uploads');assert.equal(page.status,200);
      assert.ok(confirmationChecked(page.body));assert.match(page.body,/Upload policy: Confirmed/);
    }
    assert.equal(store.docs.get('managed-upload-policy')?.confirmed,true);assert.deepEqual(store.settings,snapshot);
  });
  it('7I policy: an unconfirmed policy is visibly unchecked',async()=>{
    const a=await actor('admin'),page=await a.client.request('/admin/settings/uploads');
    assert.equal(confirmationChecked(page.body),false);assert.match(page.body,/Upload policy: Not confirmed/);
  });
  it('7I policy: invalid or omitted confirmation never revokes saved policy or quotas',async()=>{
    await confirm();const a=await actor('admin'),snapshot=structuredClone(store.settings),policy=structuredClone(store.docs.get('managed-upload-policy'));
    for(const dto of [{maxUploadGb:'2'},{maxUploadGb:'bad',confirm:'yes'}])assert.equal((await a.client.request('/admin/settings/uploads',dto,'POST',a.csrf)).status,400);
    assert.deepEqual(store.settings,snapshot);assert.deepEqual(store.docs.get('managed-upload-policy'),policy);
    assert.ok(confirmationChecked((await a.client.request('/admin/settings/uploads')).body));
  });
  it('7I policy: maximum edits require confirmation and preserve existing quota values',async()=>{
    await confirm();const a=await actor('admin'),snapshot=structuredClone(store.settings);
    assert.equal((await a.client.request('/admin/settings/uploads',{maxUploadGb:'0.5',confirm:'yes'},'POST',a.csrf)).status,303);
    const page=await a.client.request('/admin/settings/uploads');assert.match(page.body,/value="0.5"/);assert.ok(confirmationChecked(page.body));assert.deepEqual(store.settings,snapshot);
  });
  it('7I policy: audit failure reports failure while rendering the actual persisted confirmation',async()=>{
    const a=await actor('admin');store.failAudit=true;
    const result=await a.client.request('/admin/settings/uploads',{maxUploadGb:'1',confirm:'yes'},'POST',a.csrf);assert.equal(result.status,503);
    assert.match(result.body,/changed.*audit/i);store.failAudit=false;
    assert.ok(confirmationChecked((await a.client.request('/admin/settings/uploads')).body));
  });
  it('7I browser: page navigation redirects to a fixed login route without exposing content or looping',async()=>{
    for(const path of ['/','/files','/uploads','/account','/admin/users','/admin/settings','/admin/settings/uploads','/files/missing/sharing']){
      const result=await navigation(path+'?returnTo=https://attacker.example');assert.equal(result.status,302,path);assert.equal(result.headers.get('location'),'/login');assert.doesNotMatch(await result.text(),/Collaboration fixture/);
    }
    assert.equal((await navigation('/login')).status,200);
    const a=await actor();assert.equal((await navigation('/',a.client.cookie)).status,200);
  });
  it('7I browser: APIs and non-HTML requests retain JSON 401',async()=>{
    for(const [path,accept] of [['/','application/json'],['/','*/*'],['/uploads/missing','text/html'],['/download/missing','text/html'],['/','application/json, text/html;q=0.1']]){
      const result=await navigation(path,'',accept);assert.equal(result.status,401);assert.match(result.headers.get('content-type')!,/application\/json/);assert.equal(result.headers.get('location'),null);
    }
  });
  it('7I browser: mutations never redirect or bypass CSRF even when requesting HTML',async()=>{
    const client=browser(),csrf=token((await client.request('/login')).body);
    for(const value of [undefined,csrf]){
      const response=await fetch(url+'/uploads/intents',{method:'POST',headers:{Accept:'text/html',cookie:client.cookie,'content-type':'application/json',...(value?{'x-csrf-token':value}:{})},body:'{}',redirect:'manual'});
      assert.equal(response.status,value?401:403);assert.equal(response.headers.get('location'),null);
    }
    const member=await actor();assert.equal((await navigation('/admin/users',member.client.cookie)).status,403);
  });
  for(const state of ['disabled','closed','pending','rejected','revoked'])it(`7I browser: ${state} sessions stay blocked`,async()=>{
    const a=await actor(),user=store.users.get('owner');
    if(state==='disabled')user.isActive=false;else if(state==='closed')user.closedAt=new Date().toISOString();else if(state==='revoked')user.sessionVersion++;else user.registration={status:state};
    const response=await navigation('/',a.client.cookie);assert.equal(response.status,302);assert.equal(response.headers.get('location'),'/login');
    assert.equal((await a.client.request('/files')).status,401);
  });
  it('offers Markdown and downloads original single-upload bytes as a private authenticated attachment', async () => {
    await confirm();
    const owner = await actor(), member = await actor('member');
    const bytes = Buffer.from('# Caf?\r\n\r\n<strong>Raw content</strong>\r\n[Guide](https://example.test/guide)\r\n');
    const id = await upload(owner, bytes, 'README.MD');
    assert.match((await owner.client.request('/uploads')).body, /Supported extensions: [^<]*\bmd\b/);
    const path = '/download/' + id;
    assert.equal((await browser().request(path)).status, 401);
    assert.equal((await member.client.request(path)).status, 404);
    const details = await owner.client.request('/files/' + id);
    assert.equal(details.status, 200);
    assert.doesNotMatch(details.body, /<strong>Raw content<\/strong>|https:\/\/example\.test\/guide/);
    const response = await fetch(url + path, { headers: { cookie: owner.client.cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(response.headers.get('content-disposition'), 'attachment; filename="README.MD"');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const downloaded = Buffer.from(await response.arrayBuffer());
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    assert.deepEqual(downloaded, bytes);
    assert.equal(createHash('sha256').update(downloaded).digest('hex'), sha256);
    assert.equal(store.files.get(id).sha256, sha256);
  });
  it('7I visibility: default new upload is all-member and includes newly approved accounts without ID fanout',async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),admin=await actor('admin'),id=await collaborationUpload(owner);
    const file=store.files.get(id);assert.equal(file.visibility,'all-members');assert.deepEqual(file.sharedWithUserIds,[]);
    for(const a of [member,admin]){assert.match((await a.client.request('/files')).body,/All members/);assert.equal((await a.client.request(`/files/${id}`)).status,200);assert.equal((await a.client.request(`/download/${id}`)).body,'abc');}
    store.users.set('newcomer',{...structuredClone(store.users.get('member')),_id:'newcomer',username:'newcomer',registration:{status:'approved'}});
    assert.equal((await (await actor('newcomer')).client.request(`/download/${id}`)).status,200);assert.deepEqual(store.files.get(id).sharedWithUserIds,[]);
    assert.equal((await browser().request('/files')).status,401);assert.equal((await browser().request(`/files/${id}`)).status,401);assert.equal((await browser().request(`/download/${id}`)).status,401);
  });
  it('7I compatibility: new policies are versioned and old-format records cannot silently opt into all-member access',async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),id=await collaborationUpload(owner);
    assert.equal(store.files.get(id).accessModel,'owner-acl-v2');
    store.files.get(id).accessModel='owner-acl-v1';assert.equal((await member.client.request(`/download/${id}`)).status,503);
  });
  for(const visibility of ['private','all-members'])it(`7I compatibility: inconsistent v2 ${visibility} recipients fail closed`,async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),id=await collaborationUpload(owner);
    Object.assign(store.files.get(id),{visibility,sharedWithUserIds:['member'],shareVersions:{member:0}});
    assert.equal((await member.client.request(`/download/${id}`)).status,503);
  });
  it('7I compatibility: legacy retry fingerprints retain existing private records without revision changes',async()=>{
    await confirm();const owner=await actor(),key=randomUUID(),response=await intent(owner,3,'sample.txt',key),id=JSON.parse(response.body).id;
    assert.equal((await owner.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',owner.csrf)).status,200);
    const file=store.files.get(id);file.accessModel='owner-acl-v1';file.upload.fingerprint=createHash('sha256').update(JSON.stringify(['sample.txt','Private title','Private description','3'])).digest('hex');
    const snapshot=structuredClone(file),retry=await owner.client.request('/uploads/intents',{originalFilename:'sample.txt',title:'Private title',description:'Private description',sizeBytes:'3',idempotencyKey:key},'POST',owner.csrf);
    assert.equal(retry.status,201);assert.equal(JSON.parse(retry.body).id,id);assert.deepEqual(store.files.get(id),snapshot);
  });
  it('7I visibility: invalid modes, CSRF and non-owner requests leave persisted access unchanged',async()=>{
    await confirm();const owner=await actor(),id=await collaborationUpload(owner),snapshot=structuredClone(store.files.get(id));
    assert.equal((await owner.client.request(`/files/${id}/sharing`,{visibility:'public'},'POST',owner.csrf)).status,400);
    assert.equal((await owner.client.request(`/files/${id}/sharing`,{visibility:'private'},'POST')).status,403);
    assert.deepEqual(store.files.get(id),snapshot);
  });
  it('7I visibility: explicit null or malformed modes are rejected rather than becoming defaults',async()=>{
    await confirm();const owner=await actor();
    for(const visibility of [null,'',[],{},'public']){
      const r=await owner.client.request('/uploads/intents',{originalFilename:'a.txt',title:'a',description:'',sizeBytes:'1',idempotencyKey:randomUUID(),visibility},'POST',owner.csrf);
      assert.equal(r.status,400);assert.equal(store.files.size,0);
    }
  });
  it('7I visibility: failed audit delivery retains an idempotent durable visibility event',async()=>{
    await confirm();const owner=await actor(),id=await collaborationUpload(owner);store.failAuditWrite=true;
    const response=await owner.client.request(`/files/${id}/sharing`,{visibility:'private'},'POST',owner.csrf);
    assert.equal(response.status,503);assert.equal(store.files.get(id).visibility,'private');assert.equal(store.files.get(id).upload.auditOutbox.length,1);
    store.failAuditWrite=false;assert.equal((await owner.client.request(`/files/${id}/sharing`,{visibility:'private'},'POST',owner.csrf)).status,303);
    assert.equal([...store.docs.values()].filter((e:any)=>e.event==='file.visibility_changed'&&e.details.fileId===id).length,1);
  });
  for(const visibility of ['private','selected-members','all-members'])it(`7I visibility: initial ${visibility} is accepted and displayed`,async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),id=await collaborationUpload(owner,visibility);
    assert.equal(store.files.get(id).visibility,visibility);assert.equal((await member.client.request(`/download/${id}`)).status,visibility==='all-members'?200:404);
    const uploadPage=await owner.client.request('/uploads');assert.match(uploadPage.body,/value="all-members" selected/);assert.match(uploadPage.body,/Selected members/);
  });
  it('7I visibility: mode switches clear stale recipients, preserve owner control and audit each transition',async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),id=await collaborationUpload(owner);
    const before=structuredClone(store.files.get(id)),set=(visibility:string,recipientIds:string[]=[])=>owner.client.request(`/files/${id}/sharing`,{visibility,recipientIds},'POST',owner.csrf);
    assert.equal((await set('selected-members',['member'])).status,303);assert.equal((await member.client.request(`/download/${id}`)).status,200);
    assert.equal((await set('private',['member'])).status,303);assert.deepEqual(store.files.get(id).sharedWithUserIds,[]);assert.equal((await member.client.request(`/download/${id}`)).status,404);
    assert.equal((await set('all-members')).status,303);assert.equal((await member.client.request(`/download/${id}`)).status,200);
    assert.equal((await set('selected-members')).status,303);assert.equal((await member.client.request(`/download/${id}`)).status,404);
    assert.equal((await member.client.request(`/files/${id}/sharing`,{visibility:'all-members'},'POST',member.csrf)).status,404);
    const after=store.files.get(id);for(const key of ['storedFilename','sha256','sizeBytes','uploadedByUserId','storageId'])assert.equal(after[key],before[key]);
    const events=[...store.docs.values()].filter((d:any)=>d.event==='file.visibility_changed'&&d.details.fileId===id);assert.equal(events.length,4);
  });
  it('7I visibility: legacy private and selected records remain unchanged on reads',async()=>{
    await confirm();const owner=await actor(),member=await actor('member');
    for(const selected of [false,true]){
      const id=await upload(owner),f=store.files.get(id);f.accessModel='owner-acl-v1';f.visibility='private';f.sharedWithUserIds=selected?['member']:[];f.shareVersions=selected?{member:0}:{};f.shareOwnerVersion=0;
      const snapshot=structuredClone(f);assert.equal((await member.client.request(`/download/${id}`)).status,selected?200:404);assert.deepEqual(store.files.get(id),snapshot);
    }
  });
  it('7I visibility: inactive recipients and owner suspension/session changes block all-member access',async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),id=await collaborationUpload(owner);
    store.users.get('owner').isActive=false;assert.equal((await member.client.request(`/download/${id}`)).status,404);
    store.users.get('owner').isActive=true;store.users.get('owner').sessionVersion++;
    assert.equal((await member.client.request(`/download/${id}`)).status,404);
    const renewed=await actor();assert.equal((await renewed.client.request(`/files/${id}/sharing`,{visibility:'all-members'},'POST',renewed.csrf)).status,303);
    const renewal=[...store.docs.values()].filter((event:any)=>event.type==='audit'&&event.details?.fileId===id).at(-1);
    assert.equal(renewal.event,'file.visibility_changed','Renewing all-member access must not be logged as revocation');
    assert.equal((await member.client.request(`/download/${id}`)).status,200);
    store.users.get('member').isActive=false;assert.equal((await member.client.request(`/download/${id}`)).status,401);
  });
  for(const state of ['disabled','closed','pending','rejected','revoked'])it(`7I visibility: ${state} accounts cannot list, inspect or download all-member files`,async()=>{
    await confirm();const owner=await actor(),member=await actor('member'),id=await collaborationUpload(owner),user=store.users.get('member');
    if(state==='disabled')user.isActive=false;else if(state==='closed')user.closedAt=new Date().toISOString();else if(state==='revoked')user.sessionVersion++;else user.registration={status:state};
    for(const path of ['/files',`/files/${id}`,`/download/${id}`]){const r=await member.client.request(path);assert.equal(r.status,401);assert.doesNotMatch(r.body,/Collaboration fixture/);}
  });
  it('7I visibility: all-member administrator reads are audited and fail closed when audit persistence fails',async()=>{
    await confirm();const owner=await actor(),admin=await actor('admin'),id=await collaborationUpload(owner);
    assert.equal((await admin.client.request(`/download/${id}`)).status,200);
    assert.ok(store.audits.some(e=>e.event==='file.administrator_access'&&e.details.authorization==='all-members'&&e.userId==='admin'));
    store.failAudit=true;assert.equal((await admin.client.request(`/download/${id}`)).status,503);
  });
  it('provides an authenticated upload page with CSRF and unscanned/macro warnings',async()=>{const a=await actor();const r=await a.client.request('/uploads');assert.equal(r.status,200);assert.equal(token(r.body),a.csrf);assert.match(r.body,/Office|macro/i);assert.match(r.body,/not.*scanned|unscanned/i);});
  it('explains active project content, download-only archives and Rhino lock limitations',async()=>{
    const a=await actor(),r=await a.client.request('/uploads');assert.match(r.body,/never runs uploaded/i);assert.match(r.body,/archives are not extracted/i);assert.match(r.body,/temporary Rhino lock/i);
  });
  for(const ext of ['zip','py','pyc','blend','svg','xaml','mp4','mp3'])it(`serves untrusted .${ext} only as an authorized opaque attachment`,async()=>{
    await confirm();const owner=await actor(),data=projectFixtures[ext],id=await upload(owner,data,'project.'+ext),other=await actor('member');
    assert.equal((await other.client.request(`/download/${id}`)).status,404);assert.equal((await other.client.request(`/files/${id}`)).status,404);
    const r=await fetch(url+`/download/${id}`,{headers:{cookie:owner.client.cookie}});assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'application/octet-stream');assert.match(r.headers.get('content-disposition')!,/^attachment;/);assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.deepEqual(Buffer.from(await r.arrayBuffer()),data);
    assert.equal(store.files.get(id).visibility,'private');assert.deepEqual(await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'staging')),[]);assert.equal((await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'objects'))).length,1);
  });
  it('shares and revokes one ZIP without duplicate storage or owner quota charges',async()=>{
    await confirm();const owner=await actor(),other=await actor('member'),data=projectArchive(),id=await upload(owner,data,'project.zip');
    assert.equal((await owner.client.request(`/files/${id}/sharing`,{recipientIds:['member']},'POST',owner.csrf)).status,303);
    const response=await fetch(url+`/download/${id}`,{headers:{cookie:other.client.cookie}});assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),data);
    assert.equal(store.files.size,1);assert.equal(store.files.get(id).sizeBytes,data.length);assert.equal(store.files.get(id).uploadedByUserId,'owner');
    assert.equal((await owner.client.request(`/files/${id}/sharing`,{},'POST',owner.csrf)).status,303);assert.equal((await other.client.request(`/download/${id}`)).status,404);
  });
  it('enforces ZIP reservation boundaries and cleans a short interrupted archive before releasing capacity',async()=>{
    await confirm();const owner=await actor(),other=await actor('member'),data=projectArchive();store.settings.globalStorageQuota={mode:'limited',bytes:String(data.length)};
    const competing=await Promise.all([intent(owner,data.length,'project.zip'),intent(other,data.length,'project.zip')]);assert.deepEqual(competing.map(x=>x.status).sort(),[201,409]);
    const admitted=competing.findIndex(x=>x.status===201),admittedActor=admitted===0?owner:other,id=JSON.parse(competing[admitted].body).id;
    assert.equal((await admittedActor.client.request(`/uploads/${id}/content`,data.subarray(0,30),'PUT',admittedActor.csrf)).status,400);assert.equal(store.files.get(id).upload.state,'aborted');assert.deepEqual(await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'staging')),[]);
    assert.equal((await intent(owner,data.length,'retry.zip')).status,201);
  });
  it('rejects encrypted ZIP content and never publishes its partial bytes',async()=>{
    await confirm();const owner=await actor(),data=projectArchive();data.writeUInt16LE(1,6);const r=await intent(owner,data.length,'encrypted.zip'),id=JSON.parse(r.body).id;assert.equal(r.status,201);
    assert.equal((await owner.client.request(`/uploads/${id}/content`,data,'PUT',owner.csrf)).status,400);assert.equal(store.files.get(id).upload.state,'aborted');assert.equal((await owner.client.request(`/download/${id}`)).status,404);
  });
  for(const [ext,data] of [['tif',tiffDocument()],['tiff',tiffDocument(true)],['heic',heicDocument()]] as const)it(`privately streams .${ext} and downloads exact bytes with attachment protections`,async()=>{
    await confirm();const owner=await actor(),id=await upload(owner,data,'image.'+ext),member=await actor('member');
    const r=await fetch(url+`/download/${id}`,{headers:{cookie:owner.client.cookie}});
    assert.equal(r.status,200);assert.match(r.headers.get('content-disposition')!,/^attachment;/);assert.equal(r.headers.get('content-type'),'application/octet-stream');assert.equal(r.headers.get('x-content-type-options'),'nosniff');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),data);assert.equal(store.files.get(id).visibility,'private');assert.equal((await member.client.request(`/download/${id}`)).status,404);
  });
  it('requires explicit administrator confirmation before accepting any reservation',async()=>{const a=await actor();assert.equal((await intent(a)).status,409);assert.equal(store.files.size,0);});
  it('reserves, streams and durably commits an owner-private file with exact bytes and hash',async()=>{
    await confirm();const a=await actor(),id=await upload(a),file=store.files.get(id);assert.equal(file.upload.state,'committed');assert.equal(file.uploadedByUserId,'owner');assert.equal(file.sizeBytes,3);assert.deepEqual(file.sharedWithUserIds,[]);assert.equal(file.sha256,createHash('sha256').update('abc').digest('hex'));assert.equal(file.scanResult,'not-scanned');
    assert.equal((await readFile(join(process.env.PORTAL_UPLOADS_DIR!,'objects',file.storedFilename))).toString(),'abc');assert.deepEqual(await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'staging')),[]);assert.equal((await readFile(join(nas,'sentinel.txt'))).toString(),'legacy unchanged');
  });
  for(const tokenValue of [undefined,'wrong'])it(`rejects ${tokenValue??'missing'} upload CSRF before reservations`,async()=>{await confirm();const a=await actor();assert.equal((await a.client.request('/uploads/intents',{originalFilename:'a.txt',title:'a',description:'',sizeBytes:'1',idempotencyKey:randomUUID()},'POST',tokenValue)).status,403);assert.equal(store.files.size,0);});
  it('rejects unauthenticated uploads with a valid anonymous CSRF token',async()=>{await confirm();const client=browser(),csrf=token((await client.request('/login')).body);assert.equal((await client.request('/uploads/intents',{},'POST',csrf)).status,401);});
  it('rejects role, owner, path and sharing injection through strict DTO validation',async()=>{await confirm();const a=await actor();const r=await a.client.request('/uploads/intents',{originalFilename:'a.txt',title:'a',description:'',sizeBytes:'1',idempotencyKey:randomUUID(),uploadedByUserId:'admin',allowedRoles:['member'],storedFilename:'../outside'},'POST',a.csrf);assert.equal(r.status,400);assert.equal(store.files.size,0);});
  for(const name of ['../a.txt','a.exe','file.xll','a.txt.exe','bad\r\n.txt','NUL.txt'])it(`rejects unsafe or unsupported filename ${JSON.stringify(name)}`,async()=>{await confirm();const a=await actor();assert.equal((await intent(a,3,name)).status,400);assert.equal(store.files.size,0);});
  for(const mode of ['user','global','override'])it(`rejects Not configured ${mode} quota without fallback`,async()=>{await confirm();if(mode==='override')store.users.get('owner').storageQuotaOverride={mode:'not-configured'};else store.settings[mode==='user'?'defaultUserQuota':'globalStorageQuota']={mode:'not-configured'};const a=await actor();assert.equal((await intent(a)).status,409);assert.equal(store.files.size,0);});
  it('accepts exact capacity and refuses one byte over with no extra reservation',async()=>{await confirm();store.settings.defaultUserQuota={mode:'limited',bytes:'3'};const a=await actor();await upload(a);assert.equal((await intent(a,1)).status,409);});
  it('serializes concurrent reservations competing for the last global bytes',async()=>{await confirm();store.settings.globalStorageQuota={mode:'limited',bytes:'3'};const a=await actor(),b=await actor('member'),r=await Promise.all([intent(a),intent(b)]);assert.deepEqual(r.map(x=>x.status).sort(),[201,409]);assert.equal(store.files.size,1);});
  it('returns the same durable intent for retries and rejects changed parameters',async()=>{await confirm();const a=await actor(),key=randomUUID();const r=await intent(a,3,'a.txt',key),again=await intent(a,3,'a.txt',key);assert.equal(r.status,201);assert.equal(JSON.parse(r.body).id,JSON.parse(again.body).id);assert.equal(store.files.size,1);assert.equal((await intent(a,4,'a.txt',key)).status,409);});
  it('does not expose pending file metadata or payloads',async()=>{await confirm();const a=await actor(),r=await intent(a);assert.equal(r.status,201);const id=JSON.parse(r.body).id;assert.equal((await a.client.request(`/files/${id}`)).status,404);assert.equal((await a.client.request(`/download/${id}`)).status,404);assert.doesNotMatch((await a.client.request('/files')).body,/Private title/);});
  it('cleans a short stream and releases its reservation only after cleanup',async()=>{await confirm();const a=await actor(),r=await intent(a,5);const id=JSON.parse(r.body).id;assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,400);assert.equal(store.files.get(id).upload.state,'aborted');assert.deepEqual(await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'staging')),[]);});
  it('rejects disguised executable content and never exposes it as an Office document',async()=>{await confirm();const a=await actor(),r=await intent(a,4,'report.docm');assert.equal(r.status,201);const id=JSON.parse(r.body).id;assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('MZ!!'),'PUT',a.csrf)).status,400);assert.equal(store.files.get(id).upload.state,'aborted');});
  it('revalidates quota changes before finalization',async()=>{await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id;store.settings.globalStorageQuota={mode:'limited',bytes:'2'};assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,409);assert.notEqual(store.files.get(id).upload.state,'committed');});
  it('fails closed on durable metadata errors without leaking internal details',async()=>{await confirm();const a=await actor();store.failRead=true;const r=await intent(a);assert.equal(r.status,503);assert.doesNotMatch(r.body,/private-db|portal-upload-test/);assert.equal(store.files.size,0);});
  it('never removes an existing destination after a promotion collision',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id,file=store.files.get(id),target=join(process.env.PORTAL_UPLOADS_DIR!,'objects',file.storedFilename);
    await writeFile(target,'unrelated collision sentinel');assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,503);assert.equal(await readFile(target,'utf8'),'unrelated collision sentinel');assert.notEqual(store.files.get(id).upload.state,'aborted');
  });
  it('never removes a pre-existing staging entry when exclusive creation fails',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id,file=store.files.get(id),target=join(process.env.PORTAL_UPLOADS_DIR!,'staging',file.storedFilename);
    await writeFile(target,'existing staging sentinel');assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,503);assert.equal(await readFile(target,'utf8'),'existing staging sentinel');
  });
  it('retains a charged reservation after an unlink failure and recovers it after restart',async()=>{
    await confirm();const a=await actor(),r=await intent(a,4),id=JSON.parse(r.body).id,storage=app.get(ManagedStorage);
    mock.method(filesystem,'unlink',async()=>{throw Object.assign(Error('fixture unlink failure'),{code:'EACCES'});});
    assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,400);assert.notEqual(store.files.get(id).upload.state,'aborted');mock.restoreAll();
    await storage.recover();assert.equal(store.files.get(id).upload.state,'aborted');
  });
  it('aborts and cleans interrupted known staging work during fresh-service recovery',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id,storage:any=app.get(ManagedStorage);let failed=false;
    mock.method(storage,'checkpoint',async(name:string)=>{if(name==='chunk'&&!failed){failed=true;store.failRead=true;throw Error('simulated abrupt persistence outage');}});
    assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,503);assert.notEqual(store.files.get(id).upload.state,'aborted');store.failRead=false;mock.restoreAll();await storage.recover();assert.equal(store.files.get(id).upload.state,'aborted');
    assert.deepEqual(await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'staging')),[]);
  });
  it('does not release physical leftovers associated with an already-aborted record',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id;store.files.get(id).upload.state='aborted';await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'staging',store.files.get(id).storedFilename),'unexpected');await assert.rejects(app.get(ManagedStorage).recover());
  });
  it('fails admission when an unknown physical object makes accounting incomplete',async()=>{
    await confirm();await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'staging',randomUUID()),'unknown bytes');const a=await actor();assert.equal((await intent(a)).status,503);
  });
  it('expires unused intents safely without requiring application restart',async()=>{
    await confirm();store.settings.globalStorageQuota={mode:'limited',bytes:'3'};const a=await actor(),first=await intent(a),id=JSON.parse(first.body).id;store.files.get(id).upload.expiresAt=new Date(Date.now()-1).toISOString();assert.equal((await intent(a)).status,201);assert.equal(store.files.get(id).upload.state,'aborted');
  });
  it('does not erase possibly committed bytes when CouchDB accepts a write then loses its acknowledgement',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id;let failed=false;store.afterWrite=(db,doc)=>{if(db==='portal_files'&&doc.upload?.state==='committed'&&!failed){failed=true;throw Error('response lost after actual write');}};
    assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,503);const file=store.files.get(id);assert.equal(file.upload.state,'committed');assert.equal(await readFile(join(process.env.PORTAL_UPLOADS_DIR!,'objects',file.storedFilename),'utf8'),'abc');
    await app.get(ManagedStorage).recover();assert.equal((await a.client.request(`/uploads/${id}`)).status,200);
  });
  it('requires authenticated current sessions again at commit when logout occurs during the stream',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id,storage:any=app.get(ManagedStorage);mock.method(storage,'checkpoint',async(name:string)=>{if(name==='prepared')assert.equal((await a.client.request('/logout',{},'POST',a.csrf)).status,302);});
    assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,403);assert.equal(store.files.get(id).upload.state,'aborted');
  });
  it('rechecks account revocation and quota changes after the complete body arrives',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id,storage:any=app.get(ManagedStorage);mock.method(storage,'checkpoint',async(name:string)=>{if(name==='prepared'){store.users.get('owner').isActive=false;store.users.get('owner').sessionVersion++;}});
    assert.equal((await a.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',a.csrf)).status,403);assert.equal(store.files.get(id).upload.state,'aborted');
  });
  it('recovery rejects a wrong storage marker and leaves all records unchanged',async()=>{await confirm();const before=structuredClone([...store.files]);await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'.portal-storage.json'),JSON.stringify({schemaVersion:1,id:randomUUID()}));await assert.rejects(app.get(ManagedStorage).recover());assert.deepEqual([...store.files],before);});
  it('does not create a missing production managed-storage directory',async()=>{const missing=join(root,'missing');process.env.PORTAL_UPLOADS_DIR=missing;await assert.rejects(app.get(FilesService).initializeStorage());await assert.rejects(stat(missing),(e:any)=>e.code==='ENOENT');});
  it('offers recommended quotas only after explicit confirmation on a fresh installation',async()=>{
    store.settings=null;const a=await actor('admin');assert.equal((await a.client.request('/admin/settings/uploads',{maxUploadGb:'1',confirm:'yes',useRecommended:'yes'},'POST',a.csrf)).status,303);
    assert.equal(store.settings.defaultUserQuota.bytes,'10000000000');assert.equal(store.settings.globalStorageQuota.bytes,'100000000000');assert.equal(store.docs.get('managed-upload-policy').maxFileBytes,'1000000000');
  });
  it('does not overwrite configured quotas when recommended defaults are explicitly requested',async()=>{
    store.settings.defaultUserQuota={mode:'limited',bytes:'777'};const a=await actor('admin');assert.equal((await a.client.request('/admin/settings/uploads',{maxUploadGb:'1',confirm:'yes',useRecommended:'yes'},'POST',a.csrf)).status,303);assert.equal(store.settings.defaultUserQuota.bytes,'777');assert.equal(store.settings.globalStorageQuota.bytes,'100000000000');
  });
  it('rejects a file above the administrator-adjusted per-file maximum with HTTP 413',async()=>{
    const a=await actor('admin');assert.equal((await a.client.request('/admin/settings/uploads',{maxUploadGb:'0.000000003',confirm:'yes'},'POST',a.csrf)).status,303);const owner=await actor();assert.equal((await intent(owner,4)).status,413);assert.equal(store.files.size,0);
  });
  it('retains quota reservations when metadata is corrupt, never guessing zero usage',async()=>{
    await confirm();const a=await actor(),r=await intent(a),id=JSON.parse(r.body).id;delete store.files.get(id).uploadedByUserId;assert.equal((await intent(a)).status,503);
  });
  it('rejects a symlink in the managed directory tree without touching its target',async()=>{
    const source=join(process.env.PORTAL_UPLOADS_DIR!,'staging');await rm(source,{recursive:true});await symlink(nas,source,process.platform==='win32'?'junction':'dir');await assert.rejects(app.get(FilesService).initializeStorage());assert.equal(await readFile(join(nas,'sentinel.txt'),'utf8'),'legacy unchanged');
  });
  async function share(a:Awaited<ReturnType<typeof actor>>,id:string,recipients:string[]){return a.client.request(`/files/${id}/sharing`,{recipientIds:recipients},'POST',a.csrf);}
  it('lets the owner list, inspect and download exact managed bytes with safe headers and completed audits',async()=>{
    await confirm();const a=await actor(),id=await upload(a);const page=await a.client.request(`/files/${id}`);assert.equal(page.status,200,page.body);assert.match(page.body,/Private description/);assert.match((await a.client.request('/files')).body,/Private title/);
    const audited=new Promise<void>(resolve=>{store.completedDownload=resolve;});const r=await a.client.request(`/download/${id}`);assert.equal(r.status,200,r.body);assert.equal(r.body,'abc');assert.equal(r.headers.get('content-length'),'3');assert.match(r.headers.get('content-disposition')!,/^attachment;/);assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.match(r.headers.get('cache-control')!,/private|no-store/);await within(audited,5000,'Completed download audit');assert.equal(store.downloads.length,1);assert.equal(store.downloads[0].userId,'owner');
  });
  for(const name of ['member','admin'])it(`does not grant ${name} private-file access or metadata by role`,async()=>{
    await confirm();const owner=await actor(),id=await upload(owner),other=await actor(name);
    for(const path of [`/files/${id}`,`/download/${id}`]){const r=await other.client.request(path);assert.equal(r.status,404);assert.doesNotMatch(r.body,/Private title|Private description|sample\.txt/);}
    assert.doesNotMatch((await other.client.request('/files')).body,/Private title/);
  });
  it('renders a CSRF-protected owner sharing interface listing only approved active recipients',async()=>{
    await confirm();store.users.set('pending',{...store.users.get('member'),_id:'pending',username:'hidden-pending',registration:{status:'pending'}});const a=await actor(),id=await upload(a),page=await a.client.request(`/files/${id}/sharing`);assert.equal(page.status,200);assert.equal(token(page.body),a.csrf);assert.match(page.body,/member/);assert.doesNotMatch(page.body,/hidden-pending|passwordHash/);
  });
  it('grants only selected recipients and revokes on subsequent listing, details and download requests',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner),member=await actor('member');assert.equal((await share(owner,id,['member'])).status,303);assert.equal((await member.client.request(`/download/${id}`)).body,'abc');assert.match((await member.client.request('/files')).body,/Private title/);
    assert.equal((await share(owner,id,[])).status,303);assert.equal((await member.client.request(`/download/${id}`)).status,404);assert.equal((await member.client.request(`/files/${id}`)).status,404);assert.doesNotMatch((await member.client.request('/files')).body,/Private title/);
    const audits=[...store.docs.values()].filter(d=>d.type==='audit');const events=audits.filter(d=>['file.shared','file.sharing_revoked'].includes(d.event));assert.equal(events.length,2);assert.equal(events[0].userId,'owner');assert.equal(events[0].details.fileId,id);assert.deepEqual(events[0].details.next,['member']);
  });
  it('allows administrator downloads only after an explicit owner grant and durable access audit',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner),admin=await actor('admin');assert.equal((await admin.client.request(`/download/${id}`)).status,404);assert.equal((await share(owner,id,['admin'])).status,303);
    assert.equal((await admin.client.request(`/download/${id}`)).body,'abc');assert.ok(store.audits.some(a=>a.event==='file.administrator_access'&&a.userId==='admin'&&a.details.fileId===id));
    store.failAudit=true;const denied=await admin.client.request(`/download/${id}`);assert.equal(denied.status,503);assert.doesNotMatch(denied.body,/Private description|sample\.txt|private-audit/);
  });
  it('does not let a recipient or administrator redistribute access',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);await share(owner,id,['member','admin']);for(const name of ['member','admin']){const other=await actor(name);assert.equal((await share(other,id,[])).status,404);assert.equal((await other.client.request(`/files/${id}/sharing`)).status,404);}assert.deepEqual(store.files.get(id).sharedWithUserIds,['member','admin']);
  });
  it('invalidates recipient grants across disable/reactivate cycles instead of resurrecting old privileges',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);assert.equal((await share(owner,id,['member'])).status,303);const member=await actor('member');store.users.get('member').isActive=false;store.users.get('member').sessionVersion++;assert.equal((await member.client.request(`/download/${id}`)).status,401);
    store.users.get('member').isActive=true;store.users.get('member').sessionVersion++;const fresh=await actor('member');assert.equal((await fresh.client.request(`/download/${id}`)).status,404);assert.equal((await share(owner,id,['member'])).status,303);assert.equal((await fresh.client.request(`/download/${id}`)).status,200);
  });
  it('suspends sharing after owner closure while preserving bytes, ownership and quota charge',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);assert.equal((await share(owner,id,['member'])).status,303);const member=await actor('member');store.users.get('owner').isActive=false;store.users.get('owner').closedAt=new Date().toISOString();store.users.get('owner').sessionVersion++;
    assert.equal((await member.client.request(`/download/${id}`)).status,404);assert.equal(store.files.get(id).uploadedByUserId,'owner');assert.equal(await readFile(join(process.env.PORTAL_UPLOADS_DIR!,'objects',store.files.get(id).storedFilename),'utf8'),'abc');
  });
  it('does not duplicate physical storage or quota charges when sharing with multiple users',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);const path=join(process.env.PORTAL_UPLOADS_DIR!,'objects',store.files.get(id).storedFilename),before=await stat(path);assert.equal((await share(owner,id,['member','admin'])).status,303);assert.equal(store.files.size,1);assert.equal((await stat(path)).ino,before.ino);const a=await actor('admin'),page=await a.client.request('/admin/settings');assert.match(page.body,/Global known managed bytes: 3/);
  });
  for(const csrf of [undefined,'wrong'])it(`requires ${csrf??'missing'} sharing CSRF even for the owner`,async()=>{await confirm();const owner=await actor(),id=await upload(owner);assert.equal((await owner.client.request(`/files/${id}/sharing`,{recipientIds:['member']},'POST',csrf)).status,403);assert.deepEqual(store.files.get(id).sharedWithUserIds,[]);});
  for(const state of ['missing','disabled','pending','closed'])it(`rejects ${state} sharing recipients without changing grants`,async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);if(state==='missing')store.users.delete('member');if(state==='disabled')store.users.get('member').isActive=false;if(state==='pending')store.users.get('member').registration={status:'pending'};if(state==='closed')store.users.get('member').closedAt='2026-01-01';assert.equal((await share(owner,id,['member'])).status,400);assert.deepEqual(store.files.get(id).sharedWithUserIds,[]);
  });
  it('keeps legacy role-based NAS downloads readable through the original read-only boundary',async()=>{
    store.files.set('legacy',{_id:'legacy',type:'file',title:'Legacy',description:'external',storedFilename:'sentinel.txt',originalFilename:'legacy.txt',visibility:'private',allowedRoles:['member'],mimeType:'text/plain',sizeBytes:16});const member=await actor('member');assert.equal((await member.client.request('/download/legacy')).body,'legacy unchanged');
  });
  it('refuses a corrupt managed payload before sending successful download headers',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'objects',store.files.get(id).storedFilename),'xyz');
    const r=await fetch(url+`/download/${id}`,{headers:{cookie:owner.client.cookie}});await r.arrayBuffer().catch(()=>undefined);assert.equal(r.status,500);assert.equal(store.downloads.length,0);assert.equal((await intent(owner)).status,503);
  });
  it('revalidates storage identity for managed reads as well as writes',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'.portal-storage.json'),JSON.stringify({schemaVersion:1,id:randomUUID()}));assert.equal((await owner.client.request(`/download/${id}`)).status,503);
  });
  it('labels Private and Selected members consistently for every account in the browser',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);assert.match((await owner.client.request('/files')).body,/>Private</);assert.equal((await share(owner,id,['admin','member'])).status,303);assert.match((await owner.client.request('/files')).body,/>Selected members</);const admin=await actor('admin');assert.match((await admin.client.request(`/files/${id}`)).body,/Selected members/);
  });
  it('shows confirmation after saving sharing and supports native unchecked-form revocation',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner),saved=await share(owner,id,['member']);assert.equal(saved.status,303);const page=await owner.client.request(saved.headers.get('location')!);assert.match(page.body,/role="status"/);
    const revoked=await fetch(url+`/files/${id}/sharing`,{method:'POST',headers:{cookie:owner.client.cookie},body:new URLSearchParams({_csrf:owner.csrf}),redirect:'manual'});await revoked.text();assert.equal(revoked.status,303);assert.deepEqual(store.files.get(id).sharedWithUserIds,[]);
  });
  it('enforces a per-owner object budget even when quotas are Unlimited and bodies are empty',async()=>{
    await confirm();process.env.PORTAL_UPLOAD_MAX_OBJECTS_PER_USER='1';store.settings.defaultUserQuota={mode:'unlimited'};store.settings.globalStorageQuota={mode:'unlimited'};const owner=await actor();await upload(owner,Buffer.alloc(0),'empty.txt');assert.equal((await intent(owner,0,'another.txt')).status,409);
  });
  it('requires a durable download-start audit for owners as well as privileged recipients',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);store.failAudit=true;assert.equal((await owner.client.request(`/download/${id}`)).status,503);assert.equal(store.downloads.length,0);
  });
  it('reports the partial outcome clearly if upload-policy auditing fails',async()=>{
    const admin=await actor('admin');store.failAudit=true;const r=await admin.client.request('/admin/settings/uploads',{maxUploadGb:'1',confirm:'yes'},'POST',admin.csrf);assert.equal(r.status,503);assert.match(r.body,/policy changed/i);assert.equal(store.docs.get('managed-upload-policy').confirmed,true);
  });
  it('does not disclose private-file existence through different not-found messages',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner),member=await actor('member');const denied=await member.client.request(`/download/${id}`),missing=await member.client.request('/download/upload-'+'0'.repeat(64));assert.equal(denied.status,404);assert.equal(missing.status,404);assert.equal(denied.body,missing.body);
  });
  it('cleans a real disconnected HTTP stream and permits a subsequent upload without restart',async()=>{
    await confirm();const owner=await actor(),r=await intent(owner,5),id=JSON.parse(r.body).id,storage:any=app.get(ManagedStorage);
    let chunkReady!:()=>void,cleanupReady!:()=>void;const chunk=new Promise<void>(resolve=>{chunkReady=resolve;}),cleaned=new Promise<void>(resolve=>{cleanupReady=resolve;});
    mock.method(storage,'checkpoint',async(name:string)=>{if(name==='chunk')chunkReady();if(name==='cleaned')cleanupReady();});
    const raw=httpRequest(url+`/uploads/${id}/content`,{method:'PUT',headers:{cookie:owner.client.cookie,'x-csrf-token':owner.csrf,'content-type':'application/octet-stream'}},res=>res.resume());raw.on('error',()=>undefined);
    try{raw.write('a');await within(chunk,5000,'Actual streamed chunk');raw.destroy();await within(cleaned,5000,'Disconnect cleanup');assert.equal(store.files.get(id).upload.state,'aborted');assert.deepEqual(await readdir(join(process.env.PORTAL_UPLOADS_DIR!,'staging')),[]);assert.equal((await intent(owner)).status,201);}finally{raw.destroy();}
  });
  it('keeps bytes charged and requires restart after an uncertain file-handle close',async()=>{
    await confirm();const owner=await actor(),r=await intent(owner),id=JSON.parse(r.body).id,storage=app.get(ManagedStorage);const actualOpen=filesystem.open;let release:(()=>Promise<void>)|undefined;
    mock.method(filesystem,'open',async(path:any,flags:any,mode?:any)=>{const handle=await actualOpen(path,flags,mode);if(String(path).startsWith(join(process.env.PORTAL_UPLOADS_DIR!,'staging'))){release=handle.close.bind(handle);mock.method(handle,'close',async()=>{throw Object.assign(Error('uncertain close'),{code:'EIO'});});}return handle;});
    try{assert.equal((await owner.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',owner.csrf)).status,503);assert.notEqual(store.files.get(id).upload.state,'aborted');await assert.rejects(storage.recover());}finally{mock.restoreAll();await release?.();}
  });
  for(const host of ['same','nested'])it(`rejects ${host} declared host paths even when container paths are different`,async()=>{
    process.env.PORTAL_UPLOADS_HOST_PATH=host==='same'?nas:join(nas,'managed');await assert.rejects(app.get(FilesService).initializeStorage(),/separate|overlap/i);
  });
  it('refuses new reservations if an aborted journal unexpectedly still has physical bytes',async()=>{
    await confirm();const owner=await actor(),r=await intent(owner),id=JSON.parse(r.body).id;store.files.get(id).upload.state='aborted';await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'staging',store.files.get(id).storedFilename),'unexpected');assert.equal((await intent(owner)).status,503);
  });
  it('resolves managed file paths through the managed objects root rather than the legacy NAS',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);assert.equal(app.get(FilesService).getSecureFilePath(store.files.get(id)),join(process.env.PORTAL_UPLOADS_DIR!,'objects',store.files.get(id).storedFilename));
  });
  it('retains charges when known staging unexpectedly disappears outside the cleanup protocol',async()=>{
    await confirm();const owner=await actor(),r=await intent(owner),id=JSON.parse(r.body).id,storage:any=app.get(ManagedStorage);
    mock.method(storage,'checkpoint',async(name:string,file:any)=>{if(name==='synced'){await filesystem.unlink(join(process.env.PORTAL_UPLOADS_DIR!,'staging',file.storedFilename));throw Error('external staging removal');}});
    assert.equal((await owner.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',owner.csrf)).status,503);assert.equal(store.files.get(id).upload.state,'quarantined');await assert.rejects(storage.recover());
  });
  it('records cleanup-pending before unlink so a failed final metadata write can recover absent files',async()=>{
    await confirm();const owner=await actor(),r=await intent(owner,4),id=JSON.parse(r.body).id;const actualUnlink=filesystem.unlink;
    mock.method(filesystem,'unlink',async(path:any)=>{await actualUnlink(path);store.failWrite=true;});
    assert.equal((await owner.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',owner.csrf)).status,400);assert.equal(store.files.get(id).upload.state,'cleanup-pending');mock.restoreAll();store.failWrite=false;await app.get(ManagedStorage).recover();assert.equal(store.files.get(id).upload.state,'aborted');
  });
  it('rejects managed storage inside the application checkout to prevent static or image-layer exposure',async()=>{
    const isolated=join(process.cwd(),'tmp','upload-boundary-'+randomUUID());await mkdir(isolated,{recursive:true});for(const d of ['staging','objects','quarantine'])await mkdir(join(isolated,d));await writeFile(join(isolated,'.portal-storage.json'),JSON.stringify({schemaVersion:1,id:process.env.PORTAL_UPLOADS_STORAGE_ID}));
    process.env.PORTAL_UPLOADS_DIR=isolated;process.env.PORTAL_UPLOADS_HOST_PATH=isolated;try{await assert.rejects(app.get(FilesService).initializeStorage(),/application|checkout|overlap/i);}finally{await rm(isolated,{recursive:true,force:true});}
  });
  it('fails upload admission if a previously committed payload disappears',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);await filesystem.unlink(join(process.env.PORTAL_UPLOADS_DIR!,'objects',store.files.get(id).storedFilename));assert.equal((await intent(owner)).status,503);assert.equal(store.files.get(id).upload.state,'committed');
  });
  it('drains a previous sharing audit before accepting another ACL mutation during an audit outage',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);store.failAudit=true;store.failAuditWrite=true;const first=await share(owner,id,['member']);assert.equal(first.status,503);
    assert.equal((await share(owner,id,[])).status,503);assert.equal(store.files.get(id).upload.auditOutbox.length,1);assert.deepEqual(store.files.get(id).sharedWithUserIds,['member']);assert.match(first.body,/sharing.*saved|sharing changed/i);
  });
  it('does not confuse a dot-prefixed child directory with a parent traversal when checking root overlap',async()=>{
    const child=join(process.env.PORTAL_UPLOADS_DIR!,'..published');await mkdir(child);process.env.NAS_FILES_DIR=child;await assert.rejects(app.get(FilesService).initializeStorage(),/separate|overlap/i);
  });
  it('serializes a sharing decision queued during upload finalization without a stale audit write',async()=>{
    await confirm();const owner=await actor(),r=await intent(owner),id=JSON.parse(r.body).id,storage:any=app.get(ManagedStorage),users:any=app.get(UsersService),coordinate=users.coordinateStorage.bind(users);
    let waiting=false,queued!:()=>void,sharing:Promise<any>|undefined;const entered=new Promise<void>(resolve=>{queued=resolve;});
    mock.method(users,'coordinateStorage',(operation:any)=>{const actual=coordinate(operation);if(waiting)queued();return actual;});
    mock.method(storage,'checkpoint',async(name:string)=>{if(name==='committed'){waiting=true;sharing=share(owner,id,['member']);await within(entered,5000,'Actual sharing operation queued behind commit');waiting=false;}});
    const uploadResult=await owner.client.request(`/uploads/${id}/content`,Buffer.from('abc'),'PUT',owner.csrf);assert.equal(uploadResult.status,200,uploadResult.body);assert.equal((await sharing!).status,303);assert.deepEqual(store.files.get(id).sharedWithUserIds,['member']);assert.equal((await intent(owner)).status,201);
  });
  it('fails upload admission if committed physical bytes differ from quota metadata',async()=>{
    await confirm();const owner=await actor(),id=await upload(owner);await writeFile(join(process.env.PORTAL_UPLOADS_DIR!,'objects',store.files.get(id).storedFilename),'unexpected growth');assert.equal((await intent(owner)).status,503);
  });
});
