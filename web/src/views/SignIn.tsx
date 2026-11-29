import { useState } from 'react';
import type { CognitoUser } from 'amazon-cognito-identity-js';
import type { AppConfig } from '../api';
import { completeNewPassword, NewPasswordRequired, signIn } from '../auth';
import { ThemeToggle } from '../components/ThemeToggle';

export function SignIn({
  config,
  onSignedIn,
}: {
  config: AppConfig;
  onSignedIn: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [challenge, setChallenge] = useState<CognitoUser>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);

    try {
      if (challenge) {
        await completeNewPassword(challenge, newPassword);
      } else {
        await signIn(config, email, password);
      }
      onSignedIn();
    } catch (err) {
      if (err instanceof NewPasswordRequired) {
        setChallenge(err.user);
        setError(undefined);
      } else {
        setError((err as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="signin">
      <div className="signin-mark">
        <span className="stamp" aria-hidden="true">
          A.
        </span>
        <div className="signin-mark-foot">
          {/* The way back to the wall: clearing the hash is all it takes. */}
          <a className="signin-home" href="#">
            Alex Knowlton Photography
          </a>
          <ThemeToggle />
        </div>
      </div>
    <form className="signin-form" onSubmit={submit}>
      <div>
        <h1>Sign in</h1>
        {/* Only the challenge needs a line: the heading and the button already
            say what the plain form is for. */}
        {challenge && (
          <p className="note">Choose a password to finish setting up this account.</p>
        )}
      </div>

      <div className="signin-fields">
      {challenge ? (
        <div className="field">
          <label htmlFor="new-password">New password</label>
          <input
            id="new-password"
            type="password"
            autoComplete="new-password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            required
            minLength={12}
          />
          <span className="note">At least 12 characters, with upper, lower, and a digit.</span>
        </div>
      ) : (
        <>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input
              id="email"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
          </div>
        </>
      )}
      </div>

      {error && <p className="error">{error}</p>}

      <button className="btn btn-ink" type="submit" disabled={busy}>
        {busy ? 'Working…' : challenge ? 'Set password and sign in' : 'Sign in'}
      </button>
    </form>
    </main>
  );
}
