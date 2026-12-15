import { isObjectIdOrHexString } from 'mongoose';
import { isArtistSlug } from '../../lib/artist.js';

export const PUBLIC_BAND_FIELDS = ['slug', 'displayName', 'domains', 'bio', 'genres', 'homeArea', 'services'] as const;
export const SERVICE_FIELDS = ['catalog', 'gigs', 'inquiries', 'mailingList', 'merchandise', 'supporters'] as const;
const OWNER_UPDATE_FIELDS = ['version', 'displayName', 'bio', 'genres', 'homeArea', 'services', 'privateNotes', 'bookingEmail'] as const;
const PLATFORM_ONLY_FIELDS = ['ownerUserIds', 'domains', 'bookingVerified'] as const;
const CREATE_FIELDS = ['slug', 'displayName', 'bio', 'genres', 'homeArea', 'services', 'privateNotes', 'bookingEmail', ...PLATFORM_ONLY_FIELDS];
const UPDATE_FIELDS = [...OWNER_UPDATE_FIELDS, ...PLATFORM_ONLY_FIELDS];

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_TLD_RE = /^[a-z]{2,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s.@]+$/;

export interface BandServicesInput {
  catalog: boolean;
  gigs: boolean;
  inquiries: boolean;
  mailingList: boolean;
  merchandise: boolean;
  supporters: boolean;
}

export interface BandCreateInput {
  slug: string;
  displayName: string;
  domains: string[];
  ownerUserIds: string[];
  bio?: string;
  genres: string[];
  homeArea?: string;
  services: BandServicesInput;
  bookingEmail?: string;
  bookingVerified: boolean;
  privateNotes?: string;
}

export interface BandUpdateInput {
  version: number;
  displayName: string;
  bio?: string;
  genres: string[];
  homeArea?: string;
  services: BandServicesInput;
  privateNotes?: string;
  bookingEmail?: string;
  domains?: string[];
  ownerUserIds?: string[];
  bookingVerified?: boolean;
}

export interface BookingRoutingStatus {
  status: 'verified' | 'unverified' | 'unconfigured';
  email?: string;
  verifiedAt?: string;
  needsWebJamResolution: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function only(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainObject(value) && Object.keys(value).every((key) => keys.includes(key));
}

function nonblank(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength;
}

export function isValidDomain(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const host = value.trim().toLowerCase();
  if (host.length < 4 || host.length > 253) return false;
  const labels = host.split('.');
  return labels.length >= 2 && DOMAIN_TLD_RE.test(labels[labels.length - 1])
    && labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

export function isValidEmail(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length >= 3 && normalized.length <= 254 && EMAIL_RE.test(normalized);
}

function parseServices(value: unknown): BandServicesInput | null {
  if (value === undefined) {
    return { catalog: false, gigs: false, inquiries: false, mailingList: false, merchandise: false, supporters: false };
  }
  if (!only(value, SERVICE_FIELDS)) return null;
  for (const field of SERVICE_FIELDS) {
    const entry = value[field];
    if (entry !== undefined && typeof entry !== 'boolean') return null;
  }
  return {
    catalog: Boolean(value.catalog),
    gigs: Boolean(value.gigs),
    inquiries: Boolean(value.inquiries),
    mailingList: Boolean(value.mailingList),
    merchandise: Boolean(value.merchandise),
    supporters: Boolean(value.supporters),
  };
}

function parseStringList(value: unknown, maxItems: number, itemCheck: (entry: unknown) => boolean, lower = false): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out: string[] = [];
  for (const entry of value) {
    if (!itemCheck(entry) || typeof entry !== 'string') return null;
    const normalized = lower ? entry.trim().toLowerCase() : entry.trim();
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function parseOptionalText(value: unknown, maxLength: number): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (!nonblank(value, maxLength)) return { ok: false };
  return { ok: true, value: value.trim() };
}

function parseOptionalEmail(value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined || value === null) return { ok: true };
  if (!isValidEmail(value)) return { ok: false };
  return { ok: true, value: value.trim().toLowerCase() };
}

function parseSharedFields(record: Record<string, unknown>) {
  if (!nonblank(record.displayName, 120)) return null;
  const bio = parseOptionalText(record.bio, 2000);
  const homeArea = parseOptionalText(record.homeArea, 120);
  const privateNotes = parseOptionalText(record.privateNotes, 2000);
  const bookingEmail = parseOptionalEmail(record.bookingEmail);
  const genres = parseStringList(record.genres, 10, (entry) => nonblank(entry, 50));
  const services = parseServices(record.services);
  if (!bio.ok || !homeArea.ok || !privateNotes.ok || !bookingEmail.ok || !genres || !services) return null;
  return {
    displayName: record.displayName.trim(),
    bio: bio.value,
    homeArea: homeArea.value,
    privateNotes: privateNotes.value,
    bookingEmail: bookingEmail.value,
    genres,
    services,
  };
}

export function parseBandCreate(value: unknown): { ok: true; data: BandCreateInput } | { ok: false; status: 400 } {
  if (!only(value, CREATE_FIELDS)) return { ok: false, status: 400 };
  const rawSlug = typeof value.slug === 'string' ? value.slug.trim().toLowerCase() : '';
  if (!isArtistSlug(rawSlug)) return { ok: false, status: 400 };
  const shared = parseSharedFields(value);
  const domains = parseStringList(value.domains, 10, isValidDomain, true);
  const ownerUserIds = parseStringList(value.ownerUserIds, 20, isObjectIdOrHexString);
  if (!shared || !domains || !ownerUserIds) return { ok: false, status: 400 };
  if (value.bookingVerified !== undefined && typeof value.bookingVerified !== 'boolean') return { ok: false, status: 400 };
  const bookingVerified = Boolean(value.bookingVerified);
  if (bookingVerified && !shared.bookingEmail) return { ok: false, status: 400 };
  return { ok: true, data: { slug: rawSlug, domains, ownerUserIds, bookingVerified, ...shared } };
}

export function parseBandUpdate(
  value: unknown,
  isPlatformAdmin: boolean,
): { ok: true; data: BandUpdateInput } | { ok: false; status: 400 | 403 } {
  if (!isPlainObject(value)) return { ok: false, status: 400 };
  const keys = Object.keys(value);
  if (!isPlatformAdmin && keys.some((key) => PLATFORM_ONLY_FIELDS.includes(key as (typeof PLATFORM_ONLY_FIELDS)[number]))) {
    return { ok: false, status: 403 };
  }
  if (!only(value, UPDATE_FIELDS)) return { ok: false, status: 400 };
  if (typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1) {
    return { ok: false, status: 400 };
  }
  const shared = parseSharedFields(value);
  if (!shared) return { ok: false, status: 400 };

  const domains = value.domains === undefined ? undefined : parseStringList(value.domains, 10, isValidDomain, true);
  const ownerUserIds = value.ownerUserIds === undefined ? undefined : parseStringList(value.ownerUserIds, 20, isObjectIdOrHexString);
  if (domains === null || ownerUserIds === null) return { ok: false, status: 400 };
  if (value.bookingVerified !== undefined && typeof value.bookingVerified !== 'boolean') return { ok: false, status: 400 };
  if (value.bookingVerified === true && !shared.bookingEmail) return { ok: false, status: 400 };

  return {
    ok: true,
    data: {
      version: value.version,
      ...shared,
      ...(domains !== undefined ? { domains } : {}),
      ...(ownerUserIds !== undefined ? { ownerUserIds } : {}),
      ...(value.bookingVerified !== undefined ? { bookingVerified: value.bookingVerified } : {}),
    },
  };
}

// Single source of truth for SC2RS booking destination readiness.
// Unconfigured or unverified artist routing is always flagged for Web Jam to
// resolve and never falls back to the duo's default booking address.
export function resolveBookingRouting(
  destination?: { email?: string | null; verifiedAt?: Date | string | null } | null,
): BookingRoutingStatus {
  const email = typeof destination?.email === 'string' && destination.email.trim()
    ? destination.email.trim().toLowerCase()
    : undefined;
  if (!email) return { status: 'unconfigured', needsWebJamResolution: true };
  const rawDate = destination?.verifiedAt;
  const verified = rawDate instanceof Date ? rawDate : (typeof rawDate === 'string' ? new Date(rawDate) : null);
  if (verified && !Number.isNaN(verified.getTime())) {
    return { status: 'verified', email, verifiedAt: verified.toISOString(), needsWebJamResolution: false };
  }
  return { status: 'unverified', email, needsWebJamResolution: true };
}
