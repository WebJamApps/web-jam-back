import fs from 'fs';
import path from 'path';
import app from '#src/index.js';
import authUtils from '#src/auth/authUtils.js';
import userModel from '#src/model/user/user-schema.js';
import request, { type ApiResponse } from '../../helpers/api.js';
import { resolveOpenApiPath } from '#src/model/openapi/openapi-controller.js';

describe('OpenAPI Specification Router (GET /openapi.json)', () => {
  const adminToken = authUtils.createJWT({ _id: 'admin-user-id' });
  const devToken = authUtils.createJWT({ _id: 'dev-user-id' });
  const capableToken = authUtils.createJWT({ _id: 'capable-user-id' });
  const emptyPrivsToken = authUtils.createJWT({ _id: 'empty-privs-user-id' });
  const unprivilegedToken = authUtils.createJWT({ _id: 'unprivileged-user-id' });

  const mockUser = (userType: string, privileges?: string[]) => {
    vi.spyOn(userModel, 'findById').mockReturnValue({
      lean: () => ({
        exec: () => Promise.resolve({ userType, privileges }),
      }),
    } as never);
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('documents optional collaborator, location and history fields for existing clients', async () => {
    mockUser('Developer');
    const res = await request(app).get('/openapi.json').set('Authorization', `Bearer ${devToken}`);
    expect(res.status).toBe(200);
    const input = res.body.paths['/gig/{id}/announce'].post.requestBody.content['application/json'].schema;
    expect(input.required).toEqual(['caption']);
    expect(input.properties.collaborators.maxItems).toBe(3);
    expect(input.properties.collaborators.items.minLength).toBe(1);
    expect(input.properties.locationId.maxLength).toBe(20);
    expect(res.body.components.schemas.LegResult.properties.locationDropped.type).toBe('string');
    expect(res.body.components.schemas.VenueUpdateInput.properties.facebookPageId.maxLength).toBe(20);
    expect(res.body.components.schemas.VenueUpdateInput.properties.facebookUrl.type).toBe('string');
    expect(res.body.paths['/venue'].post.description).toContain('facebookUrl');
    expect(res.body.paths['/venue/{id}'].patch.description).toContain('facebookUrl');
    expect(res.body.paths['/venue/{id}'].get.responses['200'].description).toContain('facebookUrl');
    expect(res.body.paths['/venue/{id}'].delete.description).toContain('facebookUrl');
    expect(res.body.components.schemas.Gig.allOf[1].properties.announcements.items.required).toEqual(['at', 'imageUrl']);
    expect(res.body.components.schemas.InquiryInput.properties.service.type).toBe('string');
    expect(res.body.paths['/inquiry'].post.description).toContain('software-ai');
    expect(res.body.paths['/supporter/webhook'].post.operationId).toBe('receiveSupporterWebhook');
    expect(res.body.paths['/supporter/membership/checkout'].post.operationId).toBe('createSupporterCheckout');
    expect(res.body.paths['/supporter/membership/portal'].post.operationId).toBe('getSupporterPortal');
    expect(res.body.paths['/admin/supporter/memberships'].get.operationId).toBe('listSupporterMemberships');
    expect(res.body.components.schemas.SupporterMembershipSummary.required).toContain('duplicateCustomerDetected');
  });

  describe('Authorization Rules', () => {
    it('answers 200 with the specification for JaM-admin', async () => {
      mockUser('JaM-admin');
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe('3.1.0');
      expect(res.body.info.title).toBe('web-jam-back API');
      expect(res.body.paths['/gig']).toBeDefined();
      expect(res.body.paths['/setlist']).toBeDefined();
    });

    it('answers 200 with the specification for Developer', async () => {
      mockUser('Developer');
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe('3.1.0');
      expect(res.body.paths['/gig']).toBeDefined();
    });

    it('answers 200 for a caller holding any capability (even with userType User)', async () => {
      mockUser('User', ['venue:create']);
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${capableToken}`);

      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe('3.1.0');
    });

    it('answers 200 for a caller holding multiple capabilities', async () => {
      mockUser('User', ['gig:create', 'tour:create']);
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${capableToken}`);

      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe('3.1.0');
    });

    it('answers 403 for a signed-in caller holding none (empty privileges array)', async () => {
      mockUser('User', []);
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${emptyPrivsToken}`);

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/not authorized/i);
    });

    it('answers 403 for a signed-in caller holding none (no privileges field)', async () => {
      mockUser('User', undefined);
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${unprivilegedToken}`);

      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/not authorized/i);
    });

    it('answers 401 when no token is provided', async () => {
      const res: ApiResponse = await request(app).get('/openapi.json');
      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/Authorization header/i);
    });

    it('answers 401 when Authorization header is malformed or invalid', async () => {
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', 'Bearer invalid-token-string');

      expect(res.status).toBe(401);
    });

    it('answers 401 when user is not found in database', async () => {
      vi.spyOn(userModel, 'findById').mockReturnValue({
        lean: () => ({
          exec: () => Promise.resolve(null),
        }),
      } as never);

      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(401);
      expect(res.body.message).toMatch(/User not found/i);
    });

    it('answers 500 when database lookup throws an error (Outcome 3)', async () => {
      vi.spyOn(userModel, 'findById').mockReturnValue({
        lean: () => ({
          exec: () => Promise.reject(new Error('MongoDB connection timeout')),
        }),
      } as never);

      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(500);
      expect(res.body.message).toBe('MongoDB connection timeout');
    });

    it('answers 500 when reading specification file fails', async () => {
      mockUser('JaM-admin');
      vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(new Error('Disk read error'));

      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(500);
      expect(res.body.message).toBe('Disk read error');
    });

    it('answers 200 even when AUTH_ROLES is empty (decoupled from multi-role infrastructure)', async () => {
      const originalAuthRoles = process.env.AUTH_ROLES;
      process.env.AUTH_ROLES = '{}';
      try {
        mockUser('JaM-admin');
        const res: ApiResponse = await request(app)
          .get('/openapi.json')
          .set('Authorization', `Bearer ${adminToken}`);

        expect(res.status).toBe(200);
      } finally {
        process.env.AUTH_ROLES = originalAuthRoles;
      }
    });
  });

  describe('OpenAPI Specification Content Verification', () => {
    it('documents SC2RS artist tenancy, verified booking routing, and song ownerArtist separation', () => {
      const { paths, components } = JSON.parse(fs.readFileSync(resolveOpenApiPath(), 'utf8'));
      for (const route of ['/sc2rs/public/bands', '/sc2rs/public/bands/{slug}', '/sc2rs/public/bands/{slug}/catalog']) {
        expect(paths[route].get.security).toEqual([]);
      }
      for (const [route, methods] of [
        ['/sc2rs/bands', ['get', 'post']],
        ['/sc2rs/bands/{id}', ['get', 'put']],
        ['/sc2rs/bands/{id}/booking-destination', ['get']],
      ] as const) {
        for (const method of methods) {
          expect(paths[route][method].security).toEqual([{ bearerAuth: [] }]);
        }
      }
      expect(components.schemas.Sc2rsBandPublicFields.properties).not.toHaveProperty('bookingRouting');
      expect(components.schemas.Sc2rsBandPublicFields.properties).not.toHaveProperty('ownerUserIds');
      expect(components.schemas.Sc2rsBandPublicFields.properties).not.toHaveProperty('privateNotes');
      expect(components.schemas.Sc2rsBandPublicFields.additionalProperties).toBeUndefined();
      expect(components.schemas.Sc2rsBookingRoutingFields.additionalProperties).toBeUndefined();
      expect(components.schemas.Sc2rsBandPublic.$ref).toBe('#/components/schemas/Sc2rsBandPublicFields');
      expect(components.schemas.Sc2rsBandPublic.unevaluatedProperties).toBe(false);
      expect(components.schemas.Sc2rsBandPrivate.$ref).toBe('#/components/schemas/Sc2rsBandPublicFields');
      expect(components.schemas.Sc2rsBandPrivate.unevaluatedProperties).toBe(false);
      expect(components.schemas.Sc2rsBookingDestinationStatus.$ref).toBe('#/components/schemas/Sc2rsBookingRoutingFields');
      expect(components.schemas.Sc2rsBookingDestinationStatus.unevaluatedProperties).toBe(false);
      expect(components.schemas.Sc2rsBandCreate.required).toEqual(['slug']);
      expect(components.schemas.Sc2rsBandUpdate.required).toEqual(['version']);
      expect(components.schemas.SongPublic.properties).toHaveProperty('ownerArtist');
      expect(components.schemas.SongPublic.properties).toHaveProperty('artist');
      expect(components.schemas.Song.properties).toHaveProperty('ownerArtist');
      expect(paths['/song'].get.parameters.map((p: { name: string }) => p.name)).toContain('ownerArtist');
      expect(paths['/gig'].post.responses['400']).toBeDefined();
      expect(paths['/gig'].post.description).toMatch(/multiple artists/i);
      expect(paths['/song'].post.responses['400']).toBeDefined();
      expect(paths['/song'].post.responses['403']).toBeDefined();
      expect(paths['/song'].post.description).toMatch(/ownerArtist/);
      expect(paths['/book'].post.responses['400']).toBeDefined();
      expect(paths['/book'].post.responses['403']).toBeDefined();
      expect(paths['/book'].post.description).toMatch(/multiple artists/i);
      expect(paths['/book/one'].put.responses['400']).toBeDefined();
      expect(paths['/book/one'].put.responses['403']).toBeDefined();
      expect(paths['/book/one'].put.description).toMatch(/multiple artists/i);
      expect(paths['/gig/{id}'].get.responses['403']).toBeDefined();
      expect(paths['/book/{id}'].get.responses['403']).toBeDefined();
    });

    it('separates owner-only OHAF submissions and revisions from the approved listing contract', () => {
      const { paths, components } = JSON.parse(fs.readFileSync(resolveOpenApiPath(), 'utf8'));
      const requests = paths['/ohaf/requests'];
      const detail = paths['/ohaf/requests/{id}'];
      for (const operation of [requests.get, requests.post, detail.get, detail.put]) {
        expect(operation.security).toEqual([{ bearerAuth: [] }]);
      }
      expect(requests.post.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/OhafSubmission');
      expect(detail.put.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/OhafRevision');
      expect(components.schemas.OhafRevision.required).toEqual(['version']);
      expect(paths['/ohaf/opportunities'].get.security).toEqual([]);
      expect(paths['/ohaf/opportunities/{id}'].get.security).toEqual([]);
      expect(components.schemas.OhafOpportunity.$ref).toBe('#/components/schemas/OhafListing');
      expect(components.schemas.OhafListing.properties).not.toHaveProperty('privateDetails');
      const nonBlank = { minLength: 1, pattern: '\\S' };
      for (const field of ['task', 'generalArea', 'timing', 'supervision']) {
        expect(components.schemas.OhafListing.properties[field]).toMatchObject(nonBlank);
      }
      const submissionProps = components.schemas.OhafSubmissionFields.properties;
      expect(submissionProps.charityName).toMatchObject(nonBlank);
      expect(submissionProps.privateDetails.properties.address).toMatchObject(nonBlank);
      expect(submissionProps.privateDetails.properties.contact).toMatchObject(nonBlank);
    });

    it('describes booking routes and distinguishes creation from partial updates', () => {
      const spec = JSON.parse(fs.readFileSync(resolveOpenApiPath(), 'utf8'));
      const operations: [string, string[]][] = [
        ['/venue', ['get', 'post']],
        ['/venue/{id}', ['get', 'patch', 'delete']],
        ['/venue/{id}/touch', ['post']],
        ['/venue/cities', ['get']],
        ['/venue/listings/search', ['get']],
        ['/venue/discover/place', ['get']],
        ['/template', ['get', 'post']],
        ['/template/{id}', ['get', 'put', 'delete']],
        ['/template/assets/{ref}', ['get']],
        ['/venue-mining/sweep', ['get', 'post']],
      ];
      for (const [route, methods] of operations) {
        for (const method of methods) {
          expect(spec.paths[route][method].security).toEqual([{ bearerAuth: [] }]);
          expect(spec.paths[route][method].responses).toBeDefined();
        }
      }
      const schemas = spec.components.schemas;
      expect(schemas.VenueInput.allOf[1].required).toEqual(['name', 'address', 'zipCode']);
      expect(schemas.VenueUpdateInput.required).toBeUndefined();
      const templatePost = spec.paths['/template'].post.requestBody.content['application/json'].schema;
      expect(templatePost.allOf[1].required).toEqual(['type']);
      expect(schemas.TemplateInput.required).toBeUndefined();
      expect(spec.paths['/template/{id}'].put.requestBody.content['application/json'].schema.$ref)
        .toBe('#/components/schemas/TemplateInput');
      expect(schemas.VenueTouchInput.description).toContain('only valid on an outcome touch');
    });

    it('describes gig and setlist routes accurately and excludes delete-many routes', async () => {
      mockUser('Developer');
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.status).toBe(200);
      const spec = res.body;

      // Gig routes
      expect(spec.paths['/gig']).toBeDefined();
      expect(spec.paths['/gig'].get).toBeDefined();
      expect(spec.paths['/gig'].post).toBeDefined();
      expect(spec.paths['/gig'].delete).toBeUndefined(); // DELETE /gig removed
      expect(spec.paths['/gig'].post['x-required-capabilities']).toEqual(['gig:create', 'tour:create']);

      expect(spec.paths['/gig/promo-default.jpg']).toBeDefined();
      expect(spec.paths['/gig/{id}']).toBeDefined();
      expect(spec.paths['/gig/{id}'].get).toBeDefined();
      expect(spec.paths['/gig/{id}'].put).toBeDefined();
      expect(spec.paths['/gig/{id}'].delete).toBeDefined();
      expect(spec.paths['/gig/{id}'].delete['x-required-capabilities']).toEqual(['gig:delete', 'tour:delete']);

      expect(spec.paths['/gig/{id}/announce']).toBeDefined();
      expect(spec.paths['/gig/{id}/announce'].post['x-required-capabilities']).toEqual(['gig:announce']);

      // Setlist routes
      expect(spec.paths['/setlist']).toBeDefined();
      expect(spec.paths['/setlist'].get).toBeDefined();
      expect(spec.paths['/setlist'].post).toBeDefined();
      expect(spec.paths['/setlist'].delete).toBeUndefined(); // DELETE /setlist removed

      expect(spec.paths['/setlist/{id}']).toBeDefined();
      expect(spec.paths['/setlist/{id}'].get).toBeDefined();
      expect(spec.paths['/setlist/{id}'].put).toBeDefined();
      expect(spec.paths['/setlist/{id}'].delete).toBeDefined();

      // Setlist update schema permits partial updates (e.g. items-only) without required name
      expect(spec.paths['/setlist'].post.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/SetlistInput');
      expect(spec.paths['/setlist/{id}'].put.requestBody.content['application/json'].schema.$ref).toBe('#/components/schemas/SetlistUpdateInput');
      expect(spec.components.schemas.SetlistInput.required).toEqual(['name']);
      expect(spec.components.schemas.SetlistUpdateInput.required).toBeUndefined();

      // Does not leak private Dropbox paths
      expect(JSON.stringify(spec)).not.toContain('~/Dropbox');
      expect(JSON.stringify(spec)).not.toContain('/home/joshua/Dropbox');
    });

    it('accepts partial setlist updates without name while creation requires name', async () => {
      mockUser('Developer');
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.status).toBe(200);
      const spec = res.body;

      const creationSchemaRef = spec.paths['/setlist'].post.requestBody.content['application/json'].schema.$ref;
      const updateSchemaRef = spec.paths['/setlist/{id}'].put.requestBody.content['application/json'].schema.$ref;

      expect(creationSchemaRef).toBe('#/components/schemas/SetlistInput');
      expect(updateSchemaRef).toBe('#/components/schemas/SetlistUpdateInput');

      const creationSchema = spec.components.schemas.SetlistInput;
      const updateSchema = spec.components.schemas.SetlistUpdateInput;

      expect(creationSchema.required).toContain('name');
      expect(updateSchema.required).toBeUndefined();
      // An items-only update payload conforms to the update schema
      expect(updateSchema.properties.items).toBeDefined();
      expect(updateSchema.properties.name).toBeDefined();
      expect(updateSchema.properties.description).toBeDefined();
    });

    it('describes user, admin user, book and song routes accurately', async () => {
      mockUser('Developer');
      const res: ApiResponse = await request(app)
        .get('/openapi.json')
        .set('Authorization', `Bearer ${devToken}`);

      expect(res.status).toBe(200);
      const spec = res.body;

      // User routes
      expect(spec.paths['/user']).toBeDefined();
      expect(spec.paths['/user'].get).toBeDefined();
      expect(spec.paths['/user'].post).toBeDefined();
      expect(spec.paths['/user/auth/google']).toBeDefined();
      expect(spec.paths['/user/auth/google'].post).toBeDefined();
      expect(spec.paths['/user/{id}']).toBeDefined();
      expect(spec.paths['/user/{id}'].get).toBeDefined();
      expect(spec.paths['/user/{id}'].put).toBeDefined();
      expect(spec.paths['/user/{id}'].put.responses['403']).toBeDefined();
      expect(spec.paths['/user/{id}'].delete).toBeDefined();
      expect(spec.paths['/user/{id}'].delete.responses['403']).toBeDefined();

      // Admin user routes
      expect(spec.paths['/admin/user']).toBeDefined();
      expect(spec.paths['/admin/user'].get).toBeDefined();
      expect(spec.paths['/admin/user'].post).toBeDefined();
      expect(spec.paths['/admin/user/{id}']).toBeDefined();
      expect(spec.paths['/admin/user/{id}'].get).toBeDefined();
      expect(spec.paths['/admin/user/{id}'].put).toBeDefined();
      expect(spec.paths['/admin/user/{id}'].delete).toBeDefined();
      expect(spec.paths['/admin/user/{id}/token']).toBeDefined();
      expect(spec.paths['/admin/user/{id}/token'].post).toBeDefined();

      // Book routes
      expect(spec.paths['/book']).toBeDefined();
      expect(spec.paths['/book'].get).toBeDefined();
      expect(spec.paths['/book'].post).toBeDefined();
      expect(spec.paths['/book/one']).toBeDefined();
      expect(spec.paths['/book/one'].get).toBeDefined();
      expect(spec.paths['/book/one'].put).toBeDefined();
      expect(spec.paths['/book/{id}']).toBeDefined();
      expect(spec.paths['/book/{id}'].get).toBeDefined();
      expect(spec.paths['/book/{id}'].put).toBeDefined();
      expect(spec.paths['/book/{id}'].delete).toBeDefined();
      expect(spec.paths['/book/findcheckedout/{id}']).toBeDefined();
      expect(spec.paths['/book/findcheckedout/{id}'].get).toBeDefined();
      expect(Object.keys(spec.paths['/book/findcheckedout/{id}'].get.responses).sort()).toEqual(['200', '401']);
      expect(spec.paths['/book/findcheckedout/{id}'].get.responses['500']).toBeUndefined();

      // Song routes
      expect(spec.paths['/song']).toBeDefined();
      expect(spec.paths['/song'].get).toBeDefined();
      expect(spec.paths['/song'].post).toBeDefined();
      expect(spec.paths['/song/{id}']).toBeDefined();
      expect(spec.paths['/song/{id}'].get).toBeDefined();
      expect(spec.paths['/song/{id}'].put).toBeDefined();
      expect(spec.paths['/song/{id}'].delete).toBeDefined();

      // Schemas
      expect(spec.components.schemas.User).toBeDefined();
      expect(spec.components.schemas.User.required).toEqual(['_id', 'name', 'email']);
      expect(spec.components.schemas.AdminUserInput).toBeDefined();
      expect(spec.components.schemas.AdminUserUpdateInput).toBeDefined();
      expect(spec.components.schemas.Book).toBeDefined();
      expect(spec.components.schemas.BookInput).toBeDefined();
      expect(spec.components.schemas.BookUpdateInput).toBeDefined();
      expect(spec.components.schemas.Song).toBeDefined();
    });
  });

  describe('Path Resolution (Rule 57)', () => {
    it('resolves the specification path to an existing openapi.json file', () => {
      const resolved = resolveOpenApiPath();
      expect(fs.existsSync(resolved)).toBe(true);
      expect(resolved.endsWith('openapi.json')).toBe(true);
    });

    it('resolves cleanly when simulated from compiled build layout', () => {
      const simulatedDir = path.resolve(process.cwd(), 'build/src/model/openapi');
      const resolved = resolveOpenApiPath(undefined, simulatedDir);
      expect(fs.existsSync(resolved)).toBe(true);
    });

    it('returns customPath directly when provided', () => {
      const custom = '/some/custom/path/openapi.json';
      expect(resolveOpenApiPath(custom)).toBe(custom);
    });
  });
});
