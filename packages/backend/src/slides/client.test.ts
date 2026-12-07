import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlidesApiError, batchUpdate, createPresentation } from './client.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('callApi error messages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('includes the Google API error detail in the thrown message, not just the bare status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse(400, {
          error: {
            code: 400,
            message: 'Invalid requests[0].createImage: A size dimension of a page element must be positive.',
            status: 'INVALID_ARGUMENT',
          },
        }),
      ),
    );

    try {
      await batchUpdate('token', 'pres1', [{ deleteObject: { objectId: 'x' } }]);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(SlidesApiError);
      expect((err as Error).message).toContain('Slides API 400');
      expect((err as Error).message).toContain('A size dimension of a page element must be positive');
    }
  });

  it('falls back to the bare status when the body has no error.message', async () => {
    // 400 (not 429/500/503) so withRetry doesn't retry and slow the test down.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(400, {})));

    try {
      await batchUpdate('token', 'pres1', [{ deleteObject: { objectId: 'x' } }]);
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toBe('Slides API 400 on /presentations/pres1:batchUpdate');
    }
  });
});

describe('createPresentation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('omits pageSize when none is given (Slides defaults to 16:9)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { presentationId: 'p1', slides: [{ objectId: 's1' }], masters: [{ objectId: 'm1' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await createPresentation('token', 'My deck');

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({ title: 'My deck' });
  });

  it('passes pageSize in points so the presentation matches the source frame ratio', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { presentationId: 'p1', slides: [{ objectId: 's1' }], masters: [{ objectId: 'm1' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await createPresentation('token', 'My deck', { widthPt: 720, heightPt: 460 });

    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({
      title: 'My deck',
      pageSize: { width: { magnitude: 720, unit: 'PT' }, height: { magnitude: 460, unit: 'PT' } },
    });
  });

  it('returns the master objectId from the same create response (audit 2026-08 — no extra getPresentation call needed)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { presentationId: 'p1', slides: [{ objectId: 's1' }], masters: [{ objectId: 'm1' }] }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await createPresentation('token', 'My deck');

    expect(result).toEqual({ presentationId: 'p1', firstSlideObjectId: 's1', masterObjectId: 'm1', masterAndLayoutElementIds: [], masterPlaceholderIds: [], layouts: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('imports a blank pptx through Drive to get a custom page size, then reads the presentation', async () => {
    const created = {
      presentationId: 'p-import',
      slides: [{ objectId: 's1' }],
      masters: [{ objectId: 'm1' }],
      pageSize: { width: { magnitude: 9144000, unit: 'EMU' }, height: { magnitude: 6858000, unit: 'EMU' } },
    };
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(200, { id: 'p-import' })).mockResolvedValueOnce(jsonResponse(200, created));
    vi.stubGlobal('fetch', fetchMock);

    const result = await createPresentation('token', 'My deck', { widthPt: 720, heightPt: 540 }, { importCustomPageSize: 'deck' });

    expect(String(fetchMock.mock.calls[0][0])).toContain('upload/drive/v3/files');
    expect(String(fetchMock.mock.calls[1][0])).toContain('/presentations/p-import');
    expect(result.presentationId).toBe('p-import');
    expect(result.pageSizePt).toEqual({ widthPt: 720, heightPt: 540 });
  });

  it('falls back to the default creation when the Drive import fails', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, { error: { message: 'Drive API has not been used' } }))
      .mockResolvedValueOnce(jsonResponse(200, { presentationId: 'p-native', slides: [{ objectId: 's1' }], masters: [{ objectId: 'm1' }] }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await createPresentation('token', 'My deck', { widthPt: 720, heightPt: 540 }, { importCustomPageSize: 'deck' });

    expect(result.presentationId).toBe('p-native');
    expect(String(fetchMock.mock.calls[1][0])).toContain('slides.googleapis.com/v1/presentations');
  });

  it('imports the predefined layouts when asked for a template', async () => {
    const created = { presentationId: 'p-tpl', slides: [{ objectId: 's1' }], masters: [{ objectId: 'm1' }], layouts: [{ objectId: 'l1', layoutProperties: { name: 'TITLE' } }] };
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(200, { id: 'p-tpl' })).mockResolvedValueOnce(jsonResponse(200, created));
    vi.stubGlobal('fetch', fetchMock);

    const result = await createPresentation('token', 'My template', { widthPt: 720, heightPt: 540 }, { importCustomPageSize: 'template' });

    const uploaded = Buffer.from((fetchMock.mock.calls[0][1] as RequestInit).body as Buffer).toString('latin1');
    expect(uploaded).toContain('name="TITLE_AND_BODY"');
    expect(result.layouts.map((l) => l.name)).toEqual(['TITLE']);
  });

  it('does not import for a 16:9 page', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { presentationId: 'p1', slides: [{ objectId: 's1' }], masters: [{ objectId: 'm1' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await createPresentation('token', 'My deck', { widthPt: 720, heightPt: 405 }, { importCustomPageSize: 'deck' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('slides.googleapis.com');
  });

  it('reports the page size Slides actually created (EMU converted to points)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        presentationId: 'p1',
        slides: [{ objectId: 's1' }],
        masters: [{ objectId: 'm1' }],
        pageSize: { width: { magnitude: 9144000, unit: 'EMU' }, height: { magnitude: 5143500, unit: 'EMU' } },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await createPresentation('token', 'My deck', { widthPt: 720, heightPt: 540 });

    expect(result.pageSizePt).toEqual({ widthPt: 720, heightPt: 405 });
  });

  it('collects the default page elements of the master and of every layout', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        presentationId: 'p1',
        slides: [{ objectId: 's1' }],
        masters: [{ objectId: 'm1', pageElements: [{ objectId: 'mt' }, { objectId: 'mb' }] }],
        layouts: [{ objectId: 'l1', pageElements: [{ objectId: 'lt' }] }, { objectId: 'l2' }],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await createPresentation('token', 'My deck');

    expect(result.masterAndLayoutElementIds).toEqual(['mt', 'mb', 'lt']);
  });
});
