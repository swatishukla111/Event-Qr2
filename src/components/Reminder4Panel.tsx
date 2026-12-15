import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/firebase.ts';

interface Reminder4Info {
  reminder4Template: string;
  reminder4WithQr: boolean;
  reminder4Pending: number;
  reminder4Sent: number;
}

type Audience = 'all' | 'yes_only' | 'not_checked_in';

/**
 * Reminder 4: its own template, a tick-box for attaching each guest's QR pass, and its own Send button.
 * Shown in Run Event (with the other reminders) and in Settings.
 */
export function Reminder4Panel({
  eventId,
  isViewer,
  compact = false,
}: {
  eventId: number;
  isViewer: boolean;
  compact?: boolean;
}) {
  const [info, setInfo] = useState<Reminder4Info | null>(null);
  const [template, setTemplate] = useState('');
  const [withQr, setWithQr] = useState(false);
  const [touched, setTouched] = useState(false);
  const [audience, setAudience] = useState<Audience>('all');
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [testPhone, setTestPhone] = useState('');

  const load = useCallback(
    async (keepTyped: boolean) => {
      try {
        const res = await apiFetch(`/api/organiser/events/${eventId}/extras`);
        const data = (await res.json().catch(() => ({}))) as Partial<Reminder4Info> & { error?: string };
        if (!res.ok) {
          setLoadFailed(true);
          return;
        }
        setLoadFailed(false);
        const next: Reminder4Info = {
          reminder4Template: String(data.reminder4Template ?? ''),
          reminder4WithQr: Boolean(data.reminder4WithQr),
          reminder4Pending: Number(data.reminder4Pending ?? 0),
          reminder4Sent: Number(data.reminder4Sent ?? 0),
        };
        setInfo(next);
        if (!keepTyped) {
          setTemplate(next.reminder4Template);
          setWithQr(next.reminder4WithQr);
        }
      } catch {
        setLoadFailed(true);
      }
    },
    [eventId],
  );

  useEffect(() => {
    setInfo(null);
    setTouched(false);
    void load(false);
  }, [load]);

  const save = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/extras`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reminder4Template: template.trim(), reminder4WithQr: withQr }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save Reminder 4.');
      setTouched(false);
      setNotice('Reminder 4 saved.');
      await load(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save Reminder 4.');
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'reminder_4', audience: audience === 'all' ? '' : audience }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start Reminder 4.');
      setNotice(`Reminder 4 started for ${data.totalCount} guest(s).`);
      await load(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start Reminder 4.');
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };

  const sendTest = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/test-template`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'reminder_4', phone: testPhone.trim(), sampleName: 'Dr. Ananya Deshmukh' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) throw new Error(data.error || data.message || 'Test message failed.');
      setNotice(data.message || 'Test Reminder 4 sent to ' + testPhone.trim() + '.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Test message failed.');
    } finally {
      setBusy(false);
    }
  };

  const savedTemplate = info?.reminder4Template ?? '';

  return (
    <div className={compact ? 'p-3 rounded-xl border border-[#e0e4ea] bg-white space-y-2' : 'space-y-2 border-t border-[#e0e4ea] pt-4'}>
      <h3 className={compact ? 'text-xs font-semibold text-[#2e2145]' : 'text-base font-semibold text-[#2e2145]'}>
        Reminder 4 (with or without QR pass)
      </h3>
      {!info ? (
        <p className="text-xs text-[#656c78]">
          {loadFailed ? 'Could not load Reminder 4. ' : 'Loading... '}
          {loadFailed && (
            <button type="button" onClick={() => void load(false)} className="text-[#4e0e96] underline cursor-pointer">
              Try again
            </button>
          )}
        </p>
      ) : (
        <>
          <p className="text-xs text-[#656c78]">
            An extra reminder with its own template. Tick the box to attach each guest&apos;s own QR pass picture (that
            template needs a picture at the top). Sent so far: {info.reminder4Sent}. Not yet received:{' '}
            {info.reminder4Pending}.
          </p>
          {!isViewer && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={template}
                  onChange={(e) => {
                    setTemplate(e.target.value);
                    setTouched(true);
                  }}
                  placeholder="Reminder 4 template name"
                  className="flex-1 min-w-[180px] px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
                <label className="flex items-center gap-1.5 text-xs text-[#4a3a68] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={withQr}
                    onChange={(e) => {
                      setWithQr(e.target.checked);
                      setTouched(true);
                    }}
                  />
                  Attach QR pass
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void save()}
                  className="px-4 py-1.5 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
                >
                  Save
                </button>
              </div>
              {touched && <p className="text-[11px] text-[#d24a00]">Not saved yet. Press Save.</p>}
              {savedTemplate && !touched && (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="tel"
                    value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)}
                    placeholder="Test 10-digit number"
                    className="flex-1 min-w-[150px] px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                  />
                  <button
                    type="button"
                    disabled={busy || !testPhone.trim()}
                    onClick={() => void sendTest()}
                    className="px-4 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
                  >
                    Test Reminder 4
                  </button>
                </div>
              )}
              {savedTemplate && !touched && (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={audience}
                    onChange={(e) => {
                      setAudience(e.target.value as Audience);
                      setConfirm(false);
                    }}
                    className="px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-xs bg-white"
                  >
                    <option value="all">Everyone invited</option>
                    <option value="yes_only">Only guests who said Yes</option>
                    <option value="not_checked_in">Invited, not checked in yet</option>
                  </select>
                  {!confirm ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirm(true)}
                      className="px-4 py-1.5 rounded-full bg-[#4e0e96] text-white text-xs font-label cursor-pointer disabled:opacity-50"
                    >
                      Send Reminder 4
                    </button>
                  ) : (
                    <>
                      <span className="text-xs text-[#d24a00]">
                        This sends real WhatsApp messages using {savedTemplate}
                        {info.reminder4WithQr ? ' with QR pass' : ''}. Each guest gets it only once.
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void send()}
                        className="px-4 py-1.5 rounded-full bg-[#ce0035] text-white text-xs font-label cursor-pointer disabled:opacity-50"
                      >
                        Yes, send now
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirm(false)}
                        className="px-4 py-1.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
      {notice && <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{notice}</p>}
      {error && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{error}</p>}
    </div>
  );
}
