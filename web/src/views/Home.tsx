import { useEffect, useState } from 'react';
import { loadFavorites, savedShares } from '../api';

/**
 * What anyone who is not signed in gets: the favourites, and no way further in.
 *
 * Deliberately not a `ContactSheet`. That component is built around selection,
 * frame numbers and the lightbox, none of which exist here — these frames are
 * not clickable, carry no filename and have no download route behind them. The
 * payload is signed thumbnails and photo ids, so there is nothing else to show
 * even if something wanted to.
 */
export function Home({ onSignIn }: { onSignIn: () => void }) {
  const [photos, setPhotos] = useState<Array<{ photoId: string; thumb: string }>>();
  const [failed, setFailed] = useState(false);
  // Read once: localStorage is synchronous and nothing on this page changes it.
  const [shares] = useState(savedShares);

  useEffect(() => {
    loadFavorites()
      .then((r) => setPhotos(r.photos))
      .catch(() => setFailed(true));
  }, []);

  return (
    <>
      <header className="edge">
        <h1 className="edge-name">Photographs</h1>
        <div className="edge-data">
          {/* Only once the list has landed: "0 frames" while it is in flight
              reads as an empty gallery rather than a loading one. */}
          {photos && (
            <span>
              {photos.length} {photos.length === 1 ? 'frame' : 'frames'}
            </span>
          )}
          <span>selected work</span>
        </div>
      </header>

      {/* Links this browser has opened. Plain links: each click is a normal
          share open, so a revoked one lands on "Link closed" and drops out. */}
      {shares.length > 0 && (
        <nav className="home-rolls" aria-label="Shared with you">
          <span>Shared with you</span>
          {shares.map((share) => (
            <a key={share.token} href={`/s/${share.token}`}>
              {share.name}
            </a>
          ))}
        </nav>
      )}

      {/* Nothing to do about it and nobody here who could — one line, and the
          sign-in link below is still the way in. */}
      {failed && (
        <p className="note" style={{ padding: '16px 24px' }}>
          The gallery could not be loaded. Try again in a moment.
        </p>
      )}

      {photos && photos.length > 0 && (
        // alt="" throughout: there is no filename in this payload and inventing
        // a description per frame would be worse than announcing the wall once.
        <div className="wall" aria-label="Selected photographs">
          {photos.map((photo) => (
            <img
              key={photo.photoId}
              src={photo.thumb}
              alt=""
              loading="lazy"
              decoding="async"
            />
          ))}
        </div>
      )}

      {photos && photos.length === 0 && (
        <div className="empty">
          <h2>Nothing on the wall yet</h2>
        </div>
      )}

      <footer className="home-foot">
        <button type="button" className="edge-rename" onClick={onSignIn}>
          Sign in
        </button>
      </footer>
    </>
  );
}
