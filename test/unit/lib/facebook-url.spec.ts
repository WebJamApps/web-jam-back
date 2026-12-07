import { normalizeFacebookUrl } from '#src/lib/facebook-url.js';

// The closed case list in the gig-outreach design, "Venue Facebook URL" → "Validation and normalization".
describe('normalizeFacebookUrl', () => {
  it.each([
    ['', ''],
    ['   ', ''],
    ['https://www.facebook.com/TwinCreeksBrewing', 'https://www.facebook.com/TwinCreeksBrewing'],
    ['http://facebook.com/sweetdonkeycoffee', 'http://facebook.com/sweetdonkeycoffee'],
    ['facebook.com/ApocalypseAleWorks', 'https://facebook.com/ApocalypseAleWorks'],
    [
      'www.facebook.com/p/Pete-Dye-River-Course-of-Virginia-Tech-100063714902271/',
      'https://www.facebook.com/p/Pete-Dye-River-Course-of-Virginia-Tech-100063714902271/',
    ],
    ['https://m.facebook.com/profile.php?id=1000123456789', 'https://m.facebook.com/profile.php?id=1000123456789'],
    ['https://fb.com/thewaterdogtaphouse', 'https://fb.com/thewaterdogtaphouse'],
    ['fb.me/clementinecafeva', 'https://fb.me/clementinecafeva'],
    [
      'https://www.facebook.com/people/The-Third-Floor-Rock-Hall/61562916664539/',
      'https://www.facebook.com/people/The-Third-Floor-Rock-Hall/61562916664539/',
    ],
    ['  https://www.facebook.com/TwinCreeksBrewing  ', 'https://www.facebook.com/TwinCreeksBrewing'],
  ])('accepts %j as %j', (input, stored) => {
    expect(normalizeFacebookUrl(input)).toBe(stored);
  });

  it.each([
    'https://facebook.com',
    'https://www.facebook.com/',
    'https://www.facebook.com/?ref=bookmarks',
    'https://parkwaybrewing.com',
    'https://www.instagram.com/parkwaybrewing/',
    'https://notfacebook.com/somevenue',
    'https://facebook.com.evil.example/somevenue',
    'javascript:alert(1)',
    'mailto:booking@venue.com',
    'ftp://facebook.com/somevenue',
    'none',
    'https://www.facebook.com/two words',
    'https://www.facebook.com:abc/venue',
    'https:/facebook.com/Venue',
    'https:facebook.com/Venue',
    'http:facebook.com/Venue',
    'https:\\\\facebook.com/Venue',
    '/facebook.com/Venue',
    '//facebook.com/Venue',
  ])('refuses %j', (input) => {
    expect(normalizeFacebookUrl(input)).toBeNull();
  });

  it.each([null, 123, {}, [], true])('refuses the non-string %j', (input) => {
    expect(normalizeFacebookUrl(input)).toBeNull();
  });

  // web-jam-back PR 1303 review: the stored string, used as a link on an HTTPS admin page,
  // must open Facebook, never the page's own host.
  it.each([
    'https://www.facebook.com/TwinCreeksBrewing',
    'http://facebook.com/sweetdonkeycoffee',
    'facebook.com/ApocalypseAleWorks',
    'https://m.facebook.com/profile.php?id=1000123456789',
    'fb.me/clementinecafeva',
    'https://fb.com/thewaterdogtaphouse',
  ])('stores %j as a link that opens Facebook from an HTTPS page', (input) => {
    const stored = normalizeFacebookUrl(input);
    expect(stored).not.toBeNull();
    const opened = new URL(stored as string, 'https://web-jam.com/admin/venues');
    expect(opened.hostname).not.toBe('web-jam.com');
    expect(/(^|\.)facebook\.com$|^(www\.)?fb\.(com|me)$/.test(opened.hostname)).toBe(true);
  });
});
