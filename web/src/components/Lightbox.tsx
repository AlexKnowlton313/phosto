import { useEffect, useRef, type ReactNode } from 'react';
import type { PhotoView } from '../api';
import { modalOpen } from './Dialog';

type View = { scale: number; x: number; y: number };

const UNZOOMED: View = { scale: 1, x: 0, y: 0 };

/**
 * Zoom lives in a ref and is written straight to the img, not held in state.
 *
 * Clamping a pan means measuring the element being transformed, so as a state
 * updater this was not a function of its argument at all — it read the DOM, and
 * an updater React may call more than once, whenever it likes, has to be pure.
 * Nothing renders off the zoom either, so it was never data: it is a paint, and
 * as one it also stops a wheel gesture re-rendering the photo at 60Hz.
 */
const paint = (img: HTMLImageElement | null, v: View) => {
  if (!img) return;
  img.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.scale})`;
  img.style.cursor = v.scale > 1 ? 'grab' : '';
};

const HEART = 'M8 14 1.9 8.1A3.6 3.6 0 0 1 8 3.6a3.6 3.6 0 0 1 6.1 4.5Z';
const DOWNLOAD = 'M8 1.5v8.5M4.5 6.5 8 10l3.5-3.5M2 11.5v3h12v-3';
const BIN = 'M1.5 4h13M6 4V1.5h4V4M3 4l1 10.5h8L13 4';

/**
 * One square in the action bar: an icon, named by its label (which is also the
 * tooltip), and a filled shape when `pressed`. Paths that should stay outlined
 * say `fill="none"` themselves.
 */
function Act({
  label,
  text,
  pressed,
  danger,
  onClick,
  children,
}: {
  label: string;
  text?: string;
  pressed?: boolean;
  danger?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={danger ? 'lightbox-act act-danger' : 'lightbox-act'}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {children}
      </svg>
      {text && <span aria-hidden="true">{text}</span>}
    </button>
  );
}

interface Props {
  photos: PhotoView[];
  index: number;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onDownload: (photo: PhotoView, kind: 'original' | 'raw') => void;
  /** Only supplied in the admin view; viewers never see a delete control. */
  onDelete?: (photo: PhotoView) => void;
  /** Trash only, and the one thing worth offering on a photo in the bin. */
  onRestore?: (photo: PhotoView) => void;
  /** Admin only, same as onDelete. Absent in the library, which is not a roll. */
  onSetCover?: (photo: PhotoView) => void;
  /** The roll's current cover, so its button can read as set. */
  coverPhotoId?: string;
  /** Album only: takes the photo out of this roll and nothing else. */
  onRemoveFromRoll?: (photo: PhotoView) => void;
  /** Trash only: the irreversible one. */
  onPurge?: (photo: PhotoView) => void;
  /** Admin only. Offered on an undeveloped photo — a viewer never sees one. */
  onDevelop?: (photo: PhotoView) => void;
  /** Admin only. Absent in the trash, where a heart on a photo in the bin would
   * put it on a homepage it is not on. */
  onToggleFavorite?: (photo: PhotoView) => void;
  /**
   * The rolls this photo is in, by name. Admin All-photos only: a share viewer
   * has no rolls, and inside a roll the answer is the roll you are already in.
   * Absent means "don't say"; an empty array means "in no roll", which is the
   * whole reason this is here.
   */
  rollsOf?: (photo: PhotoView) => string[];
}

export function Lightbox({
  photos,
  index,
  onClose,
  onNavigate,
  onDownload,
  onDelete,
  onRestore,
  onSetCover,
  coverPhotoId,
  onRemoveFromRoll,
  onPurge,
  onDevelop,
  onToggleFavorite,
  rollsOf,
}: Props) {
  const photo = photos[index];
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);

  /** Current zoom, as a transform on the img: `translate(x, y) scale(scale)`. */
  const view = useRef<View>(UNZOOMED);

  // A new photo arrives in the same <img>, so the transform outlives its
  // subject unless it is cleared here.
  useEffect(() => {
    view.current = UNZOOMED;
    paint(stage.current?.querySelector('img') ?? null, UNZOOMED);
  }, [index]);

  // Native modal: the top layer is what puts this over the sheet without a
  // z-index argument, and Esc closing it comes from the platform. showModal()
  // also moves focus into the dialog, so keyboard and screen-reader users are
  // not left behind the overlay.
  //
  // Closing hands focus back to whatever showModal() captured as the opener —
  // ring and all, since a restored focus matches :focus-visible — which left the
  // focus outline painted on a cell the user had only clicked. So the opener is
  // blurred *before* showModal(), and only a keyboard opener is handed focus
  // back on the way out. Blurring on close instead does not work: the UA's own
  // restoration runs after it.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const restore = opener?.matches(':focus-visible') ?? false;
    if (!restore) opener?.blur?.();
    dialog.current?.showModal();
    // showModal() focuses the first button, the arrow, and paints its ring.
    // A pointer opener gets the dialog itself instead; the arrow keys work
    // from there and Tab still reaches every button.
    if (!restore) dialog.current?.focus();
    return () => {
      if (restore) opener?.focus?.();
    };
  }, []);

  // Esc and a backdrop click both close the element without telling React, so
  // the state that mounted it has to follow the DOM back down.
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    const closed = () => onClose();
    el.addEventListener('close', closed);
    return () => el.removeEventListener('close', closed);
  }, [onClose]);

  // The overlay covers the sheet but does not stop it scrolling underneath.
  // Locked on <html>, not <body>: html carries overflow-x: clip, so a hidden
  // body becomes its own scroller and the page snaps to the top, and the
  // sheet comes back there on close instead of where it was opened.
  useEffect(() => {
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = 'hidden';
    return () => {
      root.style.overflow = previous;
    };
  }, []);

  // Wheel on desktop, pinch on touch. The transform is on the img, so the
  // fit-to-stage sizing in styles.css stays the 1x state and zooming out always
  // lands back on it exactly — no re-derived "fit" scale to drift from it.
  useEffect(() => {
    const node = stage.current;
    if (!node) return;

    // Keep the photo covering the stage: pan no further than the overhang the
    // zoom actually created, and centre whichever axis has none. offsetWidth is
    // the layout size, unlike getBoundingClientRect, which already has the
    // transform we are computing baked in.
    const contain = (v: View): View => {
      const img = node.querySelector('img');
      if (!img) return v;
      const limitX = Math.max(0, (img.offsetWidth * v.scale - node.clientWidth) / 2);
      const limitY = Math.max(0, (img.offsetHeight * v.scale - node.clientHeight) / 2);
      return {
        scale: v.scale,
        x: Math.min(Math.max(v.x, -limitX), limitX),
        y: Math.min(Math.max(v.y, -limitY), limitY),
      };
    };

    const show = (next: View) => {
      view.current = next;
      paint(node.querySelector('img'), next);
    };

    // Zoom about a screen point, keeping whatever is under it under it: with
    // `translate(x) scale(s)` about the centre, a content point sits at
    // p = x + s·c, so holding p fixed across s → s·k gives x' = p − k(p − x).
    const zoomAbout = (factor: number, clientX: number, clientY: number) => {
      const v = view.current;
      const scale = Math.min(Math.max(v.scale * factor, 1), 6);
      if (scale === 1) return show(UNZOOMED);
      const k = scale / v.scale;
      const box = node.getBoundingClientRect();
      const px = clientX - box.left - box.width / 2;
      const py = clientY - box.top - box.height / 2;
      show(contain({ scale, x: px - k * (px - v.x), y: py - k * (py - v.y) }));
    };

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomAbout(Math.exp(-event.deltaY * 0.002), event.clientX, event.clientY);
    };

    const points = new Map<number, { x: number; y: number }>();
    let spread = 0;
    const spreadOf = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      Math.hypot(a.x - b.x, a.y - b.y);

    const onDown = (event: PointerEvent) => {
      // Leave the nav and bar buttons their own gestures.
      if ((event.target as HTMLElement).closest('button')) return;
      node.setPointerCapture(event.pointerId);
      points.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const [a, b] = [...points.values()];
      if (b) spread = spreadOf(a, b);
    };

    const onMove = (event: PointerEvent) => {
      const previous = points.get(event.pointerId);
      if (!previous) return;
      points.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const [a, b] = [...points.values()];

      if (b) {
        const next = spreadOf(a, b);
        if (spread > 0) zoomAbout(next / spread, (a.x + b.x) / 2, (a.y + b.y) / 2);
        spread = next;
      } else if (view.current.scale > 1) {
        const v = view.current;
        show(
          contain({
            ...v,
            x: v.x + event.clientX - previous.x,
            y: v.y + event.clientY - previous.y,
          }),
        );
      }
    };

    const onUp = (event: PointerEvent) => {
      points.delete(event.pointerId);
      spread = 0;
    };

    node.addEventListener('wheel', onWheel, { passive: false });
    node.addEventListener('pointerdown', onDown);
    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerup', onUp);
    node.addEventListener('pointercancel', onUp);
    return () => {
      node.removeEventListener('wheel', onWheel);
      node.removeEventListener('pointerdown', onDown);
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerup', onUp);
      node.removeEventListener('pointercancel', onUp);
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A confirm dialog opened from here owns the keyboard until it is answered.
      // Escape is not here: the dialog element cancels itself, and the `close`
      // listener above is what tells React about it.
      if (modalOpen()) return;
      if (event.key === 'ArrowRight') onNavigate(Math.min(index + 1, photos.length - 1));
      if (event.key === 'ArrowLeft') onNavigate(Math.max(index - 1, 0));
      // Picking favourites is done in a pass over a roll, so it wants a key.
      // Guarded on a bare F: a modifier means a browser shortcut.
      const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
      if (plain && event.key.toLowerCase() === 'f' && photo) onToggleFavorite?.(photo);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, photos.length, onNavigate, onToggleFavorite, photo]);

  // Warm the neighbours so arrowing through the roll does not flash empty.
  useEffect(() => {
    for (const neighbour of [photos[index - 1], photos[index + 1]]) {
      if (neighbour?.ready) new Image().src = neighbour.urls.large;
    }
  }, [index, photos]);

  if (!photo) return null;

  const exif = [
    photo.camera,
    photo.lens,
    photo.focalLength,
    photo.aperture,
    photo.shutter,
    photo.iso ? `ISO ${photo.iso}` : undefined,
  ].filter(Boolean) as string[];

  const rolls = rollsOf?.(photo);

  return (
    <dialog className="lightbox" aria-label={photo.basename} ref={dialog} tabIndex={-1}>
      {/* close() rather than onClose(), so every way out of here — button,
          Esc, backdrop — leaves through the same `close` event. */}
      <button
        type="button"
        className="nav-link nav-sub lightbox-close"
        onClick={() => dialog.current?.close()}
      >
        Close
      </button>

      <div className="lightbox-stage" ref={stage}>
        <img
          src={photo.urls.large}
          alt={photo.basename}
          /* A mouse drag on an img starts native drag-and-drop, which cancels
             the pointer stream a few pixels in and kills panning. */
          draggable={false}
        />

        {index > 0 && (
          <button
            type="button"
            className="lightbox-nav prev"
            onClick={() => onNavigate(index - 1)}
            aria-label="Previous photo"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M13 3 6 10l7 7" fill="none" stroke="currentColor" strokeWidth="3" />
            </svg>
          </button>
        )}
        {index < photos.length - 1 && (
          <button
            type="button"
            className="lightbox-nav next"
            onClick={() => onNavigate(index + 1)}
            aria-label="Next photo"
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="m7 3 7 7-7 7" fill="none" stroke="currentColor" strokeWidth="3" />
            </svg>
          </button>
        )}

        {/* One bar for every view: each action shows where it applies and the
            rest are simply absent, so a button is always in the same order. */}
        <div className="lightbox-actions" role="toolbar" aria-label="Photo actions">
          {/* Reads as its state: a filled heart is what the sheet shows.
              Undeveloped photos have no thumbnail for the homepage to hang. */}
          {onToggleFavorite && photo.ready && (
            <Act
              label={photo.favoritedAt ? 'Remove from favorites (F)' : 'Add to favorites (F)'}
              pressed={Boolean(photo.favoritedAt)}
              onClick={() => onToggleFavorite(photo)}
            >
              <path d={HEART} />
            </Act>
          )}
          {/* A photo with no derivative has no thumb.webp to use as a cover.
              Pressing the set one does nothing: a roll always has a cover once
              it has had one, and the API has no "none". */}
          {onSetCover && photo.ready && (
            <Act
              label={photo.photoId === coverPhotoId ? 'Album cover' : 'Set as album cover'}
              pressed={photo.photoId === coverPhotoId}
              onClick={() => photo.photoId !== coverPhotoId && onSetCover(photo)}
            >
              <rect x="1.5" y="2.5" width="13" height="11" fill="none" />
              <path d="M2 13 6.5 7l3 4 2-2.5 3 4.5Z" />
            </Act>
          )}
          {photo.canDownload && (
            <Act label="Download JPEG" text="JPG" onClick={() => onDownload(photo, 'original')}>
              <path d={DOWNLOAD} fill="none" />
            </Act>
          )}
          {/* The API zeroes hasRaw on a share, so only the owner ever sees this. */}
          {photo.hasRaw && (
            <Act label="Download RAW" text="RAW" onClick={() => onDownload(photo, 'raw')}>
              <path d={DOWNLOAD} fill="none" />
            </Act>
          )}
          {/* Nothing to look at on an undeveloped photo — this is the one thing
              worth offering on it. */}
          {onDevelop && !photo.ready && (
            <Act label="Develop again" onClick={() => onDevelop(photo)}>
              <path d="M13.5 8A5.5 5.5 0 1 1 11.9 4.1M12 1v3.5H8.5" fill="none" />
            </Act>
          )}
          {onRestore && (
            <Act label="Restore" onClick={() => onRestore(photo)}>
              <path d="M5 1.5 1.5 5 5 8.5M1.5 5H10a4.5 4.5 0 0 1 0 9H6" fill="none" />
            </Act>
          )}
          {onRemoveFromRoll && (
            <Act label="Remove from album" onClick={() => onRemoveFromRoll(photo)}>
              <rect x="1.5" y="2.5" width="13" height="11" fill="none" />
              <path d="M5 8h6" fill="none" />
            </Act>
          )}
          {/* Not red and not "Delete": this moves the photo to the trash with
              every byte intact. Destroying one is a Trash action. */}
          {onDelete && (
            <Act label="Move to trash" onClick={() => onDelete(photo)}>
              <path d={BIN} fill="none" />
            </Act>
          )}
          {onPurge && (
            <Act label="Destroy permanently" danger onClick={() => onPurge(photo)}>
              <path d={BIN} fill="none" />
              <path d="M6.5 7.5 9.5 11M9.5 7.5 6.5 11" fill="none" />
            </Act>
          )}
        </div>
      </div>

      <div className="lightbox-bar">
        <div>
          <div className="lightbox-title">
            <strong>{String(index + 1).padStart(2, '0')}</strong>
            <span>{photo.basename}</span>
          </div>
          {exif.length > 0 && (
            <div className="exif">
              {exif.map((item) => (
                <span key={item}>{item}</span>
              ))}
            </div>
          )}
          {/* Plain muted text: being unfiled is a fact about the photo, not a
              warning. */}
          {rolls && (
            <div className="exif">
              <span>{rolls.length > 0 ? `In ${rolls.join(', ')}` : 'In no album'}</span>
            </div>
          )}
        </div>
      </div>
    </dialog>
  );
}
