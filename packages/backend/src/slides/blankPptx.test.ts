import { describe, expect, it } from 'vitest';
import { buildBlankPptx, buildTemplatePptx, pageSizeEmu } from './blankPptx.js';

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

describe('buildTemplatePptx', () => {
  it('carries the predefined Slides layouts at the requested page size', () => {
    const text = buildTemplatePptx(720, 540).toString('latin1');
    expect(text).toContain('<p:sldSz cx="9144000" cy="6858000"/>');
    for (const name of ['TITLE', 'TITLE_AND_BODY', 'TITLE_ONLY', 'BIG_NUMBER', 'BLANK']) expect(text).toContain(`<p:cSld name="${name}">`);
    expect(text).toContain('type="ctrTitle"');
    expect(text).toContain('type="subTitle"');
  });
});
