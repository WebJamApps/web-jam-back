import { Request, Response } from 'express';
import { reportFailure } from '#src/lib/private-errors.js';
import { sendMail } from '#src/lib/mailer.js';
import { Icontroller } from '#src/lib/routeUtils.js';
import subscriberModel from '../subscriber/subscriber-facade.js';
import { announcementMail } from '../subscriber/subscriber-links.js';
import { audienceFor, type SubscriberDoc } from '../subscriber/subscriber-topics.js';
import userModel from '../user/user-facade.js';

// Shared gig-promotion send core. All three clients (admin UI, Claude, gemma)
// POST finished content here; the backend fans it out to the subscriber list.

// Role fallback for callers with no privileges array (e.g. the human admin who
// passes on role today). Bots/agents pass via the promo:email capability.
const ALLOWED_ROLES = ['JaM-admin', 'Developer'];
const REQUIRED_CAPABILITY = 'promo:email';

interface AuthedUser { userType?: string; privileges?: string[] }
type AuthRequest = Request & { user?: string };

class PromoController {
  // Privilege-first, role-fallback authorization. Returns an error to send, or
  // null when the caller may send.
  async authorize(req: AuthRequest): Promise<{ status: number; message: string } | null> { // eslint-disable-line class-methods-use-this
    let user: AuthedUser | null;
    try {
      user = await userModel.findById(req.user || '') as unknown as AuthedUser | null;
    } catch {
      reportFailure('promo-authorize', 'storage');
      return { status: 500, message: 'Promotion request failed' };
    }
    if (!user) return { status: 401, message: 'user not found' };
    const privileges = user.privileges || [];
    if (privileges.length) {
      if (privileges.indexOf(REQUIRED_CAPABILITY) === -1) {
        return { status: 403, message: `missing ${REQUIRED_CAPABILITY} capability` };
      }
      return null;
    }
    if (ALLOWED_ROLES.indexOf(user.userType || '') === -1) {
      return { status: 403, message: 'not authorized to send promo email' };
    }
    return null;
  }

  // POST /promo/gig/email — body: { subject, bodyHtml }. Sends to every active email
  // subscriber who chose live performances, appending their unsubscribe link. Sequential to stay
  // within Gmail rate limits; per-recipient failures are counted, not fatal.
  async sendGigEmail(req: AuthRequest, res: Response): Promise<unknown> {
    const guardErr = await this.authorize(req);
    if (guardErr) return res.status(guardErr.status).json({ message: guardErr.message });

    const { subject, bodyHtml } = (req.body || {}) as { subject?: string; bodyHtml?: string };
    if (!subject || !bodyHtml) return res.status(400).json({ message: 'subject and bodyHtml are required' });

    let subs: SubscriberDoc[];
    try {
      subs = await subscriberModel.find(audienceFor('gigs')) as unknown as SubscriberDoc[];
    } catch {
      reportFailure('promo-audience', 'storage');
      return res.status(500).json({ message: 'Promotion request failed' });
    }

    let sent = 0;
    let failed = 0;
    for (const subscriber of subs) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const recipient = await subscriberModel.withLinks(subscriber);
        // eslint-disable-next-line no-await-in-loop
        await sendMail(announcementMail(recipient, subject, bodyHtml));
        sent += 1;
      } catch { reportFailure('promo-send', 'delivery'); failed += 1; }
    }
    return res.status(200).json({ sent, failed, total: subs.length });
  }
}

export default new PromoController() as unknown as Icontroller;
