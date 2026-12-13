import { Controller, Get, InternalServerErrorException, Logger, Param, Req, Res, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { Request, Response } from 'express';
import { transferDownload, type DownloadFailure } from './download-transfer';
import { AuditService } from '../audit/audit.service';
import { AuthGuard } from '../common/guards/auth.guard';
import { FilesService } from './files.service';

@Controller()
@UseGuards(AuthGuard)
export class FilesController {
  private readonly logger = new Logger(FilesController.name);
  constructor(
    private readonly filesService: FilesService,
    private readonly auditService: AuditService,
  ) {}

  @Get('download/:id')
  async download(@Req() req: Request & { session?: any }, @Param('id') id: string, @Res() res: Response) {
    const allowedFile = await this.filesService.getFileForDownload(id, req.session.user,{ip:req.ip,userAgent:req.get?.('user-agent')});
    const managed = allowedFile.schemaVersion === 2;
    if (managed) {
      try {
        await this.auditService.logManagedDownloadStart(req.session.user.id, req.session.user.username, id, allowedFile.uploadedByUserId, req.ip);
      } catch {
        this.logger.warn('download_audit_failed operation=download stage=start');
        throw new ServiceUnavailableException('Download auditing is unavailable; the file was not sent');
      }
    }
    const fileStream = await this.filesService.readFileStream(allowedFile);
    let failure: DownloadFailure | undefined;

    try {
      res.setHeader('Content-Type', allowedFile.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', String(fileStream.size));
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(allowedFile.originalFilename || allowedFile.title)}"`);
      if (managed) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
      }
      failure = await transferDownload(fileStream.stream, res, fileStream.size, managed ? allowedFile.sha256 : undefined);
    } catch {
      fileStream.stream.destroy();
      failure = 'unclassified_failure';
    }
    if (failure) {
      this.filesService.noteDownloadFailure(allowedFile, failure);
      if (res.headersSent || res.destroyed || res.closed) {
        if (!res.destroyed) res.destroy();
        return;
      }
      res.removeHeader('Content-Type');
      res.removeHeader('Content-Length');
      res.removeHeader('Content-Disposition');
      throw new InternalServerErrorException('Unable to download requested file');
    }
    // A download event denotes a completed server transfer, not merely an attempt.
    try {
      await this.auditService.logDownload(req.session.user.id, allowedFile._id, allowedFile.title, req.ip);
    } catch {
      this.logger.error('download_audit_failed operation=download stage=completion');
    }
  }
}
