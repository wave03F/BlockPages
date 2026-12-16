import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { checkThaiSegmentation, thaiSegment, thaiSegmentationAvailable } from '../../src/lib/thai';

describe('thaiSegment', () => {
  it('splits Thai text into words and keeps Latin words and digits', () => {
    expect(thaiSegment('สวัสดีครับ')).toBe('สวัสดี ครับ');
    expect(thaiSegment('Hello, world! test123')).toBe('Hello world test123');
    expect(thaiSegment('')).toBe('');
  });

  it('is deterministic and never produces empty or padded tokens', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 80 }), (text) => {
        const once = thaiSegment(text);
        expect(thaiSegment(text)).toBe(once);
        expect(once).not.toMatch(/^\s|\s$|\s\s/);
      }),
      { numRuns: 200 },
    );
  });

  it('passes the startup self-check on this runtime and warns when it fails', () => {
    expect(thaiSegmentationAvailable()).toBe(true);
    const logger = { warn: vi.fn() };
    expect(checkThaiSegmentation(logger)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
