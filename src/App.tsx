import React, { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { ExternalLink, LogOut } from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { DoorScannerPage } from './components/DoorScannerPage.tsx';
import { RegisterPage } from './components/RegisterPage.tsx';
import { OrganiserDashboard } from './components/OrganiserDashboard.tsx';
import { SsoLogo } from './components/SsoLogo.tsx';
import { apiFetch, auth, signInWithGoogle, signOutOrganiser } from './lib/firebase.ts';
import {
  backupSnapshotToFirestore,
  clearFirestoreBackupSessionCaches,
  restoreFromFirestoreIfNeeded,
} from './lib/firestoreBackup.ts';
import type { EventItem, OrganiserInfo } from './types.ts';

function getScannerSlugFromPath(): string | null {
  const path = window.location.pathname;
  const match = path.match(/^\/scan\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function getRegisterSlugFromPath(): string | null {
  const match = window.location.pathname.match(/^\/register\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function OrganiserWorkspace() {
  const [authReady, setAuthReady] = useState(false);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');

  const [organiser, setOrganiser] = useState<OrganiserInfo | null>(null);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [loadError, setLoadError] = useState('');
  const [notAuthorised, setNotAuthorised] = useState(false);
  const [loadingData, setLoadingData] = useState(false);

  useEffect(() => {
    return onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
      if (!user) {
        clearFirestoreBackupSessionCaches();
        setOrganiser(null);
        setEvents([]);
        setLoadError('');
        setNotAuthorised(false);
        setLoadingData(false);
      }
    });
  }, []);

  const loadOrganiserData = useCallback(async (opts?: { silent?: boolean }) => {
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified) {
      setOrganiser(null);
      setEvents([]);
      setNotAuthorised(false);
      setLoadingData(false);
      return;
    }

    const silent = Boolean(opts?.silent);
    if (!silent) {
      setLoadingData(true);
      setLoadError('');
      setNotAuthorised(false);
    }
    try {
      const meRes = await apiFetch('/api/organiser/me');
      let meData = (await meRes.json()) as OrganiserInfo & { error?: string };
      if (meRes.status === 403) {
        setOrganiser(null);
        setEvents([]);
        setNotAuthorised(true);
        setLoadError(meData.error || 'Not authorised');
        return;
      }
      if (!meRes.ok) {
        throw new Error(meData.error || 'Unable to load workspace.');
      }

      const evRes = await apiFetch('/api/organiser/events');
      const evData = await evRes.json();
      let loadedEvents: EventItem[] = evRes.ok ? (evData.events ?? []) : [];

      const isEditor = meData.role !== 'viewer';
      const shouldCheckRestore =
        isEditor && (loadedEvents.length === 0 || Boolean(meData.isPristineDefault) || Boolean(meData.needsCloudRestore));
      if (shouldCheckRestore) {
        try {
          const restored = await restoreFromFirestoreIfNeeded(activeUser, {
            replacePristineDefault: Boolean(meData.isPristineDefault),
          });
          if (restored.restoredEvents > 0 || restored.restoredGuests > 0) {
            const [meRes2, evRes2] = await Promise.all([
              apiFetch('/api/organiser/me'),
              apiFetch('/api/organiser/events'),
            ]);
            if (meRes2.ok) {
              meData = (await meRes2.json()) as OrganiserInfo;
            }
            if (evRes2.ok) {
              const evData2 = await evRes2.json();
              loadedEvents = evData2.events ?? [];
            }
          }
          if (meData.needsCloudRestore) {
            await apiFetch('/api/organiser/cloud-restore-checked', {
              method: 'POST',
              body: JSON.stringify({ outcome: 'done' }),
            }).catch(() => {});
          }
        } catch (restoreErr) {
          console.warn('Firestore backup check skipped:', restoreErr);
          if (meData.needsCloudRestore) {
            await apiFetch('/api/organiser/cloud-restore-checked', {
              method: 'POST',
              body: JSON.stringify({ outcome: 'error' }),
            }).catch(() => {});
          }
        }
      }

      setOrganiser(meData);
      setEvents(loadedEvents);
      setNotAuthorised(false);

      if (isEditor && loadedEvents.length > 0 && !silent) {
        void backupSnapshotToFirestore(activeUser).catch((backupErr) => {
          console.warn('Initial Firestore backup sync skipped:', backupErr);
        });
      }
    } catch (err) {
      if (!silent) {
        setOrganiser(null);
        setEvents([]);
        setLoadError(err instanceof Error ? err.message : 'Unable to connect to SSO Events.');
      }
    } finally {
      if (!silent) {
        setLoadingData(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!authReady) return;
    if (firebaseUser && firebaseUser.emailVerified) {
      void loadOrganiserData();
    }
  }, [authReady, firebaseUser, loadOrganiserData]);

  const handleGoogleSignIn = async () => {
    setSigningIn(true);
    setAuthError('');
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed. Please try again.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSwitchGoogleAccount = async () => {
    clearFirestoreBackupSessionCaches();
    await signInWithGoogle();
    await loadOrganiserData();
  };

  const handleSignOut = async () => {
    clearFirestoreBackupSessionCaches();
    await signOutOrganiser();
    setOrganiser(null);
    setEvents([]);
    setAuthError('');
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex flex-col justify-center items-center p-6">
        <div className="sso-panel max-w-md w-full p-8 sm:p-10 space-y-5 text-center">
          <div className="flex justify-center">
            <SsoLogo />
          </div>
          <p className="text-sm text-[#4a3a68]">Checking Google sign-in...</p>
        </div>
      </div>
    );
  }

  if (!firebaseUser || !firebaseUser.emailVerified) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex flex-col justify-center items-center p-6">
        <div className="sso-panel max-w-md w-full p-8 sm:p-10 space-y-6 text-center">
          <div className="flex justify-center">
            <SsoLogo />
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl text-[#2e2145] font-semibold">Sign in to SSO Events</h1>
            <p className="text-sm text-[#4a3a68] leading-relaxed">
              Sign in with Google to save your events, guest lists, message templates, and check-ins across page
              refreshes.
            </p>
          </div>

          {authError && (
            <div className="text-left text-sm text-[#ce0035] bg-[#fdeef1] p-3.5 rounded-xl space-y-2.5">
              <p>{authError}</p>
              {authError.toLowerCase().includes('popup') && (
                <a
                  href={typeof window !== 'undefined' ? window.location.href : '/'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] text-xs font-label"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open in New Tab</span>
                </a>
              )}
            </div>
          )}

          {firebaseUser && !firebaseUser.emailVerified ? (
            <div className="space-y-3">
              <p className="text-sm text-[#ce0035] bg-[#fdeef1] p-3.5 rounded-xl">
                Please sign in with a verified Google account.
              </p>
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="w-full px-6 py-3 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-[#2e2145] font-ui font-semibold text-sm cursor-pointer"
              >
                Switch Google account
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={signingIn}
              onClick={() => void handleGoogleSignIn()}
              className="w-full sso-primary-gradient text-white px-6 py-3.5 rounded-full font-ui font-semibold text-sm cursor-pointer disabled:opacity-60 inline-flex items-center justify-center gap-3 shadow-sm"
            >
              <svg className="w-5 h-5 bg-white rounded-full p-0.5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#4285F4"
                  d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                />
                <path
                  fill="#34A853"
                  d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                />
                <path
                  fill="#EA4335"
                  d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                />
              </svg>
              <span>{signingIn ? 'Signing in with Google...' : 'Sign in with Google'}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  if (!organiser) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex flex-col justify-center items-center p-6">
        <div className="sso-panel max-w-md w-full p-8 sm:p-10 space-y-5 text-center">
          <div className="flex justify-center">
            <SsoLogo />
          </div>
          {loadingData ? (
            <p className="text-sm text-[#4a3a68]">Loading your SSO Events workspace...</p>
          ) : notAuthorised ? (
            <div className="space-y-4">
              <h1 className="text-xl font-semibold text-[#ce0035]">Not authorised</h1>
              <p className="text-sm text-[#4a3a68] bg-[#fdeef1] p-3.5 rounded-xl">
                {firebaseUser?.email
                  ? `${firebaseUser.email} is not on the organiser allowlist for SSO Events. Ask the owner to add your Google account in Settings.`
                  : 'Your Google account is not on the organiser allowlist.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => void handleSwitchGoogleAccount()}
                  className="sso-primary-gradient text-white px-6 py-3 rounded-full font-ui font-semibold text-sm cursor-pointer"
                >
                  Switch Google account
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="px-5 py-3 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-[#2e2145] font-ui font-semibold text-sm cursor-pointer inline-flex items-center gap-1.5"
                >
                  <LogOut className="w-4 h-4" />
                  <span>Sign out</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-[#ce0035] bg-[#fdeef1] p-3.5 rounded-xl">
                {loadError || 'Unable to connect to the server.'}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => void loadOrganiserData()}
                  className="sso-primary-gradient text-white px-6 py-3 rounded-full font-ui font-semibold text-sm cursor-pointer"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={() => void handleSignOut()}
                  className="px-5 py-3 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-[#2e2145] font-ui font-semibold text-sm cursor-pointer inline-flex items-center gap-1.5"
                >
                  <LogOut className="w-4 h-4" />
                  <span>Sign out</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <OrganiserDashboard
      organiser={organiser}
      events={events}
      onReloadOrganiser={loadOrganiserData}
      onSignIn={handleSwitchGoogleAccount}
      onSignOut={handleSignOut}
    />
  );
}

export default function App() {
  const [scannerSlug, setScannerSlug] = useState<string | null>(() => getScannerSlugFromPath());

  useEffect(() => {
    const syncPath = () => setScannerSlug(getScannerSlugFromPath());
    window.addEventListener('popstate', syncPath);
    return () => window.removeEventListener('popstate', syncPath);
  }, []);

  const registerSlug = getRegisterSlugFromPath();
  if (registerSlug) {
    return (
      <ErrorBoundary>
        <RegisterPage slug={registerSlug} />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      {scannerSlug ? <DoorScannerPage slug={scannerSlug} /> : <OrganiserWorkspace />}
    </ErrorBoundary>
  );
}
