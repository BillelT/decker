import { describe, expect, it } from 'vitest';
import { displayFrameName, thumbRatioStyle } from './frameLabels.js';

describe('displayFrameName', () => {
  it('retire le préfixe des copies préparées', () => {
    expect(displayFrameName('[Slides Ready] Cover')).toBe('Cover');
    expect(displayFrameName('[Template Ready] Title slide')).toBe('Title slide');
  });

  it('laisse les autres noms tels quels, crochets compris', () => {
    expect(displayFrameName('Cover')).toBe('Cover');
    expect(displayFrameName('[[title]] Intro')).toBe('[[title]] Intro');
    expect(displayFrameName('')).toBe('');
  });
});

describe('thumbRatioStyle', () => {
  it('reprend le ratio de la frame', () => {
    expect(thumbRatioStyle({ width: 1024, height: 768 })).toEqual({ '--f2s-thumb-ratio': String(4 / 3) });
  });

  it('retombe sur 16:9 sans taille exploitable', () => {
    expect(thumbRatioStyle({ width: 0, height: 0 })).toEqual({ '--f2s-thumb-ratio': String(16 / 9) });
  });
});
