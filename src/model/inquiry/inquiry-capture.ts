import { closeSync, constants, lstatSync, openSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import type { InquiryTransport } from './InquiryController.js';

// The release runner puts e2e-inquiry-<randomUUID()> in the homepage comments.
// Extract only this token from the rendered message, never from the request.
const markerPattern = /\nMessage: (e2e-inquiry-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12})$/u;

export function createInquiryCapture(): InquiryTransport | undefined {
  const directory = process.env.E2E_INQUIRY_CAPTURE_DIR;
  if (process.env.NODE_ENV !== 'test' || directory === undefined) return undefined;

  if (!path.isAbsolute(directory)) {
    throw new Error('Inquiry capture requires a private directory');
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error('Inquiry capture requires a private directory');
  }
  const transport = nodemailer.createTransport({
    jsonTransport: true,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const receipts = path.join(directory, 'receipts.jsonl');
  const ready = path.join(directory, 'ready');
  const counts = new Map<string, number>();
  // Publish readiness last. Never reuse evidence left by another run.
  const exclusive = { flag: 'wx', mode: 0o600 };
  writeFileSync(receipts, '', exclusive);
  writeFileSync(ready, 'ready\n', exclusive);

  return {
    async sendMail(message) {
      const result = await transport.sendMail(message);
      const { text } = JSON.parse(result.message) as { text?: unknown };
      const marker = typeof text === 'string' && markerPattern.exec(text)?.[1];
      if (!marker || !lstatSync(ready).isFile()) throw new Error('Invalid inquiry capture');

      // Keep duplicate attempts visible, even when the client retries a failed send.
      const count = (counts.get(marker) ?? 0) + 1;
      counts.set(marker, count);
      const fd = openSync(receipts, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
      try {
        writeFileSync(fd, `${JSON.stringify({ marker, count })}\n`);
      } finally {
        closeSync(fd);
      }
      if (count !== 1) throw new Error('Duplicate inquiry capture');
    },
  };
}
