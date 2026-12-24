import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Counts a signed-in officer's requests against that officer, and everyone
 * else's against their connection. A whole office shares one address, so counting
 * by address let sixteen open Agent Consoles lock the office out. Only a token
 * we signed counts as a person: a made-up one is still the connection's.
 */
@Injectable()
export class StaffThrottlerGuard extends ThrottlerGuard {
  private readonly jwt = new JwtService();

  protected async getTracker(req: Record<string, any>): Promise<string> {
    const token = /^Bearer (\S+)$/i.exec(String(req.headers?.authorization ?? ''))?.[1];
    if (token && process.env.JWT_SECRET) {
      try {
        const { userId } = this.jwt.verify<{ userId?: string }>(token, { secret: process.env.JWT_SECRET });
        if (userId) return `user:${userId}`;
      } catch {
        // Expired or not ours: fall through to the connection.
      }
    }
    return super.getTracker(req);
  }
}
