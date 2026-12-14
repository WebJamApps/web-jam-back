import type { MailInput } from '../../lib/mailer.js';
import { htmlToText } from '../../lib/mailer.js';
import type { SubscriberDoc } from './subscriber-topics.js';

export const ONE_CLICK = 'List-Unsubscribe=One-Click';

export function privateLink(action: 'confirm' | 'preferences' | 'unsubscribe' | 'one-click', token?: string): string {
  if (!token) throw new Error('Missing subscription link');
  const url = new URL(`/subscriber/${action}`, 'https://web-jam.com');
  url.searchParams.set('token', token);
  return url.href;
}

// Use the h= field from ONE independently verified provider DKIM signature.
// This only checks coverage. An unverified signature cannot prove mailbox support.
export function coversListHeaders(verifiedSignedHeaders: string): boolean {
  const names = new Set(verifiedSignedHeaders.toLowerCase().split(':').map((name) => name.trim()));
  return names.has('list-unsubscribe') && names.has('list-unsubscribe-post');
}

export function announcementMail(doc: SubscriberDoc, subject: string, bodyHtml: string): MailInput {
  const manage = privateLink('preferences', doc.preferenceToken);
  const stop = privateLink('unsubscribe', doc.unsubscribeToken);
  const mailbox = privateLink('one-click', doc.mailboxToken);
  const footer = '<hr><p>You subscribed to Josh &amp; Maria Music email updates.</p>'
    + `<p><a href="${manage}">Manage preferences</a> · <a href="${stop}">Unsubscribe from all</a></p>`;
  return {
    to: doc.email,
    subject,
    html: bodyHtml + footer,
    text: `${htmlToText(bodyHtml)}\n\nManage preferences: ${manage}\nUnsubscribe from all: ${stop}`,
    headers: { 'List-Unsubscribe': `<${mailbox}>`, 'List-Unsubscribe-Post': ONE_CLICK },
  };
}

// Accept both RFC 8058 form encodings, never a GET, query flag or JSON.
export async function isOneClick(contentType: string, body: unknown): Promise<boolean> {
  if (contentType.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded') {
    return !!body && typeof body === 'object' && Object.keys(body).length === 1
      && (body as Record<string, unknown>)['List-Unsubscribe'] === 'One-Click';
  }
  if (!Buffer.isBuffer(body)) return false;
  try {
    const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': contentType } }).formData();
    return [...form.keys()].length === 1 && form.get('List-Unsubscribe') === 'One-Click';
  } catch { return false; }
}
