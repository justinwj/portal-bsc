import { Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { dirname, join } from 'node:path';
import { AuthGuard, BrowserPage } from '../common/guards/auth.guard';
import { AdminGuard } from '../common/guards/admin.guard';
import { sessionExpiry, updateTransferSession } from '../common/transfer-session';
import { ManagedStorage } from './managed-storage.service';
import { CompleteUploadDto, FileLifecycleDto, FileProjectDto, RecyclePolicyDto, SharingDto, UploadIntentDto, UploadPolicyDto } from './upload.dto';
@Controller()
@UseGuards(AuthGuard)
export class UploadsController {
  constructor(private readonly storage: ManagedStorage) { }
  @BrowserPage()
  @Get('uploads')
  page(
    @Req()
    req: Request & {
      session?: any;
    },
    @Res()
    res: Response) { return res.render('uploads', { title: 'Upload a file', user: req.session.user, extensions: this.storage.extensions, ownerId: req.session.user.id, invSysUpload: req.query.project === 'invsys' }); }
  @Get('uploads/session')
  uploadSession(@Req() req: Request, @Res() res: Response) {
    const session = req.session as typeof req.session & { user: { id: string }; csrfToken: string };
    return res.set('Cache-Control', 'private, no-store').json({ ownerId: session.user.id, csrfToken: session.csrfToken, expiresAt: sessionExpiry(session) });
  }
  @Post('uploads/session/prepare')
  @HttpCode(200)
  async prepareSession(@Req() req: Request) {
    if (!this.storage.configured) throw new ConflictException('Managed uploads are disabled');
    return { expiresAt: await updateTransferSession(req, 'prepare') };
  }
  @Post('uploads/session/end')
  @HttpCode(200)
  async endSession(@Req() req: Request) {
    return { expiresAt: await updateTransferSession(req, 'end') };
  }
  @Get('uploads/hash/:module')
  hashModule(@Param('module') module: string, @Res() res: Response) {
    if (!['sha2.js', '_md.js', '_u64.js', 'utils.js'].includes(module)) throw new NotFoundException();
    return res.type('text/javascript').sendFile(join(dirname(require.resolve('@noble/hashes/sha2.js')), module));
  }
  @Post('uploads/intents')
  intent(
    @Req()
    req: Request & {
      session?: any;
    },
    @Body()
    dto: UploadIntentDto) { return this.storage.reserve(dto, req); }
  @Put('uploads/:id/content')
  async content(
    @Param('id')
    id: string,
    @Req()
    req: Request & {
      session?: any;
    }) {
    const { acceptedBytes, ...result } = await this.storage.receive(id, req);
    await updateTransferSession(req, acceptedBytes > 0 ? 'complete' : 'end');
    return result;
  }
  @Put('uploads/:id/chunks/:offset')
  chunk(@Param('id') id: string, @Param('offset') offset: string, @Req() req: Request & { session?: any }) {
    return this.storage.receiveChunk(id, offset, req);
  }
  @Post('uploads/:id/complete')
  @HttpCode(200)
  complete(@Param('id') id: string, @Body() dto: CompleteUploadDto, @Req() req: Request & { session?: any }) {
    return this.storage.completeChunks(id, dto.sha256, req);
  }
  @Delete('uploads/:id')
  cancel(@Param('id') id: string, @Req() req: Request & { session?: any }) {
    return this.storage.cancelUpload(id, req);
  }
  @BrowserPage()
  @Get('uploads/pending')
  pendingUploads(@Req() req: Request, @Res() res: Response) {
    return this.renderPendingUploads(req, res);
  }
  @Post('uploads/:id/cancel')
  async cancelPendingUpload(@Param('id') id: string, @Body() _dto: FileLifecycleDto, @Req() req: Request, @Res() res: Response) {
    try {
      await this.storage.cancelUpload(id, req);
    } catch (error) {
      if (!(error instanceof ConflictException)) throw error;
      return res.status(409).set('Cache-Control', 'private, no-store').render('workflow-error', {
        title: 'Upload cancellation not completed', error: error.message, returnPath: '/uploads/pending',
      });
    }
    return this.renderPendingUploads(req, res, true);
  }
  private async renderPendingUploads(req: Request, res: Response, cancelled = false) {
    const pending = await this.storage.pendingUploads(req);
    return res.status(200).set('Cache-Control', 'private, no-store').render('pending-uploads', {
      title: 'Pending uploads', user: (req.session as any).user, ...pending, cancelled,
    });
  }
  @Get('uploads/:id')
  status(
    @Param('id')
    id: string,
    @Req()
    req: Request & {
      session?: any;
    }) { return this.storage.status(id, req.session.user.id, req.get('x-upload-key')); }
  @BrowserPage()
  @Get('recycle-bin')
  async recycleBin(@Req() req: Request & { session?: any }, @Res() res: Response) {
    return res.render('recycle-bin', { title: 'Recycle Bin', user: req.session.user,
      files: await this.storage.recycledFiles(req), days: await this.storage.recycleRetentionDays() });
  }
  @Post('files/:id/recycle')
  async recycle(@Param('id') id: string, @Body() _dto: FileLifecycleDto, @Req() req: Request & { session?: any }, @Res() res: Response) {
    await this.storage.changeLifecycle(id, 'recycle', req);
    return res.redirect(303, '/recycle-bin');
  }
  @Post('recycle-bin/:id/restore')
  async restore(@Param('id') id: string, @Body() _dto: FileLifecycleDto, @Req() req: Request & { session?: any }, @Res() res: Response) {
    await this.storage.changeLifecycle(id, 'restore', req);
    return res.redirect(303, '/files/' + encodeURIComponent(id));
  }
  @Post('recycle-bin/:id/purge')
  async purge(@Param('id') id: string, @Body() _dto: FileLifecycleDto, @Req() req: Request & { session?: any }, @Res() res: Response) {
    await this.storage.changeLifecycle(id, 'purge', req);
    return res.redirect(303, '/recycle-bin');
  }
  @Post('admin/settings/recycle')
  @UseGuards(AdminGuard)
  async configureRecycle(@Body() dto: RecyclePolicyDto, @Req() req: Request & { session?: any }, @Res() res: Response) {
    await this.storage.configureRecycle(Number(dto.days), req);
    return res.redirect(303, '/recycle-bin');
  }
  @Post('files/:id/project')
  async assignProject(@Param('id') id: string, @Body() dto: FileProjectDto, @Req() req: Request & { session?: any }, @Res() res: Response) {
    await this.storage.assignProject(id, dto.projectId, req);
    return res.redirect(303, '/files/' + encodeURIComponent(id));
  }
  @BrowserPage()
  @Get('files/:id/sharing')
  async sharing(
    @Param('id')
    id: string,
    @Req()
    req: Request & {
      session?: any;
    },
    @Res()
    res: Response) { return res.render('sharing', { title: 'Share a file', user: req.session.user, saved: req.query.saved === '1', ...await this.storage.sharingPage(id, req.session.user.id) }); }
  @Post('files/:id/sharing')
  async share(
    @Param('id')
    id: string,
    @Body()
    dto: SharingDto,
    @Req()
    req: Request & {
      session?: any;
    },
    @Res()
    res: Response) { await this.storage.share(id, dto.recipientIds, req.session.user.id, req, dto.visibility); return res.redirect(303, `/files/${encodeURIComponent(id)}/sharing?saved=1`); }
  @BrowserPage()
  @Get('admin/settings/uploads')
  @UseGuards(AdminGuard)
  async settings(
    @Req()
    req: Request & {
      session?: any;
    },
    @Res()
    res: Response) { return res.render('upload-settings', { title: 'Managed storage policy', user: req.session.user, policy: await this.storage.settings(req.session.user.id) }); }
  @Post('admin/settings/uploads')
  @UseGuards(AdminGuard)
  async configure(
    @Req()
    req: Request & {
      session?: any;
    },
    @Body()
    dto: UploadPolicyDto,
    @Res()
    res: Response) { await this.storage.configure(dto, req.session.user.id, { ip: req.ip }); return res.redirect(303, '/admin/settings/uploads'); }
}
