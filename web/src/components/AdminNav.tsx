import { Children, type ReactNode } from 'react';
import { FAVORITES_ID, LIBRARY_ID, TRASH_ID } from '../api';
import { ThemeToggle } from './ThemeToggle';

/** Which of the four places the open screen belongs to. An album is in Albums. */
export type Section = 'photos' | 'albums' | 'favorites' | 'trash';

const PLACES: Array<[Section, string, string]> = [
  ['photos', 'Photos', LIBRARY_ID],
  ['albums', 'Albums', ''],
  ['favorites', 'Favorites', FAVORITES_ID],
  ['trash', 'Trash', TRASH_ID],
];

/**
 * The admin's one nav: the four places on the primary row, and whatever the
 * open screen can do on the secondary row under it (`children`). One sticky
 * element, so the two rows can never come apart while the sheet scrolls.
 *
 * `disabled` greys the places out while a batch runs: leaving an album
 * mid-delete is not on offer. The secondary row disables its own buttons.
 */
export function AdminNav({
  section,
  onSignOut,
  disabled,
  children,
}: {
  section: Section;
  onSignOut: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <nav className="admin-nav" aria-label="Admin">
      <div className="nav-primary">
        {PLACES.map(([id, label, hash]) => (
          <button
            key={id}
            type="button"
            className="nav-link"
            aria-current={section === id ? 'page' : undefined}
            disabled={disabled}
            onClick={() => (location.hash = hash)}
          >
            {label}
          </button>
        ))}
        <div className="spacer" />
        <ThemeToggle />
        <button type="button" className="nav-link nav-sub" onClick={onSignOut}>
          Sign out
        </button>
      </div>
      {/* toArray drops the false a `cond && <button>` leaves, so a screen with
          nothing to offer (an empty trash) draws no empty row. */}
      {Children.toArray(children).length > 0 && (
        <div className="nav-secondary">{children}</div>
      )}
    </nav>
  );
}
