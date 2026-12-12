import { Controller, Get, Param, Req, Res, UseGuards, NotFoundException } from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthGuard, BrowserPage } from './common/guards/auth.guard';
import { isProjectId, projectLabels } from './common/projects';
import { FilesService } from './files/files.service';
import { DashboardService } from './dashboard.service';

@Controller()
@UseGuards(AuthGuard)
export class AppController {
  constructor(private readonly filesService: FilesService, private readonly dashboardService: DashboardService) {}

  @BrowserPage()
  @Get('/')
  async dashboard(@Req() req: Request & { session?: any }, @Res() res: Response) {
    const user = req.session.user;
    const overview = await this.dashboardService.overview(user, { ip: req.ip, userAgent: req.get('user-agent') });
    return res.set('Cache-Control', 'private, no-store').render('dashboard', { title: 'Dashboard', user, ...overview });
  }

  @BrowserPage()
  @Get('/files')
  async filesPage(@Req() req: Request & { session?: any }, @Res() res: Response) {
    const files = await this.filesService.listFilesForUser(req.session.user,{ip:req.ip,userAgent:req.get('user-agent')});
    return res.render('files', { title: 'Files', user: req.session.user, files });
  }

  @BrowserPage()
  @Get('/projects/:project')
  async projectPage(@Req() req: Request & { session?: any }, @Param('project') project: string, @Res() res: Response) {
    if (!isProjectId(project)) throw new NotFoundException('Project not found');
    const files = await this.filesService.listFilesForUser(req.session.user, { ip: req.ip, userAgent: req.get('user-agent') }, project);
    return res.render('files', { title: projectLabels[project], project, user: req.session.user, files });
  }

  @BrowserPage()
  @Get('/files/:id')
  async fileDetail(@Req() req: Request & { session?: any }, @Param('id') id: string, @Res() res: Response) {
    const file = await this.filesService.getById(id);
    if (!file) {
      throw new NotFoundException('File not found');
    }
    const visible = await this.filesService.getFileForDownload(id, req.session.user,{ip:req.ip,userAgent:req.get('user-agent')});
    return res.render('file-detail', { title: file.title, file: visible, user: req.session.user, projectLabel: visible.project ? projectLabels[visible.project.id] : undefined });
  }
}
