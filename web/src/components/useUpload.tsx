import { useRef, useState } from 'react';
import {
  LIBRARY_ID,
  NEW_ROLL,
  uploadFile,
  type AdminApi,
  type FolderView,
} from '../api';
import { useDialog } from './Dialog';

/** Enough to saturate a connection without starving the UI thread. */
const UPLOAD_CONCURRENCY = 4;

/** `createUploads`' own cap. The client slices to it rather than hit the 400. */
const BATCH = 200;

/** Filename without its extension — what pairs XT300024.JPG with .RAF. */
const stemOf = (filename: string) => filename.replace(/\.[^.]+$/, '');

/**
 * Slices a card dump into batches the upload route will accept.
 *
 * The route makes one photo per basename per call, which decides both rules
 * here. A JPEG and its RAW travel together, or they become two photographs that
 * nothing afterwards can pair back up. Two different shots with the same name
 * (two cards, or a counter that rolled over) travel apart, or they become one
 * photo and the second file overwrites the first.
 *
 * ponytail: same-named shots are told apart by a repeated filename, in time
 * order. A RAW-only shot followed by a JPEG-only one of the same name still
 * pairs up; compare `lastModified` gaps if a selection ever mixes those.
 */
function batchFiles(files: File[]): File[][] {
  const shots = new Map<string, File[][]>();
  for (const file of [...files].sort((a, b) => a.lastModified - b.lastModified)) {
    const stem = stemOf(file.name);
    const same = shots.get(stem) ?? [];
    shots.set(stem, same);
    const last = same[same.length - 1];
    // Case-insensitive because the storage key lowercases the extension.
    const taken = last?.some((f) => f.name.toLowerCase() === file.name.toLowerCase());
    if (last && !taken) last.push(file);
    else same.push([file]);
  }

  const batches: Array<{ files: File[]; stems: Set<string> }> = [];
  for (const [stem, same] of shots) {
    for (const shot of same) {
      let batch = batches.find(
        (b) => !b.stems.has(stem) && b.files.length + shot.length <= BATCH,
      );
      if (!batch) batches.push((batch = { files: [], stems: new Set() }));
      batch.files.push(...shot);
      batch.stems.add(stem);
    }
  }
  return batches.map((b) => b.files);
}

interface UploadState {
  total: number;
  done: number;
  fraction: number;
}

/**
 * The only way a photograph enters the library, offered as *Add photos* in the
 * nav of the Albums index and of Photos. Photos land in the library and in no
 * album, which is what a photo belonging to nobody means, so there is never a
 * "which album did this go to"; filing them is the dialog at the end.
 *
 * Returns the nav button (with its hidden file input) and the status block
 * (progress, error and this hook's own dialogs) for the screen to place.
 */
export function useUpload({
  api,
  folders,
  onFolderCreated,
  onUnfiled = () => (location.hash = LIBRARY_ID),
}: {
  api: AdminApi;
  folders?: FolderView[];
  onFolderCreated: (folder: FolderView) => void;
  /** Filing declined. Photos re-reads its sheet; anywhere else goes to Photos. */
  onUnfiled?: () => void;
}) {
  const [upload, setUpload] = useState<UploadState>();
  const [error, setError] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const { confirm, choose, prompt, dialog } = useDialog();

  /**
   * "You have uploaded these files before." Name and byte size together: cameras
   * reuse names across cards, so a name alone says nothing. Still a hint and not
   * a fact (uncompressed RAWs are all one size), so this warns and lets the
   * upload through. The mistake it catches is the same card mounted twice.
   *
   * ponytail: one `listLibrary` per upload gesture rather than plumbing the
   * library through Admin into a view that otherwise has no use for it. Same
   * query All photos runs. Lift it up if the index ever needs the
   * photos for something else.
   */
  const confirmDuplicates = async (list: File[]) => {
    const known = new Set(
      await api
        .listLibrary()
        .then((r) => r.photos.flatMap((p) => (p.sizes ?? []).map((size) => `${p.basename}/${size}`)))
        .catch(() => []),
    );
    const clash = list
      .filter((f) => known.has(`${stemOf(f.name)}/${f.size}`))
      .map((f) => f.name);
    if (clash.length === 0) return true;

    return confirm({
      title: `${clash.length} of these files look already uploaded`,
      body:
        `${clash.slice(0, 3).join(', ')}${clash.length > 3 ? '…' : ''} — the ` +
        'library has files with the same name and size. Uploading again stores a ' +
        'second copy as separate photos.',
      confirmLabel: 'Upload anyway',
    });
  };

  /**
   * The ids are in hand the moment the uploads are issued, so filing is one
   * dialog rather than a trip through All photos. Cancel is a first-class
   * answer: the photos are in the library either way.
   */
  const fileFrames = async (photoIds: string[]): Promise<boolean> => {
    const choice = await choose({
      title: `${photoIds.length} photo(s) uploaded. Add them to an album?`,
      body: 'They are in the library either way — Cancel leaves them unfiled.',
      options: [
        { id: NEW_ROLL, name: 'New album…' },
        ...(folders ?? []).map((f) => ({
          id: f.folderId,
          name: f.name,
          note: `${f.photoCount} photos`,
        })),
      ],
    });
    if (!choice) return false;

    let target = folders?.find((f) => f.folderId === choice);
    if (choice === NEW_ROLL) {
      const name = await prompt({ title: 'Name this album', confirmLabel: 'Create' });
      if (!name) return false;
      target = await api.createFolder(name);
    }
    if (!target) return false;

    await api.attachPhotos(target.folderId, photoIds);

    // A roll made here has to reach the shell's list before the hash points at
    // it, or Admin cannot resolve the id and bounces back to this index.
    // `onFolderCreated` does both; an existing roll only needs the hash.
    if (choice === NEW_ROLL) onFolderCreated(target);
    else location.hash = target.folderId;
    return true;
  };

  // Uploads land in the library, in no roll — which is what a photo belonging to
  // nobody means. Filing is a second step, from All photos with "Add to roll…".
  const handleFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const list = [...files];
    setError(undefined);

    try {
      if (!(await confirmDuplicates(list))) return;

      // One call per 200 files, in parallel: the batches share no record and no
      // roll counter, so nothing contends. A 512-photo card is three Lambda
      // invocations instead of a 400 that refused the whole selection.
      const batches = await Promise.all(
        batchFiles(list).map(async (files) => {
          const res = await api.requestUploads(files);
          // Matched inside the batch, the only place a filename is unique.
          const byName = new Map(files.map((f) => [f.name, f]));
          return {
            noPreview: res.noPreview,
            uploads: res.uploads.map((u) => ({ ...u, file: byName.get(u.filename) })),
          };
        }),
      );
      const uploads = batches.flatMap((b) => b.uploads);
      const noPreview = batches.flatMap((b) => b.noPreview);
      const progress = new Array<number>(uploads.length).fill(0);

      setUpload({ total: uploads.length, done: 0, fraction: 0 });

      let done = 0;
      let cursor = 0;

      const report = () =>
        setUpload({
          total: uploads.length,
          done,
          fraction: progress.reduce((a, b) => a + b, 0) / uploads.length,
        });

      const worker = async () => {
        while (cursor < uploads.length) {
          const slot = cursor++;
          const item = uploads[slot];
          if (!item.file) continue;

          await uploadFile(item.url, item.file, (fraction) => {
            progress[slot] = fraction;
            report();
          });

          progress[slot] = 1;
          done += 1;
          report();
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(UPLOAD_CONCURRENCY, uploads.length) }, worker),
      );

      setUpload(undefined);

      // Said here rather than left to be discovered as photos stuck at
      // DEVELOPING: these are stored and downloadable, they just have no
      // preview and never will. After the upload, not before — the records and
      // presigned URLs already exist by the time the API can answer, so a
      // cancel at this point would strand them.
      if (noPreview.length > 0) {
        await confirm({
          title: `${noPreview.length} file(s) stored without a preview`,
          body:
            `${noPreview.slice(0, 3).join(', ')}${noPreview.length > 3 ? '…' : ''} ` +
            'are RAW formats with no embedded-preview extractor. They stay in the ' +
            'library and download fine, but will show no thumbnail.',
          confirmLabel: 'OK',
        });
      }

      // File them now, while the ids are still in hand. Declining lands on All
      // photos as before; the hash change loads whichever sheet they went to.
      const ids = [...new Set(uploads.map((u) => u.photoId))];
      if (!(await fileFrames(ids))) onUnfiled();
    } catch (err) {
      setUpload(undefined);
      setError((err as Error).message);
    } finally {
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const button = (
    <>
        {/* The only upload in the app. Photos go to the library, not to an
            album — nothing here has to answer "which one". */}
        <button
          type="button"
          className="nav-link nav-sub"
          disabled={Boolean(upload)}
          onClick={() => fileInput.current?.click()}
        >
          Add photos
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          accept=".jpg,.jpeg,.png,.heic,.heif,.hif,.raf,.dng,.cr2,.cr3,.nef,.arw,.orf,.rw2"
          hidden
          onChange={(e) => handleFiles(e.target.files)}
        />
    </>
  );

  const status = (
    <>
      {upload && (
        <>
          <div className="progress">
            <div
              className="progress-bar"
              style={{ transform: `scaleX(${upload.fraction})` }}
            />
          </div>
          <p className="note" style={{ padding: '8px 24px' }}>
            Uploading {upload.done} of {upload.total}…
          </p>
        </>
      )}

      {error && <p className="error" style={{ padding: '16px 24px' }}>{error}</p>}
      {dialog}
    </>
  );

  return { button, status, uploading: Boolean(upload) };
}
