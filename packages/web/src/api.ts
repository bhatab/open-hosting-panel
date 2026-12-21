export type WebsiteType = 'static' | 'php' | 'node' | 'nextjs';
export type Website = {
  id: string;
  name: string;
  type: WebsiteType;
  domains: string[];
  enabled: boolean;
  documentRoot: string;
  spaFallback: boolean;
  runtimePort: number | null;
  startCommand: string | null;
  buildCommand: string | null;
  environment: Record<string, string>;
  tlsCertificatePath: string | null;
  tlsKeyPath: string | null;
  forceHttps: boolean;
  indexFiles: string[];
  errorPage404: string | null;
  phpUploadLimitMb: number;
  phpExecutionLimitSeconds: number;
  status: string;
  runtimeDesired: boolean;
  createdAt: string;
  updatedAt: string;
};

let csrfToken: string | null = null;
export function setCsrfToken(value: string | null) { csrfToken = value; }

export async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  if (csrfToken && !['GET', 'HEAD', 'OPTIONS'].includes((options.method ?? 'GET').toUpperCase())) headers.set('x-csrf-token', csrfToken);
  const response = await fetch(url, { ...options, headers, credentials: 'same-origin' });
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body as T;
}

export const apiPost = <T>(url: string, body?: unknown) => api<T>(url, {
  method: 'POST',
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export const apiPatch = <T>(url: string, body: unknown) => api<T>(url, { method: 'PATCH', body: JSON.stringify(body) });

export function uploadFile<T>(url: string, form: FormData, onProgress: (loaded: number, total: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', url);
    request.withCredentials = true;
    if (csrfToken) request.setRequestHeader('x-csrf-token', csrfToken);
    request.upload.onprogress = (event) => { if (event.lengthComputable) onProgress(event.loaded, event.total); };
    request.onerror = () => reject(new Error('Upload connection failed'));
    request.onabort = () => reject(new Error('Upload was canceled'));
    request.ontimeout = () => reject(new Error('Upload timed out; select the file again to resume'));
    request.timeout = 120_000;
    request.onload = () => {
      try {
        const body = request.responseText ? JSON.parse(request.responseText) as { error?: string } : {};
        if (request.status < 200 || request.status >= 300) reject(new Error(body.error ?? `Upload failed (${request.status})`));
        else resolve(body as T);
      } catch {
        reject(new Error('The server returned an invalid upload response'));
      }
    };
    request.send(form);
  });
}

export async function uploadInChunks(siteId: string, relativePath: string, file: File, chunkSize: number, uploadId: string, onProgress: (percent: number) => void) {
  const endpoint = `/api/websites/${siteId}/files/upload/${uploadId}`;
  let offset = 0;
  try {
    const status = await api<{ path: string; receivedBytes: number; totalBytes: number }>(endpoint);
    if (status.path !== relativePath || status.totalBytes !== file.size) throw new Error('The saved upload does not match the selected file');
    offset = status.receivedBytes;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('Upload session not found')) throw error;
  }
  onProgress(file.size === 0 ? 0 : Math.floor((offset / file.size) * 100));
  while (offset < file.size || file.size === 0) {
    const start = offset;
    const end = Math.min(file.size, start + chunkSize);
    const form = new FormData();
    form.set('uploadId', uploadId);
    form.set('path', relativePath);
    form.set('offset', String(start));
    form.set('total', String(file.size));
    form.set('chunk', file.slice(start, end), file.name);
    let result: { receivedBytes: number; complete: boolean };
    try {
      result = await uploadFile<{ receivedBytes: number; complete: boolean }>(`/api/websites/${siteId}/files/upload/chunk`, form, (loaded, total) => {
        if (total > 0) {
          const chunkProgress = Math.min(end - start, (loaded / total) * (end - start));
          onProgress(Math.floor(((start + chunkProgress) / Math.max(1, file.size)) * 100));
        }
      });
    } catch (error) {
      const status = await api<{ path: string; receivedBytes: number; totalBytes: number }>(endpoint).catch(() => undefined);
      if (!status || status.path !== relativePath || status.totalBytes !== file.size || status.receivedBytes <= start) throw error;
      offset = status.receivedBytes;
      onProgress(Math.floor((offset / Math.max(1, file.size)) * 100));
      continue;
    }
    if (result.receivedBytes < start || result.receivedBytes > file.size) throw new Error('The server returned an invalid upload offset');
    offset = result.receivedBytes;
    onProgress(result.complete ? 100 : Math.floor((offset / Math.max(1, file.size)) * 100));
    if (result.complete) return;
    if (offset <= start) throw new Error('The upload did not advance');
  }
}
