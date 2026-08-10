import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Folder, Membership, Photo, Share } from './types.js';

const TABLE = process.env.TABLE_NAME!;

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const folderPk = (folderId: string) => `FOLDER#${folderId}`;
const sharePk = (tokenHash: string) => `SHARE#${tokenHash}`;
const photoPk = (photoId: string) => `PHOTO#${photoId}`;

/**
 * Every photo hangs off one `gsi1` partition, which is what makes "all photos" a
 * single query now that no folder owns anything.
 *
 * ponytail: single LIB partition, bucket by year if the library outgrows one query.
 * At 835 photos it is one page and a fraction of a read unit.
 */
const LIBRARY_PK = 'LIB';

/**
 * A membership's sort position inside its folder, and the reason the `PHOTO#`
 * prefix is here: `gsi1pk = FOLDER#<id>` now holds both the folder's shares
 * (`SHARE#…`) and its photos, so each is a `begins_with` query on the same
 * overloaded partition.
 *
 * Keyed on uploadedAt, not takenAt, deliberately. The derive Lambda often corrects
 * takenAt once it has read EXIF, and a sort key cannot be updated in place — it
 * would mean delete-then-put on every membership the photo has. uploadedAt never
 * changes, so the key is stable and callers sort by takenAt after reading.
 */
const membershipGsi1sk = (uploadedAt: string, photoId: string) =>
  `PHOTO#${uploadedAt}#${photoId}`;

/**
 * Turns a patch object into the three fields an UpdateCommand needs, skipping
 * undefined values so a partial patch never blanks a field it did not mention.
 */
function setExpression(patch: Record<string, unknown>) {
  const fields = Object.entries(patch).filter(([, v]) => v !== undefined);
  return {
    UpdateExpression: `SET ${fields.map(([k]) => `#${k} = :${k}`).join(', ')}`,
    ExpressionAttributeNames: Object.fromEntries(fields.map(([k]) => [`#${k}`, k])),
    ExpressionAttributeValues: Object.fromEntries(fields.map(([k, v]) => [`:${k}`, v])),
  };
}

const hasPatch = (patch: object) =>
  Object.values(patch).some((v) => v !== undefined);

// --------------------------------------------------------------------- folders

export async function putFolder(folder: Folder): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: folderPk(folder.folderId),
        sk: 'META',
        gsi1pk: 'ROOT',
        gsi1sk: `${folder.createdAt}#${folder.folderId}`,
        ...folder,
      },
    }),
  );
}

export async function getFolder(folderId: string): Promise<Folder | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: folderPk(folderId), sk: 'META' } }),
  );
  return (res.Item as Folder) ?? null;
}

export async function updateFolder(
  folderId: string,
  patch: Partial<Pick<Folder, 'name' | 'coverPhotoId' | 'sortOrder' | 'note'>>,
): Promise<void> {
  if (!hasPatch(patch)) return;

  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: folderPk(folderId), sk: 'META' },
      ...setExpression({ ...patch, updatedAt: new Date().toISOString() }),
      ConditionExpression: 'attribute_exists(pk)',
    }),
  );
}

/**
 * The photoCount bump as a bare command shape, so `attachPhoto` and `detachPhoto`
 * can put the same guarded expression inside their transactions rather than
 * restating it. The condition is what makes a membership change fail cleanly when
 * the folder is deleted mid-flight.
 */
const photoCountUpdate = (folderId: string, delta: number, extra = '') => ({
  TableName: TABLE,
  Key: { pk: folderPk(folderId), sk: 'META' },
  UpdateExpression: `SET photoCount = if_not_exists(photoCount, :zero) + :delta${extra}`,
  ExpressionAttributeValues: { ':zero': 0, ':delta': delta },
  ConditionExpression: 'attribute_exists(pk)',
});

/**
 * Takes the folder's shares and its memberships with it — never a photograph.
 *
 * Both cascades exist for the same reason: a share hangs off `SHARE#<tokenHash>`
 * and a membership off `PHOTO#<photoId>`, each with only a gsi1 pointer back at
 * the folder, so dropping the META item alone leaves rows that name a folder that
 * is gone. Cascading here rather than in the route so no later caller can delete a
 * folder and forget.
 *
 * A folder holds pointers, not images, so this removes pointers only — the photos
 * stay in the library and in any other roll they are in.
 *
 * ponytail: serial deletes, one round trip each. A 200-frame roll is ~2s inside a
 * 15s budget; switch to BatchWriteItem in 25s if rolls get much larger.
 */
export async function deleteFolder(folderId: string): Promise<void> {
  for (const share of await listSharesForFolder(folderId)) {
    await deleteShare(share.tokenHash);
  }

  for (const membership of await listFolderMemberships(folderId)) {
    await ddb.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: { pk: photoPk(membership.photoId), sk: folderPk(folderId) },
      }),
    );
  }

  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: folderPk(folderId), sk: 'META' } }),
  );
}

// ---------------------------------------------------------------------- photos

export async function putPhoto(photo: Photo): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: photoPk(photo.photoId),
        sk: 'META',
        gsi1pk: LIBRARY_PK,
        gsi1sk: `${photo.uploadedAt}#${photo.photoId}`,
        ...photo,
      },
    }),
  );
}

/**
 * A point read at last. This was a filtered query across a folder partition for as
 * long as `pk` carried the folder — the documented "first thing that stops
 * scaling". The photo id is the partition key now, so it costs one read unit
 * whatever the library is doing.
 *
 * The row as stored, trash included. Almost nothing wants this — see `getPhoto`
 * below, which is what every caller acting *on a photograph* should use.
 */
export async function getAnyPhoto(photoId: string): Promise<Photo | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: photoPk(photoId), sk: 'META' } }),
  );
  return (res.Item as Photo) ?? null;
}

/**
 * A live photograph. Null when it is missing **or in the trash**, because every
 * caller here wants the same answer for both: develop, download, attach to a
 * roll and the share's own membership check are all things a trashed frame must
 * refuse, and one guard in the shared read is the whole fix.
 *
 * The two exceptions read `getAnyPhoto` deliberately: the trash routes, which
 * exist to act on a trashed record, and derive, which asks the narrower question
 * "is there still a row to attach these derivatives to".
 */
export async function getPhoto(photoId: string): Promise<Photo | null> {
  const photo = await getAnyPhoto(photoId);
  return photo?.deletedAt ? null : photo;
}

/** Pages a gsi1 partition in full, newest first. */
async function queryGsi1(pk: string, skPrefix?: string): Promise<unknown[]> {
  const items: unknown[] = [];
  let cursor: Record<string, unknown> | undefined;

  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: 'gsi1',
        KeyConditionExpression: skPrefix
          ? 'gsi1pk = :pk AND begins_with(gsi1sk, :prefix)'
          : 'gsi1pk = :pk',
        ExpressionAttributeValues: {
          ':pk': pk,
          ...(skPrefix ? { ':prefix': skPrefix } : {}),
        },
        ExclusiveStartKey: cursor,
        ScanIndexForward: false,
      }),
    );
    items.push(...(res.Items ?? []));
    cursor = res.LastEvaluatedKey;
  } while (cursor);

  return items;
}

/**
 * Every photo, in no folder in particular — what "All photos" renders.
 *
 * Trashed frames keep `gsi1pk = LIB` and are filtered out here rather than moved
 * to a partition of their own, so this stays the single query it has always been
 * and `listTrash` is exactly its complement.
 *
 * ponytail: filtered after the read, so a trashed frame still costs a read unit.
 * The whole partition is one page today; give the trash its own `gsi1pk` if it
 * ever holds enough for that to matter.
 */
export const listLibrary = async () =>
  ((await queryGsi1(LIBRARY_PK)) as Photo[]).filter((p) => !p.deletedAt);

/** What is in the bin. Unsorted here — callers order by `deletedAt`. */
export const listTrash = async () =>
  ((await queryGsi1(LIBRARY_PK)) as Photo[]).filter((p) => p.deletedAt);

/** Every roll, newest first. `ROOT` is the partition every folder hangs off. */
export const listFolders = () => queryGsi1('ROOT') as Promise<Folder[]>;

/** The memberships of one folder. Ordered, but they carry no photo detail. */
export const listFolderMemberships = (folderId: string) =>
  queryGsi1(folderPk(folderId), 'PHOTO#') as Promise<Membership[]>;

/** The folders one photo is in — what a delete has to unpick. */
export async function listPhotoMemberships(photoId: string): Promise<Membership[]> {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :prefix)',
      ExpressionAttributeValues: { ':pk': photoPk(photoId), ':prefix': 'FOLDER#' },
    }),
  );
  return (res.Items ?? []) as Membership[];
}

/**
 * Reads many photos by id. `BatchGetItem` caps at 100 keys and may hand some back
 * in `UnprocessedKeys` under throttling, so both are handled here rather than at
 * each call site. Order is not preserved — callers sort by takenAt anyway.
 */
async function batchGetPhotos(photoIds: string[]): Promise<Photo[]> {
  const found: Photo[] = [];

  for (let i = 0; i < photoIds.length; i += 100) {
    let keys = photoIds
      .slice(i, i + 100)
      .map((photoId) => ({ pk: photoPk(photoId), sk: 'META' }));

    while (keys.length) {
      const res = await ddb.send(
        new BatchGetCommand({ RequestItems: { [TABLE]: { Keys: keys } } }),
      );
      found.push(...((res.Responses?.[TABLE] ?? []) as Photo[]));
      keys = (res.UnprocessedKeys?.[TABLE]?.Keys ?? []) as typeof keys;
    }
  }

  return found;
}

/**
 * One folder's photos: its memberships, then the photo records they point at.
 *
 * Two round trips, because the photo does not live in the folder's partition.
 * The alternative — copying photo fields onto every
 * membership — would mean every EXIF correction from derive fanning out to each
 * roll the frame is in, which is the trade that goes wrong later.
 *
 * A membership whose photo has been deleted returns nothing from the BatchGet and
 * simply drops out; `deletePhoto` unpicks memberships first, so that is a
 * mid-flight read rather than a lasting state.
 */
export async function listPhotos(folderId: string): Promise<Photo[]> {
  const memberships = await listFolderMemberships(folderId);
  if (!memberships.length) return [];
  return batchGetPhotos(memberships.map((m) => m.photoId));
}

/**
 * Returns false when the record is not there — deleted while the caller was
 * working.
 *
 * The condition is the whole point. UpdateItem *upserts*, and every caller here
 * holds an item it read earlier: derive reads the photo, then spends seconds
 * decoding a RAF. Delete the frame in that window and an unguarded update
 * recreates the row from its key plus the patch — no `photoId`, no `basename`.
 * `listLibrary` returns it because the gsi1 projection still matches, and the grid
 * renders `/f/undefined/thumb.webp`. `updateFolder` has always carried this; the
 * photo version did not.
 */
export async function updatePhoto(
  photoId: string,
  patch: Partial<Photo>,
): Promise<boolean> {
  if (!hasPatch(patch)) return true;

  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: photoPk(photoId), sk: 'META' },
        ...setExpression(patch),
        ConditionExpression: 'attribute_exists(pk)',
      }),
    );
    return true;
  } catch (err) {
    if ((err as Error).name !== 'ConditionalCheckFailedException') throw err;
    console.warn('Photo record vanished before its update landed', {
      photoId,
      patch: Object.keys(patch),
    });
    return false;
  }
}

/**
 * Marks a photograph as a favourite, or unmarks it.
 *
 * `REMOVE` on the way out for the same reason `restorePhoto` uses one: absence
 * is the whole encoding, and a `favoritedAt: ''` left behind would be a value
 * every reader has to know to disbelieve. Guarded like every other update here,
 * so a heart pressed on a frame that has just been destroyed cannot recreate
 * the row from its key.
 */
export async function setFavorite(photoId: string, on: boolean): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: photoPk(photoId), sk: 'META' },
      ...(on
        ? {
            UpdateExpression: 'SET #favoritedAt = :now',
            ExpressionAttributeValues: { ':now': new Date().toISOString() },
          }
        : { UpdateExpression: 'REMOVE #favoritedAt' }),
      ExpressionAttributeNames: { '#favoritedAt': 'favoritedAt' },
      ConditionExpression: 'attribute_exists(pk)',
    }),
  );
}

// ----------------------------------------------------------------- memberships

/**
 * Was the transaction cancelled *only* because the guarded item already existed
 * (or already didn't)?
 *
 * `TransactWriteItems` reports per-item outcomes in `CancellationReasons`,
 * positionally, and throws one aggregate error rather than distinguishing them.
 * Attach and detach each guard two items: the membership, whose condition failing
 * means the caller asked for a state that already holds, and the folder, whose
 * condition failing means it was deleted underneath us. Only the first is a no-op.
 */
function isMembershipNoop(err: unknown): boolean {
  const reasons = (err as { CancellationReasons?: Array<{ Code?: string }> })
    .CancellationReasons;
  if ((err as Error).name !== 'TransactionCanceledException' || !reasons) return false;
  return (
    reasons[0]?.Code === 'ConditionalCheckFailed' &&
    reasons.slice(1).every((r) => r.Code === 'None')
  );
}

/**
 * Puts one photo in one folder. Returns false if it was already there.
 *
 * Atomic with the count, so no failure can leave a roll claiming a number its
 * membership list disagrees with. The `attribute_not_exists` guard is what makes
 * a repeated attach idempotent rather than a double count — worth having because
 * the admin can select overlapping sets and press Add twice, and because a photo
 * being in a roll is the whole point of the model now.
 */
export async function attachPhoto(
  folderId: string,
  photo: Photo,
): Promise<boolean> {
  const membership: Membership = {
    photoId: photo.photoId,
    folderId,
    uploadedAt: photo.uploadedAt,
  };

  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: TABLE,
              Item: {
                pk: photoPk(photo.photoId),
                sk: folderPk(folderId),
                gsi1pk: folderPk(folderId),
                gsi1sk: membershipGsi1sk(photo.uploadedAt, photo.photoId),
                ...membership,
              },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          { Update: photoCountUpdate(folderId, 1) },
        ],
      }),
    );
    return true;
  } catch (err) {
    if (!isMembershipNoop(err)) throw err;
    return false;
  }
}

/**
 * Takes one photo out of one folder. Returns false if it was not in it.
 *
 * Never touches the photo or its bytes, which is why it needs no S3 work, no
 * ordering rule and no batch cap. The cover is dropped in the same transaction
 * when it named this frame, or
 * the roll card goes on advertising a photo it no longer contains.
 */
export async function detachPhoto(folder: Folder, photoId: string): Promise<boolean> {
  try {
    await ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: TABLE,
              Key: { pk: photoPk(photoId), sk: folderPk(folder.folderId) },
              ConditionExpression: 'attribute_exists(pk)',
            },
          },
          {
            Update: photoCountUpdate(
              folder.folderId,
              -1,
              folder.coverPhotoId === photoId ? ' REMOVE coverPhotoId' : '',
            ),
          },
        ],
      }),
    );
    return true;
  } catch (err) {
    if (!isMembershipNoop(err)) throw err;
    return false;
  }
}

/**
 * Takes a photo out of every roll it is in, and says which those were.
 *
 * Shared by trashing and destroying, which differ only in what becomes of the
 * record afterwards. Memberships lead in both cases so that no folder is left
 * listing a frame it can no longer show — `listPhotos` would BatchGet a hole.
 * Each detach is its own transaction because they span different folders and
 * DynamoDB caps a transaction at 100 items; a photo in a handful of rolls makes
 * this a handful of round trips.
 */
async function unpickMemberships(photoId: string): Promise<string[]> {
  const wasIn: string[] = [];
  for (const membership of await listPhotoMemberships(photoId)) {
    const folder = await getFolder(membership.folderId);
    if (folder && (await detachPhoto(folder, photoId))) wasIn.push(folder.folderId);
  }
  return wasIn;
}

/**
 * Puts a photograph in the trash.
 *
 * Nothing is destroyed and no byte moves: this unpicks the memberships, so roll
 * counts stay honest and no share can list the frame, and marks the record so
 * `listLibrary` stops returning it. `wasIn` is the receipt that lets Restore put
 * it back where it was.
 *
 * Returns false if the record vanished first — `updatePhoto`'s guard, for the
 * same reason it has one.
 */
export async function trashPhoto(photoId: string): Promise<boolean> {
  const wasIn = await unpickMemberships(photoId);
  return updatePhoto(photoId, { deletedAt: new Date().toISOString(), wasIn });
}

/**
 * Takes a photograph back out of the trash and re-files it.
 *
 * `REMOVE`, not a patch: `setExpression` only ever SETs, and `deletedAt: ''`
 * would leave a field every read still has to reason about. The attach comes
 * after the clear so that nothing can put a still-trashed frame in a roll, and a
 * roll deleted since simply drops out — `attachPhoto` would throw on it, where
 * losing one destination is not worth failing the whole restore over.
 */
export async function restorePhoto(photo: Photo): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { pk: photoPk(photo.photoId), sk: 'META' },
      UpdateExpression: 'REMOVE #deletedAt, #wasIn',
      // Aliased like every other name in this file. Neither is a reserved word
      // today, but the reserved list is ~570 entries long and reads nothing like
      // a rule, so nothing here spells an attribute name out.
      ExpressionAttributeNames: { '#deletedAt': 'deletedAt', '#wasIn': 'wasIn' },
      ConditionExpression: 'attribute_exists(pk)',
    }),
  );

  for (const folderId of photo.wasIn ?? []) {
    if (await getFolder(folderId)) await attachPhoto(folderId, photo);
  }
}

/**
 * Destroys the photograph itself: every membership first, then the record.
 *
 * Reached only from the trash now, where the memberships were already unpicked —
 * so the loop finds none and this is one delete. It is kept as the full cascade
 * anyway because it is the last thing standing between a stray caller and a row
 * that outlives the rolls pointing at it.
 */
export async function deletePhoto(photoId: string): Promise<void> {
  await unpickMemberships(photoId);

  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: photoPk(photoId), sk: 'META' } }),
  );
}

// ---------------------------------------------------------------------- shares

export async function putShare(share: Share): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: sharePk(share.tokenHash),
        sk: 'META',
        gsi1pk: folderPk(share.folderId),
        gsi1sk: `SHARE#${share.createdAt}`,
        ...share,
      },
    }),
  );
}

export async function getShare(tokenHash: string): Promise<Share | null> {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: { pk: sharePk(tokenHash), sk: 'META' } }),
  );
  const share = (res.Item as Share) ?? null;
  if (!share) return null;

  // DynamoDB TTL deletion can lag by up to 48 hours, so never trust it for access
  // control — check the expiry here too.
  // No `expiresAt` at all is a never-expiring link, not a malformed one.
  if (share.expiresAt !== undefined && share.expiresAt <= Math.floor(Date.now() / 1000))
    return null;
  return share;
}

/** One folder's shares — the other half of its overloaded gsi1 partition. */
export const listSharesForFolder = (folderId: string) =>
  queryGsi1(folderPk(folderId), 'SHARE#') as Promise<Share[]>;

/**
 * Bumped on every `openShare`, which is a page load and not a person: a reload
 * counts again, and one viewer scrolling a roll twice reads as two. It is a
 * traffic signal, not analytics.
 *
 * `ADD` on a missing attribute starts at zero, so old shares need no backfill.
 * `UpdateItem` upserts, so this carries `attribute_exists` for the same reason
 * `updatePhoto` does: revoke a link while someone is loading it and an unguarded
 * bump would resurrect the row from its key — a share with no folder, no hash
 * fields, and no TTL, which is a link that cannot be revoked again. A counter is
 * never worth failing the view over, so the race is logged and swallowed.
 */
export async function recordShareView(tokenHash: string): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: sharePk(tokenHash), sk: 'META' },
        UpdateExpression: 'ADD #v :one SET lastViewedAt = :now',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#v': 'views' },
        ExpressionAttributeValues: { ':one': 1, ':now': new Date().toISOString() },
      }),
    );
  } catch (err) {
    if ((err as Error).name !== 'ConditionalCheckFailedException') throw err;
    console.warn('Share revoked before its view count landed');
  }
}

export async function deleteShare(tokenHash: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: { pk: sharePk(tokenHash), sk: 'META' } }),
  );
}
