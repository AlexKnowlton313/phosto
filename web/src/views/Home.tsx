import { useEffect, useMemo, useState } from 'react';
import { loadFavorites, savedShares } from '../api';
import { ThemeToggle } from '../components/ThemeToggle';

/**
 * What anyone who is not signed in gets: the favourites, and no way further in.
 *
 * Deliberately not a `ContactSheet`. That component is built around selection,
 * photo numbers and the lightbox, none of which exist here — these photos are
 * not clickable, carry no filename and have no download route behind them. The
 * payload is signed thumb and large URLs and photo ids, so there is nothing else to show
 * even if something wanted to.
 */
export function Home({ onSignIn }: { onSignIn: () => void }) {
  const [photos, setPhotos] = useState<Array<{ photoId: string; thumb: string; large: string }>>();
  const [failed, setFailed] = useState(false);
  // Read once: localStorage is synchronous and nothing on this page changes it.
  const [shares] = useState(savedShares);
  const spans = useMemo(() => photos && wallSpans(photos.map((p) => p.photoId)), [photos]);

  useEffect(() => {
    loadFavorites()
      .then((r) => setPhotos(r.photos))
      .catch(() => setFailed(true));
  }, []);

  return (
    <>
      <header className="home-mast">
        <h1 className="home-name">Alex Knowlton Photography</h1>
        <span className="stamp" aria-hidden="true">
          A.
        </span>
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

      {/* Nothing to do about it and nobody here who could: one line, and the
          sign-in link below is still the way in. */}
      {failed && (
        <p className="note" style={{ padding: '16px 24px' }}>
          The gallery could not be loaded. Try again in a moment.
        </p>
      )}

      {photos && photos.length > 0 && spans && (
        // alt="""" throughout: there is no filename in this payload and inventing
        // a description per photo would be worse than announcing the wall once.
        <div className="mosaic-wrap">
          <div className="mosaic wall" aria-label="Selected photographs">
            {photos.map((photo, index) => (
              <img
                key={photo.photoId}
                className={spans[index]}
                // Big cells take `large`: a 400px thumb at twice the size reads soft.
                src={spans[index] ? photo.large : photo.thumb}
                alt=""
                loading={index < 6 ? 'eager' : 'lazy'}
                decoding="async"
              />
            ))}
          </div>
        </div>
      )}

      {photos && photos.length === 0 && (
        <div className="empty">
          <h2>Nothing on the wall yet</h2>
        </div>
      )}

      <footer className="home-foot">
        <span className="stamp">A. Photography</span>
        <span className="home-foot-actions">
          <ThemeToggle />
          <button type="button" className="btn btn-ink" onClick={onSignIn}>
            Sign in
          </button>
        </span>
      </footer>
    </>
  );
}

/**
 * How much wall each photo gets. Deterministic, so a photo keeps its size from
 * visit to visit and the wall only reshuffles when the favourites change. The
 * first photo always leads at 2x2; the rest are hashed off their id.
 *
 * The last TAIL photos stay 1x1, so dense packing has small pieces left to
 * drop into whatever holes the big ones made. Then the area is topped up to a
 * multiple of 12 cells by widening photos just ahead
 * of the tail, so the wall closes square at 2, 4 and 6 columns.
 *
 * ponytail: sizes ignore orientation, because the payload carries none. A
 * portrait hashed "wide" is cropped hard. Add width/height to /api/favorites if
 * that ever matters more than the variety.
 */
function wallSpans(ids: string[]): Array<string | undefined> {
  const area = { 'span-big': 4, 'span-wide': 2, 'span-tall': 2 } as const;
  const TAIL = 4;
  const sized = ids.length - TAIL;
  const spans = ids.map((id, index): keyof typeof area | undefined => {
    if (index === 0) return 'span-big';
    if (index >= sized) return undefined;
    let h = 0;
    for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const r = h % 10;
    return r === 0 ? 'span-big' : r === 1 ? 'span-wide' : r === 2 ? 'span-tall' : undefined;
  });
  const total = spans.reduce((n, s) => n + (s ? area[s] : 1), 0);
  let short = (12 - (total % 12)) % 12;
  for (let i = sized - 1; i > 0 && short > 0; i--) {
    if (!spans[i]) {
      spans[i] = 'span-wide';
      short -= 1;
    }
  }
  return spans;
}
