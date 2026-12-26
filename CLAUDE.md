# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## phosto

Self-hosted photo gallery on AWS. One library of photographs; folders are sets of
pointers into it, so a photo can be in several rolls or none. Unlisted share links
per roll, RAW files owner-only. The homepage is a wall of favourites — signed
thumbnails, no captions, nothing clickable — and the sign-in form is a link at
the foot of it. Live at `photos.alex-knowlton.com`, single admin,
~$0.29/month all-in — of which ~$0.20 is storage once RAW ages into Glacier IR.

Two more memory files load on demand: `functions/CLAUDE.md` (adding an API route,
the derivative pipeline) and `web/CLAUDE.md` (the admin UI and share view). This
file holds what applies everywhere.

## Commands

**There is no test suite** — no runner, no test files, no `npm test`. Don't go
looking for one, and don't imply coverage that doesn't exist. The verification loop
is `npm run typecheck`, then `npm run diff` to read the CloudFormation change, then
the access-control canary described below.

`npx react-doctor` lints `web/`. Its known warnings are deliberate:
`async-await-in-loop` twice — both loops are sequential on purpose, one
because concurrent membership changes contend on a roll's `photoCount` in
DynamoDB, the other because browsers drop a burst of programmatic downloads —
and `no-giant-component` on `RollView` and `Lightbox`, which are one screen and
one modal respectively and do not want splitting into pieces that only ever
appear together.

`functions/layers/*/nodejs/` is gitignored and CDK reads it with `Code.fromAsset`,
so a bare `npx cdk synth`/`deploy` on a fresh clone fails until `npm run
build:layer` has run. `npm run deploy` does it first. The sharp version is pinned
twice — `SHARP_VERSION` in `functions/build-layer.sh` (the deployed binary) and
`functions/package.json` devDependencies (types only, since the layer supplies the
runtime copy). If they drift, the types describe a different sharp than the one in
Lambda.

Deploying needs `infra/config.json` (gitignored — copy `config.example.json`) and
`infra/keys/cloudfront-public.pem` from `npm run bootstrap:keys`.

`--require-approval broadening` fails without a TTY. Non-interactive deploys need
`npx cdk deploy --require-approval never`, after reading the IAM diff.

## The three prefixes

This is the most important thing to understand before changing anything.

```
f/<photoId>/{thumb,large}.webp   derivatives — admin COOKIE, share SIGNED URL
orig/<photoId>.<ext>             originals   — signed URL, per object
raw/<photoId>.<ext>              RAW         — signed URL, per object
```

**No folder id appears in any key.** A photo can be in several rolls at once, so
nothing about its storage can name one. Folders are membership records, not
containers.

The three stay separate for two independent reasons, and collapsing them breaks
both:

1. **The admin cookie covers `f/*` only,** so it structurally cannot reach an
   original or a RAW no matter how the API behaves. JPEG downloads are one-off
   signed URLs gated on `allowDownload`; RAW is owner-only and has no share route.
2. **The derive Lambda listens on `orig/` and `raw/` and writes to `f/`.** Sharing a
   prefix between input and output would make every write retrigger the function.

### How a share is authorised

There is no compute in the image path — CloudFront serves derivatives straight
from S3 — so the only authorization
primitive available is *a signature over a URL pattern*. A CloudFront policy
permits exactly one `Resource` statement with `*`/`?` wildcards, and a photo in
three rolls has one set of bytes under no roll's prefix. **There is therefore no
wildcard that names exactly one share's photos.**

So a share gets **one signed URL per derivative per photo**, minted in `openShare`
via `signObjectUrl` — the same mechanism originals and RAWs already used. Each URL
is a capability for exactly one object, which is a *tighter* grant than the
folder-wide cookie it replaces. The admin still gets a cookie for `f/*`, because
signing ~400 URLs on every grid load would be waste for a credential the browser
already holds. `presentPhoto`'s `sign` flag is where that fork lives.

**The cost of this, and it is real: a signed URL outlives the record it was minted
from.** Detaching a photo from a roll changes no bytes — they may be in other
rolls — so a URL already issued keeps working until it expires (`SHARE_TTL`, 12h).
There is no server-side revocation, and an invalidation does not help: the object
still exists and the signature is still valid. Shorten `SHARE_TTL` if that window
matters. This is inherent to a flat store: instant revocation means moving bytes,
which is exactly what a photo in several rolls cannot do.

**Deleting still needs the edge.** Derivatives are written `immutable, max-age=1y`
and `f/*` is on `CACHING_OPTIMIZED`, so removing the object at the origin does not
stop a POP serving the copy it already has. Every removal goes through
`deleteObjects()` in `functions/api/index.ts` — never a bare
`DeleteObjectsCommand`. It does two things no caller should repeat: checks
`Errors` in the *response*, because `DeleteObjects` reports per-key failures there
rather than throwing and an unchecked partial delete returns success on a photo
that is still readable; and invalidates, collapsed to one `/f/<photo>/*` wildcard
per photo rather than one path per key, which is what keeps a bulk delete inside
CloudFront's free 1000 paths/month. The API holds
`cloudfront:CreateInvalidation` for this; the distribution id travels through SSM
because `Distribution → HttpApi → ApiFunction` means an env var or an ARN-scoped
grant would close a CloudFormation cycle.

The homepage is minted the same way, and is the third caller of `signObjectUrl`:
`GET /api/favorites` is unauthenticated, filters `listLibrary` on `favoritedAt`,
and returns **a signed `thumb` and `large` URL per photo and nothing else** — no
basename, no EXIF, no download route. `large` is there because the wall prints
some photos at twice the size, and a 400px thumb upscaled to fill one reads
soft. It does not go through `presentPhoto` deliberately: that would bring the
basename and EXIF with it. Same 12h `SHARE_TTL`, same capability model, same
caveat below about a URL outliving the record.

The cover is a third route to the same bytes: `/s/<token>/og.webp` streams it at
2400px with **no cookie at all** and is edge-cached for `PREVIEW_TTL`, so
clearing `coverPhotoId` in DynamoDB does not stop it unfurling. Anything that
drops a cover calls `invalidatePreviews()` too. It invalidates `/s/*` rather
than the exact URLs because the path carries the plaintext token and only its
SHA-256 is stored — the URLs cannot be reconstructed.

Verify access control with a canary rather than by reading the config: upload an
object with known bytes under `f/` and confirm an unsigned fetch does not return
them.

## Landmines

Each of these shipped as a real bug. They are in the code with comments; this is
the index.

- **Lambda bundling.** `format: ESM` needs the `createRequire` banner in
  `phosto-stack.ts`. The AWS SDK's CJS internals call `require()`; without the
  banner both functions die at *init* with `Dynamic require of "node:https"`,
  before any handler code runs, which reads like an IAM or trigger problem.
- **No distribution-wide `errorResponses`.** They apply to every behavior, so
  mapping 403→200 `/index.html` turns a refused photo into a 200 HTML page. SPA
  routing is a CloudFront Function on the default behavior only.
- **`sharp` in the layer needs `--libc=glibc`.** Without it npm silently skips the
  linux-arm64 binary and *exits 0* with an empty `@img/`. `build-layer.sh` checks
  for the `.node` file, not the directory.
- **`libheif-js/wasm-bundle.js` — the `.js` is required.** The package has no
  `exports` map, so the extensionless subpath fails at decode time, not deploy
  time. Only the HEIC files break; everything else looks healthy.
- **EXIF comes from the source bytes, not the decode pipeline.** A HEIC decodes to
  raw RGBA with no metadata. `sharp` reads a HEIF container's metadata without
  decoding its pixels.
- **EXIF strings are NUL-padded and rationals can be `NaN`.** `.trim()` does not
  strip NULs and `typeof NaN === 'number'`, which produced `f/NaN` and a lens made
  of null bytes. Use `cleanString` / `finiteNumber` in `derive/exif.ts`.
- **`BucketDeployment` must keep `prune: false`.** The site and the photos share a
  bucket; pruning would delete the entire library.
- **Percentage `max-height` needs a definite containing block.** The lightbox used
  `display: grid` + `place-items: center`, which auto-sizes the track to the
  image, so `max-height: 100%` constrained nothing and desktop showed a cropped
  crop. It reproduced *only* on desktop — narrow viewports are width-bound.
- **Signed object URLs must have no query string.** A canned policy's `Resource`
  is the whole URL, so any extra parameter has to survive round-tripping into
  CloudFront byte-for-byte — `response-content-disposition` did not, because
  `URLSearchParams` encodes the space in `attachment; filename=` as `+`. The
  failure is a CloudFront `<Code>AccessDenied</Code><Message>Access
  denied</Message>`, which looks like a key-group problem but is a signature
  mismatch. (S3's own denial says "Access Denied" and carries a `RequestId`.) The
  parameter was inert regardless: the signed behaviors use `CACHING_OPTIMIZED`,
  query strings `none`, so CloudFront drops it before S3. Download filenames come
  from `saveAs()` and `<a download>` in `web/src/api.ts` — same-origin, so the
  attribute is honored.
- **`/s/*` is not a static route.** It has its own CloudFront behavior
  pointing at the API Lambda, which renders `index.html` with the folder's OG
  tags injected before `</head>` so link previews show the roll name and cover
  (`GET /s/<token>` and `GET /s/<token>/og.webp` in `functions/api/index.ts`,
  the only two routes outside `/api`). Three things this depends on: the head
  must keep a literal `</head>`; the Lambda reads the *deployed* `index.html` at
  request time, because vite's asset hashes change every build; and the behavior
  must stay off the SpaRouting function, which would rewrite the path back to
  the static file. The cover is streamed through the Lambda rather than copied
  to a public prefix — `f/*` stays cookie-only, and the preview expires with the
  share instead of leaving an orphan.
- **`vite.config.ts` needs `define: { global: 'globalThis' }`** for
  `amazon-cognito-identity-js`, which otherwise builds clean and throws at runtime.
- **DynamoDB `UpdateItem` upserts, so `updatePhoto` carries
  `attribute_exists(pk)`.** Every caller holds an item it read earlier, and
  derive reads the photo and then spends *seconds* decoding a RAF. Delete the
  photo in that window and an unguarded update recreates the row from its key
  plus the patch: no `photoId`, no `basename`. `listLibrary` returns it because
  the gsi1 projection still matches and the grid renders
  `/f/undefined/thumb.webp`. It returns `false` instead of throwing — the record
  being gone is a race, not a failure. Derive pairs that with a re-read after
  `writeDerivatives`: a `null` there means the photo was deleted mid-decode, and
  the derivatives it just wrote landed *after* the sweep meant to remove them, so
  it deletes them rather than strand bytes no record names.
- **A signed object URL is a capability that outlives the record it came from.**
  Detaching a photo from a roll, or clearing a cover, changes no bytes — so any
  URL already handed out keeps working until it expires. Nothing server-side
  revokes it, and an invalidation does not help: the object exists and the
  signature is valid. Only `SHARE_TTL` bounds it. Do not write code, or docs,
  that describes detaching as a revocation.
- **`presentPhoto` is async and signs per object.** Calling it in a `.map()`
  without `Promise.all` yields an array of promises that `JSON.stringify` renders
  as `[{},{}]` — a 200 with an empty-looking payload rather than an error.
- **`db.getPhoto` hides trashed photos; `db.getAnyPhoto` does not.** Reach for
  `getPhoto` in anything that acts on a photograph — develop, download, attach
  to a roll, a share's membership check — because a trashed photo has to refuse
  all of them and one guard in the shared read is the whole fix. `getAnyPhoto`
  exists for exactly two callers and picking it by accident is how a photo in
  the bin becomes downloadable again: the trash routes, which act *on* a trashed
  record, and derive, which asks the narrower question "is there still a row to
  attach these derivatives to" — a photo trashed mid-decode keeps its bytes and
  wants its derivatives written, where a *purged* one must have them swept.

## Data model

One DynamoDB table, reached only through `functions/shared/db.ts`:

| Item | pk | sk | gsi1pk / gsi1sk |
|---|---|---|---|
| Folder | `FOLDER#<id>` | `META` | `ROOT` / `<createdAt>#<id>` |
| Photo | `PHOTO#<id>` | `META` | `LIB` / `<uploadedAt>#<id>` |
| Membership | `PHOTO#<id>` | `FOLDER#<fid>` | `FOLDER#<fid>` / `PHOTO#<uploadedAt>#<photoId>` |
| Share | `SHARE#<sha256>` | `META` | `FOLDER#<id>` / `SHARE#<createdAt>` |

**A photo is owned by nobody.** It is a row in one library; a folder is a set of
pointers at rows. That is what lets one photo appear in several rolls, and it is
why deleting a folder cannot destroy an image — nothing lives *inside* one.

`gsi1` is overloaded three ways: `gsi1pk = ROOT` lists every folder, `gsi1pk = LIB`
lists every photo, and `gsi1pk = FOLDER#<id>` holds both that folder's shares
(`SHARE#…`) and its photos (`PHOTO#…`) — two `begins_with` queries on one
partition. `LIB` is a single partition, and the
`ponytail:` comment on `LIBRARY_PK` names the upgrade path.

**A favourite is a flag on the photograph, not a roll.** `favoritedAt` sits on
the photo record beside `deletedAt`, and the Favourites view is `listLibrary`
filtered on it — no folder, no membership, no `photoCount` to keep honest. A
"Favourites" *roll* was the obvious alternative and is wrong three ways: a
favourited photo would read as filed to the *In no roll* filter, the roll would
be renameable, shareable and deletable (deleting it silently clears every
heart), and each toggle would cost a transaction instead of one `UpdateItem`.
The flag also rides along in every admin photo payload and in a share's, which
is what makes the heart badge, and the 2x2 cell a favourite gets on a sheet,
cost no extra request. A share viewer gets the 2x2 but not the badge. Sending it to a share viewer gives nothing away: the
favourites are the public homepage.

ponytail: the public list is a filtered read of the whole `LIB` partition,
uncached, on an unauthenticated route — two signatures per favourite per visit.
Put a short CloudFront cache on `/api/favorites` if crawlers ever make that hurt.

A trashed photo keeps `gsi1pk = LIB`: `listLibrary` and `listTrash` are the same
query with opposite filters on `deletedAt`, so the trash costs no second
partition and no second index. Give it its own `gsi1pk` if it ever holds enough
photos for the wasted read units to matter.

Membership sort keys use `uploadedAt`, **not** `takenAt` — the derive Lambda
corrects `takenAt` from EXIF, and a sort key cannot be updated in place. Callers
sort by `takenAt` after reading. Listing a folder is therefore two round trips: a
`gsi1` query for memberships, then a `BatchGetItem` for the photo records. The
alternative — copying photo fields onto every membership — would make each EXIF
correction fan out to every roll the photo is in.

A JPEG and a RAW sharing a basename (`XT300024.JPG` + `.RAF`) are **one** photo
with `hasRaw: true`. That pairing is why uploads are requested as a batch. The
JPEG wins as the preview source; the RAF path only runs for RAW-only photos. The
batch is capped at 200 files in `createUploads`; the admin UI slices to that cap
in `batchFiles` (`components/useUpload.tsx`) and issues the slices in parallel. **A basename
group is packed whole**, never split across two calls — a pair that straddles a
slice becomes two photographs with different ids instead of one photo with
`hasRaw`, and nothing afterwards can pair them back up.

`POST /api/uploads` takes **no folder**, and it is the only way a photograph
enters the library. The UI offers it as *Add photos* on Photos and on the album
index, never inside an album, so there is never a "which roll did this go to";
both run the one `useUpload` hook. Photos land with no
membership; filing them is `PUT /api/folders/<id>/photos`, the same route *Add to
roll…* uses. The upload flow offers that as a dialog when the uploads finish —
`requestUploads` already returned the ids, so filing needs no trip through All
photos. Declining is a first-class answer and lands on *All photos*, which is
where the photos are either way.

Attach and detach carry **no batch cap**: each is one transaction and touches no
S3.

`DELETE /api/folders/<id>` never refuses. It cascades the folder's memberships and
its shares, and every photograph survives in the library. Nothing guards it,
because nothing it touches is a photograph.

`photoCount` is bumped inside the same transaction as the membership, so a roll
can never claim a number its member list denies. `createUploads` does not bump it
separately.

Share tokens are stored SHA-256 hashed. `getShare` checks expiry in code because
DynamoDB TTL deletion can lag up to 48 hours — which is also why the admin's share
list greys expired links rather than hiding them: they are really still there. The
list route strips `tokenHash` down to a 12-hex `id` and no route can return a share
URL a second time, so the UI has to say that rather than look like it lost one.

A share with **no `expiresAt` at all never expires** — TTL only deletes items
carrying the attribute, so absence is both "no TTL" and, in `getShare`, no expiry
check. `expiresInDays: 0` creates one. Revoking is then the only thing that ends
it, so treat `Share.expiresAt` as optional everywhere and never `<=`-compare it
without a presence check.

`views` / `lastViewedAt` are bumped by `recordShareView` in **`openShare` only** —
never in `GET /s/<token>` or its `og.webp`, which are what a chat client
prefetches to unfurl a link and would count opens for a message nobody clicked.
They are page loads, not people: a reload counts again. Images are served
straight from CloudFront, so nothing counts a photo view and nothing can without
putting compute in the image path.

## Importing

Through the admin UI only — *Add photos* on Photos or the album index, both
`useUpload`, the single code path that can create a photograph. A card of any size goes in one gesture:
the client slices it into 200-file calls (see `batchFiles` above).

**Filenames are not unique and nothing may treat them as if they were.** Cameras
reuse names across cards, so `photoId` is the only identity. `createUploads`
pairs by basename *within one call*, so `batchFiles` puts two same-named shots
from one selection in different calls; in the same call they would share a
`photoId` and a key, and the second would overwrite the first.

Before a byte moves the client compares each picked file's name **and byte size**
against the library (`sizes`, on admin payloads only) and warns on a match. That
is a **hint, not a fact** — uncompressed RAWs are all one size — so it confirms
rather than refuses. The mistake it catches is the same card mounted twice; a
true duplicate check would need content hashing.

## Operational notes

- Re-trigger derivatives by copying an object onto itself with
  `--metadata-directive REPLACE`.
- Bucket and table are `RemovalPolicy.RETAIN`. `cdk destroy` will not take the
  library with it.
- Creating the Cognito admin user is a manual step (`admin-create-user`). First
  sign-in hits the `newPasswordRequired` challenge, which `SignIn.tsx` handles.
- Never commit `infra/config.json` or `infra/cdk.context.json` — both embed the
  account ID and the repo is public.
