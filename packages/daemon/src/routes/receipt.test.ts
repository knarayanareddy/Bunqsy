import { describe, expect, it } from 'vitest';
import { hasValidImageMagic } from './receipt.js';
import { resolveDreamWorker } from '../dream/trigger.js';

describe('receipt image magic verification', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
  const gif = Buffer.from('GIF89a-rest', 'ascii');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);

  it('accepts real image headers', () => {
    expect(hasValidImageMagic(png, 'image/png')).toBe(true);
    expect(hasValidImageMagic(jpeg, 'image/jpeg')).toBe(true);
    expect(hasValidImageMagic(gif, 'image/gif')).toBe(true);
    expect(hasValidImageMagic(webp, 'image/webp')).toBe(true);
  });

  it('rejects mismatched or fake image content', () => {
    expect(hasValidImageMagic(Buffer.from('<svg onload=alert(1)>'), 'image/png')).toBe(false);
    expect(hasValidImageMagic(png, 'image/jpeg')).toBe(false);
    expect(hasValidImageMagic(Buffer.alloc(0), 'image/png')).toBe(false);
  });
});

describe('dream worker resolution', () => {
  it('prefers the TypeScript worker with tsx in development', () => {
    const worker = resolveDreamWorker();
    expect(worker.path.endsWith('worker.ts')).toBe(true);
    expect(worker.execArgv).toEqual(['--import', 'tsx']);
  });
});
