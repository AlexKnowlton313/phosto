export interface AppConfig {
  userPoolId: string;
  userPoolClientId: string;
  domain: string;
}

export interface PhotoView {
  photoId: string;
  basename: string;
  takenAt: string;
  /** When the photo entered the library — how a pending one is told from a stuck one. */
  uploadedAt: string;
  /** Set only on a photo in the trash. Absent everywhere else, so it doubles as
   * "is this in the bin". */
  deletedAt?: string;
  /** Picked out by the owner, and when. Admin payloads only — a share viewer is
   * never told which photos are favourites. Absent means it is not one. */
  favoritedAt?: string;
  /** Bytes of the original and the RAW, whichever exist. Admin payloads only. */
  sizes?: number[];
  ready: boolean;
  hasRaw: boolean;
  canDownload: boolean;
  camera?: string;
  lens?: string;
  iso?: number;
  aperture?: string;
  shutter?: string;
  focalLength?: string;
  /**
   * Relative for the admin, whose signed cookie covers `f/*`; absolute and signed
   * for a share viewer, who holds no cookie and is granted each object on its own.
   * Nothing here needs to know which — both go straight into `<img src>`.
   */
  urls: { thumb: string; large: string };
}

export interface FolderView {
  folderId: string;
  name: string;
  createdAt: string;
  photoCount: number;
  /** Derivative key is `f/<coverPhotoId>/thumb.webp` — no API field needed. */
  coverPhotoId?: string;
  /**
   * Which end of the roll photo 01 is; absent means 'newest'. The share view gets
   * its photos already in this order — the admin applies it to the newest-first
   * list the API returns, so reading a roll costs no extra folder lookup.
   */
  sortOrder?: 'newest' | 'oldest';
  /** One paragraph about the roll. Shown on the share and as its og:description;
   * `''` clears it. Absent on All photos, which is not a folder. */
  note?: string;
}

/** Mirrors `NOTE_MAX` in the API, which truncates rather than refusing — this is
 * only so the field stops taking characters the server would drop. */
export const NOTE_MAX = 500;

/**
 * The "All photos" pseudo-roll. Not a folder on the server and never sent to one:
 * the sidebar renders it alongside the real rolls, and every handler that would
 * take a folderId checks for it first. A literal that `randomUUID()` cannot mint,
 * so it can never collide with a real roll's id.
 */
export const LIBRARY_ID = 'all';

/**
 * The "Trash" pseudo-roll, on the same terms as `LIBRARY_ID`: not a folder the
 * server knows, never sent to one, and a literal `randomUUID()` cannot mint.
 */
export const TRASH_ID = 'trash';

/**
 * The "Favourites" pseudo-roll, the third on the same terms. It is a filter over
 * the library rather than a folder — `favoritedAt` lives on the photograph — so
 * this id is never sent anywhere either.
 */
export const FAVORITES_ID = 'favorites';

/**
 * The "New roll…" option in a roll picker. A sentinel for the same reason as
 * `LIBRARY_ID`: `randomUUID()` cannot mint it, so it can never be a real roll's
 * id. Every picker that offers it does the same thing — prompt for a name,
 * `createFolder`, then attach to the id that comes back.
 */
export const NEW_ROLL = 'new';

/**
 * A live link as the list route returns it: `tokenHash` stripped and replaced by
 * its first 12 hex characters. There is no URL here and there never can be —
 * only the hash is stored.
 */
export interface ShareSummary {
  id: string;
  folderId: string;
  createdAt: string;
  /**
   * Unix seconds; also the DynamoDB TTL attribute. Not ISO, unlike createdAt.
   * Absent on a link that never expires.
   */
  expiresAt?: number;
  allowDownload: boolean;
  label?: string;
  /** Opens of the share page, not viewers: a reload counts again. */
  views?: number;
  lastViewedAt?: string;
}

export interface ShareView {
  folder: { name: string; photoCount: number; note?: string };
  permissions: { allowDownload: boolean };
  /** Unix seconds; absent on a link that never expires. */
  expiresAt?: number;
  photos: PhotoView[];
}

let cachedConfig: AppConfig | undefined;

/** Written into the bucket by CDK at deploy time, so the bundle stays generic. */
export async function loadConfig(): Promise<AppConfig> {
  if (!cachedConfig) {
    const res = await fetch('/config.json');
    if (!res.ok) throw new Error('Could not load app config');
    cachedConfig = (await res.json()) as AppConfig;
  }
  return cachedConfig;
}

/**
 * Resolved per request rather than bound once: the access token lives 8 hours and
 * a tab outlives it. `currentToken` reads local storage and only touches Cognito
 * when the token has actually expired, so this is a memory read on almost every
 * call and a silent refresh on the one that matters — which is why there is no
 * retry-on-401 anywhere.
 */
export type TokenSource = () => Promise<string | null>;

async function request<T>(
  path: string,
  init: RequestInit = {},
  token?: TokenSource,
): Promise<T> {
  const bearer = await token?.();
  const res = await fetch(path, {
    ...init,
    // Signed cookies are set by the API and read by CloudFront on image requests.
    credentials: 'include',
    headers: {
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...init.headers,
    },
  });

  if (res.status === 204) return undefined as T;

  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Status rides along so a caller can tell "gone" (404) from "try again".
    throw Object.assign(
      new Error((payload as { error?: string }).error ?? res.statusText),
      { status: res.status },
    );
  }
  return payload as T;
}

// ------------------------------------------------------------------ admin API

export const adminApi = (token: TokenSource) => ({
  startSession: () => request<{ ok: true }>('/api/session', { method: 'POST' }, token),

  /** Expires the signed image cookies. Cognito sign-out alone leaves them live. */
  endSession: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),

  listFolders: () => request<{ folders: FolderView[] }>('/api/folders', {}, token),

  createFolder: (name: string) =>
    request<FolderView>(
      '/api/folders',
      { method: 'POST', body: JSON.stringify({ name }) },
      token,
    ),

  updateFolder: (folderId: string, patch: Partial<FolderView>) =>
    request<FolderView>(
      `/api/folders/${folderId}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      token,
    ),

  /**
   * Drops the roll and its share links. Never refuses, and never loses a photo —
   * a folder holds pointers, so the photos stay in the library.
   */
  deleteFolder: (folderId: string) =>
    request<void>(`/api/folders/${folderId}`, { method: 'DELETE' }, token),

  listPhotos: (folderId: string) =>
    request<{ photos: PhotoView[] }>(`/api/folders/${folderId}/photos`, {}, token),

  /** Every photo, in no roll in particular. Backs the All photos view. */
  listLibrary: () => request<{ photos: PhotoView[] }>('/api/photos', {}, token),

  /**
   * Photos land in the library, in no roll. Filing them is `attachPhotos`.
   *
   * `noPreview` names the files that will be stored without one — a RAW with no
   * JPEG sibling in a format derive cannot extract a preview from. They upload
   * fine and download fine; they just never get a thumbnail.
   */
  requestUploads: (files: File[]) =>
    request<{
      uploads: Array<{ filename: string; url: string; photoId: string }>;
      noPreview: string[];
    }>(
      '/api/uploads',
      {
        method: 'POST',
        body: JSON.stringify({
          files: files.map((f) => ({
            filename: f.name,
            size: f.size,
            lastModified: f.lastModified,
          })),
        }),
      },
      token,
    ),

  /**
   * Puts the photograph in the trash, out of every roll at once. Nothing is
   * destroyed: the bytes stay put and `restorePhoto` puts the photo back in the
   * rolls it was in. Taking a photo out of one roll is still `detachPhotos`.
   */
  trashPhoto: (photoId: string) =>
    request<void>(`/api/photos/${photoId}`, { method: 'DELETE' }, token),

  restorePhoto: (photoId: string) =>
    request<void>(`/api/photos/${photoId}/restore`, { method: 'POST' }, token),

  /**
   * What is in the bin, most recently thrown away first, and what it is costing.
   * `bytes` counts originals and RAWs — the sizes the record holds — so it is
   * the number the storage bill is actually made of.
   */
  listTrash: () =>
    request<{ photos: PhotoView[]; bytes: number }>('/api/trash', {}, token),

  /**
   * Destroys the photograph. The only call here that can lose an image, and it
   * only reaches a photo already in the trash.
   */
  purgePhoto: (photoId: string) =>
    request<void>(`/api/trash/${photoId}`, { method: 'DELETE' }, token),

  /**
   * Membership, both directions. No batch cap and no S3 work behind either — the
   * photo never moves, only the pointers at it. `already` reports the no-ops so
   * the UI can say "3 were already in this roll" instead of claiming it added them.
   */
  attachPhotos: (folderId: string, photoIds: string[]) =>
    request<MembershipResult>(
      `/api/folders/${folderId}/photos`,
      { method: 'PUT', body: JSON.stringify({ photoIds }) },
      token,
    ),

  detachPhotos: (folderId: string, photoIds: string[]) =>
    request<MembershipResult>(
      `/api/folders/${folderId}/photos`,
      { method: 'DELETE', body: JSON.stringify({ photoIds }) },
      token,
    ),

  /**
   * How many of these photos each roll already holds, keyed by folder id. Rolls
   * holding none are absent. Feeds the "already there" note in the roll picker;
   * re-adding is a no-op either way.
   */
  photoMemberships: (photoIds: string[]) =>
    request<{ counts: Record<string, number> }>(
      '/api/photos/memberships',
      { method: 'POST', body: JSON.stringify({ photoIds }) },
      token,
    ),

  /**
   * Which rolls each photo is in, keyed by photo id. A photo in no roll is
   * absent rather than present with an empty list — that absence is exactly what
   * *Unfiled* filters on, so read it as `memberships[id] ?? []`.
   */
  listMemberships: () =>
    request<{ memberships: Record<string, string[]> }>('/api/memberships', {}, token),

  /**
   * Runs derive again for one photo. Returns as soon as S3 has the copy — the
   * derivatives land seconds later, so the caller polls rather than waits.
   */
  develop: (photoId: string) =>
    request<{ ok: true }>(`/api/photos/${photoId}/develop`, { method: 'POST' }, token),

  /** Hearts a photo or unhearts it. One field on the photograph — no roll, no
   * membership, and nothing to keep in step with a count. */
  setFavorite: (photoId: string, on: boolean) =>
    request<void>(
      `/api/photos/${photoId}/favorite`,
      { method: on ? 'POST' : 'DELETE' },
      token,
    ),

  download: (photoId: string, kind: 'original' | 'raw') =>
    request<DownloadTarget>(
      `/api/photos/${photoId}/${kind}`,
      { method: 'POST' },
      token,
    ),

  /** The URL comes back exactly once — only the token's hash is persisted. */
  createShare: (
    folderId: string,
    /** `expiresInDays: 0` is a link with no expiry — only revoking ends it. */
    options: { expiresInDays: number; allowDownload: boolean; label?: string },
  ) =>
    request<{ url: string; expiresInDays: number }>(
      `/api/folders/${folderId}/shares`,
      { method: 'POST', body: JSON.stringify(options) },
      token,
    ),

  /** Includes expired shares: TTL deletion lags, and the query does not filter. */
  listShares: (folderId: string) =>
    request<{ shares: ShareSummary[] }>(`/api/folders/${folderId}/shares`, {}, token),

  /** `id` is the 12-hex prefix from `listShares`; the route resolves it by prefix. */
  revokeShare: (folderId: string, id: string) =>
    request<void>(`/api/folders/${folderId}/shares/${id}`, { method: 'DELETE' }, token),
});

/** The bound admin client, for the views that take one as a prop. */
export type AdminApi = ReturnType<typeof adminApi>;

// ----------------------------------------------------------------- public API

/**
 * The homepage's favourites: a signed thumbnail per photo and nothing else — no
 * basename, no EXIF, no download. The URLs are good for 12 hours, so a tab left
 * open overnight needs a reload before the pictures come back.
 */
export const loadFavorites = () =>
  request<{ photos: Array<{ photoId: string; thumb: string; large: string }> }>(
    '/api/favorites',
  );

/**
 * Share links this browser has opened, so the homepage can offer them again.
 * Device-local on purpose: it holds the same plaintext token the browser
 * history already does, and every click still goes through `openShare`, so
 * expiry and revocation are enforced there, not here. The name is a snapshot
 * from the last open — refreshed each time, stale after a rename until then.
 */
export interface SavedShare {
  token: string;
  name: string;
  expiresAt?: number;
}

const SAVED_KEY = 'phosto.shares';

export function savedShares(): SavedShare[] {
  try {
    const all = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]') as SavedShare[];
    const now = Date.now() / 1000;
    const live = all.filter((s) => s.expiresAt === undefined || s.expiresAt > now);
    if (live.length !== all.length) writeSaved(live);
    return live;
  } catch {
    // Storage disabled or the value mangled: forgetting is the safe failure.
    return [];
  }
}

function writeSaved(shares: SavedShare[]) {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(shares));
  } catch {
    // Private mode or quota — the share page works without it.
  }
}

/** Most recent first, one entry per token. */
export function rememberShare(share: SavedShare) {
  writeSaved([share, ...savedShares().filter((s) => s.token !== share.token)]);
}

export function forgetShare(token: string) {
  writeSaved(savedShares().filter((s) => s.token !== token));
}

export const shareApi = {
  open: (shareToken: string) => request<ShareView>(`/api/share/${shareToken}`),

  /** JPEGs only — a share has no RAW route to call. */
  download: (shareToken: string, photoId: string) =>
    request<DownloadTarget>(`/api/share/${shareToken}/photos/${photoId}/original`, {
      method: 'POST',
    }),
};

export interface MembershipResult {
  changed: string[];
  /** Already in the roll (or already out of it) — a no-op, not a failure. */
  already: string[];
  failed: Array<{ photoId: string; message: string }>;
}

export interface DownloadTarget {
  url: string;
  filename: string;
}

/**
 * Saves a signed object URL under its original filename.
 *
 * The URL is signed bare — no `response-content-disposition`, because that
 * parameter is part of the signed resource and CloudFront strips it before S3
 * anyway (see `signObjectUrl`). `download` supplies the name instead, which the
 * browser honors only because the objects are served from this same origin.
 */
export function saveAs({ url, filename }: DownloadTarget) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * Downloads a selection one photo at a time, reporting progress and carrying on
 * past a failure.
 *
 * Sequential with a 150ms gap because browsers silently drop a burst of
 * programmatic downloads — this is a loop and not `Promise.all` on purpose. Each
 * URL is signed immediately before its download: DOWNLOAD_TTL is five minutes
 * and a long batch would outlive URLs minted up front.
 *
 * It does not stop at the first error: a transient failure on photo 12 should not
 * abandon 13 through 40, and an expired link reads plainly enough in the summary
 * (`Downloaded 0 of 40`). Returns the ids that did not land so the caller can narrow the
 * selection to them; pressing the button again retries exactly those.
 */
export async function downloadEach(
  photos: PhotoView[],
  sign: (photo: PhotoView) => Promise<DownloadTarget>,
  onProgress: (message: string) => void,
): Promise<{ failed: string[]; note: string }> {
  const failed: PhotoView[] = [];

  for (const [i, photo] of photos.entries()) {
    onProgress(`Downloading ${i + 1} of ${photos.length}…`);
    try {
      saveAs(await sign(photo));
    } catch {
      failed.push(photo);
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  // Failures are named, not counted: the caller keeps them selected, so the
  // names are what say which photos the button is about to retry.
  const names = failed.map((p) => p.basename).join(', ');
  return {
    failed: failed.map((p) => p.photoId),
    note:
      `Downloaded ${photos.length - failed.length} of ${photos.length}` +
      (failed.length ? ` — ${names} failed` : ''),
  };
}

/** Uploads one file to its presigned URL, reporting 0..1 progress. */
export function uploadFile(
  url: string,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // XHR rather than fetch: fetch still has no upload progress events, and a
    // 30MB RAF with no feedback looks like a hang.
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');

    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    xhr.addEventListener('load', () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Upload failed for ${file.name} (${xhr.status})`)),
    );
    xhr.addEventListener('error', () =>
      reject(new Error(`Upload failed for ${file.name}`)),
    );
    xhr.send(file);
  });
}
