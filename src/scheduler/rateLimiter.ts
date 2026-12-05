import { ReplyTasksRepository } from '../db/repositories/replyTasks';
import type { OutreachRepository } from '../db/repositories/outreach';

export class RateLimiter {
  constructor(
    private replyTasksRepo: ReplyTasksRepository,
    private maxPerHour: number = 10,
    private maxPerDay: number = 50,
    private outreachRepo?: OutreachRepository
  ) {
    this.updateLimits(maxPerHour, maxPerDay);
  }

  public updateLimits(maxPerHour: number, maxPerDay: number): void {
    if (Number.isFinite(maxPerHour) && maxPerHour >= 1) this.maxPerHour = Math.round(maxPerHour);
    if (Number.isFinite(maxPerDay) && maxPerDay >= 1) this.maxPerDay = Math.round(maxPerDay);
  }

  public canSendReply(): { allowed: boolean; reason?: string } {
    const now = Date.now();
    const oneHourAgo = new Date(now - 60 * 60 * 1000).toISOString();
    const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();

    const outreachHour = this.outreachRepo ? this.outreachRepo.getSentCountSince(oneHourAgo) : 0;
    const hourCount = this.replyTasksRepo.getRepliesSentCount(oneHourAgo) + outreachHour;
    if (hourCount >= this.maxPerHour) {
      return { allowed: false, reason: `Hourly limit reached (${hourCount}/${this.maxPerHour})` };
    }

    const outreachDay = this.outreachRepo ? this.outreachRepo.getSentCountSince(oneDayAgo) : 0;
    const dayCount = this.replyTasksRepo.getRepliesSentCount(oneDayAgo) + outreachDay;
    if (dayCount >= this.maxPerDay) {
      return { allowed: false, reason: `Daily limit reached (${dayCount}/${this.maxPerDay})` };
    }

    return { allowed: true };
  }
}
