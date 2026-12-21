import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, setCsrfToken, uploadFile, uploadInChunks } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
  setCsrfToken(null);
});

describe('browser API client', () => {
  it('sends same-origin credentials and a CSRF token for mutations', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    setCsrfToken('csrf-token');
    await expect(api('/api/example', { method: 'POST', body: JSON.stringify({ value: 1 }) })).resolves.toEqual({ ok: true });
    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(options.headers);
    expect(options.credentials).toBe('same-origin');
    expect(headers.get('x-csrf-token')).toBe('csrf-token');
    expect(headers.get('content-type')).toBe('application/json');
  });

  it('returns undefined for a successful no-content response', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await expect(api('/api/example', { method: 'DELETE' })).resolves.toBeUndefined();
  });

  it('surfaces server errors without exposing response internals', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Path is invalid' }), { status: 400 })));
    await expect(api('/api/example')).rejects.toThrow('Path is invalid');
  });

  it('reports upload progress and sends the session CSRF header', async () => {
    const progress = vi.fn();
    const upload = { onprogress: null as ((event: ProgressEvent) => void) | null };
    const mock = {
      upload,
      open: vi.fn(),
      setRequestHeader: vi.fn(),
      send: vi.fn(() => {
        upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 } as ProgressEvent);
        mock.onload?.({} as ProgressEvent);
      }),
      onload: null as ((event: ProgressEvent) => void) | null,
      onerror: null,
      onabort: null,
      withCredentials: false,
      responseText: '{"uploaded":true}',
      status: 201,
    } as unknown as XMLHttpRequest;
    vi.stubGlobal('XMLHttpRequest', vi.fn(function (this: unknown) { return mock; }));
    setCsrfToken('csrf-token');
    const form = new FormData();
    form.set('file', new Blob(['hello']), 'hello.txt');
    await expect(uploadFile('/api/upload', form, (loaded, total) => progress(loaded, total))).resolves.toEqual({ uploaded: true });
    expect(mock.setRequestHeader).toHaveBeenCalledWith('x-csrf-token', 'csrf-token');
    expect(progress).toHaveBeenCalledWith(5, 10);
  });

  it('resumes a file upload using bounded chunks', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ path: 'public/file.txt', receivedBytes: 5, totalBytes: 10 }), { status: 200 })));
    const sent = vi.fn();
    let responseText = '';
    const mock = {
      upload: { onprogress: null as ((event: ProgressEvent) => void) | null },
      open: vi.fn(),
      setRequestHeader: vi.fn(),
      send: vi.fn((body: FormData) => {
        sent(body);
        const receivedBytes = Number(body.get('offset')) + (body.get('chunk') as Blob).size;
        responseText = JSON.stringify({ receivedBytes, complete: receivedBytes === 10 });
        mock.onload?.({} as ProgressEvent);
      }),
      onload: null as ((event: ProgressEvent) => void) | null,
      onerror: null,
      onabort: null,
      ontimeout: null,
      timeout: 0,
      withCredentials: false,
      get responseText() { return responseText; },
      status: 201,
    } as unknown as XMLHttpRequest;
    vi.stubGlobal('XMLHttpRequest', vi.fn(function (this: unknown) { return mock; }));
    const file = Object.assign(new Blob(['helloworld']), { name: 'file.txt', lastModified: 1 }) as File;
    await uploadInChunks('site-id', 'public/file.txt', file, 4, 'upload-id', () => {});
    const submitted = sent.mock.calls.map(([form]) => form as FormData);
    expect(submitted).toHaveLength(2);
    expect(submitted.map((form) => form.get('offset'))).toEqual(['5', '9']);
    expect((submitted[0]!.get('chunk') as Blob).size).toBe(4);
  });
});
