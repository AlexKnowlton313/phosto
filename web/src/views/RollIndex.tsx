import { useLayoutEffect, useRef, useState } from 'react';
import type { AdminApi, FolderView } from '../api';
import { useDialog } from '../components/Dialog';
import { AdminNav } from '../components/AdminNav';
import { useUpload } from '../components/useUpload';

/** Frames at which a roll's tile doubles on the index. */
const BIG_ROLL = 100;

interface Tile {
  r: number;
  c: number;
  w: number;
  h: number;
}

/**
 * Places the index's tiles so the grid has no holes. CSS dense packing could
 * not promise that: a 2x2 that does not fit at the next free cell jumps down a
 * row and leaves paper behind it, and with a handful of albums there are no
 * small tiles left to fill it.
 *
 * Tiles are placed the way dense packing would, then every cell left open is
 * closed by growing a tile beside or above it, right first, then down, so a
 * long album keeps its 2x2 and the grid still comes out solid. A gap boxed in
 * by 2x2s on every side costs the last long album its 2x2.
 */
export function packTiles(big: boolean[], cols: number): Tile[] {
  // A hole the growing cannot reach is boxed in by 2x2s, so give up the last
  // one and try again. All-small always closes: its only gaps are at the end.
  for (const wanted = [...big]; ; ) {
    const { tiles, solid } = attempt(wanted, cols);
    const last = wanted.lastIndexOf(true);
    if (solid || last < 0) return tiles;
    wanted[last] = false;
  }
}

function attempt(big: boolean[], cols: number) {
  const taken: boolean[][] = [];
  const free = (r: number, c: number) => c < cols && !taken[r]?.[c];
  const take = ({ r, c, w, h }: Tile) => {
    for (let y = r; y < r + h; y++) for (let x = c; x < c + w; x++) (taken[y] ??= [])[x] = true;
  };
  const span = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

  // Row-major from the top every time, which is CSS's dense packing: a tile
  // lands in the first gap it fits.
  const fits = (r: number, c: number, n: number) =>
    span(r, n).every((y) => span(c, n).every((x) => free(y, x)));
  const tiles: Tile[] = [];
  for (const isBig of big) {
    const n = isBig && cols > 1 ? 2 : 1;
    let i = 0;
    while (!fits(Math.floor(i / cols), i % cols, n)) i++;
    const tile = { r: Math.floor(i / cols), c: i % cols, w: n, h: n };
    take(tile);
    tiles.push(tile);
  }

  const rows = taken.length;
  for (let grew = true; grew; ) {
    grew = false;
    for (const t of tiles) {
      const right = t.c + t.w;
      const below = t.r + t.h;
      if (span(t.r, t.h).every((y) => free(y, right))) {
        take({ r: t.r, c: right, w: 1, h: t.h });
        t.w++;
        grew = true;
      } else if (below < rows && span(t.c, t.w).every((x) => free(below, x))) {
        take({ r: below, c: t.c, w: t.w, h: 1 });
        t.h++;
        grew = true;
      }
    }
  }
  const solid = span(0, rows).every((y) => span(0, cols).every((x) => !free(y, x)));
  return { tiles, solid };
}

/** Explicit lines for one packed tile; nothing for the first, unmeasured paint. */
const place = (tile?: Tile) =>
  tile && {
    gridColumn: `${tile.c + 1} / span ${tile.w}`,
    gridRow: `${tile.r + 1} / span ${tile.h}`,
  };

interface Props {
  api: AdminApi;
  onSignOut: () => void;
  folders?: FolderView[];
  onFolderCreated: (folder: FolderView) => void;
  /** Whatever went wrong loading the folder list — this view has the screen. */
  loadError?: string;
}

/** The album index: every album as a tile, and the two ways to make more. */
export function RollIndex({ api, onSignOut, folders, onFolderCreated, loadError }: Props) {
  const { prompt, dialog } = useDialog();
  const [error, setError] = useState<string>();
  const upload = useUpload({ api, folders, onFolderCreated });

  // The column count is the stylesheet's (container queries set --cols), read
  // back off the grid so the packer and the CSS can never disagree.
  const grid = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(0);
  useLayoutEffect(() => {
    const el = grid.current;
    if (!el) return;
    const observer = new ResizeObserver(() =>
      setCols(Number(getComputedStyle(el).getPropertyValue('--cols')) || 1),
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // The New album tile is never big. A roll is as big as it is long: a shoot
  // of a hundred frames or more asks for a 2x2 tile.
  const tiles = cols
    ? packTiles([false, ...(folders ?? []).map((f) => f.photoCount >= BIG_ROLL)], cols)
    : [];

  const newFolder = async () => {
    const name = await prompt({ title: 'Name this album', confirmLabel: 'Create' });
    if (!name) return;
    setError(undefined);
    try {
      onFolderCreated(await api.createFolder(name));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const shown = error ?? loadError;

  return (
    <>
      <AdminNav section="albums" onSignOut={onSignOut}>
        {upload.button}
        {/* Also the first tile in the grid; here so it sits with the other
            thing this screen makes, in the same place on every screen. */}
        <button
          type="button"
          className="nav-link nav-sub"
          disabled={upload.uploading}
          onClick={newFolder}
        >
          Create album
        </button>
      </AdminNav>

      <header className="edge">
        <h1 className="edge-name">Albums</h1>
        <div className="edge-data">
          <span>
            {folders?.length ?? 0} {folders?.length === 1 ? 'album' : 'albums'}
          </span>
        </div>
      </header>

      {upload.status}
      {shown && <p className="error" style={{ padding: '16px 24px' }}>{shown}</p>}

      {/* Rolls and nothing else — every tile here is a folder record, and
          every one of them can carry a cover. */}
      <div className="mosaic-wrap">
      <div className="mosaic rolls" ref={grid}>
        {/* First rather than last: it is the only way to make a roll, and a
            fixed corner is one the hand learns. A trailing tile would walk
            further down the page with every roll added. */}
        <button
          type="button"
          className="roll roll-new"
          style={place(tiles[0])}
          disabled={upload.uploading}
          onClick={newFolder}
        >
          <span className="roll-text">
            <span className="roll-plus" aria-hidden="true">
              +
            </span>
            <span className="roll-name">New album</span>
          </span>
        </button>

        {folders?.map((folder, index) => {
          // Any tile the packer grew past one cell takes the large derivative
          // to fill it. The admin cookie covers all of f/*, so the bigger file
          // costs no signature.
          const tile = tiles[index + 1];
          const big = Boolean(tile && (tile.w > 1 || tile.h > 1));
          return (
          <button
            type="button"
            key={folder.folderId}
            className={[
              'roll',
              folder.coverPhotoId && 'roll-cover',
              big && 'roll-big',
            ]
              .filter(Boolean)
              .join(' ')}
            style={place(tile)}
            onClick={() => (location.hash = folder.folderId)}
          >
            {folder.coverPhotoId && (
              // alt="" so a deleted cover collapses to the plain tile rather
              // than a broken-image icon. No JS fallback needed.
              <img
                src={`/f/${folder.coverPhotoId}/${big ? 'large' : 'thumb'}.webp`}
                alt=""
              />
            )}
            <div className="roll-text">
              <div className="roll-name">{folder.name}</div>
              <div className="roll-meta">
                {folder.photoCount} {folder.photoCount === 1 ? 'frame' : 'frames'}
              </div>
            </div>
          </button>
          );
        })}
      </div>
      </div>

      {dialog}
    </>
  );
}
