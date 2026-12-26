import app from '#src/index.js';
import outreachModel from '#src/model/outreach/outreach-facade.js';
import venueModel from '#src/model/venue/venue-facade.js';
import userModel from '#src/model/user/user-facade.js';
import authUtils from '#src/auth/authUtils.js';
import request from '../../helpers/api.js';

describe('Outreach replies', () => {
  const allowedUrl = JSON.parse(process.env.AllowUrl || '{}').urls[0];
  let adminId: string;

  beforeEach(async () => {
    await userModel.deleteMany({ email: 'check-replies-admin@example.com' });
    const admin = await userModel.create({
      name: 'Check replies test admin', email: 'check-replies-admin@example.com', userType: 'Developer',
    });
    adminId = String(admin._id);
  });

  afterEach(async () => {
    await userModel.deleteMany({ email: 'check-replies-admin@example.com' });
  });

  it('returns 404 for retired POST /outreach/check-replies with admin auth', async () => {
    const response = await request(app)
      .post('/outreach/check-replies')
      .set({ origin: allowedUrl })
      .set('Authorization', `Bearer ${authUtils.createJWT({ _id: adminId })}`);
    expect(response.status).toBe(404);
  });

  it('returns 404 for retired POST /outreach/check-replies without auth', async () => {
    const response = await request(app)
      .post('/outreach/check-replies')
      .set({ origin: allowedUrl });
    expect(response.status).toBe(404);
  });

  describe('POST /outreach/:id/outcome', () => {
    const targetWeekend = { start: new Date('2030-06-14'), end: new Date('2030-06-16') };
    const bounce = { status: 'no-response', reason: 'bounce', actor: 'test operator' };
    const prior = 'Call after lunch.\nPrevious visit.';
    let id: string;
    let venueId: string;
    const headers = () => ({ origin: allowedUrl, Authorization: `Bearer ${authUtils.createJWT({ _id: adminId })}` });
    const outcome = (body: Record<string, unknown>) => request(app)
      .post(`/outreach/${id}/outcome`).set(headers()).send(body);

    beforeEach(async () => {
      const venue = await venueModel.create({
        name: 'Fictional bounce test', outreachEligible: true, notes: prior, touches: [{ type: 'visit' }],
      });
      venueId = String(venue._id);
      const pitch = await outreachModel.create({ venueId, targetWeekend, nextTouchDue: targetWeekend.start });
      id = String(pitch._id);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await outreachModel.deleteMany({ _id: id });
      await venueModel.deleteMany({ _id: venueId });
    });

    it.each([
      { status: 'no-response' },
      { status: 'no-response', reason: 'silence' },
      { status: 'replied', reason: 'bounce' },
      { status: 'booked', reason: 'bounce', bookedDate: '2030-06-15' },
    ])('rejects $status with reason $reason before writing', async body => {
      expect((await outcome(body)).status).toBe(400);
      expect(await outreachModel.findById(id)).toMatchObject({ status: 'sent', nextTouchDue: targetWeekend.start });
      expect(await venueModel.findById(venueId)).toMatchObject({ outreachEligible: true, notes: prior, touches: [{ type: 'visit' }] });
    });

    it('keeps ordinary silence separate and refuses no-response as a manual touch', async () => {
      const silence = await request(app).put(`/outreach/${id}`).set(headers()).send({ status: 'no-response' });
      expect(silence.status).toBe(200);
      expect(silence.body).toMatchObject({ status: 'no-response', replyKind: null });
      expect(silence.body).not.toHaveProperty('outcomeAt');
      const manual = await request(app).post(`/venue/${venueId}/touch`).set(headers())
        .send({ type: 'outcome', outcome: 'no-response' });
      expect(manual.status).toBe(400);
      expect(await venueModel.findById(venueId)).toMatchObject({ outreachEligible: true, notes: prior, touches: [{ type: 'visit' }] });
    });

    it('records concurrent confirmations once for a venue without notes and preserves the stop on correction', async () => {
      await venueModel.findByIdAndUpdate(venueId, { $unset: { notes: 1 } });
      const [first, second] = await Promise.all([outcome(bounce), outcome(bounce)]);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(first.body.outcomeAt).toBe(second.body.outcomeAt);
      const venue = await venueModel.findById(venueId);
      expect(venue?.notes).toMatch(/^\[\d{4}-\d{2}-\d{2}\] .*bounce.*$/);
      expect(venue?.touches).toHaveLength(2);
      const correction = await outcome({ status: 'replied' });
      expect(correction.status).toBe(200);
      expect(correction.body).toMatchObject({ status: 'replied', replyKind: null });
      expect(await venueModel.findById(venueId)).toMatchObject({ outreachEligible: false });
    });

    it('reports a failed venue write and completes the original outcome exactly once on retry', async () => {
      vi.spyOn(venueModel, 'findOneAndUpdate').mockRejectedValueOnce(new Error('private database details'));
      const failed = await outcome(bounce);
      expect(failed.status).toBe(500);
      expect(failed.body.message).toContain('Bounce recorded but venue');
      expect(failed.body.message).not.toContain('private database details');
      const pitch = await outreachModel.findById(id);
      expect(pitch).toMatchObject({
        status: 'no-response', replyKind: 'bounce', outcomeAt: expect.any(Date), outcomeBy: bounce.actor, nextTouchDue: null,
      });
      expect(await venueModel.findById(venueId)).toMatchObject({ outreachEligible: true, notes: prior, touches: [{ type: 'visit' }] });
      const stamp = (pitch?.outcomeAt as Date).toISOString();
      const retry = await outcome({ ...bounce, actor: 'retrying operator' });
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ status: 'no-response', outcomeAt: stamp, outcomeBy: bounce.actor });
      expect((await outcome(bounce)).status).toBe(200);
      const venue = await venueModel.findById(venueId);
      expect(venue).toMatchObject({
        outreachEligible: false,
        lastModifiedBy: bounce.actor,
        touches: [{ type: 'visit' }, {
          type: 'outcome', outcome: 'no-response', date: pitch?.outcomeAt, actor: bounce.actor,
          outreachId: pitch?._id, targetWeekend,
        }],
      });
      expect(String(venue?.notes).split('\n')).toEqual([
        ...prior.split('\n'), expect.stringContaining(`[${stamp.slice(0, 10)}] Email delivery failed (bounce)`),
      ]);
    });
  });
});
