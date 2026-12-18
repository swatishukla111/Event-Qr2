import React, { useEffect, useState } from 'react';
import { SsoLogo } from './SsoLogo.tsx';

interface RegisterInfo {
  eventName: string;
  venueName: string;
  open: boolean;
}

interface RegisterResult {
  name: string;
  passId: string;
  passSent: boolean;
  message: string;
}

/** Public walk-in registration form, opened by scanning the registration QR at the venue. */
export function RegisterPage({ slug }: { slug: string }) {
  const [info, setInfo] = useState<RegisterInfo | null>(null);
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [organisation, setOrganisation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<RegisterResult | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/public/events/${encodeURIComponent(slug)}/register-info`)
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) setLoadError(data.error || 'This registration link is not valid.');
        else setInfo(data as RegisterInfo);
      })
      .catch(() => {
        if (!cancelled) setLoadError('Could not open the registration form. Please check your internet and try again.');
      });
    return () => {
      cancelled = true;
    };
  }, [slug]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      const res = await fetch(`/api/public/events/${encodeURIComponent(slug)}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, phone, organisation }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || 'Could not register. Please speak to the reception desk.');
      } else {
        setResult(data as RegisterResult);
      }
    } catch {
      setError('Could not register. Please check your internet and try again.');
    } finally {
      setBusy(false);
    }
  };

  const inputClass =
    'w-full px-4 py-3 rounded-xl border border-[#e0e4ea] text-base text-[#2e2145] bg-white focus:outline-none focus:border-[#4e0e96]';

  return (
    <div className="min-h-screen bg-[#f6f7f9] flex items-start justify-center px-4 py-8">
      <div className="w-full max-w-[460px] sso-panel p-6 sm:p-8 space-y-5">
        <div className="flex justify-center">
          <SsoLogo />
        </div>

        {loadError ? (
          <p className="text-center text-[#ce0035]">{loadError}</p>
        ) : !info ? (
          <p className="text-center text-[#656c78]">Opening registration...</p>
        ) : result ? (
          <div className="text-center space-y-3">
            <h1 className="text-2xl text-[#297a31]">Thank you, {result.name}</h1>
            <p className="text-[#4a3a68]">{result.message}</p>
            {result.passId && (
              <>
                <div className="p-4 rounded-2xl bg-[#f4efff] border border-[#e0d4f7]">
                  <p className="text-xs text-[#656c78]">Your Pass ID</p>
                  <p className="font-mono-num text-2xl font-semibold text-[#4e0e96]">{result.passId}</p>
                </div>
                <p className="text-sm text-[#656c78]">Please show the QR pass from WhatsApp at the reception desk.</p>
              </>
            )}
          </div>
        ) : !info.open ? (
          <div className="text-center space-y-2">
            <h1 className="text-2xl text-[#2e2145]">{info.eventName}</h1>
            <p className="text-[#4a3a68]">Registration is not open right now. Please speak to the reception desk.</p>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <div className="text-center space-y-1">
              <p className="font-label text-xs text-[#4e0e96]">Guest registration</p>
              <h1 className="text-2xl text-[#2e2145]">{info.eventName}</h1>
            </div>

            <div>
              <label className="block text-sm text-[#4a3a68] mb-1">Full name <span className="text-[#ce0035]" aria-hidden="true">*</span></label>
              <input
                type="text"
                required
                maxLength={80}
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Dr. Ananya Deshmukh"
                className={inputClass}
              />
            </div>

            <div>
              <label className="block text-sm text-[#4a3a68] mb-1">WhatsApp number <span className="text-[#ce0035]" aria-hidden="true">*</span></label>
              <input
                type="tel"
                required
                inputMode="numeric"
                maxLength={15}
                autoComplete="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="10-digit number"
                className={inputClass}
              />
              <p className="text-xs text-[#656c78] mt-1">Your QR pass will be sent to this number on WhatsApp.</p>
            </div>

            <div>
              <label className="block text-sm text-[#4a3a68] mb-1">Speciality <span className="text-[#ce0035]" aria-hidden="true">*</span></label>
              <input
                type="text"
                required
                maxLength={120}
                autoComplete="off"
                value={organisation}
                onChange={(e) => setOrganisation(e.target.value)}
                placeholder="For example: Oncology, Surgery, General Medicine"
                className={inputClass}
              />
            </div>

            {error && <p className="text-sm text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{error}</p>}

            <button
              type="submit"
              disabled={busy}
              className="w-full sso-primary-gradient text-white px-5 py-3 rounded-full text-sm font-label cursor-pointer disabled:opacity-50"
            >
              {busy ? 'Registering...' : 'Register and get my QR pass'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}