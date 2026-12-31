import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { AuthUser } from '@ace/shared-types';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CallReviewService, type CallerCorrection, type ReviewFilter } from './call-review.service';

/** Staff review of every call: GET to read, PATCH to correct, POST to mark reviewed. Roles are checked in the service. */
@UseGuards(JwtAuthGuard)
@Controller('api/call-review')
export class CallReviewController {
  constructor(private readonly review: CallReviewService) {}

  @Get('calls')
  list(@Req() req: { user: AuthUser }, @Query('filter') filter?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    const f: ReviewFilter = filter === 'reviewed' || filter === 'all' || filter === 'missed-names' ? filter : 'unreviewed';
    return this.review.list(req.user, f, parseInt(page ?? '', 10) || 1, parseInt(limit ?? '', 10) || 25);
  }

  @Get('calls/:id')
  get(@Req() req: { user: AuthUser }, @Param('id') id: string) {
    return this.review.get(req.user, id);
  }

  @Patch('calls/:id/transcript')
  correctTranscript(@Req() req: { user: AuthUser }, @Param('id') id: string, @Body() body: { transcript?: unknown }) {
    return this.review.correctTranscript(req.user, id, body?.transcript);
  }

  @Patch('calls/:id/caller')
  correctCaller(@Req() req: { user: AuthUser }, @Param('id') id: string, @Body() body: CallerCorrection) {
    return this.review.correctCaller(req.user, id, body ?? {});
  }

  @Post('calls/:id/reviewed')
  markReviewed(@Req() req: { user: AuthUser }, @Param('id') id: string, @Body() body: { reviewed?: boolean }) {
    return this.review.markReviewed(req.user, id, body?.reviewed !== false);
  }
}
