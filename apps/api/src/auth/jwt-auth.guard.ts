import { ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { AuthUser } from '@ace/shared-types';
import { isLiaison } from '../common/case-visibility';

/**
 * All an MDA liaison may reach: the cases referred to their MDA, their own
 * account, and the lists that already answer a liaison with nothing of the
 * State's. Checked here, where every signed-in route passes, because a rule
 * repeated in each controller was missed in bookings, inquiries, programme
 * records and outgoing calls. A new route is closed to them until listed.
 */
const LIAISON_ROUTES = [
  /^(GET|POST) \/api\/cases(\/|$)/,
  /^\w+ \/api\/auth\//,
  /^GET \/api\/organizations\/me$/,
  /^GET \/api\/(conversations|callbacks|telephony\/calls|call-review\/calls|crm\/tickets|crm\/contacts|crm\/contacts\/search)$/,
];

export const liaisonMayReach = (method: string, route: string) => LIAISON_ROUTES.some((r) => r.test(`${method} ${route}`));

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!(await super.canActivate(context))) return false;
    const req = context.switchToHttp().getRequest<{ user?: AuthUser; method: string; route?: { path?: string } }>();
    // The route's own pattern, so letter case or a trailing slash in the address changes nothing.
    if (req.user && isLiaison(req.user) && !liaisonMayReach(req.method, req.route?.path ?? '')) {
      throw new ForbiddenException('An MDA liaison works on the cases referred to their MDA. This is for State staff.');
    }
    return true;
  }
}
