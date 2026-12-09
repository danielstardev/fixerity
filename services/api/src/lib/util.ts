import { paginationQuery } from '@fixerity/contracts';
import { parse } from '../app.js';

export function pageOf(query: unknown): { page: number; limit: number; offset: number } {
  const q = parse(paginationQuery.passthrough(), query ?? {});
  return { page: q.page, limit: q.limit, offset: (q.page - 1) * q.limit };
}

/** round(amount * num / den), half-up, in exact integer arithmetic (money never touches floats). */
export function prorate(amountCents: number, num: number, den: number): number {
  if (den <= 0) throw new RangeError('denominator must be positive');
  return Number((BigInt(amountCents) * BigInt(num) * 2n + BigInt(den)) / (BigInt(den) * 2n));
}

export const UPLOAD_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const MAGIC: Record<(typeof UPLOAD_MIME_TYPES)[number], (b: Buffer) => boolean> = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP',
  'application/pdf': (b) => b.subarray(0, 5).toString('ascii') === '%PDF-',
};
/** The declared MIME type must match the leading bytes of the file. */
export const contentMatchesMime = (mime: string, body: Buffer): boolean => MAGIC[mime as keyof typeof MAGIC]?.(body) ?? false;
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
export const extensionFor = (mime: string): string => EXT[mime] ?? 'bin';
