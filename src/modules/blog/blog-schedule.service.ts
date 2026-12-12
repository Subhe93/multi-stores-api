import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RevalidationService } from '../../common/revalidation/revalidation.service';
import { RetentionService } from '../retention/retention.service';
import { BlogStoreService } from './blog-store.service';
import { publicPostWhere, publicTranslationWhere } from './blog-visibility';
import {
  RETENTION_DEFAULT_LIMIT,
  type RetentionRunOptions,
  type RetentionTaskResult,
} from '../retention/retention.types';

export const BLOG_SCHEDULE_TASK = 'blog.scheduled-publish';

/**
 * M184 (§4.7): hourly flip of due SCHEDULED posts to PUBLISHED, registered on
 * the shared retention scheduler (one run across instances). Visibility never
 * depends on this task (D4: a past-due SCHEDULED post is already public); the
 * flip only tidies the status, releases old redirects from the posts' paths
 * and purges the store's storefront cache tag, so
 * a post cached as "not yet there" shows up within about an hour (Q5).
 */
@Injectable()
export class BlogScheduleService implements OnModuleInit {
  private readonly logger = new Logger(BlogScheduleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly revalidation: RevalidationService,
    private readonly store: BlogStoreService,
    @Optional() private readonly retention?: RetentionService,
  ) {}

  onModuleInit(): void {
    this.retention?.registerTask({
      key: BLOG_SCHEDULE_TASK,
      run: (now, opts) => this.run(now, opts),
    });
  }

  async run(
    now: Date,
    opts: Partial<RetentionRunOptions> = {},
  ): Promise<RetentionTaskResult> {
    const limit = opts.limit ?? RETENTION_DEFAULT_LIMIT;
    const due = await this.prisma.blogPost.findMany({
      where: { status: 'SCHEDULED', published_at: { lte: now } },
      select: { id: true, store_id: true },
      orderBy: { published_at: 'asc' },
      take: limit,
    });
    if (!due.length || opts.dryRun)
      return { purged: due.length, skipped: 0, errors: 0 };
    const { count } = await this.prisma.blogPost.updateMany({
      where: {
        id: { in: due.map((d) => d.id) },
        status: 'SCHEDULED',
        published_at: { lte: now },
      },
      data: { status: 'PUBLISHED' },
    });
    // Old redirects from the paths of the posts that just went live (an
    // earlier removal / slug change with the same slug) would shadow them:
    // the proxy runs redirects before routing (same rule as publish).
    const live = await this.prisma.blogPostTranslation.findMany({
      where: {
        post_id: { in: due.map((d) => d.id) },
        ...publicTranslationWhere(),
        post: publicPostWhere(now),
      },
      select: { store_id: true, locale: true, slug: true },
    });
    let errors = 0;
    for (const storeId of new Set(due.map((d) => d.store_id))) {
      try {
        await this.store.releaseResourcePaths(
          storeId,
          'post',
          live.filter((t) => t.store_id === storeId),
        );
        await this.revalidation.revalidateStoreById(storeId);
      } catch (err) {
        errors++;
        this.logger.warn(`revalidate ${storeId} failed: ${String(err)}`);
      }
    }
    return { purged: count, skipped: 0, errors };
  }
}
