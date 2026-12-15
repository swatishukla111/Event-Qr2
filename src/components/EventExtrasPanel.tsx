import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/firebase.ts';

interface ExtrasInfo {
  walkinOpen: boolean;
  thankyouAutoHours: number;
  registerUrl: string;
  registerQrUrl: string;
  thankyouTemplateSet: boolean;
  checkinMessageOn: boolean;
  reminder4Template: string;
  reminder4WithQr: boolean;
  reminder4Pending: number;
  reminder4Sent: number;
}

/** Walk-in registration switch + QR, and the automatic Check-in / Thank-you message status. */
export function EventExtrasPanel({ eventId, isViewer }: { eventId: number; isViewer: boolean }) {
  const [info, setInfo] = useState<ExtrasInfo | null>(null);
  const [hours, setHours] = useState('8');
  const [r4Template, setR4Template] = useState('');
  const [r4WithQr, setR4WithQr] = useState(false);
  const [r4Audience, setR4Audience] = useState<'all' | 'yes_only' | 'not_checked_in'>('all');
  const [r4Confirm, setR4Confirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/extras`);
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setInfo(data as ExtrasInfo);
        setHours(String((data as ExtrasInfo).thankyouAutoHours));
        setR4Template((data as ExtrasInfo).reminder4Template ?? '');
        setR4WithQr(Boolean((data as ExtrasInfo).reminder4WithQr));
      }
    } catch {
      // shown as "Loading..." until the next try
    }
  }, [eventId]);

  useEffect(() => {
    setInfo(null);
    void load();
  }, [load]);

  const sendReminder4 = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/batches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'reminder_4', audience: r4Audience === 'all' ? '' : r4Audience }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start Reminder 4.');
      setNotice(`Reminder 4 started for ${data.totalCount} guest(s). Progress shows in Run Event.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start Reminder 4.');
    } finally {
      setBusy(false);
      setR4Confirm(false);
    }
  };

  const save = async (
    body: { walkinOpen?: boolean; thankyouAutoHours?: number; reminder4Template?: string; reminder4WithQr?: boolean },
    okText: string,
  ) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/extras`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save.');
      setNotice(okText);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save.');
    } finally {
      setBusy(false);
    }
  };

  if (!info) {
    return (
      <div className="sso-panel p-6 sm:p-8">
        <h2 className="text-2xl text-[#2e2145]">Walk-in registration &amp; automatic messages</h2>
        <p className="text-sm text-[#656c78] mt-2">Loading...</p>
      </div>
    );
  }

  return (
    <div className="sso-panel p-6 sm:p-8 space-y-5">
      <h2 className="text-2xl text-[#2e2145]">Walk-in registration &amp; automatic messages</h2>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-[#2e2145]">Walk-in registration form</h3>
            <p className="text-xs text-[#656c78]">
              For guests who are not on the list. They scan this QR, type their name, WhatsApp number and hospital /
              organisation, are added to the guest list and Google Sheet, and get their QR pass on WhatsApp by itself.
            </p>
          </div>
          <span
            className={`shrink-0 px-3 py-1 rounded-full text-xs font-label ${
              info.walkinOpen ? 'bg-[#edf9ee] text-[#297a31]' : 'bg-[#f6f7f9] text-[#656c78]'
            }`}
          >
            {info.walkinOpen ? 'ON' : 'OFF'}
          </span>
        </div>

        {!isViewer && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void save(
                { walkinOpen: !info.walkinOpen },
                info.walkinOpen ? 'Walk-in registration switched off.' : 'Walk-in registration switched on.',
              )
            }
            className="px-4 py-2 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
          >
            {info.walkinOpen ? 'Switch off' : 'Switch on'}
          </button>
        )}

        {info.walkinOpen && (
          <div className="flex flex-wrap items-start gap-4 p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea]">
            <img src={info.registerQrUrl} alt="Walk-in registration QR code" className="w-40 h-40 bg-white rounded-lg" />
            <div className="text-xs text-[#4a3a68] space-y-1.5 min-w-[200px] flex-1">
              <p>Print this QR and keep it at the reception desk.</p>
              <p className="font-mono-num text-[#4e0e96] break-all select-all">{info.registerUrl}</p>
              <a
                href={info.registerQrUrl}
                download="walk-in-registration-qr.png"
                className="inline-block px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[#4e0e96] font-label"
              >
                Download QR picture
              </a>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-1.5 border-t border-[#e0e4ea] pt-4">
        <h3 className="text-base font-semibold text-[#2e2145]">Check-in welcome message</h3>
        <p className={`text-xs ${info.checkinMessageOn ? 'text-[#297a31]' : 'text-[#d24a00]'}`}>
          {info.checkinMessageOn
            ? 'ON — sent by itself the moment a guest is checked in.'
            : 'OFF — to send it by itself at check-in, add the Check-in template name and switch on "Send on check-in" in the templates section of Settings.'}
        </p>
      </div>

      <div className="space-y-2 border-t border-[#e0e4ea] pt-4">
        <h3 className="text-base font-semibold text-[#2e2145]">Thank-you message after check-in</h3>
        <p className={`text-xs ${info.thankyouTemplateSet && info.thankyouAutoHours > 0 ? 'text-[#297a31]' : 'text-[#d24a00]'}`}>
          {!info.thankyouTemplateSet
            ? 'Not sending yet — add the Thank-you template name in the templates section of Settings.'
            : info.thankyouAutoHours > 0
              ? `ON — sent by itself ${info.thankyouAutoHours} hours after each guest checks in (once per guest).`
              : 'OFF — set the hours below to send it by itself.'}
        </p>
        {!isViewer && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-[#4a3a68]">Hours after check-in (0 = off)</label>
            <input
              type="number"
              min={0}
              max={72}
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              className="w-20 px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-sm"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void save({ thankyouAutoHours: Number(hours) || 0 }, 'Thank-you timing saved.')}
              className="px-4 py-1.5 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
            >
              Save
            </button>
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-[#e0e4ea] pt-4">
        <h3 className="text-base font-semibold text-[#2e2145]">Reminder 4 (with or without QR pass)</h3>
        <p className="text-xs text-[#656c78]">
          An extra reminder with its own template. Tick the box to attach each guest&apos;s own QR pass picture (the
          template must have a picture at the top). Sent so far: {info.reminder4Sent}. Not yet received:{' '}
          {info.reminder4Pending}.
        </p>
        {!isViewer && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={r4Template}
                onChange={(e) => setR4Template(e.target.value)}
                placeholder="Reminder 4 template name"
                className="flex-1 min-w-[220px] px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
              />
              <label className="flex items-center gap-1.5 text-xs text-[#4a3a68] cursor-pointer">
                <input type="checkbox" checked={r4WithQr} onChange={(e) => setR4WithQr(e.target.checked)} />
                Attach QR pass
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void save({ reminder4Template: r4Template.trim(), reminder4WithQr: r4WithQr }, 'Reminder 4 saved.')
                }
                className="px-4 py-1.5 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
              >
                Save
              </button>
            </div>
            {info.reminder4Template && (
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={r4Audience}
                  onChange={(e) => {
                    setR4Audience(e.target.value as 'all' | 'yes_only' | 'not_checked_in');
                    setR4Confirm(false);
                  }}
                  className="px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-xs"
                >
                  <option value="all">Everyone invited</option>
                  <option value="yes_only">Only guests who said Yes</option>
                  <option value="not_checked_in">Invited, not checked in yet</option>
                </select>
                {!r4Confirm ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setR4Confirm(true)}
                    className="px-4 py-1.5 rounded-full bg-[#4e0e96] text-white text-xs font-label cursor-pointer disabled:opacity-50"
                  >
                    Send Reminder 4
                  </button>
                ) : (
                  <>
                    <span className="text-xs text-[#d24a00]">
                      This sends real WhatsApp messages using {info.reminder4Template}
                      {info.reminder4WithQr ? ' with QR pass' : ''}. Each guest gets it only once.
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void sendReminder4()}
                      className="px-4 py-1.5 rounded-full bg-[#ce0035] text-white text-xs font-label cursor-pointer disabled:opacity-50"
                    >
                      Yes, send now
                    </button>
                    <button
                      type="button"
                      onClick={() => setR4Confirm(false)}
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
      </div>

      {notice && <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{notice}</p>}
      {error && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{error}</p>}
    </div>
  );
}