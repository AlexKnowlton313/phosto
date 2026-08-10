export interface Folder {
  folderId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  photoCount: number;
  coverPhotoId?: string;
  /**
   * Which end of the roll frame 01 is. Absent means 'newest', which is what every
   * roll created before this field did. A property of the sort callers already do
   * after reading — no key moves, and membership sort keys are untouched.
   */
  sortOrder?: 'newest' | 'oldest';
  /**
   * One paragraph of plain text about the roll, shown under the share's header
   * and as its `og:description`. Plain text on purpose: it goes into an OG
   * attribute and into the DOM, and a string `escapeAttr` handles is one fewer
   * injection surface than markdown would be. `''` is how a note is cleared.
   */
  note?: string;
}

/**
 * A photograph, owned by nobody.
 *
 * There is no `folderId` here and none in any key it names. A photo is a row in
 * one library; a folder is a set of pointers at rows. That is what lets one frame
 * appear in several rolls, and it is why deleting a roll can no longer destroy an
 * image — nothing lives *inside* a folder to be taken down with it.
 */
export interface Photo {
  photoId: string;
  /** Original filename stem, e.g. "XT300024". This is what pairs JPEG with RAW. */
  basename: string;
  takenAt: string;
  uploadedAt: string;
  /** Extension of the display original, e.g. "jpg". Absent for raw-only photos. */
  originalExt?: string;
  originalBytes?: number;
  /** Extension of the RAW sidecar, e.g. "RAF". Absent when there is no RAW. */
  rawExt?: string;
  rawBytes?: number;
  hasRaw: boolean;
  /** Set once the derive Lambda has written thumb/large. */
  derivedAt?: string;
  /**
   * In the trash, and when it went there.
   *
   * Not a tombstone: every byte the photograph owns is still in the bucket and
   * still where it was, because a trash whose bytes are gone is a list of
   * filenames. What the flag actually does is take the frame out of
   * `listLibrary` — the memberships are unpicked separately, so no roll counts
   * it and no share can list it.
   */
  deletedAt?: string;
  /**
   * The rolls it was in when it was trashed, so Restore can put it back in them.
   * Rolls deleted in the meantime are skipped on the way out.
   */
  wasIn?: string[];
  /**
   * Picked out by the owner, and when. Absent means not a favourite — the same
   * shape as `deletedAt`, and for the same reason: a flag on the photograph
   * rather than membership of a folder, because a favourite is not a roll. A
   * roll would read as *filed* to the unfiled filter, would be renameable and
   * deletable, and would cost a transaction and a `photoCount` bump per heart.
   *
   * It is also the only field the public homepage reads, so nothing about it is
   * owner-private except the list itself, which the owner curates.
   */
  favoritedAt?: string;
  /** Populated from EXIF when available — shown in the lightbox. */
  camera?: string;
  lens?: string;
  iso?: number;
  aperture?: string;
  shutter?: string;
  focalLength?: string;
}

/**
 * One photo's presence in one folder. The only thing that ties the two together,
 * and cheap enough that a frame can be in as many rolls as you like.
 *
 * `uploadedAt` is carried so the item can sort itself in `gsi1` without a lookup
 * back at the photo, and it is `uploadedAt` rather than `takenAt` because derive
 * corrects `takenAt` from EXIF afterwards and a sort key cannot be updated in
 * place. Callers sort by `takenAt` after reading.
 */
export interface Membership {
  photoId: string;
  folderId: string;
  uploadedAt: string;
}

export interface Share {
  /** SHA-256 of the token. The token itself is never stored. */
  tokenHash: string;
  folderId: string;
  createdAt: string;
  /**
   * Unix seconds; also the DynamoDB TTL attribute. Absent means the link never
   * expires — TTL only deletes items that carry the attribute, so leaving it off
   * is the whole implementation. Only `deleteShare` ends one of these.
   */
  expiresAt?: number;
  allowDownload: boolean;
  label?: string;
  /** Opens of the share page, not viewers: a reload counts again. */
  views?: number;
  lastViewedAt?: string;
}

/**
 * Two sizes, not three. `thumb` fills the contact sheet and `large` is what the
 * lightbox renders; a middle size was written for every photo and never displayed
 * by anything, so it was a third of the derive cost and storage for nothing.
 */
export const DERIVATIVE_SIZES = {
  thumb: 400,
  large: 2400,
} as const;

export type DerivativeName = keyof typeof DERIVATIVE_SIZES;

/** Extensions we can decode into a web preview. */
export const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'hif'];

/** Extensions treated as RAW: stored, hidden, never previewed inline. */
export const RAW_EXTS = ['raf', 'dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2'];
