import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  CopyObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl as presignS3 } from '@aws-sdk/s3-request-presigner';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import * as db from '../shared/db.js';
import {
  basenameOf,
  derivedKey,
  extensionOf,
  isImageExt,
  isRaf,
  isRawExt,
  originalKey,
  PREFIX_DERIVED,
  rawKey,
} from '../shared/keys.js';
import {
  clearCookieHeaders,
  cookieHeaders,
  signDerivativeCookies,
  signObjectUrl,
} from '../shared/signing.js';
import { invalidate } from '../shared/invalidate.js';
import {
  DERIVATIVE_SIZES,
  type Folder,
  type Photo,
} from '../shared/types.js';

const s3 = new S3Client({});
const BUCKET = process.env.BUCKET_NAME!;
const DOMAIN = process.env.DOMAIN_NAME!;

const SESSION_TTL = 60 * 60 * 8; // admin cookies, matches the Cognito token life
const SHARE_TTL = 60 * 60 * 12; // signed URLs for shares and the homepage; the share itself expires separately
const DOWNLOAD_TTL = 60 * 5; // one-off signed URLs for originals and RAWs
const UPLOAD_TTL = 60 * 60; // presigned PUT, generous enough for a 30MB RAF

const NOTE_MAX = 500; // a roll's note; a paragraph, not an essay
const OG_DESCRIPTION_MAX = 200; // where every unfurler cuts anyway

const verifier = CognitoJwtVerifier.create({
  userPoolId: process.env.USER_POOL_ID!,
  tokenUse: 'access',
  clientId: process.env.USER_POOL_CLIENT_ID!,
});

// ----------------------------------------------------------------- http helpers

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const json = (
  status: number,
  body: unknown,
  cookies?: string[],
): APIGatewayProxyStructuredResultV2 => ({
  statusCode: status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(body),
  ...(cookies ? { cookies } : {}),
});

function parseBody<T>(event: APIGatewayProxyEventV2): T {
  if (!event.body) return {} as T;
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, 'Body must be valid JSON');
  }
}

async function requireAdmin(event: APIGatewayProxyEventV2): Promise<void> {
  const header = event.headers.authorization ?? event.headers.Authorization;
  const token = header?.replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'Missing bearer token');
  try {
    await verifier.verify(token);
  } catch {
    throw new HttpError(401, 'Invalid or expired token');
  }
}

const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/** Photos sort newest-first by capture time, falling back to upload time. */
const byTakenAtDesc = (a: Photo, b: Photo) =>
  (b.takenAt ?? b.uploadedAt).localeCompare(a.takenAt ?? a.uploadedAt);

interface Presentation {
  allowDownload: boolean;
  allowRaw: boolean;
  /**
   * Whether derivative URLs need signing.
   *
   * The admin holds a cookie covering the whole `f/*` prefix, so its URLs stay
   * relative and cost nothing — signing a 200-photo grid on every page load would
   * be ~400 RSA operations for a credential the browser already has. A share
   * holds no cookie at all: photos are not under a folder prefix, so there
   * is no wildcard that names exactly this roll and each object is granted on its
   * own.
   */
  sign: boolean;
}

/**
 * What a viewer is allowed to see. Originals and RAWs are omitted entirely unless
 * the caller has the matching permission, so their keys never leak.
 */
async function presentPhoto(photo: Photo, opts: Presentation) {
  const names = Object.keys(DERIVATIVE_SIZES) as (keyof typeof DERIVATIVE_SIZES)[];

  // ponytail: signs thumb+large per photo, ~540ms for a 200-photo roll on a 1-vCPU
  // Lambda. Sign `large` on demand if that ever shows — at the cost of one Lambda
  // invocation per lightbox open, where this is one per share.
  const urls = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => {
        const key = derivedKey(photo.photoId, name);
        return [name, opts.sign ? await signObjectUrl(key, SHARE_TTL) : `/${key}`];
      }),
    ),
  );

  return {
    photoId: photo.photoId,
    basename: photo.basename,
    takenAt: photo.takenAt,
    // How long a photo has been waiting, which is the only way to tell "still
    // developing" from "never will". Not a capability like the keys below, so it
    // is not behind a permission — and a share only ever lists developed photos.
    uploadedAt: photo.uploadedAt,
    // Only ever set on a photo in the trash, and undefined drops out of the JSON
    // — so every other payload is unchanged and the trash sheet can say how long
    // a photo has been waiting to be emptied.
    deletedAt: photo.deletedAt,
    ready: Boolean(photo.derivedAt),
    hasRaw: opts.allowRaw && photo.hasRaw,
    canDownload: opts.allowDownload && Boolean(photo.originalExt),
    camera: photo.camera,
    lens: photo.lens,
    iso: photo.iso,
    aperture: photo.aperture,
    shutter: photo.shutter,
    focalLength: photo.focalLength,
    urls,
  };
}

/** The owner always has both permissions on their own library, and a cookie. */
const asAdmin = (photos: Photo[]) =>
  Promise.all(
    photos.sort(byTakenAtDesc).map(async (p) => ({
      ...(await presentPhoto(p, { allowDownload: true, allowRaw: true, sign: false })),
      // Added per caller rather than inside `presentPhoto`: the owner and a
      // share viewer get it (the sheet prints a favourite at 2x2), the trash
      // does not. The public homepage reads the flag on the server instead.
      favoritedAt: p.favoritedAt,
      // What the upload flow compares, with the name, to spot a repeated file.
      sizes: [p.originalBytes, p.rawBytes].filter((n) => n !== undefined),
    })),
  );

/**
 * The public homepage: every favourite, as a signed thumbnail and nothing else.
 *
 * No `presentPhoto` on purpose: no basename, EXIF, RAW flag or download route
 * to leak — the payload is exactly the pictures. `thumb` and `large` both,
 * because the wall prints some photos at twice the size and a 400px thumb
 * upscaled to fill one reads soft. Each URL is a capability for one object,
 * good for SHARE_TTL, which is the same grant a share viewer gets.
 *
 * `listLibrary` filters the trash, so a favourite thrown away stops appearing
 * here without anything clearing the flag: restoring it puts it back.
 *
 * ponytail: the whole LIB partition read per request, and two signatures per
 * favourite. Uncached and unauthenticated — put a short CloudFront cache on this
 * one path if crawlers ever make that hurt.
 */
async function listFavorites() {
  const photos = (await db.listLibrary())
    .filter((p) => p.favoritedAt && p.derivedAt)
    .sort(byTakenAtDesc);

  return json(200, {
    photos: await Promise.all(
      photos.map(async (photo) => ({
        photoId: photo.photoId,
        thumb: await signObjectUrl(derivedKey(photo.photoId, 'thumb'), SHARE_TTL),
        large: await signObjectUrl(derivedKey(photo.photoId, 'large'), SHARE_TTL),
      })),
    ),
  });
}

/**
 * Hearts a photo, or unhearts it. `getPhoto` rather than `getAnyPhoto`, so a
 * photo in the bin refuses like it refuses every other action.
 */
async function setFavorite(photoId: string, on: boolean) {
  if (!(await db.getPhoto(photoId))) throw new HttpError(404, 'Photo not found');
  await db.setFavorite(photoId, on);
  return json(204, {});
}

// -------------------------------------------------------------- admin handlers

async function createFolder(event: APIGatewayProxyEventV2) {
  const { name } = parseBody<{ name?: string }>(event);
  if (!name?.trim()) throw new HttpError(400, 'name is required');

  const now = new Date().toISOString();
  const folder: Folder = {
    folderId: randomUUID(),
    name: name.trim(),
    createdAt: now,
    updatedAt: now,
    photoCount: 0,
  };
  await db.putFolder(folder);
  return json(201, folder);
}

interface UploadRequestFile {
  filename: string;
  size?: number;
  lastModified?: number;
}

/**
 * Issues presigned PUT URLs for a batch of files.
 *
 * Files are grouped by basename first, so XT300024.JPG and XT300024.RAF become one
 * photo with two objects rather than two unrelated photos. That grouping is the
 * whole reason uploads are requested as a batch instead of one file at a time.
 *
 * Uploads land in the library and in no roll: a photo is owned by nobody, so
 * there is no folder in this path and no membership written. Filing a photo is
 * `PUT /api/folders/<id>/photos`, afterwards and separately.
 */
async function createUploads(event: APIGatewayProxyEventV2) {
  const { files } = parseBody<{ files?: UploadRequestFile[] }>(event);
  if (!files?.length) throw new HttpError(400, 'files[] is required');
  if (files.length > 200) throw new HttpError(400, 'Batch limited to 200 files');

  const groups = new Map<string, UploadRequestFile[]>();
  for (const file of files) {
    const base = basenameOf(file.filename);
    const ext = extensionOf(file.filename);
    if (!isImageExt(ext) && !isRawExt(ext)) {
      throw new HttpError(400, `Unsupported file type: ${file.filename}`);
    }
    groups.set(base, [...(groups.get(base) ?? []), file]);
  }

  const now = new Date().toISOString();
  const uploads: Array<{ filename: string; url: string; photoId: string }> = [];
  // Photos that are knowably preview-less before a byte moves: a RAW with no
  // JPEG sibling, in a format derive has no extractor for. Reported so the UI can
  // say so at upload time instead of leaving them at DEVELOPING forever.
  const noPreview: string[] = [];
  let created = 0;

  for (const [base, groupFiles] of groups) {
    const image = groupFiles.find((f) => isImageExt(extensionOf(f.filename)));
    const raw = groupFiles.find((f) => isRawExt(extensionOf(f.filename)));
    const photoId = randomUUID();

    if (raw && !image && !isRaf(extensionOf(raw.filename))) {
      noPreview.push(raw.filename);
    }

    const takenAt = groupFiles.find((f) => f.lastModified)?.lastModified;

    const photo: Photo = {
      photoId,
      basename: base,
      // Provisional. The derive Lambda overwrites this from EXIF when it can.
      takenAt: takenAt ? new Date(takenAt).toISOString() : now,
      uploadedAt: now,
      hasRaw: Boolean(raw),
      originalExt: image ? extensionOf(image.filename) : undefined,
      originalBytes: image?.size,
      rawExt: raw ? extensionOf(raw.filename) : undefined,
      rawBytes: raw?.size,
    };
    // Records before bytes: derive looks a photo up by the id in the key and
    // drops the event if there is no record, so an object landing first gets no
    // derivatives, permanently.
    await db.putPhoto(photo);
    created += 1;

    for (const file of groupFiles) {
      const ext = extensionOf(file.filename);
      const key = isRawExt(ext) ? rawKey(photoId, ext) : originalKey(photoId, ext);

      uploads.push({
        filename: file.filename,
        photoId,
        // No ContentType on the signed PUT: it would become part of the
        // signature, and the browser sends `file.type`, which is empty for a
        // .RAF — a mismatch S3 refuses. Nothing reads content-type back off
        // `orig/` or `raw/` anyway; downloads name themselves via `<a download>`.
        url: await presignS3(
          s3,
          new PutObjectCommand({ Bucket: BUCKET, Key: key }),
          { expiresIn: UPLOAD_TTL },
        ),
      });
    }
  }

  console.log('Uploads issued', { photos: created, objects: uploads.length });
  return json(200, { uploads, noPreview });
}

/**
 * Runs derive again for one photo, by copying its source object onto itself with
 * `MetadataDirective: 'REPLACE'` — the operational note's `aws s3 cp` as a route.
 * That re-fires the `orig/`/`raw/` notification; nothing here writes to the
 * record, because `derivedAt` belongs to derive.
 *
 * `bucket.grantReadWrite(apiFn)` already covers the copy, so there is no IAM
 * change. A source in Glacier Instant Retrieval comes back as STANDARD, and the
 * lifecycle rule moves it back.
 */
async function redevelop(photoId: string) {
  const photo = await db.getPhoto(photoId);
  if (!photo) throw new HttpError(404, 'Photo not found');

  // The same source derive would pick: the JPEG whenever there is one, and the
  // RAW only for a RAW-only photo — derive skips the RAW pass otherwise.
  const key = photo.originalExt
    ? originalKey(photoId, photo.originalExt)
    : photo.rawExt
      ? rawKey(photoId, photo.rawExt)
      : null;
  if (!key) throw new HttpError(409, 'This photo has no source object');

  await s3.send(
    new CopyObjectCommand({
      Bucket: BUCKET,
      Key: key,
      CopySource: `${BUCKET}/${key}`,
      // A copy onto itself is refused without this — and it is also what makes
      // S3 emit a fresh ObjectCreated event.
      MetadataDirective: 'REPLACE',
    }),
  );

  console.log('Re-derive triggered', { photoId, key });
  // Accepted, not done: derive runs on the notification, seconds later.
  return json(202, { ok: true });
}

/**
 * The share page and its og:image come out of this Lambda and are cached at the
 * edge for `PREVIEW_TTL` with no cookie involved. A cover that has just stopped
 * being viewable — detached from the roll, or deleted — keeps unfurling at 2400px
 * until that expires, through a route that never looks at the photo record.
 *
 * `/s/*` rather than the two exact URLs: the path carries the plaintext token
 * and only its SHA-256 is stored, so they cannot be reconstructed. CloudFront
 * bills a wildcard as one path either way.
 */
const invalidatePreviews = () => invalidate(['/s/*']);

/** Every object a photo owns — what destroying it removes. */
const photoObjectKeys = (photo: Photo) => [
  ...Object.keys(DERIVATIVE_SIZES).map((name) =>
    derivedKey(photo.photoId, name as keyof typeof DERIVATIVE_SIZES),
  ),
  ...(photo.originalExt ? [originalKey(photo.photoId, photo.originalExt)] : []),
  ...(photo.rawExt ? [rawKey(photo.photoId, photo.rawExt)] : []),
];

/**
 * Removes objects and drops them from the edge, together, because they are the
 * same operation seen from two places.
 *
 * Two things every caller would otherwise have to get right.
 * `DeleteObjects` reports per-key failures in the *response* rather than by
 * throwing, so an unchecked partial delete returns success on a photo that is
 * still fully readable. And derivatives carry `immutable, max-age=1y`, so
 * removing the object at the origin does not stop a POP serving the copy it
 * already has to anyone holding a still-valid signed URL for it.
 *
 * Invalidation runs after the check, and is best-effort inside `invalidate`:
 * the bytes are the durable half, and failing a request that mostly succeeded
 * only makes the operator retry a delete that already happened.
 *
 * Only the derivative keys are invalidated, collapsed to one wildcard per photo
 * directory. Originals and RAWs are left out because they are reached by a
 * five-minute signed URL minted for someone already authorised, so a POP copy
 * is not the leak — and `f/<photo>/*` costs one path against CloudFront's
 * 1000-a-month free allowance where the keys under it would cost one each.
 */
async function deleteObjects(keys: string[]) {
  const res = await s3.send(
    new DeleteObjectsCommand({
      Bucket: BUCKET,
      Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
    }),
  );
  if (res.Errors?.length) {
    throw new HttpError(500, `Could not remove ${res.Errors.length} object(s); retry`);
  }

  const dirs = new Set(
    keys
      .filter((key) => key.startsWith(PREFIX_DERIVED))
      .map((key) => `/${key.replace(/[^/]+$/, '')}*`),
  );
  await invalidate([...dirs]);
}

/**
 * Puts a photograph in the trash — every folder loses it at once, and nothing is
 * destroyed.
 *
 * This is `DELETE /api/photos/<id>`. It touches S3 not at all: the
 * bytes stay exactly where they are, which is what makes Restore a record edit
 * rather than an exercise in bucket versioning, and what lets the trash render
 * as an actual contact sheet instead of a list of filenames.
 *
 * The price, and it is the whole price: a signed derivative URL minted before
 * the photo was trashed keeps resolving until it expires (`SHARE_TTL`, 12h),
 * where destroying the photograph outright 404s it at once. Only a viewer who
 * already had the share open holds one — the share itself stops listing the
 * photo the moment its membership is unpicked, and `shareDownload` re-checks
 * membership per request, so no *new* URL can be minted for it. Emptying the
 * trash is the sweep that does 404, and it is `purgePhoto` below.
 *
 * `db.trashPhoto` unpicks the memberships first, decrementing each roll's count
 * and dropping any cover that named this photo, so nothing is left listing it.
 */
async function trashPhoto(photoId: string) {
  const photo = await db.getPhoto(photoId);
  if (!photo) throw new HttpError(404, 'Photo not found');

  // Covers are streamed cookie-free through `/s/<token>/og.webp` and edge-cached,
  // so clearing the record is not enough on its own. `db.trashPhoto` clears the
  // field as it detaches, but only an invalidation stops the preview unfurling in
  // the meantime — so ask before, and act after it has actually gone.
  const memberships = await db.listPhotoMemberships(photoId);
  const folders = await Promise.all(
    memberships.map((m) => db.getFolder(m.folderId)),
  );
  const wasCover = folders.some((f) => f?.coverPhotoId === photoId);

  await db.trashPhoto(photoId);
  if (wasCover) await invalidatePreviews();

  return json(204, {});
}

/** The trashed record, or a 404 — what both trash-only routes open with. */
async function trashedPhoto(photoId: string): Promise<Photo> {
  const photo = await db.getAnyPhoto(photoId);
  if (!photo?.deletedAt) throw new HttpError(404, 'Not in the trash');
  return photo;
}

/**
 * Takes a photo back out of the trash, into the library and into whichever of
 * its old rolls still exist.
 *
 * No S3 call and no invalidation. The derivatives were never removed, so there
 * is nothing to put back — and where a POP cached a 404 for one, CloudFront's
 * default negative TTL is ten seconds and no custom `errorResponses` change it.
 */
async function restorePhoto(photoId: string) {
  const photo = await trashedPhoto(photoId);
  await db.restorePhoto(photo);

  console.log('Photo restored', { photoId, wasIn: photo.wasIn });
  return json(204, {});
}

/**
 * Destroys the photograph. The only route in the API that can lose an image, and
 * it can only reach one that has already been thrown away.
 *
 * `deleteObjects` with its `Errors` check and its collapsed `/f/<photo>/*`
 * invalidation, then the row. No cover check: the memberships went when the photo was trashed, which is also why
 * `db.deletePhoto` finds none left to unpick.
 */
async function purgePhoto(photoId: string) {
  const photo = await trashedPhoto(photoId);

  await deleteObjects(photoObjectKeys(photo));
  await db.deletePhoto(photoId);

  console.log('Photo destroyed', { photoId, basename: photo.basename });
  return json(204, {});
}

/**
 * What is in the bin, most recently thrown away first — the question here is
 * "what did I just delete", not "what was this roll".
 *
 * Presented with no download permissions at all. The bytes are still there and
 * a URL would work, but a photo in the trash is not a photo you download; that
 * is the same answer `getPhoto` gives the download route. Derivatives stay
 * relative and unsigned like any admin payload, so the sheet renders normally.
 */
async function listTrash() {
  const photos = await db.listTrash();
  photos.sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''));

  return json(200, {
    photos: await Promise.all(
      photos.map((p) =>
        presentPhoto(p, { allowDownload: false, allowRaw: false, sign: false }),
      ),
    ),
    // What the bin is costing, so it is a number on the screen rather than a
    // line item found later. Derivatives are ~0.3MB a photo and left out: these
    // two are the sizes the record actually holds.
    bytes: photos.reduce((n, p) => n + (p.originalBytes ?? 0) + (p.rawBytes ?? 0), 0),
  });
}

/**
 * Puts photos into a roll, or takes them out. One transaction each, and no S3
 * work at all, so there is no ordering rule and no batch cap — the photo never
 * moves, only the pointers at it.
 *
 * Whole batch, one report: a 404 on photo 12 would hide the thirty that worked.
 * `already` counts the no-ops so the client can say "3 were already in this roll"
 * rather than claim it added them.
 */
async function setMembership(
  event: APIGatewayProxyEventV2,
  folderId: string,
  attach: boolean,
) {
  const { photoIds } = parseBody<{ photoIds?: string[] }>(event);
  if (!Array.isArray(photoIds) || !photoIds.length) {
    throw new HttpError(400, 'photoIds[] is required');
  }

  const folder = await db.getFolder(folderId);
  if (!folder) throw new HttpError(404, 'Folder not found');

  const changed: string[] = [];
  const already: string[] = [];
  const failed: Array<{ photoId: string; message: string }> = [];

  for (const photoId of new Set(photoIds)) {
    try {
      if (attach) {
        const photo = await db.getPhoto(photoId);
        if (!photo) throw new HttpError(404, 'Photo not found');
        (await db.attachPhoto(folderId, photo) ? changed : already).push(photoId);
      } else {
        (await db.detachPhoto(folder, photoId) ? changed : already).push(photoId);
      }
    } catch (err) {
      console.error('Membership change failed', { photoId, folderId, attach, err });
      failed.push({ photoId, message: (err as Error).message });
    }
  }

  console.log('Membership changed', { folderId, attach, changed, already, failed });
  return json(200, { changed, already, failed });
}

/**
 * How many of these photos each roll already holds, so "Add to roll…" can say
 * so before the click rather than reporting it afterwards. Re-adding is a
 * harmless no-op — `attachPhoto`'s condition refuses the duplicate and the
 * count is bumped in the same transaction, so nothing drifts — but a picker
 * that cannot say "12 of 12 already there" makes the user find out by trying.
 *
 * Queried per photo, not per folder: a membership hangs off the *photo's*
 * partition, so this is one small query each and it scales with the selection
 * the user made rather than with every roll in the library. Rolls holding none
 * of them are simply absent.
 */
async function photoMemberships(event: APIGatewayProxyEventV2) {
  const { photoIds } = parseBody<{ photoIds?: string[] }>(event);
  if (!Array.isArray(photoIds) || !photoIds.length) {
    throw new HttpError(400, 'photoIds[] is required');
  }

  const counts: Record<string, number> = {};
  // ponytail: serial, one query per photo. 200 photos is ~1s inside a 15s
  // budget; chunk with Promise.all if the cap ever rises.
  for (const photoId of new Set(photoIds)) {
    for (const { folderId } of await db.listPhotoMemberships(photoId)) {
      counts[folderId] = (counts[folderId] ?? 0) + 1;
    }
  }

  return json(200, { counts });
}

/**
 * Which rolls every photo is in, keyed by photo id. A photo in no roll is simply
 * absent, and that absence is the only way to ask the question the data model
 * creates: which photos are unfiled.
 *
 * The library payload cannot carry this. Membership hangs off the *photo's*
 * partition under a `FOLDER#` sort key, while `listLibrary` reads the `LIB` gsi1
 * partition, which holds META items only.
 *
 * Fanned out over folders, not photos — N queries for N rolls. `photoMemberships`
 * above is the other axis and is the wrong one here: it would be one query per
 * photo.
 *
 * ponytail: N small queries per All-photos load. The upgrade is a `folders` set
 * denormalised onto the photo record inside the attach/detach transactions —
 * take it only if the roll count makes this hurt, and note that `deleteFolder`
 * drops memberships outside those transactions, so its cascade would have to
 * maintain the set too.
 */
async function allMemberships() {
  const folders = await db.listFolders();
  const memberships: Record<string, string[]> = {};

  // Concurrent, but each fold runs synchronously after its own await, so no two
  // interleave on the shared object.
  await Promise.all(
    folders.map(async ({ folderId }) => {
      for (const { photoId } of await db.listFolderMemberships(folderId)) {
        (memberships[photoId] ??= []).push(folderId);
      }
    }),
  );

  return json(200, { memberships });
}

async function createShare(event: APIGatewayProxyEventV2, folderId: string) {
  const folder = await db.getFolder(folderId);
  if (!folder) throw new HttpError(404, 'Folder not found');

  const body = parseBody<{
    expiresInDays?: number;
    allowDownload?: boolean;
    label?: string;
  }>(event);

  // 0 means never: the item goes in with no `expiresAt`, which is both "no TTL"
  // and "no expiry check". Revoking is then the only way it ever stops working.
  const days =
    body.expiresInDays === 0 ? 0 : Math.min(Math.max(body.expiresInDays ?? 30, 1), 365);

  // 32 bytes of entropy, base64url. This value is returned exactly once and only
  // its hash is persisted, so a leaked table does not yield working links.
  const token = randomBytes(32).toString('base64url');
  const now = new Date();

  await db.putShare({
    tokenHash: hashToken(token),
    folderId,
    createdAt: now.toISOString(),
    expiresAt: days ? Math.floor(now.getTime() / 1000) + days * 86400 : undefined,
    allowDownload: body.allowDownload ?? false,
    label: body.label,
  });

  return json(201, {
    url: `https://${DOMAIN}/s/${token}`,
    expiresInDays: days,
    allowDownload: body.allowDownload ?? false,
  });
}

// -------------------------------------------------------------- share handlers

async function openShare(token: string) {
  const share = await db.getShare(hashToken(token));
  if (!share) throw new HttpError(404, 'This link has expired or does not exist');

  const folder = await db.getFolder(share.folderId);
  if (!folder) throw new HttpError(404, 'This link has expired or does not exist');

  // Counted here and nowhere else. `GET /s/<token>` and the og.webp beside it are
  // what a chat client prefetches to unfurl a link, so counting those would show
  // opens for a message nobody clicked. This route is the viewer fetching photos.
  // Awaited, not fired and forgotten: Lambda freezes the container at response.
  await db.recordShareView(share.tokenHash);

  // Undeveloped photos are left out. `photoCount` below reads off the filtered
  // list, which is why the share's count is right for free.
  const photos = (await db.listPhotos(share.folderId))
    .filter((p) => p.derivedAt)
    .sort(byTakenAtDesc);

  // Photo 01 is the first exposure when the roll says so. Reversing the sorted
  // list is the ascending sort, ties included, for one line.
  if (folder.sortOrder === 'oldest') photos.reverse();

  // No cookie. A photo sits under no folder prefix, so there is no wildcard that
  // names this roll and nothing else — each derivative is granted on its own.
  // The trade: detaching a photo revokes nothing already issued. Those URLs stop
  // working when they expire, not before.
  return json(200, {
    folder: { name: folder.name, photoCount: photos.length, note: folder.note },
    permissions: { allowDownload: share.allowDownload },
    // Unix seconds, absent on a link that never expires. The viewer's browser
    // keeps it so the homepage can drop the link without asking the server.
    expiresAt: share.expiresAt,
    // Shares are JPEG-only, always: RAW never leaves the owner's own view.
    // `favoritedAt` rides along so the viewer's sheet enlarges the same photos
    // the owner's does. Which photos are favourites is already public: they
    // are the homepage.
    photos: await Promise.all(
      photos.map(async (p) => ({
        ...(await presentPhoto(p, {
          allowDownload: share.allowDownload,
          allowRaw: false,
          sign: true,
        })),
        favoritedAt: p.favoritedAt,
      })),
    ),
  });
}

/**
 * Mints a single-object download URL for the original JPEG. There is no RAW
 * counterpart — the route below only matches `original`, so a share has no path
 * to the `raw/` prefix at all.
 */
async function shareDownload(token: string, photoId: string) {
  const share = await db.getShare(hashToken(token));
  if (!share) throw new HttpError(404, 'This link has expired or does not exist');

  if (!share.allowDownload) throw new HttpError(403, 'Download not allowed');

  // Membership is checked here rather than inferred from the photo, because the
  // photo does not know which rolls it is in. Without this a share could name
  // any photoId in the library and get an original back.
  const inFolder = (await db.listPhotoMemberships(photoId)).some(
    (m) => m.folderId === share.folderId,
  );
  const photo = inFolder ? await db.getPhoto(photoId) : null;
  // The same 404 as a missing photo, deliberately: a share must not be able to
  // tell "in someone else's roll" from "never existed".
  if (!photo) throw new HttpError(404, 'Photo not found');

  return json(200, await downloadPayload(photo, false));
}

async function downloadPayload(photo: Photo, wantRaw: boolean) {
  const ext = wantRaw ? photo.rawExt : photo.originalExt;
  if (!ext) throw new HttpError(404, wantRaw ? 'No RAW for this photo' : 'No original');

  const key = wantRaw
    ? rawKey(photo.photoId, ext)
    : originalKey(photo.photoId, ext);

  return {
    url: await signObjectUrl(key, DOWNLOAD_TTL),
    // The signed URL is a bare object URL, so the name the browser saves under
    // comes from here rather than from a Content-Disposition override.
    filename: `${photo.basename}.${ext}`,
  };
}

// -------------------------------------------------------------- link previews

/*
 * `/s/*` is served by this Lambda rather than from the bucket, so a share link
 * unfurls with the folder's name and cover instead of the generic static title.
 * A crawler does not run JavaScript, so the tags have to be in the HTML it gets.
 *
 * The cover is streamed through `/s/<token>/og.webp` rather than copied to a
 * public prefix. That keeps `f/` reachable only with a signed cookie, keeps the
 * plaintext token out of every durable store but this request, and lets the
 * preview die with the share instead of outliving it as an orphaned object.
 */

/** Cached at the edge, so a revoked share stops unfurling within five minutes. */
const PREVIEW_TTL = 300;

const escapeAttr = (value: string) =>
  value.replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!,
  );

/** The share's folder, or null if the link is expired, revoked or bogus. */
async function previewFolder(token: string): Promise<Folder | null> {
  const share = await db.getShare(hashToken(token));
  return share ? await db.getFolder(share.folderId) : null;
}

async function sharePage(token: string): Promise<APIGatewayProxyStructuredResultV2> {
  const folder = await previewFolder(token);

  const tags: string[] = ['<meta property="og:type" content="website">'];
  if (folder) {
    const url = `https://${DOMAIN}/s/${token}`;
    tags.push(
      `<meta property="og:title" content="${escapeAttr(folder.name)}">`,
      `<meta property="og:url" content="${url}">`,
      '<meta name="twitter:card" content="summary_large_image">',
      `<meta name="twitter:title" content="${escapeAttr(folder.name)}">`,
    );
    // Omitted rather than filled with a stand-in: an unfurler that gets no
    // description leaves the line out, which beats every share carrying the
    // same invented sentence.
    if (folder.note) {
      // Newlines are legal inside an attribute value but render as whatever the
      // unfurler feels like, so the paragraph is folded to one line here. The
      // share page itself keeps the breaks.
      const description = escapeAttr(
        folder.note.replace(/\s+/g, ' ').slice(0, OG_DESCRIPTION_MAX),
      );
      tags.push(
        `<meta property="og:description" content="${description}">`,
        `<meta name="twitter:description" content="${description}">`,
      );
    }
    if (folder.coverPhotoId) {
      tags.push(
        `<meta property="og:image" content="${url}/og.webp">`,
        `<meta name="twitter:image" content="${url}/og.webp">`,
      );
    }
  }

  // Read the deployed file rather than embedding one: vite hashes the asset
  // names, so an inlined copy would go stale on the next `npm run deploy`.
  const object = await s3.send(
    new GetObjectCommand({ Bucket: BUCKET, Key: 'index.html' }),
  );
  const html = await object.Body!.transformToString();

  return {
    statusCode: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': `public, max-age=${PREVIEW_TTL}`,
    },
    body: html.replace('</head>', `${tags.join('')}</head>`),
  };
}

async function shareCover(token: string): Promise<APIGatewayProxyStructuredResultV2> {
  const folder = await previewFolder(token);
  if (!folder?.coverPhotoId) throw new HttpError(404, 'No cover for this share');

  // `large`, not `thumb`. Apple's TN3156 wants an og:image at least 900px wide
  // and warns that the size it renders at varies by device: the 400px thumb is
  // enough for the small preview bubble in Messages on macOS but gets dropped by
  // the full-width card on iOS. `large` is 2400px; a webp that size lands well
  // under both Apple's 10 MB preview budget and the tighter real ceiling here,
  // which is Lambda's 6 MB response cap on the base64 body below.
  const object = await s3
    .send(
      new GetObjectCommand({
        Bucket: BUCKET,
        Key: derivedKey(folder.coverPhotoId, 'large'),
      }),
    )
    .catch(() => {
      // A cover whose photo was deleted. The roll list degrades the same way.
      throw new HttpError(404, 'No cover for this share');
    });

  return {
    statusCode: 200,
    headers: {
      'content-type': 'image/webp',
      'cache-control': `public, max-age=${PREVIEW_TTL}`,
    },
    body: Buffer.from(await object.Body!.transformToByteArray()).toString('base64'),
    isBase64Encoded: true,
  };
}

// ---------------------------------------------------------------------- router

const routes: Array<{
  method: string;
  pattern: RegExp;
  admin: boolean;
  handle: (
    event: APIGatewayProxyEventV2,
    params: string[],
  ) => Promise<APIGatewayProxyStructuredResultV2>;
}> = [
  // --- admin
  {
    method: 'POST',
    pattern: /^\/api\/session$/,
    admin: true,
    handle: async () => {
      const cookies = await signDerivativeCookies(SESSION_TTL);
      return json(200, { ok: true }, cookieHeaders(cookies, SESSION_TTL));
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/logout$/,
    admin: false,
    handle: async () => json(200, { ok: true }, clearCookieHeaders()),
  },
  {
    method: 'GET',
    pattern: /^\/api\/folders$/,
    admin: true,
    handle: async () => json(200, { folders: await db.listFolders() }),
  },
  {
    method: 'POST',
    pattern: /^\/api\/folders$/,
    admin: true,
    handle: (event) => createFolder(event),
  },
  {
    method: 'GET',
    pattern: /^\/api\/folders\/([\w-]+)$/,
    admin: true,
    handle: async (_e, [folderId]) => {
      const folder = await db.getFolder(folderId);
      if (!folder) throw new HttpError(404, 'Folder not found');
      return json(200, folder);
    },
  },
  {
    method: 'PATCH',
    pattern: /^\/api\/folders\/([\w-]+)$/,
    admin: true,
    handle: async (event, [folderId]) => {
      const patch = parseBody<Partial<Folder>>(event);
      // setExpression only skips `undefined`, so without this an empty or
      // whitespace name writes through and leaves a roll with no title at all.
      // createFolder has always refused one; this is the same rule on update.
      if (patch.name !== undefined && !patch.name?.trim()) {
        throw new HttpError(400, 'name cannot be empty');
      }
      // Written straight into the record, so it cannot be an arbitrary string.
      if (
        patch.sortOrder !== undefined &&
        patch.sortOrder !== 'newest' &&
        patch.sortOrder !== 'oldest'
      ) {
        throw new HttpError(400, 'sortOrder must be "newest" or "oldest"');
      }
      // `shareCover` streams the cover with no cookie at all, so a photo that is
      // not in this roll would be published at 2400px to anyone holding its share
      // URL — through a route that only ever looks at the folder record.
      if (patch.coverPhotoId !== undefined) {
        const inFolder = (await db.listPhotoMemberships(patch.coverPhotoId)).some(
          (m) => m.folderId === folderId,
        );
        if (!inFolder) throw new HttpError(404, 'Photo not found in this roll');
      }
      await db.updateFolder(folderId, {
        name: patch.name?.trim(),
        coverPhotoId: patch.coverPhotoId,
        sortOrder: patch.sortOrder,
        // Truncated rather than refused: it is one paragraph on a record, and a
        // 400 on a note that ran long is a worse answer than a shorter note.
        // Unlike `name`, an empty string writes through — that is the clear.
        note: patch.note?.trim().slice(0, NOTE_MAX),
      });
      return json(200, await db.getFolder(folderId));
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/folders\/([\w-]+)$/,
    admin: true,
    handle: async (_e, [folderId]) => {
      // No refusal, and nothing to check: a folder holds pointers. `deleteFolder`
      // drops them along with the roll's shares, and every photo stays in the
      // library.
      await db.deleteFolder(folderId);
      return json(204, {});
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/folders\/([\w-]+)\/photos$/,
    admin: true,
    handle: async (_e, [folderId]) =>
      json(200, { photos: await asAdmin(await db.listPhotos(folderId)) }),
  },
  {
    // Attach and detach. Not the same thing as destroying the photograph, which
    // is `DELETE /api/trash/<id>` and is the only route that can lose an image.
    method: 'PUT',
    pattern: /^\/api\/folders\/([\w-]+)\/photos$/,
    admin: true,
    handle: (event, [folderId]) => setMembership(event, folderId, true),
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/folders\/([\w-]+)\/photos$/,
    admin: true,
    handle: (event, [folderId]) => setMembership(event, folderId, false),
  },

  // --- the library
  {
    method: 'GET',
    pattern: /^\/api\/photos$/,
    admin: true,
    handle: async () => json(200, { photos: await asAdmin(await db.listLibrary()) }),
  },
  {
    // A read, but POSTed: the ids are the selection and there can be 200 of them.
    method: 'POST',
    pattern: /^\/api\/photos\/memberships$/,
    admin: true,
    handle: (event) => photoMemberships(event),
  },
  {
    // Every membership at once, folder-side. What All photos filters "unfiled"
    // on, and what tells the lightbox which rolls the open photo is in.
    method: 'GET',
    pattern: /^\/api\/memberships$/,
    admin: true,
    handle: () => allMemberships(),
  },
  {
    // Uploads go to the library, never to a roll — hence no folder id here.
    method: 'POST',
    pattern: /^\/api\/uploads$/,
    admin: true,
    handle: (event) => createUploads(event),
  },
  {
    // Trashes. Nothing here destroys a photograph — that is `DELETE
    // /api/trash/<id>`, which only reaches a photo this route has already
    // thrown away.
    method: 'DELETE',
    pattern: /^\/api\/photos\/([\w-]+)$/,
    admin: true,
    handle: (_e, [photoId]) => trashPhoto(photoId),
  },
  {
    method: 'POST',
    pattern: /^\/api\/photos\/([\w-]+)\/restore$/,
    admin: true,
    handle: (_e, [photoId]) => restorePhoto(photoId),
  },
  {
    method: 'POST',
    pattern: /^\/api\/photos\/([\w-]+)\/develop$/,
    admin: true,
    handle: (_e, [photoId]) => redevelop(photoId),
  },
  {
    method: 'POST',
    pattern: /^\/api\/photos\/([\w-]+)\/favorite$/,
    admin: true,
    handle: (_e, [photoId]) => setFavorite(photoId, true),
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/photos\/([\w-]+)\/favorite$/,
    admin: true,
    handle: (_e, [photoId]) => setFavorite(photoId, false),
  },

  {
    method: 'POST',
    pattern: /^\/api\/photos\/([\w-]+)\/(original|raw)$/,
    admin: true,
    handle: async (_e, [photoId, kind]) => {
      const photo = await db.getPhoto(photoId);
      if (!photo) throw new HttpError(404, 'Photo not found');
      return json(200, await downloadPayload(photo, kind === 'raw'));
    },
  },

  // --- the trash
  {
    method: 'GET',
    pattern: /^\/api\/trash$/,
    admin: true,
    handle: () => listTrash(),
  },
  {
    // The one route in the API that can lose a photograph.
    method: 'DELETE',
    pattern: /^\/api\/trash\/([\w-]+)$/,
    admin: true,
    handle: (_e, [photoId]) => purgePhoto(photoId),
  },
  {
    method: 'GET',
    pattern: /^\/api\/folders\/([\w-]+)\/shares$/,
    admin: true,
    handle: async (_e, [folderId]) => {
      const shares = await db.listSharesForFolder(folderId);
      // tokenHash is not secret, but there is no reason to hand it out either.
      return json(200, {
        shares: shares.map(({ tokenHash, ...rest }) => ({
          ...rest,
          id: tokenHash.slice(0, 12),
        })),
      });
    },
  },
  {
    method: 'POST',
    pattern: /^\/api\/folders\/([\w-]+)\/shares$/,
    admin: true,
    handle: (event, [folderId]) => createShare(event, folderId),
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/folders\/([\w-]+)\/shares\/([0-9a-f]{12})$/,
    admin: true,
    handle: async (_e, [folderId, shortId]) => {
      const shares = await db.listSharesForFolder(folderId);
      const match = shares.find((s) => s.tokenHash.startsWith(shortId));
      if (!match) throw new HttpError(404, 'Share not found');
      await db.deleteShare(match.tokenHash);
      return json(204, {});
    },
  },

  // --- public
  {
    // The homepage, for anyone who is not signed in. The only unauthenticated
    // route that reads the library rather than one share's worth of it.
    method: 'GET',
    pattern: /^\/api\/favorites$/,
    admin: false,
    handle: () => listFavorites(),
  },
  {
    method: 'GET',
    pattern: /^\/api\/share\/([\w-]+)$/,
    admin: false,
    handle: (_e, [token]) => openShare(token),
  },
  {
    method: 'POST',
    pattern: /^\/api\/share\/([\w-]+)\/photos\/([\w-]+)\/original$/,
    admin: false,
    handle: (_e, [token, photoId]) => shareDownload(token, photoId),
  },

  // Not under /api — CloudFront routes the share page itself here so that the
  // HTML a link unfurler receives carries the folder's own OG tags.
  {
    method: 'GET',
    pattern: /^\/s\/([\w-]+)$/,
    admin: false,
    handle: (_e, [token]) => sharePage(token),
  },
  {
    method: 'GET',
    pattern: /^\/s\/([\w-]+)\/og\.webp$/,
    admin: false,
    handle: (_e, [token]) => shareCover(token),
  },
];

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => {
  // HEAD is dispatched as GET: the table has no HEAD entries, and every GET
  // handler here is a read. CloudFront drops the response body for a HEAD before
  // it reaches the client, so the handler needn't know the difference.
  const raw = event.requestContext.http.method;
  const method = raw === 'HEAD' ? 'GET' : raw;
  const path = event.rawPath.replace(/\/+$/, '') || '/';

  try {
    for (const route of routes) {
      if (route.method !== method) continue;
      const match = route.pattern.exec(path);
      if (!match) continue;

      if (route.admin) await requireAdmin(event);
      return await route.handle(event, match.slice(1));
    }
    return json(404, { error: 'Not found' });
  } catch (err) {
    if (err instanceof HttpError) {
      return json(err.status, { error: err.message });
    }
    console.error('Unhandled error', { path, method, err });
    return json(500, { error: 'Internal error' });
  }
};
