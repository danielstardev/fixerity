import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

/**
 * Private object storage behind an interface. Locally, objects live on disk and are reached only
 * through short-lived HMAC-signed URLs (the same contract as S3 pre-signed URLs). Production maps
 * this interface to S3 + CloudFront signed URLs. Nothing here is public.
 */
export interface ObjectStorage {
  put(key: string, body: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  signedUrl(op: 'put' | 'get', key: string, ttlSeconds: number, now: Date): string;
  verify(op: 'put' | 'get', key: string, exp: number, sig: string, now: Date): boolean;
}

const KEY_RE = /^[a-z0-9][a-z0-9/_.-]{0,500}$/;

export class LocalStorage implements ObjectStorage {
  private readonly root: string;
  constructor(
    dir: string,
    private readonly baseUrl: string,
    private readonly secret: string,
  ) {
    this.root = resolve(dir);
  }

  private pathOf(key: string): string {
    if (!KEY_RE.test(key) || key.includes('..')) throw new Error('invalid object key');
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error('invalid object key');
    return p;
  }

  async put(key: string, body: Buffer): Promise<void> {
    const p = this.pathOf(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }

  async get(key: string): Promise<Buffer> {
    return readFile(this.pathOf(key));
  }

  private sign(op: string, key: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${op}\n${key}\n${exp}`).digest('base64url');
  }

  signedUrl(op: 'put' | 'get', key: string, ttlSeconds: number, now: Date): string {
    const exp = Math.floor(now.getTime() / 1000) + ttlSeconds;
    return `${this.baseUrl}/v1/storage/object?key=${encodeURIComponent(key)}&op=${op}&exp=${exp}&sig=${this.sign(op, key, exp)}`;
  }

  verify(op: 'put' | 'get', key: string, exp: number, sig: string, now: Date): boolean {
    if (!Number.isFinite(exp) || exp * 1000 < now.getTime()) return false;
    const want = Buffer.from(this.sign(op, key, exp));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  }
}
