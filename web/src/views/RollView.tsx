import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  FAVORITES_ID,
  LIBRARY_ID,
  NOTE_MAX,
  TRASH_ID,
  saveAs,
  type AdminApi,
  type FolderView,
  type PhotoView,
} from '../api';
import {
  ContactSheet,
  EdgeHeader,
  EmptySheet,
  SkeletonSheet,
} from '../components/ContactSheet';
import { useDialog } from '../components/Dialog';
import { filterPhotos, filtersActive, NO_FILTERS, rollNames } from '../components/filters';
import { Lightbox } from '../components/Lightbox';
import { SelectionBar } from '../components/SelectionBar';
import { SharePanel } from '../components/SharePanel';
import { useSelection } from '../components/selection';
import { SheetFilters } from '../components/SheetFilters';
import { AdminNav } from '../components/AdminNav';
import { useUpload } from '../components/useUpload';

/**
 * The pending-photo poll, bounded.
 *
 * ponytail: a fixed ceiling rather than exponential backoff. Derivatives land in
 * seconds; anything still pending after two minutes is stuck, not slow. The
 * ceiling is the point — a photo that can *never* develop (a RAW-only .CR3 has
 * no preview extractor) had an open tab re-reading the whole library every four
 * seconds indefinitely, ~900 calls an hour. Raise the count if a slow batch ever outruns
 * it; do not remove it.
 */
const POLL_MS = 4000;
const POLL_ROUNDS = 30;

/**
 * Re-reads the sheet while any photo is still undeveloped, up to the ceiling.
 *
 * Derivatives land a few seconds after upload, so this polls while any are
 * pending. Each tick bumps the round count, which re-runs the effect and
 * restarts the timer — so the ceiling is reached by counting rounds rather than
 * by keeping a second clock.
 *
 * `stalled` is what the caller shows instead of a spinner that lies, and
 * `restart` puts the poll back on after *Check again* or a re-develop.
 */
function usePendingPoll(
  photos: PhotoView[] | undefined,
  refresh: () => Promise<void>,
  onError: (message: string) => void,
) {
  const [rounds, setRounds] = useState(0);
  const pending = photos?.filter((p) => !p.ready).length ?? 0;

  useEffect(() => {
    if (pending === 0 || rounds >= POLL_ROUNDS) return;
    const timer = setInterval(() => {
      setRounds((n) => n + 1);
      refresh().catch((err: Error) => onError(err.message));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pending, rounds, refresh, onError]);

  return {
    pending,
    stalled: pending > 0 && rounds >= POLL_ROUNDS,
    restart: () => setRounds(0),
  };
}

/** Bin size, in whichever unit reads as a quantity rather than a digit string. */
const humanBytes = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.round(bytes / 1e6)} MB`;

interface Props {
  api: AdminApi;
  /** The roll being looked at, or one of the three synthesised pseudo-rolls. */
  folder: FolderView;
  isLibrary: boolean;
  isTrash: boolean;
  isFavorites: boolean;
  folders?: FolderView[];
  onFolderUpdated: (folder: FolderView) => void;
  /** Filing an upload into a new album: add it to the shell's list and open it. */
  onFolderCreated: (folder: FolderView) => void;
  reloadFolders: () => Promise<void>;
  onSignOut: () => void;
}

/**
 * One roll's contact sheet, and everything that can be done from inside it.
 *
 * Mounted per roll — `key={folder.folderId}` in Admin — so changing rolls throws
 * this state away rather than unsetting it field by field. The sheet, the open
 * photo, the selection and the status line all describe the roll that was open,
 * and none of them survives leaving it.
 */
export function RollView({
  api,
  folder,
  isLibrary,
  isTrash,
  isFavorites,
  folders,
  onFolderUpdated,
  onFolderCreated,
  reloadFolders,
  onSignOut,
}: Props) {
  // No pseudo-roll has a folder record, so none can be renamed, given a note,
  // reordered, shared or deleted. One name for "this is a real roll" rather
  // than a growing `!isLibrary && !isTrash && …` at each of those.
  const isRoll = !isLibrary && !isTrash && !isFavorites;
  // undefined until the first listPhotos lands — an empty array is a real
  // answer ("empty roll"), and the two must not render the same.
  const [photos, setPhotos] = useState<PhotoView[]>();
  // Which rolls each photo is in. Only ever fetched for All photos — a roll
  // already knows its own membership, and this is the one thing the library
  // payload cannot answer.
  const [memberships, setMemberships] = useState<Record<string, string[]>>();
  // What the bin is costing, straight off the trash payload. Trash only.
  const [trashBytes, setTrashBytes] = useState<number>();
  const [filters, setFilters] = useState(NO_FILTERS);
  const [showFilters, setShowFilters] = useState(false);
  const filtering = showFilters || filtersActive(filters);
  const [openIndex, setOpenIndex] = useState<number>();
  const [sharing, setSharing] = useState(false);
  // Owned here rather than in the selection bar so this toolbar can grey out
  // while a batch runs — leaving the roll mid-delete is not a thing to offer.
  const [batching, setBatching] = useState(false);
  const [error, setError] = useState<string>();
  // What a batch actually did — "Added 12 photo(s) to Iceland (3 already there)",
  // or a running count while a long delete works through the selection.
  const [status, setStatus] = useState<string>();
  const { selected, setSelected, toggle, clear, retain } = useSelection();
  const { confirm, prompt, dialog } = useDialog();

  const folderId = folder.folderId;

  const refresh = useCallback(async () => {
    // Together, not in sequence: two independent reads, and the sheet should
    // not wait a second round trip to draw. Riding on refresh rather than its
    // own effect is what keeps memberships current after an attach or a delete,
    // both of which already call this.
    // Annotated rather than inferred: `{ photos, bytes }` is a subtype of
    // `{ photos }`, so a bare ternary reduces the union to the wider one and
    // loses `bytes` entirely. Optional here says only the trash sends it.
    const sheet: Promise<{ photos: PhotoView[]; bytes?: number }> =
      folderId === TRASH_ID
        ? api.listTrash()
        : folderId === LIBRARY_ID || folderId === FAVORITES_ID
          ? api.listLibrary()
          : api.listPhotos(folderId);

    const [{ photos, bytes }, membership] = await Promise.all([
      sheet,
      folderId === LIBRARY_ID ? api.listMemberships() : undefined,
    ]);
    // Favourites is a filter over the library, not a folder — narrowed here
    // rather than in `visible` so that the photo count, the empty state, Select
    // all and `retain` below all describe the sheet rather than the library
    // behind it.
    const onSheet =
      folderId === FAVORITES_ID ? photos.filter((p) => p.favoritedAt) : photos;

    setPhotos(onSheet);
    setMemberships(membership?.memberships);
    setTrashBytes(bytes);
    // Here rather than after a delete: any refresh can drop a photo, and a
    // selection holding a deleted id keeps the sheet in selection mode with
    // nothing visibly marked and no obvious way out.
    retain(onSheet.map((p) => p.photoId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderId]);

  // What is actually on the sheet. Photo numbers run over this, which is
  // correct: a contact sheet numbers what is printed on it — so the roll's
  // order is applied here, and All photos stays newest-first: it is an inbox,
  // and it has no folder record to hold the field.
  const visible = useMemo(() => {
    if (!photos) return photos;
    if (isLibrary) return filterPhotos(photos, filters, memberships);
    // Already in thrown-away order, which is the order the trash is read in.
    if (isTrash) return photos;
    // The API returns newest-first; reversing is the ascending sort.
    return folder.sortOrder === 'oldest' ? [...photos].reverse() : photos;
  }, [isLibrary, isTrash, photos, filters, memberships, folder.sortOrder]);

  // Over `visible`, not `photos`: select-all means what is printed on the sheet,
  // the same list the photo numbers and the lightbox run over.
  const allSelected =
    !!visible?.length && visible.every((p) => selected.has(p.photoId));

  useEffect(() => {
    refresh().catch((err: Error) => setError(err.message));
  }, [refresh]);

  // Not in the trash: an undeveloped photo in the bin is not waiting on
  // anything, and polling it would re-read the whole library for no answer.
  const { pending, stalled, restart } = usePendingPoll(
    isTrash ? undefined : photos,
    refresh,
    setError,
  );

  const checkAgain = () => {
    restart();
    refresh().catch((err: Error) => setError(err.message));
  };

  // Photos offers the upload too, since that is where new photos land. Filing
  // declined leaves you here, so it re-reads the sheet and starts the poll
  // that watches the new photos develop.
  const upload = useUpload({ api, folders, onFolderCreated, onUnfiled: checkAgain });

  const renameRoll = async () => {
    // Whitespace-only cancels rather than clearing the name — the dialog resolves
    // a blank as null. The API refuses it too, so this only saves the round trip.
    const name = await prompt({
      title: 'Rename this album',
      value: folder.name,
      confirmLabel: 'Rename',
    });
    if (!name) return;
    onFolderUpdated(await api.updateFolder(folderId, { name }));
  };

  /**
   * The roll's line about itself. Blank is a real answer here and clears it —
   * only cancelling returns null — which is why this checks for null rather
   * than falsiness the way renameRoll does.
   */
  const editNote = async () => {
    const note = await prompt({
      title: 'A line about this album',
      body: 'Shown on the share link and in its preview. Leave blank to remove it.',
      value: folder.note ?? '',
      multiline: true,
      maxLength: NOTE_MAX,
      confirmLabel: 'Save',
    });
    if (note === null) return;
    onFolderUpdated(await api.updateFolder(folderId, { note }));
  };

  /**
   * Drops the roll. No photo is at risk: a roll holds pointers, so the
   * photographs stay in the library and in any other roll they are in.
   */
  const deleteRoll = async () => {
    if (!photos) return;

    const ok = await confirm({
      title: `Delete the album “${folder.name}” and its share links?`,
      body: `The ${photos.length} photo(s) in it stay in Photos.`,
      confirmLabel: 'Delete album',
      danger: true,
    });
    if (!ok) return;

    setError(undefined);
    try {
      await api.deleteFolder(folderId);
      await reloadFolders();
      location.hash = '';
    } catch (err) {
      setError((err as Error).message);
      await refresh();
    }
  };

  const flipOrder = async () =>
    onFolderUpdated(
      await api.updateFolder(folderId, {
        sortOrder: folder.sortOrder === 'oldest' ? 'newest' : 'oldest',
      }),
    );

  const setCover = async (photo: PhotoView) => {
    // The lightbox stays open: the cover button filling in is the answer.
    onFolderUpdated(await api.updateFolder(folderId, { coverPhotoId: photo.photoId }));
  };

  /** Out of this roll only; the photograph stays in the library. */
  const removeFromRoll = async (photo: PhotoView) => {
    const ok = await confirm({
      title: `Remove ${photo.basename} from ${folder.name}?`,
      body: 'The photograph stays in your library and in any other album.',
      confirmLabel: 'Remove',
    });
    if (!ok) return;
    setOpenIndex(undefined);
    await api.detachPhotos(folderId, [photo.photoId]);
    setStatus(`Removed ${photo.basename} from ${folder.name}.`);
    await refresh();
    // The count changed, and removing the cover photo cleared it.
    await reloadFolders();
  };

  /** The one irreversible action, offered on a photo only from the trash. */
  const purgePhoto = async (photo: PhotoView) => {
    const ok = await confirm({
      title: `Permanently destroy ${photo.basename}?`,
      body:
        'This deletes the original, the RAW and the previews. There is no ' +
        'copy anywhere and this cannot be undone.',
      confirmLabel: 'Destroy',
      danger: true,
    });
    if (!ok) return;
    setOpenIndex(undefined);
    await api.purgePhoto(photo.photoId);
    await refresh();
  };

  /**
   * Throws one photo away. Not danger red and it does not say permanently,
   * because it is not: the photo goes to the trash with its bytes intact and
   * comes back from there. Emptying the trash is the irreversible half.
   */
  const removePhoto = async (photo: PhotoView) => {
    const ok = await confirm({
      title: `Move ${photo.basename} to the trash?`,
      body: 'It leaves every album it is in. Restore it from Trash to put it back.',
      confirmLabel: 'Move to trash',
    });
    if (!ok) return;
    await api.trashPhoto(photo.photoId);
    setOpenIndex(undefined);
    await refresh();
    await reloadFolders();
  };

  /** Back into the library, and into whichever of its old rolls still exist. */
  const restorePhoto = async (photo: PhotoView) => {
    setOpenIndex(undefined);
    await api.restorePhoto(photo.photoId);
    await refresh();
    await reloadFolders();
  };

  /**
   * Re-fires derive for one photo. The API copies the source onto itself and
   * returns; the derivatives arrive seconds later, so put the poll back on.
   */
  const develop = async (photo: PhotoView) => {
    setOpenIndex(undefined);
    setStatus(`Developing ${photo.basename} again…`);
    try {
      await api.develop(photo.photoId);
      restart();
    } catch (err) {
      setStatus(undefined);
      setError((err as Error).message);
    }
  };

  const download = async (photo: PhotoView, kind: 'original' | 'raw') => {
    saveAs(await api.download(photo.photoId, kind));
  };

  /**
   * Hearts a photo, or unhearts it.
   *
   * Written into the sheet first and reconciled by a refresh only if the call
   * fails: it is one boolean on one row, and re-reading the whole library to
   * paint a heart is the cost of the poll this view already had to bound. On
   * the favourites sheet an unheart drops the photo — `flatMap` over `map`, so
   * it leaves rather than lingers as a photo with no mark on it.
   */
  const toggleFavorite = async (photo: PhotoView) => {
    const on = !photo.favoritedAt;
    setPhotos((prev) =>
      prev?.flatMap((p) =>
        p.photoId !== photo.photoId
          ? p
          : isFavorites && !on
            ? []
            : { ...p, favoritedAt: on ? new Date().toISOString() : undefined },
      ),
    );
    // The open photo has just left the sheet; the lightbox would land on its
    // neighbour, which is not what pressing F asked for.
    if (isFavorites && !on) setOpenIndex(undefined);

    try {
      await api.setFavorite(photo.photoId, on);
    } catch (err) {
      setError((err as Error).message);
      await refresh();
    }
  };

  return (
    <>
      <AdminNav
        section={isLibrary ? 'photos' : isFavorites ? 'favorites' : isTrash ? 'trash' : 'albums'}
        onSignOut={onSignOut}
        disabled={batching}
      >
        {isLibrary && upload.button}

        {/* Here and not in SelectionBar: the bar only exists once something is
            selected, so it cannot be the way *in* to a selection. */}
        {visible && visible.length > 0 && (
          <button
            type="button"
            className="nav-link nav-sub"
            disabled={batching}
            onClick={() =>
              allSelected
                ? clear()
                : setSelected(new Set(visible.map((p) => p.photoId)))
            }
          >
            {allSelected ? 'Select none' : `Select all ${visible.length}`}
          </button>
        )}

        {/* Photos only, and folded away until asked for: the row wraps to three
            lines on a phone. It stays open while any filter is set, so a
            narrowed sheet never hides why it is narrowed. */}
        {isLibrary && photos && photos.length > 0 && (
          <button
            type="button"
            className="nav-link nav-sub"
            aria-expanded={filtering}
            disabled={filtersActive(filters)}
            onClick={() => setShowFilters((s) => !s)}
          >
            Filter
          </button>
        )}

        {/* Only an album has anything to push right; on its own the spacer
            would keep an empty trash's row alive. */}
        {isRoll && <div className="spacer" />}

        {/* An album is a sequence; Photos is an inbox and has no record to
            hold the field. Label says the order it is in, not the one it would
            switch to. */}
        {isRoll && (
          <button
            type="button"
            className="nav-link nav-sub btn-order"
            data-order={folder.sortOrder ?? 'newest'}
            disabled={batching}
            onClick={flipOrder}
          >
            {/* One glyph, rotated by CSS — the flip *is* the icon, and it points
                the way the sheet runs. */}
            <span className="order-arrow" aria-hidden="true">
              ↓
            </span>
            {folder.sortOrder === 'oldest' ? 'Oldest first' : 'Newest first'}
          </button>
        )}

        {isRoll && (
          <button
            type="button"
            className="nav-link nav-sub"
            aria-expanded={sharing}
            disabled={batching}
            onClick={() => setSharing((s) => !s)}
          >
            {sharing ? 'Cancel' : 'Share album'}
          </button>
        )}

        {/* Danger red because it destroys the album — but not a photograph. */}
        {isRoll && photos && (
          <button
            type="button"
            className="nav-link nav-sub nav-danger"
            disabled={batching}
            onClick={deleteRoll}
          >
            Delete album
          </button>
        )}
      </AdminNav>

      {/* The library is not a folder: nothing to rename. Reads off the filtered
          sheet, so the data line describes what is actually printed. */}
      <EdgeHeader
        name={folder.name}
        photos={visible ?? []}
        note={folder.note}
        onRename={isRoll ? renameRoll : undefined}
        onEditNote={isRoll ? editNote : undefined}
      />

      {isLibrary && upload.status}

      {/* All photos only: a roll is already the narrowing, and "in no roll"
          cannot mean anything inside one. */}
      {isLibrary && photos && photos.length > 0 && filtering && (
        <SheetFilters
          photos={photos}
          value={filters}
          onChange={setFilters}
          memberships={memberships}
          shown={visible?.length ?? 0}
        />
      )}

      {/* What the bin holds and what it is costing. Nothing sweeps it on a
          timer — the trash is emptied by selecting photos and destroying them,
          so the number has to be visible or it is a bill found later. */}
      {isTrash && photos && photos.length > 0 && (
        <p className="note" style={{ padding: '16px 24px' }}>
          {photos.length} {photos.length === 1 ? 'photo' : 'photos'} in the trash
          {trashBytes !== undefined && `, ${humanBytes(trashBytes)} still stored`}.
          Select photos to restore them, or to destroy them for good.
        </p>
      )}

      {isRoll && (
        <SharePanel
          api={api}
          folderId={folderId}
          open={sharing}
          onClose={() => setSharing(false)}
        />
      )}

      {stalled && (
        <p className="note" style={{ padding: '16px 24px' }}>
          {pending} {pending === 1 ? 'photo is' : 'photos are'} still undeveloped.
          Stopped checking. Open one to develop it again.{' '}
          <button type="button" className="btn" onClick={checkAgain}>
            Check again
          </button>
        </p>
      )}

      {status && <p className="note" style={{ padding: '16px 24px' }}>{status}</p>}
      {error && <p className="error" style={{ padding: '16px 24px' }}>{error}</p>}

      {!visible || !photos ? (
        <SkeletonSheet />
      ) : visible.length === 0 ? (
        <EmptySheet
          isLibrary={isLibrary}
          isTrash={isTrash}
          isFavorites={isFavorites}
          filtered={photos.length > 0}
          unfiledOnly={filters.unfiled && !filtersActive({ ...filters, unfiled: false })}
        />
      ) : (
        <ContactSheet
          photos={visible}
          selected={selected}
          onOpen={setOpenIndex}
          onToggle={toggle}
        />
      )}

      {selected.size > 0 && (
        <SelectionBar
          api={api}
          folder={folder}
          isLibrary={isLibrary}
          isTrash={isTrash}
          isFavorites={isFavorites}
          folders={folders}
          photos={photos ?? []}
          selected={selected}
          clear={clear}
          retain={retain}
          refresh={refresh}
          reloadFolders={reloadFolders}
          setStatus={setStatus}
          setError={setError}
          closeLightbox={() => setOpenIndex(undefined)}
          batching={batching}
          setBatching={setBatching}
        />
      )}

      {openIndex !== undefined && visible && (
        <Lightbox
          photos={visible}
          index={openIndex}
          // Only All photos has the memberships to answer it, and it is the
          // view where "which rolls is this in" is the open question.
          rollsOf={
            isLibrary && memberships
              ? (photo) => rollNames(memberships, folders, photo.photoId)
              : undefined
          }
          onClose={() => setOpenIndex(undefined)}
          onNavigate={setOpenIndex}
          onDownload={download}
          // One action bar everywhere; the view only decides which buttons it
          // gets. Cover and remove are roll actions; the trash offers only
          // taking a photo back out, or destroying it.
          onDelete={isTrash ? undefined : removePhoto}
          onSetCover={isRoll ? setCover : undefined}
          coverPhotoId={isRoll ? folder.coverPhotoId : undefined}
          onRemoveFromRoll={isRoll ? removeFromRoll : undefined}
          onRestore={isTrash ? restorePhoto : undefined}
          onPurge={isTrash ? purgePhoto : undefined}
          // Not a roll action either way: it re-runs the pipeline on the
          // photograph. Pointless on a trashed photo, which is going nowhere.
          onDevelop={isTrash ? undefined : develop}
          // Everywhere but the bin: a favourite is a property of the
          // photograph, so it is picked from whichever sheet it turns up on.
          onToggleFavorite={isTrash ? undefined : toggleFavorite}
        />
      )}

      {dialog}
    </>
  );
}
