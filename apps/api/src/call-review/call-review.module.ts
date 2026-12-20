import { Module } from '@nestjs/common';
import { CallReviewController } from './call-review.controller';
import { CallReviewService } from './call-review.service';

@Module({ controllers: [CallReviewController], providers: [CallReviewService] })
export class CallReviewModule {}
