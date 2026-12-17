/* eslint-disable @typescript-eslint/no-explicit-any */
import mongoose from 'mongoose';
import controller from '#src/model/subscriber/subscriber-controller.js';
import LibController from '#src/lib/controller.js';

vi.mock('#src/lib/mailer.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('#src/lib/mailer.js')>(),
  sendMail: vi.fn(() => Promise.resolve()),
  default: { sendMail: vi.fn(() => Promise.resolve()) },
}));

describe('Subscriber Controller', () => {
  let status = 0;
  let payload: any;
  const resStub: any = {
    status: (s: number) => {
      status = s;
      return {
        json: (obj: any) => { payload = obj; return obj; },
        send: (html: any) => { payload = html; return html; },
      };
    },
  };
  const lib = controller as unknown as LibController;
  const reqBase = { get: () => 'localhost', protocol: 'http', query: {} };

  beforeEach(() => {
    status = 0;
    payload = undefined;
  });

  describe('optIn (public)', () => {
    it('rejects a missing name', async () => {
      await (controller as any).optIn({ ...reqBase, body: { email: 'a@b.com' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('Name');
    });

    it('rejects an invalid email', async () => {
      await (controller as any).optIn({ ...reqBase, body: { name: 'Fan', email: 'nope' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('valid email');
    });
  });

  describe('confirm (public)', () => {
    it('rejects a missing token', async () => {
      await (controller as any).confirm({ ...reqBase }, resStub);
      expect(status).toBe(400);
      expect(payload).toContain('Invalid confirmation');
    });

    it('404s an unknown token', async () => {
      lib.model.findOne = vi.fn(() => Promise.resolve(null)) as any;
      await (controller as any).confirm({ ...reqBase, query: { token: 'zzz' } }, resStub);
      expect(status).toBe(404);
    });
  });

  describe('unsubscribe (public)', () => {
    it('rejects a missing token', async () => {
      await (controller as any).unsubscribe({ ...reqBase }, resStub);
      expect(status).toBe(400);
    });
  });

  describe('create (admin)', () => {
    it('rejects a missing name', async () => {
      await controller.create({ body: { email: 'a@b.com' } } as any, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('Name');
    });

    it('rejects an invalid email', async () => {
      await controller.create({ body: { name: 'Fan', email: 'bad' } } as any, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('valid email');
    });

    it('rejects an invalid status', async () => {
      await controller.create({ body: { name: 'Fan', email: 'a@b.com', status: 'bogus' } } as any, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('status');
    });

    it('creates an active subscriber by default', async () => {
      const create = vi.fn(() => Promise.resolve({ _id: 'a1', status: 'active' }));
      lib.model.create = create as any;
      await controller.create({ body: { name: 'Fan', email: 'a@b.com' } } as any, resStub);
      const arg = (create.mock.calls[0] as unknown[])[0] as any;
      expect(arg.status).toBe('active');
      expect(arg.unsubscribeToken).toBeTruthy();
      expect(status).toBe(201);
    });
  });

  describe('findByIdAndUpdate (admin)', () => {
    it('rejects an invalid id', async () => {
      await (controller as any).findByIdAndUpdate({ params: { id: 'nope' }, body: {} }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('Update id');
    });

    it('rejects an invalid status', async () => {
      const id = new mongoose.Types.ObjectId().toString();
      await (controller as any).findByIdAndUpdate({ params: { id }, body: { status: 'bogus' } }, resStub);
      expect(status).toBe(400);
      expect(payload.message).toContain('status');
    });
  });
});
