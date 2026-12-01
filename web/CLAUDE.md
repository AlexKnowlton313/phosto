# web/

Admin UI and the public share view. The always-loaded `CLAUDE.md` at the repo
root covers the three S3 prefixes, the landmines, and the data model — read it
first.

## Working on the frontend

`npm run dev --workspace web` works against the deployed stack: `vite.config.ts`
proxies `/api` and `/f` to it and rewrites the image cookie's domain to localhost,
which is the only way those cookies survive the hop. Open a real `/s/<token>` to
work on the share view.

Test the lightbox at full derivative size (400 / 2400). A downscaled stand-in is
what hid the `max-height` bug the landmines list names.

**`RollView`'s pending-photo poll has a ceiling and must keep one** —
`usePendingPoll`, `POLL_ROUNDS` × `POLL_MS`, two minutes. It re-reads the whole library each round,
so a photo that can never develop turned an open tab into ~900 `listLibrary`
calls an hour. When it
lapses the sheet says so and offers *Check again* rather than a spinner that
lies, and `ContactSheet` flips the cell from DEVELOPING to STUCK at the same
two minutes, off `uploadedAt`.

`/s/<token>` is the only client-side route. `App.tsx` matches it before touching
Cognito, so a share viewer never loads the auth path; everything else is the admin
UI behind sign-in.

**`/` is not the sign-in form.** With no token, `App` renders `Home` —
the favourites wall, from `GET /api/favorites`, which is signed `thumb` and
`large` URLs and photo ids and nothing else. It deliberately does not reuse `ContactSheet`: that
component is built around selection, photo numbers and the lightbox, none of
which exist on a page whose payload has no filenames and nothing to click. The
sign-in form is behind a link that sets `#signin` — a hash rather than a path so
no CloudFront behaviour or SpaRouting change is involved — and `onSignedIn`
clears the hash, because `Admin` reads that same hash as the roll to open.
`App` watches the hash rather than reading it once, so Back and the name link
on the form's panel both return to the wall.

`Admin.tsx` is a shell and holds only the folder list and which roll is open
(`location.hash`, read through `useSyncExternalStore`). Everything else belongs
to one of two views it picks between — `RollIndex` (the album tiles) or `RollView` (one contact sheet), with `SharePanel` and
`SelectionBar` under the latter. **`RollView` is mounted per roll** —
`key={folderId}` — so leaving a roll throws its sheet, selection, open photo and
status line away instead of unsetting them one at a time; there is no
folder-changed reset effect to keep in step with the state it resets.

**The admin has one nav, `AdminNav`** (`components/AdminNav.tsx`), rendered by
both `RollIndex` and `RollView` so there is a single sticky element. The primary
row is the four places: *Photos* (`LIBRARY_ID`), *Albums* (the roll index, an
empty hash), *Favorites* and *Trash*, then the theme toggle and *Sign out*.
Inside an album, *Albums* is the underlined one. The secondary row is whatever
the open screen can do, passed as `children`: *Add photos* and *Create
album* on the index; *Add photos* (Photos only), *Select all*, *Filter* (Photos only), sort order, *Share album* and *Delete
album* on a sheet. Sign-out lives in `Admin.tsx` and is passed down.

The UI calls a roll an **album**; the code, the API and the data model still
say roll and folder. `RollIndex` is the Albums screen, `RollView` one album.

**The album index grid holds albums and nothing else.** Every tile in it is a
folder record, so every tile can carry a cover; the three pseudo-rolls are
places in the nav instead. As tiles they would mix views of the library with
albums, and carry no photo count, which none of them can read without a
library call per visit to the index. *New album* is the opposite case — in the
grid as the **first** tile, because what it produces is a tile. First rather
than last so its position never moves as albums accumulate.

The index is the one mosaic that is **placed in JS, not by CSS**:
`packTiles` in `RollIndex.tsx` reads `--cols` back off the grid and gives
every tile explicit lines. Dense packing could not promise a solid grid there
— a 2x2 that does not fit jumps a row and leaves paper behind it, and with a
handful of albums nothing small is left to fill it. The packer places tiles
the way dense would, grows neighbours into whatever stays open, and if a gap
is boxed in by 2x2s, gives up the last long album's 2x2 and tries again.

The admin is still folder-first, and **All photos** is a pseudo-roll: `LIBRARY_ID` (`'all'`) is not a folder id the server
knows, so `Admin.tsx` synthesises a `FolderView` for it and `isLibrary` gates
everything a real roll has and it doesn't — rename, share, cover, delete roll, and
Remove from roll. *Add to roll* works from both. Upload is on Photos and the
album index, never inside an album, because a photo arrives in the library and
in no album. Both screens use one `useUpload` hook (`components/useUpload.tsx`),
which returns the nav button and the status block for the screen to place; on
Photos a declined filing re-reads the sheet and restarts the pending poll.

**The filter row is Photos only, and folded away behind *Filter*** in the nav;
it stays open while any filter is set, so a narrowed sheet never hides why. `SheetFilters` holds the row, predicates
in `components/filters.ts`. Filename, camera, month, *has RAW* and *undeveloped* are
pure client-side passes over `photos` — the library payload already carries every
field, so none of them costs a byte. *In no album* is the one exception and the
reason `GET /api/memberships` exists; its checkbox stays **disabled until the
memberships land**, because with an absent map every photo reads as unfiled and the
whole library would flash up as the answer.

The filtered list is `visible`, and it is what `EdgeHeader`, `ContactSheet` and
`Lightbox` all receive — so photo numbers run one-based over what is printed on the
sheet, which is how a contact sheet works. `SelectionBar` gets the **unfiltered**
`photos` instead: a selection survives a filter change, and the bar has to resolve
a selected id that is currently hidden. Filters live in `RollView` state and die
with it, since `RollView` is mounted per roll.

An empty sheet has two meanings and `EmptySheet` keeps them apart: filters that
exclude everything must not render as "No photos yet" over a full library.

**In the selection bar, throwing a photograph away is an All photos action
only.** A roll's bar offers "Remove from roll"; All photos offers "Move to trash"
— never both. Inside a roll "get rid of this" nearly always means "take it out
of this roll"; from All photos there is no roll it could have meant instead.
Neither one loses a negative now, so neither is danger red.

**The lightbox has one action bar for every view**: a column of icon squares between
the photograph and the next arrow, top level with the photograph, each shown only where it applies and always in the same order —
favourite, cover, download JPG, download RAW, develop again, restore, remove
from album, move to trash, destroy. Favourite and cover fill in when set. One
photo at a time, so an album's lightbox offers both remove and trash side by
side, as distinct icons; trash is everywhere but the bin, and the bin offers
restore and destroy. Every destructive one confirms (remove, trash, destroy),
here and in the selection bar.

**Favourites is the third pseudo-roll**, and the thinnest: `FAVORITES_ID`
(`'favorites'`), the same `listLibrary` call as All photos, narrowed on
`favoritedAt` **in `refresh`** rather than in `visible` — so the photo count, the
empty state, *Select all* and `retain` all describe the sheet and not the library
behind it. `isRoll` excludes it along with the other two. Its selection bar
offers *Remove from favorites* where a roll offers *Remove from roll*, on the
same rule: on this sheet "get rid of this" cannot mean throw the photograph away.

The heart is picked in the lightbox (or with **F**) and written into local state
before the call — one boolean on one row is not worth re-reading the library to
paint, and a failure falls back to `refresh()`. On the favourites sheet an
unheart drops the photo out of the list and closes the lightbox, rather than
leaving the open photo to become its neighbour.

The badge itself is an accent tab with an ink heart in the cell's free corner:
the accent is the "chosen" fill, and a favourite is a chosen photo. A selected
photo steps in off a 6px ink mat (the img's padding, so `object-fit` re-fits
it), and the number and heart tabs ride in with it. On a mixed sheet
a favourite also prints at 2x2 from the `large` derivative (see the mosaic
below); on the Favourites sheet, where every photo is one, nothing is enlarged.
A share viewer gets the 2x2 and **not** the heart (`hearts={false}` in
`Share.tsx`): the size is the owner's pick showing, the badge is the owner's
mark.

**Trash is the second pseudo-roll**, beside *Photos* in the nav and on
the same terms — `TRASH_ID` (`'trash'`) is not a folder id the server knows, and
`Admin.tsx` synthesises a `FolderView` for it. `RollView` gates on `isRoll`
(`!isLibrary && !isTrash && !isFavorites`) for everything only a real roll has: rename, note,
sort order, share, delete roll. The trash reads `/api/trash`, applies no
filters, keeps its thrown-away order, and does not poll for pending photos —
nothing in the bin is developing. Its `SelectionBar` returns early with two
buttons of its own: *Restore*, and *Destroy permanently* in danger red. That
red is the only one in the app that can lose a photograph.

Every question the admin asks goes through `useDialog()`
(`components/Dialog.tsx`) — a native `<dialog>` + `showModal()`, so the focus
trap, Esc and the top layer come from the platform and it needs no z-index to
sit over the lightbox. No `window.confirm`/`prompt` anywhere: they cannot be
styled, and — the part that bit — a `showModal()` dialog does *not* stop keydown
reaching window listeners the way `confirm()` froze the page, so the window
handlers (`Lightbox`'s arrows, `useSelection`'s Escape) check `modalOpen()` or
one Escape cancels the dialog *and* clears the selection under it.

The lightbox is a `<dialog>` too, which is why `modalOpen()` matches
`dialog.modal[open]` and not every open dialog — it must not report *itself* as
the thing holding the keyboard, or its own arrow keys sit behind that check. It
never closes itself directly: the button calls `close()`, and a single `close`
listener is what tells React, so Esc, the button and the backdrop all leave the
same way. Its CSS undoes the UA's dialog box — border, padding, auto margins and
a `fit-content` size that would otherwise shrink the overlay to the image.

**Getting *into* a selection is not a `SelectionBar` job** — the bar only exists
once something is selected. The checkmark on a cell is the way in, *Select all* is
in the nav's secondary row, and it takes `visible` rather than
`photos`: it selects what is printed on the sheet. Shift-click ranges from the
last photo toggled, and it only ever **adds** — the anchor is wherever the last
click landed, so a range that could also deselect would make one gesture mean two
things. `ContactSheet` passes the sheet's ids as `order` on a shift-click only, so
`useSelection` never has to know what is on the sheet.

Selection actions live in `SelectionBar` (`.toolbar-footer`), a sticky bar at the
foot of the sheet, not in the nav — they act on the selection, not the
roll. `batching` is owned by `RollView` and passed down, so the nav
greys out with the bar: leaving the roll mid-delete is not on offer. It is
sticky rather than fixed so it reserves its own space and cannot cover the last
row, which is why `#root` is `min-height: 100%` and not `height`: a sticky
element is clamped to its containing block, and a 100vh-tall root would let the
bar scroll away.

The web bundle holds no account-specific values: CDK writes `config.json` into the
bucket at deploy time via `Source.jsonData`, and `loadConfig()` fetches it at
startup. Moving pool IDs or the domain into `VITE_` env vars would put them back in
the bundle and make every redeploy a rebuild.

Port 5173 is not just a vite default here — `http://localhost:5173` is allow-listed
in both the bucket's CORS rule and the HTTP API's `corsPreflight` in
`phosto-stack.ts`, which is what lets `vite dev` talk to the deployed API. Changing
the dev port means changing both.

Design direction is a **poster wall** (Hallmark's Brutal theme, stamped at the
top of `styles.css`, tokens in `tokens.css`): near-white stock, 3px rules,
Libre Franklin 900 capitals in the heads, zero radius,
no shadow, and state flips in one frame. Colour belongs to the photographs,
which print in true colour. Two accents, one job each: `--color-accent`
(acid yellow, pastel red in dark mode) is a fill under ink for chosen, hovered
and favourited;
`--color-danger` is destructive actions only. The tilted yellow "A." stamp is
the one object off the grid.

**The wall, the roll index and the sheet are one mosaic** (`.mosaic-wrap` >
`.mosaic`): rows are a 3:2 cell of the column width, read off the wrapper with
`cqi`, so a `span-big` (2x2) is the same 3:2 twice the size and
`grid-auto-flow: dense` packs it (the album index excepted, above). What decides a cell's size is always a fact
about the photo: a hash of the id on the homepage (`wallSpans` in `Home.tsx`,
the first photo leads and the last four stay small so the wall closes square),
`photoCount >= BIG_ROLL` on the album index, and the favourite flag on a
sheet, the admin's and a share viewer's alike. Dense
packing means a big cell can sit a cell or two out of numeric order; the
photo numbers are printed, so the sheet still reads. The gutters between
cells are each cell's zero-blur 3px spread in `--color-rule-inverse`, a
near-paper cut in either theme rather than an ink rule. Big
and wide cells load `large`, small ones `thumb`: free in the admin (the cookie
covers `f/*`), and on the homepage `/api/favorites` signs both per photo.

## Imports

`functions/` is `module: NodeNext`, so relative imports must carry a `.js`
extension even though the sources are `.ts` — `import * as db from
'../shared/db.js'`. `web/` uses `moduleResolution: bundler` and does the opposite,
so don't copy an import style between the two.
