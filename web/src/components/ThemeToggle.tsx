import { useState } from 'react';

type Mode = 'auto' | 'light' | 'dark';

const KEY = 'theme';
const NEXT: Record<Mode, Mode> = { auto: 'light', light: 'dark', dark: 'auto' };

/**
 * Read once at startup. `index.html` applies the same key to <html> before the
 * bundle loads, so a saved dark mode never flashes light first; this only has
 * to know which glyph to draw.
 */
const saved = (): Mode => {
  const mode = localStorage.getItem(KEY);
  return mode === 'light' || mode === 'dark' ? mode : 'auto';
};

/** Auto is the absence of a choice: no attribute, no key, the OS decides. */
const apply = (mode: Mode) => {
  if (mode === 'auto') {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem(KEY);
  } else {
    document.documentElement.dataset.theme = mode;
    localStorage.setItem(KEY, mode);
  }
};

/**
 * Cycles light → dark → auto. The glyph shows the mode you are in, not the one
 * a click would pick, the same rule as the roll's sort-order button.
 */
export function ThemeToggle() {
  const [mode, setMode] = useState(saved);
  const next = NEXT[mode];

  return (
    <button
      type="button"
      className="btn btn-icon"
      aria-label={`Theme: ${mode}. Switch to ${next}.`}
      title={`Theme: ${mode}`}
      onClick={() => {
        apply(next);
        setMode(next);
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {mode === 'dark' ? (
          <path fill="currentColor" d="M15.5 3.5a8.5 8.5 0 1 0 5 13.6A7 7 0 0 1 15.5 3.5Z" />
        ) : (
          <>
            <g stroke="currentColor" strokeWidth="2.5" strokeLinecap="square">
              <path d="M12 1v2.5M12 20.5V23M1 12h2.5M20.5 12H23M4.2 4.2 6 6M18 18l1.8 1.8M4.2 19.8 6 18M18 6l1.8-1.8" />
            </g>
            {mode === 'light' ? (
              <circle cx="12" cy="12" r="5" fill="currentColor" />
            ) : (
              // Auto: a bigger disc with an "A" punched clean through it, so the
              // letter is the background showing, in either colour scheme and
              // under the button's inverted hover.
              <>
                <mask id="theme-auto-a">
                  <rect width="24" height="24" fill="white" />
                  <text
                    x="12"
                    y="15.6"
                    textAnchor="middle"
                    fontSize="10.5"
                    fontWeight="900"
                    fontFamily="Libre Franklin, sans-serif"
                    fill="black"
                  >
                    A
                  </text>
                </mask>
                <circle cx="12" cy="12" r="7" fill="currentColor" mask="url(#theme-auto-a)" />
              </>
            )}
          </>
        )}
      </svg>
    </button>
  );
}
