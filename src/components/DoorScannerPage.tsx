import React, { useCallback, useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import {
  Camera,
  CheckCircle2,
  Flashlight,
  HelpCircle,
  Maximize2,
  Minimize2,
  ScanBarcode,
  Search,
  UserCheck,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { SsoLogo } from './SsoLogo.tsx';

interface DoorScannerPageProps {
  slug: string;
}

type ScannerMode = 'usb_kiosk' | 'camera';

interface EventPublicInfo {
  id: number;
  slug: string;
  name: string;
  eventDate: string;
  startTime: string;
  endTime: string;
  venueName: string;
  venueAddress: string;
  status: 'draft' | 'live' | 'closed';
}

type ScanResultState =
  | null
  | {
      outcome: 'welcome';
      name: string;
      passId: string;
      checkedInIst: string;
      checkedInBy: string;
    }
  | {
      outcome: 'already_checked_in';
      name: string;
      passId: string;
      checkedInIst: string;
      checkedInBy: string;
    }
  | {
      outcome: 'invalid';
      detail?: string;
      code?: string;
    };

interface SearchGuestHit {
  id: number;
  name: string;
  phoneTail: string;
  passId: string;
  checkedInAt: string | null;
  checkedInIst: string;
  checkedInBy: string;
}

interface RecentKioskCheckin {
  name: string;
  passId: string;
  checkedInIst: string;
  checkedInBy: string;
  outcome: 'welcome' | 'already_checked_in';
}

function normalizeScanTokenClient(raw: string): string {
  // Passes sent by the previous tool may carry an old "SSOEVT:" start before the Pass ID
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim().replace(/^SSOEVT:\s*/i, '');
  if (!cleaned) return '';
  const urlMatch = cleaned.match(/\/pass\/([A-Za-z]{1,6}\d{4}[A-Za-z]{3})(?:\.png)?/i);
  const token = urlMatch ? urlMatch[1] : cleaned;
  const exactShape = token.match(/^([A-Za-z]{1,6})(\d{4})([A-Za-z]{3})$/);
  if (exactShape) {
    return `${exactShape[1].toUpperCase()}${exactShape[2]}${exactShape[3].toLowerCase()}`;
  }
  return token;
}

function isExactPassShape(code: string): boolean {
  return /^[A-Za-z]{1,6}\d{4}[A-Za-z]{3}$/.test(code);
}

function playFeedbackTone(kind: 'welcome' | 'already' | 'invalid', soundEnabled: boolean): void {
  if (!soundEnabled) return;
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const tone = (freq: number, start: number, dur: number, type: OscillatorType = 'sine') => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.24, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur);
    };

    if (kind === 'welcome') {
      tone(660, now, 0.14, 'sine');
      tone(880, now + 0.13, 0.22, 'sine');
      navigator.vibrate?.([70, 50, 90]);
    } else if (kind === 'already') {
      tone(440, now, 0.14, 'triangle');
      tone(370, now + 0.16, 0.22, 'triangle');
      navigator.vibrate?.([140, 70, 140]);
    } else {
      tone(200, now, 0.34, 'sawtooth');
      navigator.vibrate?.([280]);
    }
  } catch {
    // ignore audio block
  }
}

function getInitialScannerMode(): ScannerMode {
  if (typeof window === 'undefined') return 'usb_kiosk';
  const params = new URLSearchParams(window.location.search);
  const modeParam = (params.get('mode') || '').toLowerCase();
  if (modeParam === 'camera') return 'camera';
  if (modeParam === 'usb' || modeParam === 'kiosk' || params.get('kiosk') === '1') return 'usb_kiosk';
  // Heuristic: touch phones without desktop keyboard default to camera, desktops default to USB Kiosk
  const likelyMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
  return likelyMobile ? 'camera' : 'usb_kiosk';
}

export const DoorScannerPage: React.FC<DoorScannerPageProps> = ({ slug }) => {
  const [eventInfo, setEventInfo] = useState<EventPublicInfo | null>(null);
  const [loadError, setLoadError] = useState('');

  // In-memory 24-hour staff session token (never persisted to localStorage)
  const [staffToken, setStaffToken] = useState<string | null>(null);
  const [staffName, setStaffName] = useState('');
  const [pinInput, setPinInput] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);

  // Mode & kiosk controls
  const [scanMode, setScanMode] = useState<ScannerMode>(getInitialScannerMode);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [usbHelpOpen, setUsbHelpOpen] = useState(false);

  // USB HID Scanner state
  const [usbCode, setUsbCode] = useState('');
  const [recentKioskCheckins, setRecentKioskCheckins] = useState<RecentKioskCheckin[]>([]);
  const [lastScannedGuest, setLastScannedGuest] = useState<RecentKioskCheckin | null>(null);

  // Scanner & network state
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [stats, setStats] = useState<{ checkedIn: number; totalGuests: number; eventStatus: string }>({
    checkedIn: 0,
    totalGuests: 0,
    eventStatus: 'live',
  });
  const [scanResult, setScanResult] = useState<ScanResultState>(null);
  const [cameraError, setCameraError] = useState('');
  const [cameraAttempt, setCameraAttempt] = useState(0);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  // Manual search drawer
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchGuestHit[]>([]);
  const [searching, setSearching] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const usbInputRef = useRef<HTMLInputElement | null>(null);
  const recentCodesRef = useRef<Map<string, number>>(new Map());
  const busyCheckRef = useRef(false);
  const overlayTimerRef = useRef<number | null>(null);
  const overlayShownAtRef = useRef<number>(0);
  const autoNoEnterTimerRef = useRef<number | null>(null);
  const wedgeBufferRef = useRef('');
  const wedgeLastKeyAtRef = useRef(0);

  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      document.removeEventListener('fullscreenchange', onFsChange);
    };
  }, []);

  useEffect(() => {
    fetch(`/api/scan/${encodeURIComponent(slug)}/info`)
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || 'Scanner link not found.');
        setEventInfo(d.event);
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : 'Unable to load event.'));
  }, [slug]);

  // Update browser tab title so laptop operators immediately see who checked in
  useEffect(() => {
    const baseTitle = eventInfo ? `${eventInfo.name} · Door Scanner` : 'SSO Events · Door Scanner';
    if (scanResult?.outcome === 'welcome') {
      document.title = `✓ ${scanResult.name} Checked in | ${eventInfo?.name || 'SSO Events'}`;
    } else if (scanResult?.outcome === 'already_checked_in') {
      document.title = `Already in: ${scanResult.name} | ${eventInfo?.name || 'SSO Events'}`;
    } else if (lastScannedGuest) {
      document.title = `✓ ${lastScannedGuest.name} | ${eventInfo?.name || 'SSO Events'}`;
    } else {
      document.title = baseTitle;
    }
    return () => {
      document.title = 'SSO Events';
    };
  }, [eventInfo, scanResult, lastScannedGuest]);

  const fetchStats = useCallback(async () => {
    if (!staffToken) return;
    try {
      const res = await fetch(`/api/scan/${encodeURIComponent(slug)}/stats`, {
        headers: { Authorization: `Bearer ${staffToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (res.status === 401) {
        setStaffToken(null);
        return;
      }
      if (res.ok) {
        const data = await res.json();
        setStats({
          checkedIn: data.checkedIn ?? 0,
          totalGuests: data.totalGuests ?? 0,
          eventStatus: data.eventStatus ?? 'live',
        });
        if (Array.isArray(data.recentCheckins) && data.recentCheckins.length > 0) {
          const serverRecent: RecentKioskCheckin[] = data.recentCheckins.map(
            (r: { name: string; passId: string; checkedInIst: string; checkedInBy: string }) => ({
              name: r.name,
              passId: r.passId,
              checkedInIst: r.checkedInIst,
              checkedInBy: r.checkedInBy,
              outcome: 'welcome' as const,
            }),
          );
          setRecentKioskCheckins((prev) => {
            if (prev.length === 0) return serverRecent.slice(0, 6);
            const merged = [...prev];
            for (const item of serverRecent) {
              if (!merged.some((m) => m.passId === item.passId && m.name === item.name)) {
                merged.push(item);
              }
            }
            return merged.slice(0, 6);
          });
        }
        setIsOnline(true);
      }
    } catch {
      setIsOnline(false);
    }
  }, [slug, staffToken]);

  useEffect(() => {
    if (!staffToken) return;
    void fetchStats();
    const timer = window.setInterval(() => void fetchStats(), 10_000);
    return () => window.clearInterval(timer);
  }, [staffToken, fetchStats]);

  const focusUsbInput = useCallback(() => {
    if (scanMode !== 'usb_kiosk' || !staffToken || searchOpen || usbHelpOpen || scanResult) return;
    window.setTimeout(() => {
      usbInputRef.current?.focus({ preventScroll: true });
    }, 30);
  }, [scanMode, staffToken, searchOpen, usbHelpOpen, scanResult]);

  useEffect(() => {
    focusUsbInput();
  }, [focusUsbInput]);

  const showOverlay = useCallback(
    (result: ScanResultState) => {
      setScanResult(result);
      overlayShownAtRef.current = Date.now();
      if (overlayTimerRef.current) window.clearTimeout(overlayTimerRef.current);
      const durationMs = scanMode === 'usb_kiosk' ? 3000 : 2500;
      overlayTimerRef.current = window.setTimeout(() => {
        setScanResult(null);
        busyCheckRef.current = false;
        setUsbCode('');
      }, durationMs);
    },
    [scanMode],
  );

  const submitCheckIn = useCallback(
    async (payload: { passId?: string; guestId?: number }) => {
      if (!staffToken) return;
      if (!navigator.onLine) {
        setIsOnline(false);
        return;
      }

      // If previous guest's overlay has already shown for >= 500ms and a NEW pass scans at the kiosk, advance immediately
      if (busyCheckRef.current) {
        const elapsed = Date.now() - overlayShownAtRef.current;
        if (scanResult && elapsed >= 500 && payload.passId) {
          if (overlayTimerRef.current) window.clearTimeout(overlayTimerRef.current);
          setScanResult(null);
          busyCheckRef.current = false;
        } else {
          return;
        }
      }

      busyCheckRef.current = true;
      try {
        const res = await fetch(`/api/scan/${encodeURIComponent(slug)}/checkin`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${staffToken}`,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(6000),
        });
        setIsOnline(true);

        if (res.status === 401) {
          setStaffToken(null);
          busyCheckRef.current = false;
          return;
        }
        const data = await res.json();
        if (res.status === 409 && data.outcome === 'event_closed') {
          playFeedbackTone('invalid', soundEnabled);
          showOverlay({ outcome: 'invalid', detail: 'Event is closed (read-only)' });
          return;
        }
        if (data.outcome === 'welcome') {
          playFeedbackTone('welcome', soundEnabled);
          const entry: RecentKioskCheckin = {
            name: data.name,
            passId: data.passId || payload.passId || '',
            checkedInIst: data.checkedInIst,
            checkedInBy: data.checkedInBy || staffName || 'Desk Kiosk',
            outcome: 'welcome',
          };
          setLastScannedGuest(entry);
          setRecentKioskCheckins((prev) =>
            [entry, ...prev.filter((p) => p.passId !== entry.passId || p.name !== entry.name)].slice(0, 6),
          );
          showOverlay({
            outcome: 'welcome',
            name: entry.name,
            passId: entry.passId,
            checkedInIst: entry.checkedInIst,
            checkedInBy: entry.checkedInBy,
          });
          if (data.appsScriptUrl && data.checkinNote) {
            fetch(String(data.appsScriptUrl), {
              method: 'POST',
              mode: 'no-cors',
              headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body: JSON.stringify(data.checkinNote),
            }).catch(() => undefined);
          }
          void fetchStats();
          return;
        }
        if (data.outcome === 'already_checked_in') {
          playFeedbackTone('already', soundEnabled);
          const entry: RecentKioskCheckin = {
            name: data.name,
            passId: data.passId || payload.passId || '',
            checkedInIst: data.checkedInIst,
            checkedInBy: data.checkedInBy || 'Door staff',
            outcome: 'already_checked_in',
          };
          setLastScannedGuest(entry);
          setRecentKioskCheckins((prev) =>
            [entry, ...prev.filter((p) => p.passId !== entry.passId || p.name !== entry.name)].slice(0, 6),
          );
          showOverlay({
            outcome: 'already_checked_in',
            name: entry.name,
            passId: entry.passId,
            checkedInIst: entry.checkedInIst,
            checkedInBy: entry.checkedInBy,
          });
          return;
        }
        playFeedbackTone('invalid', soundEnabled);
        showOverlay({ outcome: 'invalid', code: payload.passId ? String(payload.passId).slice(0, 60) : undefined });
      } catch {
        // Network lost — do NOT show false Welcome
        setIsOnline(false);
        busyCheckRef.current = false;
      }
    },
    [fetchStats, scanResult, showOverlay, slug, soundEnabled, staffName, staffToken],
  );

  const processScannedPassCode = useCallback(
    (rawCode: string, enforceCooldown = true) => {
      const normalized = normalizeScanTokenClient(rawCode);
      if (!normalized) return;

      if (enforceCooldown) {
        const now = Date.now();
        const prevSeen = recentCodesRef.current.get(normalized) ?? 0;
        // Ignore the same QR pass re-scanned within 4.5s (common when holding a phone under an auto-sense Posiflow beam)
        if (now - prevSeen < 4500) {
          return;
        }
        recentCodesRef.current.set(normalized, now);
        if (recentCodesRef.current.size > 200) {
          const oldest = recentCodesRef.current.keys().next().value;
          if (oldest) recentCodesRef.current.delete(oldest);
        }
      }

      void submitCheckIn({ passId: normalized });
    },
    [submitCheckIn],
  );

  // USB Kiosk: handle rapid keystrokes even if focus temporarily leaves the scan input box
  useEffect(() => {
    if (!staffToken || scanMode !== 'usb_kiosk' || searchOpen || usbHelpOpen) return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const isOurUsbInput = target === usbInputRef.current;

      // If the user is already inside the dedicated USB input box, its React handlers manage input cleanly
      if (isOurUsbInput) return;

      // Ignore typing inside other inputs/textareas/selects
      const tag = target?.tagName?.toLowerCase() ?? '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

      const now = Date.now();
      const gap = now - wedgeLastKeyAtRef.current;

      if (e.key === 'Enter' || e.key === 'Tab') {
        const buffered = wedgeBufferRef.current.trim();
        wedgeBufferRef.current = '';
        if (buffered.length >= 4 && gap < 300) {
          e.preventDefault();
          setUsbCode('');
          processScannedPassCode(buffered, true);
          focusUsbInput();
        }
        return;
      }

      if (e.key.length === 1) {
        if (gap > 250) {
          wedgeBufferRef.current = '';
        }
        wedgeLastKeyAtRef.current = now;
        wedgeBufferRef.current += e.key;

        // Also support USB scanners programmed with NO Enter/Tab suffix when an exact Pass ID pattern completes
        if (autoNoEnterTimerRef.current) window.clearTimeout(autoNoEnterTimerRef.current);
        const candidate = normalizeScanTokenClient(wedgeBufferRef.current);
        if (isExactPassShape(candidate)) {
          autoNoEnterTimerRef.current = window.setTimeout(() => {
            const finalVal = wedgeBufferRef.current.trim();
            if (isExactPassShape(normalizeScanTokenClient(finalVal))) {
              wedgeBufferRef.current = '';
              setUsbCode('');
              processScannedPassCode(finalVal, true);
              focusUsbInput();
            }
          }, 120);
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
      if (autoNoEnterTimerRef.current) window.clearTimeout(autoNoEnterTimerRef.current);
    };
  }, [focusUsbInput, processScannedPassCode, scanMode, searchOpen, staffToken, usbHelpOpen]);

  // Keep USB input cleanly reset & auto-submitted if Posiflow scanner has no Enter suffix
  const handleUsbInputChange = (val: string) => {
    // Some browsers/scanners insert \n or \r directly in value
    if (/[\r\n]/.test(val)) {
      const cleaned = val.replace(/[\r\n]+/g, '').trim();
      setUsbCode('');
      if (autoNoEnterTimerRef.current) window.clearTimeout(autoNoEnterTimerRef.current);
      if (cleaned) processScannedPassCode(cleaned, true);
      return;
    }

    setUsbCode(val);
    if (autoNoEnterTimerRef.current) window.clearTimeout(autoNoEnterTimerRef.current);
    const candidate = normalizeScanTokenClient(val);
    if (isExactPassShape(candidate)) {
      autoNoEnterTimerRef.current = window.setTimeout(() => {
        setUsbCode('');
        processScannedPassCode(candidate, true);
      }, 130);
    }
  };

  const handleUsbFormSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (autoNoEnterTimerRef.current) window.clearTimeout(autoNoEnterTimerRef.current);
    const val = usbCode.trim();
    setUsbCode('');
    if (val) {
      processScannedPassCode(val, false);
    }
    focusUsbInput();
  };

  // Continuous rear camera QR detection (ONLY when scanMode === 'camera')
  useEffect(() => {
    if (!staffToken || !eventInfo || eventInfo.status === 'closed' || scanMode !== 'camera') return;

    let stopped = false;
    let stream: MediaStream | null = null;
    let rafId = 0;

    const startCamera = async () => {
      setCameraError('');
      if (!navigator.mediaDevices?.getUserMedia) {
        setCameraError(
          'Camera is blocked or unsupported in this browser window. Switch to USB Self Check-in mode or use Search.',
        );
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
          },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play().catch(() => undefined);

        const track = stream.getVideoTracks()[0];
        trackRef.current = track;
        const caps = (track?.getCapabilities?.() ?? {}) as { torch?: boolean };
        setTorchSupported(Boolean(caps.torch));

        const BarcodeDetectorCtor = (window as unknown as {
          BarcodeDetector?: new (opts: { formats: string[] }) => {
            detect: (img: HTMLVideoElement) => Promise<Array<{ rawValue: string }>>;
          };
        }).BarcodeDetector;
        let nativeDetector: { detect: (img: HTMLVideoElement) => Promise<Array<{ rawValue: string }>> } | null = null;
        if (BarcodeDetectorCtor) {
          try {
            nativeDetector = new BarcodeDetectorCtor({ formats: ['qr_code'] });
          } catch {
            nativeDetector = null;
          }
        }

        let lastFrameCheck = 0;
        const scanTick = async (ts: number) => {
          if (stopped) return;
          if (
            !busyCheckRef.current &&
            !scanResult &&
            !searchOpen &&
            ts - lastFrameCheck >= 140 &&
            video.readyState >= 2
          ) {
            lastFrameCheck = ts;
            let detectedCode = '';
            if (nativeDetector) {
              try {
                const hits = await nativeDetector.detect(video);
                if (hits[0]?.rawValue) detectedCode = hits[0].rawValue.trim();
              } catch {
                nativeDetector = null;
              }
            }
            if (!detectedCode) {
              try {
                const canvas = canvasRef.current;
                if (canvas && video.videoWidth > 0) {
                  const targetW = Math.min(720, video.videoWidth);
                  const targetH = Math.round((video.videoHeight / video.videoWidth) * targetW);
                  canvas.width = targetW;
                  canvas.height = targetH;
                  const ctx = canvas.getContext('2d', { willReadFrequently: true });
                  if (ctx) {
                    ctx.drawImage(video, 0, 0, targetW, targetH);
                    const imgData = ctx.getImageData(0, 0, targetW, targetH);
                    const qr = jsQR(imgData.data, targetW, targetH, { inversionAttempts: 'attemptBoth' });
                    if (qr?.data) detectedCode = qr.data.trim();
                  }
                }
              } catch {
                // ignore frame glitch
              }
            }

            if (detectedCode) {
              processScannedPassCode(detectedCode, true);
            }
          }
          rafId = requestAnimationFrame((nextTs) => void scanTick(nextTs));
        };

        rafId = requestAnimationFrame((nextTs) => void scanTick(nextTs));
      } catch (err) {
        setCameraError(
          err instanceof Error
            ? 'Camera access is needed for phone scanning. Allow camera permission, switch to USB Self Check-in, or use Search.'
            : 'Unable to open rear camera.',
        );
      }
    };

    void startCamera();

    return () => {
      stopped = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
      trackRef.current = null;
    };
  }, [staffToken, eventInfo, scanMode, scanResult, searchOpen, processScannedPassCode, cameraAttempt]);

  const toggleTorch = async () => {
    const track = trackRef.current;
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next } as MediaTrackConstraintSet] });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Fullscreen may be disallowed inside embedded preview iframe
    }
    focusUsbInput();
  };

  const handleStaffLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoggingIn(true);
    setLoginError('');
    try {
      const res = await fetch(`/api/scan/${encodeURIComponent(slug)}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: pinInput.trim(), staffName: staffName.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to sign in.');
      setStaffToken(data.token);
      setStaffName(data.staffName);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setLoggingIn(false);
    }
  };

  useEffect(() => {
    if (!staffToken || !searchOpen) return;
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchHits([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(
          `/api/scan/${encodeURIComponent(slug)}/search?q=${encodeURIComponent(q)}`,
          { headers: { Authorization: `Bearer ${staffToken}` } },
        );
        if (res.ok) {
          const data = await res.json();
          setSearchHits(data.guests ?? []);
        }
      } catch {
        setIsOnline(false);
      } finally {
        setSearching(false);
      }
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchQuery, searchOpen, slug, staffToken]);

  if (loadError) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex items-center justify-center p-6">
        <div className="sso-panel max-w-md w-full p-8 text-center space-y-4">
          <SsoLogo />
          <h1 className="text-2xl text-[#2e2145]">Scanner unavailable</h1>
          <p className="text-[15px] text-[#4a3a68]">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!eventInfo) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex items-center justify-center p-6">
        <p className="text-[#4a3a68]">Loading event scanner...</p>
      </div>
    );
  }

  // Staff / Kiosk PIN Login Screen
  if (!staffToken) {
    return (
      <div className="min-h-screen bg-[#f6f7f9] flex flex-col justify-center items-center p-5">
        <div className="sso-panel max-w-md w-full p-6 sm:p-8 space-y-6">
          <div className="flex items-center justify-between gap-3">
            <SsoLogo />
            <button
              type="button"
              onClick={() => {
                window.history.pushState({}, '', '/');
                window.dispatchEvent(new PopStateEvent('popstate'));
              }}
              className="text-xs font-label text-[#4e0e96] hover:underline cursor-pointer shrink-0"
            >
              Dashboard
            </button>
          </div>
          <div>
            <p className="font-label text-xs text-[#4e0e96] mb-1">Door & self check-in</p>
            <h1 className="text-2xl sm:text-3xl text-[#2e2145]">{eventInfo.name}</h1>
            <p className="text-sm text-[#656c78] mt-1">
              {eventInfo.eventDate} · {eventInfo.venueName}
            </p>
          </div>

          {eventInfo.status === 'closed' && (
            <div className="p-3.5 rounded-xl bg-[#fff2ea] text-[#d24a00] text-sm font-medium">
              This event is closed. The scanner is in read-only mode.
            </div>
          )}

          <div>
            <label className="block text-sm font-ui font-medium text-[#2e2145] mb-2">Check-in station type</label>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setScanMode('usb_kiosk');
                  if (!staffName.trim()) setStaffName('Self Check-in Kiosk 1');
                }}
                className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                  scanMode === 'usb_kiosk'
                    ? 'border-[#4e0e96] bg-[#f4efff] text-[#2e2145]'
                    : 'border-[#e0e4ea] bg-white text-[#656c78] hover:border-[#4e0e96]/40'
                }`}
              >
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <ScanBarcode className="w-4 h-4 text-[#4e0e96]" />
                  <span>USB Self Kiosk</span>
                </div>
                <p className="text-[11px] mt-1 opacity-80">Posiflow / USB 2D auto-scan desk</p>
              </button>
              <button
                type="button"
                onClick={() => setScanMode('camera')}
                className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                  scanMode === 'camera'
                    ? 'border-[#4e0e96] bg-[#f4efff] text-[#2e2145]'
                    : 'border-[#e0e4ea] bg-white text-[#656c78] hover:border-[#4e0e96]/40'
                }`}
              >
                <div className="flex items-center gap-2 font-semibold text-sm">
                  <Camera className="w-4 h-4 text-[#4e0e96]" />
                  <span>Phone Camera</span>
                </div>
                <p className="text-[11px] mt-1 opacity-80">Handheld staff camera scanner</p>
              </button>
            </div>
          </div>

          <form onSubmit={handleStaffLogin} className="space-y-4">
            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">
                {scanMode === 'usb_kiosk' ? 'Kiosk / Gate name' : 'Your name'}
              </label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={60}
                value={staffName}
                onChange={(e) => setStaffName(e.target.value)}
                placeholder={scanMode === 'usb_kiosk' ? 'e.g. Self Check-in Kiosk 1' : 'e.g. Priya Sharma'}
                className="w-full px-4 py-3.5 rounded-xl border border-[#e0e4ea] text-base min-h-[48px]"
              />
            </div>

            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">6-digit Event PIN</label>
              <input
                type="tel"
                inputMode="numeric"
                pattern="\d{6}"
                maxLength={6}
                required
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full px-4 py-3.5 rounded-xl border border-[#e0e4ea] text-2xl tracking-[0.35em] text-center font-mono-num min-h-[52px]"
              />
            </div>

            {loginError && (
              <p className="text-sm text-[#ce0035] bg-[#fdeef1] px-4 py-3 rounded-xl">{loginError}</p>
            )}

            <button
              type="submit"
              disabled={loggingIn}
              className="w-full sso-primary-gradient text-white font-label text-xs py-4 rounded-full cursor-pointer min-h-[48px]"
            >
              {loggingIn
                ? 'Checking PIN...'
                : scanMode === 'usb_kiosk'
                  ? 'Launch USB Self Check-in Kiosk'
                  : 'Open camera door scanner'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // Full-Screen Check-in Result Overlay
  if (scanResult) {
    const bgClass =
      scanResult.outcome === 'welcome'
        ? 'bg-[#297a31]'
        : scanResult.outcome === 'already_checked_in'
          ? 'bg-[#d24a00]'
          : 'bg-[#ce0035]';

    return (
      <div
        onClick={() => {
          if (overlayTimerRef.current) window.clearTimeout(overlayTimerRef.current);
          setScanResult(null);
          busyCheckRef.current = false;
          setUsbCode('');
        }}
        className={`fixed inset-0 z-50 ${bgClass} text-white flex flex-col items-center justify-center p-8 text-center select-none cursor-pointer`}
      >
        {scanResult.outcome === 'welcome' && (
          <>
            <CheckCircle2 className="w-20 h-20 mb-5 opacity-95" />
            <p className="font-label text-sm tracking-[0.14em] opacity-90 mb-3">WELCOME TO {eventInfo.venueName.toUpperCase()}</p>
            <h1 className="text-4xl sm:text-6xl font-display leading-tight mb-4 max-w-2xl">
              {scanResult.name}
            </h1>
            <p className="text-lg font-mono-num opacity-95">
              {scanResult.passId ? `${scanResult.passId} · ` : ''}Checked in {scanResult.checkedInIst}
            </p>
            <p className="text-base opacity-90 mt-1">Checked in by {scanResult.checkedInBy}</p>
            {scanMode === 'usb_kiosk' && (
              <p className="mt-6 text-sm bg-black/20 px-4 py-2 rounded-full">Please proceed inside · Ready for next pass</p>
            )}
          </>
        )}
        {scanResult.outcome === 'already_checked_in' && (
          <>
            <p className="font-label text-sm tracking-[0.14em] opacity-90 mb-4">ALREADY CHECKED IN</p>
            <h1 className="text-4xl sm:text-5xl font-display leading-tight mb-4 max-w-2xl">
              {scanResult.name}
            </h1>
            <p className="text-lg opacity-95">
              {scanResult.passId ? `${scanResult.passId} · ` : ''}Earlier at <span className="font-mono-num">{scanResult.checkedInIst}</span>
            </p>
            <p className="text-base opacity-90 mt-1">Scanned by {scanResult.checkedInBy}</p>
          </>
        )}
        {scanResult.outcome === 'invalid' && (
          <>
            <p className="font-label text-sm tracking-[0.14em] opacity-90 mb-4">NOT A VALID PASS</p>
            <h1 className="text-4xl sm:text-5xl font-display leading-tight mb-3">
              {scanResult.detail || 'Pass not recognised'}
            </h1>
            <p className="text-base opacity-90">
              {scanMode === 'usb_kiosk'
                ? 'Please see the registration desk volunteer for quick assistance.'
                : 'Use Guest Search below to verify by name or phone.'}
            </p>
            {scanResult.code && (
              <p className="text-sm opacity-90 font-mono-num break-all">
                Code read by the scanner: {scanResult.code}
              </p>
            )}
          </>
        )}
      </div>
    );
  }

  const isClosed = stats.eventStatus === 'closed' || eventInfo.status === 'closed';

  return (
    <div
      className="min-h-screen bg-[#150e24] text-white flex flex-col"
      onClick={() => {
        if (scanMode === 'usb_kiosk' && !searchOpen && !usbHelpOpen) {
          focusUsbInput();
        }
      }}
    >
      {/* Compact Header */}
      <header className="px-4 py-3 bg-[#26064c] border-b border-white/10 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-ui font-semibold truncate">{eventInfo.name}</p>
          <p className="text-xs text-[#e7dcfb] font-mono-num">
            Checked in {stats.checkedIn} of {stats.totalGuests} · {staffName}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {scanMode === 'camera' && torchSupported && (
            <button
              type="button"
              onClick={() => void toggleTorch()}
              aria-label="Toggle torch"
              className={`min-h-[42px] min-w-[42px] rounded-full flex items-center justify-center cursor-pointer ${
                torchOn ? 'bg-[#ec5a06] text-white' : 'bg-white/15 text-white'
              }`}
            >
              <Flashlight className="w-5 h-5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setSoundEnabled((s) => !s)}
            aria-label={soundEnabled ? 'Mute sound' : 'Enable sound'}
            title={soundEnabled ? 'Sound on' : 'Sound muted'}
            className="min-h-[42px] min-w-[42px] rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
          >
            {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
          </button>

          {scanMode === 'usb_kiosk' && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setUsbHelpOpen(true);
                }}
                title="USB Scanner Setup Tips"
                className="min-h-[42px] min-w-[42px] rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer"
              >
                <HelpCircle className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleFullscreen();
                }}
                title={isFullscreen ? 'Exit Fullscreen' : 'Enter Kiosk Fullscreen'}
                className="min-h-[42px] min-w-[42px] rounded-full bg-white/15 hover:bg-white/25 text-white flex items-center justify-center cursor-pointer hidden sm:flex"
              >
                {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setScanMode((m) => (m === 'usb_kiosk' ? 'camera' : 'usb_kiosk'));
            }}
            className="min-h-[42px] px-3.5 rounded-full bg-white/15 hover:bg-white/25 text-white font-label text-[11px] inline-flex items-center gap-1.5 cursor-pointer"
          >
            {scanMode === 'usb_kiosk' ? (
              <>
                <Camera className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Camera</span>
              </>
            ) : (
              <>
                <ScanBarcode className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">USB Kiosk</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setSearchOpen(true);
            }}
            className="min-h-[42px] px-4 rounded-full bg-white text-[#2e2145] font-label text-xs inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Search className="w-4 h-4" />
            <span>Search</span>
          </button>
        </div>
      </header>

      {/* Network & Closed Banners */}
      {!isOnline && (
        <div className="bg-[#ce0035] text-white px-4 py-3 text-sm font-medium flex items-center justify-center gap-2">
          <WifiOff className="w-4 h-4 shrink-0" />
          <span>No internet connection. Scanning paused until signal returns.</span>
        </div>
      )}
      {isClosed && (
        <div className="bg-[#d24a00] text-white px-4 py-3 text-sm font-medium text-center">
          This event is closed. The scanner is read-only; check-ins are locked.
        </div>
      )}

      {/* MODE 1: USB SELF CHECK-IN KIOSK (Posiflow / 2D USB Keyboard Wedge) */}
      {scanMode === 'usb_kiosk' ? (
        <main className="flex-1 flex flex-col items-center justify-center p-6 sm:p-10 bg-gradient-to-b from-[#1a0b33] via-[#26064c] to-[#150e24]">
          <div className="w-full max-w-2xl bg-white text-[#2e2145] rounded-3xl shadow-2xl p-7 sm:p-10 text-center space-y-6">
            <div className="flex items-center justify-center">
              <span className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-[#e9f7eb] text-[#297a31] font-label text-xs">
                <span className="w-2.5 h-2.5 rounded-full bg-[#297a31] animate-pulse" />
                AUTO-SCAN READY · SELF CHECK-IN
              </span>
            </div>

            <div className="mx-auto w-24 h-24 rounded-3xl bg-[#f4efff] border-2 border-[#4e0e96]/20 flex items-center justify-center text-[#4e0e96]">
              <ScanBarcode className="w-12 h-12" />
            </div>

            <div className="space-y-2">
              <h1 className="text-3xl sm:text-5xl font-display text-[#2e2145] leading-tight">
                Scan Your QR Pass
              </h1>
              <p className="text-base sm:text-lg text-[#4a3a68] max-w-lg mx-auto">
                Hold your WhatsApp QR pass steady in front of the desktop scanner. Check-in is automatic.
              </p>
            </div>

            <form onSubmit={handleUsbFormSubmit} className="max-w-md mx-auto space-y-3">
              <div className="relative">
                <input
                  ref={usbInputRef}
                  type="text"
                  autoFocus
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={isClosed || !isOnline}
                  value={usbCode}
                  onChange={(e) => handleUsbInputChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Tab') {
                      e.preventDefault();
                      handleUsbFormSubmit();
                    }
                  }}
                  placeholder="Scanner ready — waiting for QR pass..."
                  className="w-full px-5 py-4 rounded-2xl border-2 border-[#4e0e96]/35 focus:border-[#4e0e96] focus:outline-none text-center font-mono-num text-lg sm:text-xl tracking-wider bg-[#faf9fd] text-[#2e2145]"
                />
              </div>
              <div className="flex items-center justify-center gap-3 text-xs text-[#656c78]">
                <span>Works with Posiflow / any 2D USB scanner · Caps Lock safe</span>
                {usbCode.trim() && (
                  <button
                    type="submit"
                    className="px-3 py-1 rounded-full sso-primary-gradient text-white font-label text-[11px] cursor-pointer"
                  >
                    Check in
                  </button>
                )}
              </div>
            </form>

            {(lastScannedGuest || recentKioskCheckins.length > 0) && (
              <div className="pt-4 border-t border-[#e0e4ea] text-left space-y-3">
                {lastScannedGuest && (
                  <div
                    className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 ${
                      lastScannedGuest.outcome === 'welcome'
                        ? 'bg-[#edf9ee] border-[#297a31]/25'
                        : 'bg-[#fff2ea] border-[#d24a00]/25'
                    }`}
                  >
                    <div className="min-w-0">
                      <p
                        className={`text-[10px] font-label ${
                          lastScannedGuest.outcome === 'welcome' ? 'text-[#297a31]' : 'text-[#d24a00]'
                        }`}
                      >
                        {lastScannedGuest.outcome === 'welcome' ? 'LAST CHECKED IN ON THIS KIOSK' : 'ALREADY CHECKED IN'}
                      </p>
                      <p className="text-lg font-display text-[#2e2145] truncate">{lastScannedGuest.name}</p>
                      <p className="text-xs text-[#4a3a68] font-mono-num">
                        {lastScannedGuest.passId ? `${lastScannedGuest.passId} · ` : ''}
                        {lastScannedGuest.checkedInIst} · {lastScannedGuest.checkedInBy}
                      </p>
                    </div>
                    <CheckCircle2
                      className={`w-7 h-7 shrink-0 ${
                        lastScannedGuest.outcome === 'welcome' ? 'text-[#297a31]' : 'text-[#d24a00]'
                      }`}
                    />
                  </div>
                )}

                {recentKioskCheckins.length > 0 && (
                  <div>
                    <p className="text-[11px] font-label text-[#656c78] mb-2">RECENT CHECK-INS ({recentKioskCheckins.length})</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {recentKioskCheckins.map((item, idx) => (
                        <div
                          key={`${item.passId || item.name}-${idx}`}
                          className="px-3 py-2 rounded-xl bg-[#f6f7f9] flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold text-[#2e2145] truncate">{item.name}</p>
                            <p className="text-[10px] text-[#656c78] truncate">
                              {item.passId ? `${item.passId} · ` : ''}{item.checkedInBy}
                            </p>
                          </div>
                          <span
                            className={`font-mono-num shrink-0 font-semibold ${
                              item.outcome === 'already_checked_in' ? 'text-[#d24a00]' : 'text-[#297a31]'
                            }`}
                          >
                            {item.checkedInIst.split(',')[1]?.trim() || item.checkedInIst}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </main>
      ) : (
        /* MODE 2: Continuous Rear Camera Viewfinder */
        <main className="flex-1 relative flex items-center justify-center overflow-hidden">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className="absolute inset-0 w-full h-full object-cover"
          />
          <canvas ref={canvasRef} className="hidden" />

          {/* Viewfinder Reticle */}
          <div className="relative z-10 flex flex-col items-center px-6">
            <div className="w-64 h-64 sm:w-72 sm:h-72 rounded-3xl border-2 border-white/85 shadow-[0_0_0_9999px_rgba(21,14,36,0.52)] pointer-events-none" />
            {cameraError ? (
              <div className="mt-6 max-w-sm bg-black/75 px-4 py-3 rounded-2xl text-center space-y-3">
                <p className="text-sm font-ui text-white">{cameraError}</p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCameraAttempt((n) => n + 1)}
                    className="min-h-[44px] px-4 rounded-full bg-white text-[#2e2145] font-label text-xs cursor-pointer"
                  >
                    Retry camera
                  </button>
                  <button
                    type="button"
                    onClick={() => setScanMode('usb_kiosk')}
                    className="min-h-[44px] px-4 rounded-full sso-primary-gradient text-white font-label text-xs cursor-pointer"
                  >
                    Use USB Kiosk
                  </button>
                </div>
              </div>
            ) : (
              <p className="mt-6 text-sm font-ui bg-black/55 px-4 py-2 rounded-full pointer-events-none">
                Hold guest QR pass steady inside the frame
              </p>
            )}
          </div>
        </main>
      )}

      {/* USB Kiosk Setup Help Modal */}
      {usbHelpOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/65 flex items-center justify-center p-4"
          onClick={() => setUsbHelpOpen(false)}
        >
          <div
            className="bg-white text-[#2e2145] w-full max-w-md rounded-3xl p-6 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-display">USB Self Check-in Setup</h2>
              <button
                type="button"
                onClick={() => setUsbHelpOpen(false)}
                className="min-h-[40px] min-w-[40px] rounded-full hover:bg-[#f6f7f9] flex items-center justify-center cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <ol className="text-sm text-[#4a3a68] space-y-2.5 list-decimal pl-5">
              <li>
                <strong>Plug & Play USB:</strong> Connect the Posiflow 2D desktop scanner to this laptop/tablet via USB. Keep it in default <strong>USB Keyboard (HID)</strong> and <strong>Auto-Sense / Hands-Free</strong> mode.
              </li>
              <li>
                <strong>Screen Brightness & Glare:</strong> Place the scanner angled slightly down so guest phone screens do not reflect ceiling lights directly into the lens.
              </li>
              <li>
                <strong>Zero-Click Ready:</strong> The kiosk captures scans automatically (even if Caps Lock is ON, with or without an Enter key suffix, and ignores duplicate reads while the guest holds their phone).
              </li>
              <li>
                <strong>Keep Screen Awake:</strong> Enable <strong>Fullscreen</strong> in the top bar and turn off automatic display sleep in laptop/tablet power settings.
              </li>
            </ol>
            <button
              type="button"
              onClick={() => setUsbHelpOpen(false)}
              className="w-full sso-primary-gradient text-white font-label text-xs py-3.5 rounded-full cursor-pointer"
            >
              Got it — Ready to scan
            </button>
          </div>
        </div>
      )}

      {/* Manual Guest Search Sheet (Name, Pass ID, or 4+ digits of phone) */}
      {searchOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/60 flex items-end sm:items-center justify-center"
          onClick={() => setSearchOpen(false)}
        >
          <div
            className="bg-white text-[#2e2145] w-full sm:max-w-lg sm:rounded-3xl rounded-t-3xl max-h-[85vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-[#e0e4ea] flex items-center justify-between gap-3">
              <h2 className="text-xl text-[#2e2145]">Find guest without QR</h2>
              <button
                type="button"
                onClick={() => setSearchOpen(false)}
                className="min-h-[44px] min-w-[44px] rounded-full hover:bg-[#f6f7f9] flex items-center justify-center cursor-pointer"
                aria-label="Close search"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 border-b border-[#e0e4ea]">
              <input
                type="text"
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Type guest name, Pass ID, or 4+ phone digits"
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea] text-base"
              />
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-[#e0e4ea]">
              {searching && <p className="p-4 text-sm text-[#656c78]">Searching...</p>}
              {!searching && searchQuery.trim().length >= 2 && searchHits.length === 0 && (
                <p className="p-4 text-sm text-[#656c78]">No matching guests found.</p>
              )}
              {searchHits.map((g) => (
                <div key={g.id} className="p-4 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-[#2e2145] truncate">{g.name}</p>
                    <p className="text-xs text-[#656c78] font-mono-num">
                      •••{g.phoneTail} · {g.passId}
                    </p>
                    {g.checkedInAt && (
                      <p className="text-xs text-[#d24a00] mt-0.5">
                        Checked in {g.checkedInIst} by {g.checkedInBy}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={isClosed || !isOnline}
                    onClick={() => {
                      setSearchOpen(false);
                      void submitCheckIn({ guestId: g.id });
                    }}
                    className={`min-h-[44px] px-4 rounded-full font-label text-xs shrink-0 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45 ${
                      g.checkedInAt ? 'bg-[#fff2ea] text-[#d24a00]' : 'sso-primary-gradient text-white'
                    }`}
                  >
                    <UserCheck className="w-4 h-4" />
                    <span>{g.checkedInAt ? 'Check status' : 'Check in'}</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
