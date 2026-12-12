import React, { useCallback, useEffect, useState } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import { DoorScannerPage } from './components/DoorScannerPage.tsx';
import { OrganiserDashboard } from './components/OrganiserDashboard.tsx';
import { SsoLogo } from './components/SsoLogo.tsx';
import { apiFetch, auth } from './lib/firebase.ts';
import { restoreFromFirestoreIfServerEmpty } from './lib/firestoreBackup.ts';
import type { EventItem, OrganiserInfo } from './types.ts';

function getScannerSlugFromPath(): string | null {
  const path = window.location.pathname;
  const match = path.match(/^\/scan\/([^/]+)\/?$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function OrganiserWorkspace() {
  const [organiser, setOrganiser] = useState<OrganiserInfo | null>(null);
  const [events, setEvents] = useState<EventItem[]>([]);
  const [loadError, setLoadError] = useState('');
  const [loadingData, setLoadingData] = useState(true);

  const loadOrganiserData = useCallback(async () => {
    setLoadingData(true);
    setLoadError('');
    try {
      const meRes = await apiFetch('/api/organiser/me');
      let meData = await meRes.json();
      if (!meRes.ok) {
        throw new Error(meData.error || 'Unable to load workspace.');
      }

      const evRes = await apiFetch('/api/organiser/events');
      const evData = await evRes.json();
      let loadedEvents: EventItem[] = evRes.ok ? (evData.events ?? []) : [];

      if (loadedEvents.length === 0 && auth.currentUser?.emailVerified) {
        try {
          const restored = await restoreFromFirestoreIfServerEmpty(auth.currentUser);
          if (restored.restoredEvents > 0) {
            const [meRes2, evRes2] = await Promise.all([
              apiFetch('/api/organiser/me'),
              apiFetch('/api/organiser/events'),
            ]);
            if (meRes2.ok) {
              meData = await meRes2.json();
            }
            if (evRes2.ok) {
              const evData2 = await evRes2.json();
              loadedEvents = evData2.events ?? [];
            }
          }
        } catch (restoreErr) {
          console.warn('Firestore backup check skipped:', restoreErr);
        }
      }

      setOrganiser(meData);
      setEvents(loadedEvents);
    } catch (err) {
      setOrganiser(null);
      setLoadError(err instanceof Error ? err.message : 'Unable to connect to SSO Events.');
    } finally {
      setLoadingData(false);
    }
  }, []);

  useEffect(() => {
    void loadOrganiserData();
  }, [loadOrganiserData]);

  if (!organiser) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex flex-col justify-center items-center p-6">
        <div className="sso-panel max-w-md w-full p-8 sm:p-10 space-y-5 text-center">
          <div className="flex justify-center">
            <SsoLogo />
          </div>
          {loadingData ? (
            <p className="text-sm text-[#4a3a68]">Loading SSO Events...</p>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-[#ce0035] bg-[#fdeef1] p-3.5 rounded-xl">
                {loadError || 'Unable to connect to the server.'}
              </p>
              <button
                type="button"
                onClick={() => void loadOrganiserData()}
                className="sso-primary-gradient text-white px-6 py-3 rounded-full font-ui font-semibold text-sm cursor-pointer"
              >
                Retry
              </button>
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

  return (
    <ErrorBoundary>
      {scannerSlug ? <DoorScannerPage slug={scannerSlug} /> : <OrganiserWorkspace />}
    </ErrorBoundary>
  );
}


