import { describe, expect, it } from 'vitest';
import { buildBlankPptx, pageSizeEmu } from './blankPptx.js';

describe('buildBlankPptx', () => {
  it('writes a zip whose page size matches the requested points', () => {
    const file = buildBlankPptx(720, 540);
    expect(file.subarray(0, 4).toString('hex')).toBe('504b0304');
    expect(file.toString('latin1')).toContain('<p:sldSz cx="9144000" cy="6858000"/>');
  });

  it('keeps the page size inside what PowerPoint accepts', () => {
    expect(pageSizeEmu(1, 100000)).toEqual({ cx: 914400, cy: 51206400 });
  });
});
