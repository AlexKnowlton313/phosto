# functions/

Backend Lambdas. The always-loaded `CLAUDE.md` at the repo root covers the three
S3 prefixes, the landmines, and the data model — read it first.

## Adding an API route

`functions/api/index.ts` is a single Lambda behind `/api/{proxy+}`, dispatched by a
hand-rolled table of `{ method, pattern, admin, handle }` near the bottom of the
file. The router is the only place authentication happens: `admin: true` makes it
run `requireAdmin` (verifies a Cognito access token) before the handler, so a new
protected route needs that flag and nothing else. Handlers signal failure by
throwing `HttpError(status, message)`; anything else becomes a 500 with the detail
logged rather than returned.

`presentPhoto` shapes both the admin and the share response. It takes
`allowDownload` / `allowRaw` / `sign` and omits what the caller may not have, so
original and RAW keys never appear in a payload that isn't permitted to fetch them
— the API counterpart to the prefix split in the root `CLAUDE.md`. `openShare` always passes
`allowRaw: false`: shares are JPEG-only by construction, so the admin view is the
only place `hasRaw` is ever true and the only place a Download RAW button appears.

`GET /api/favorites` is the exception to `presentPhoto` and the only
unauthenticated route that reads the library rather than one share's worth of it.
It returns `{ photoId, thumb }` per frame — a signed thumbnail and nothing else,
because the homepage's frames are not clickable, so there is no `large` worth
signing and no basename, EXIF or download route worth sending. Favouriting is
`POST`/`DELETE /api/photos/<id>/favorite`, which is `db.getPhoto` (so a trashed
frame refuses) and one guarded `UpdateItem` — `SET` on the way in, `REMOVE` on
the way out, because absence is the encoding.

Two credential types come out of this Lambda and they are not interchangeable: one
signed **cookie** for `f/*`, issued only to the admin, and single-object signed
**URLs** for everything else — every share derivative, plus all originals and RAWs.
Both are minted in `functions/shared/signing.ts` from the SSM-held private key,
cached per container but never cached as a rejected promise.

Routes that take a photo do **not** take a folder: a photo belongs to no folder, so
`/api/photos/<id>` is the whole path. `/api/folders/<id>/photos` is the membership
route — `PUT` attaches, `DELETE` detaches, and neither destroys anything.
`DELETE /api/photos/<id>` **trashes**: it unpicks every membership and marks the
record, and touches S3 not at all. `DELETE /api/trash/<id>` is the only route in
the API that can lose a photograph, and it only reaches a frame the first one has
already thrown away.

### The trash

A trashed photograph keeps **every byte it owns, exactly where it was**. There is
no bucket versioning, no delete marker, no lifecycle rule and no scheduler:
`deletedAt` on the record takes the frame out of `listLibrary`, unpicking the
memberships takes it out of every roll, and `POST /api/photos/<id>/restore` puts
both back from the `wasIn` list. Restoring is a record edit — it makes no S3 call
at all, which is why the trash renders as a real contact sheet rather than a list
of filenames.

**What that costs, and it is the only thing it costs:** a signed derivative URL
minted before the frame was trashed keeps resolving until it expires
(`SHARE_TTL`, 12h), where destroying the photograph outright 404s it at once.
Only a viewer who already had the share open holds one — the share stops listing
the frame the moment its membership goes, and `shareDownload` re-checks
membership per request, so no *new* URL can be minted for it. Emptying the trash
is the sweep that does 404.

**Nothing purges the trash on a timer.** That is deliberate — a 30-day clock you
cannot see is a bill you find later — so the trash sheet prints its own frame
count and gigabytes, and *Destroy permanently* is the only thing that reclaims
them.

`db.getPhoto` is where all of this is enforced: see the landmine in the root `CLAUDE.md` before
adding a route that reads a photo.

There are **two membership-reading routes and they fan out on opposite axes.**
`POST /api/photos/memberships` takes a selection of photo ids and queries once per
*photo* — it feeds the "3 already in this roll" note in the roll picker, and it is
the wrong shape for the whole library (one query per frame). `GET /api/memberships`
queries once per *folder* and returns every membership keyed by photo id, which is
what All photos filters *unfiled* on and what tells the lightbox which rolls a frame
is in. Neither needs an IAM change; both are DynamoDB reads the API already holds.
Measured against the live table — 4 rolls, 648 memberships — the folder-side fan-out
is 27 RRU, $0.0000034 a call.

Membership cannot ride along on the library payload, and this is worth knowing
before someone tries: membership hangs off the **photo's** partition under a
`FOLDER#` sort key, while `listLibrary` reads the `LIB` gsi1 partition, which holds
META items only. The denormalised alternative — a `folders` set on the photo record,
maintained inside the attach/detach transactions — is noted as the upgrade path in
`allMemberships`. It is not free: `deleteFolder` drops memberships with bare
`DeleteCommand`s *outside* those transactions, so its cascade would have to maintain
the set too, and every existing photo would need a backfill.

`POST /api/photos/<id>/develop` re-runs the pipeline for one frame: it copies the
photo's `orig/` key (or `raw/`, when there is no original) onto itself with
`MetadataDirective: 'REPLACE'`, which re-fires the S3 notification. That is the
operational note in the root `CLAUDE.md` as a route, so it needs no IAM change — the API already
holds `bucket.grantReadWrite`. It writes nothing to the record: `derivedAt`
belongs to derive. 202, not 200; the derivatives land seconds later and the UI
polls. It cannot fix a RAW-only frame in a format with no preview extractor —
`createUploads` names those in `noPreview` at upload time instead.

`functions/` is `module: NodeNext`, so relative imports must carry a `.js`
extension even though the sources are `.ts` — `import * as db from
'../shared/db.js'`. `web/` uses `moduleResolution: bundler` and does the opposite,
so don't copy an import style between the two.

## Derivatives

| Input | Preview source |
|---|---|
| JPEG / PNG | `sharp` directly |
| HEIC / HIF | `libheif-js` wasm decode → `sharp` |
| Fujifilm RAF | embedded JPEG, via two S3 range requests |
| Other RAW | stored, no preview unless a JPEG sibling exists |

RAF header: byte 84 is the embedded JPEG's offset, byte 88 its length, both
big-endian `uint32`. Verified on an X-T30 III: a 5.1 MB preview inside a 30.5 MB
file, so the Lambda never downloads the whole RAF or touches Bayer data.

**This path is unverified in production** — every RAF on the current card has a
JPEG sibling, so it has only ever run locally.

