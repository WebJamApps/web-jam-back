import { INQUIRY_SERVICE_LABELS, parseInquiryService } from '#src/model/inquiry/inquiry-checks.js';

describe('parseInquiryService', () => {
  it.each([
    ['software-ai', 'Software & AI'],
    [' music-media ', 'Music & Media'],
    ['general-inquiry', 'General inquiry'],
    ['Software & AI', 'Software & AI'],
    ['Music & Media', 'Music & Media'],
    ['General inquiry', 'General inquiry'],
  ])('maps known webjam-homepage service %j to %j', (service, expected) => {
    expect(parseInquiryService('webjam-homepage', service)).toBe(expected);
    expect(parseInquiryService(' webjam-homepage ', service)).toBe(expected);
  });

  it.each([undefined, null, '', '   ', 'unknown', 'consulting', '__proto__', 'constructor', '<script>', 123, {}])(
    'ignores omitted or invalid service %j on webjam-homepage',
    (service) => {
      expect(parseInquiryService('webjam-homepage', service)).toBeUndefined();
    },
  );

  it.each(['jam-bookus', 'tim-booking', undefined, '', 'unknown'])(
    'ignores service values on non-homepage form %j',
    (form) => {
      for (const service of INQUIRY_SERVICE_LABELS.keys()) {
        expect(parseInquiryService(form, service)).toBeUndefined();
      }
    },
  );
});
