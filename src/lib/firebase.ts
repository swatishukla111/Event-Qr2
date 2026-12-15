import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const cfg = firebaseConfig as typeof firebaseConfig & { firestoreDatabaseId?: string };
const app = getApps().length ? getApp() : initializeApp(cfg);
export const auth = getAuth(app);
export const db = cfg.firestoreDatabaseId
  ? getFirestore(app, cfg.firestoreDatabaseId)
  : getFirestore(app);

const loginProvider = new GoogleAuthProvider();
loginProvider.setCustomParameters({ prompt: 'select_account' });

const sheetsProvider = new GoogleAuthProvider();
sheetsProvider.addScope('https://www.googleapis.com/auth/spreadsheets');
// The full Google permission screen is only shown the first time (or after a permission problem).
// Showing it on every connect made connecting slow.
let forceSheetsConsent = false;
export function forceSheetsConsentNextTime(): void {
  forceSheetsConsent = true;
}

// In-memory only Google Workspace OAuth access token (never persisted to localStorage/sessionStorage)
let cachedSheetsAccessToken: string | null = null;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{ providerId?: string | null; email?: string | null }>;
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

if (typeof window !== 'undefined') {
  void testConnection();
  onAuthStateChanged(auth, (user) => {
    if (!user) {
      cachedSheetsAccessToken = null;
    }
  });
}

function mapFirebaseAuthError(err: unknown, context: 'login' | 'sheets'): Error {
  const code =
    typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : '';
  if (code === 'auth/unauthorized-domain') {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
    return new Error(
      `Google sign-in is not authorized for ${host} yet. Please add ${host} under Firebase Console → Authentication → Settings → Authorized domains, or refresh if setup just finished.`,
    );
  }
  if (code === 'auth/popup-blocked') {
    return new Error(
      'Sign-in popup was blocked by the browser. Allow popups in your browser address bar or use "Open in New Tab" below, then try again.',
    );
  }
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return new Error(
      context === 'sheets'
        ? 'Sign-in window was closed before completing Google Sheets authorization.'
        : 'Sign-in window was closed before completing Google login.',
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

export async function signInWithGoogle(): Promise<User> {
  try {
    const res = await signInWithPopup(auth, loginProvider);
    if (!res.user.email || !res.user.emailVerified) {
      await signOut(auth);
      throw new Error('Please use a verified Google account to sign in.');
    }
    await syncOrganiserProfile(res.user);
    return res.user;
  } catch (err: unknown) {
    throw mapFirebaseAuthError(err, 'login');
  }
}

export async function signOutOrganiser(): Promise<void> {
  cachedSheetsAccessToken = null;
  await signOut(auth);
}

export async function authorizeGoogleSheets(): Promise<string> {
  try {
    const hint = auth.currentUser?.email ?? '';
    sheetsProvider.setCustomParameters(
      forceSheetsConsent ? { prompt: 'consent' } : hint ? { login_hint: hint } : {},
    );
    const res = await signInWithPopup(auth, sheetsProvider);
    const credential = GoogleAuthProvider.credentialFromResult(res);
    if (!credential?.accessToken) {
      forceSheetsConsent = true;
      throw new Error(
        'Google Sheets permission was not granted. Please tick the Google Sheets access checkbox in the Google sign-in window and try again.',
      );
    }
    cachedSheetsAccessToken = credential.accessToken;
    forceSheetsConsent = false;
    void syncOrganiserProfile(res.user);
    return cachedSheetsAccessToken;
  } catch (err: unknown) {
    throw mapFirebaseAuthError(err, 'sheets');
  }
}

export function getCachedSheetsAccessToken(): string | null {
  return cachedSheetsAccessToken;
}

export function clearCachedSheetsAccessToken(): void {
  cachedSheetsAccessToken = null;
}

export async function syncOrganiserProfile(user: User): Promise<void> {
  if (!user.uid || !user.email) return;
  try {
    await setDoc(
      doc(db, 'users', user.uid),
      {
        uid: user.uid,
        email: user.email.toLowerCase(),
        displayName: (user.displayName ?? '').slice(0, 120),
        lastActiveAt: serverTimestamp(),
      },
      { merge: true },
    );
  } catch (err) {
    console.warn('Firestore profile sync skipped:', err);
  }
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const user = auth.currentUser;
  if (user && !headers.has('Authorization')) {
    try {
      const idToken = await user.getIdToken();
      if (idToken) {
        headers.set('Authorization', `Bearer ${idToken}`);
      }
    } catch {
      // Let the backend return 401 if token retrieval fails
    }
  }
  return fetch(input, { ...init, headers });
}
