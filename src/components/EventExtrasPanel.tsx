import React, { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../lib/firebase.ts';
import { Reminder4Panel } from './Reminder4Panel.tsx';

interface ExtrasInfo {
  walkinOpen: boolean;
  thankyouAutoHours: number;
  registerUrl: string;
  registerQrUrl: string;
  thankyouTemplateSet: boolean;
  checkinMessageOn: boolean;
  walkinReplyMode: 'qr' | 'message' | 'none';
  walkinReplyTemplate: string;
  recentWalkins?: Array<{ name: string; phoneTail: string; whenIst: string; ok: boolean; result: string }>;
}

/** Walk-in registration switch + QR, the automatic Check-in / Thank-you message status, and Reminder 4. */
export function EventExtrasPanel({ eventId, isViewer }: { eventId: number; isViewer: boolean }) {
  const [info, setInfo] = useState<ExtrasInfo | null>(null);
  const [hours, setHours] = useState('8');
  const [replyMode, setReplyMode] = useState<'qr' | 'message' | 'none'>('qr');
  const [replyTemplate, setReplyTemplate] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/extras`);
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setLoadFailed(false);
        setInfo(data as ExtrasInfo);
        setHours(String((data as ExtrasInfo).thankyouAutoHours));
        setReplyMode((data as ExtrasInfo).walkinReplyMode || 'qr');
        setReplyTemplate(String((data as ExtrasInfo).walkinReplyTemplate ?? ''));
      } else {
        setLoadFailed(true);
      }
    } catch {
      setLoadFailed(true);
    }
  }, [eventId]);

  useEffect(() => {
    setInfo(null);
    void load();
  }, [load]);

  const save = async (
    body: { walkinOpen?: boolean; thankyouAutoHours?: number; walkinReplyMode?: string; walkinReplyTemplate?: string },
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
      <div className="sso-panel p-6 sm:p-8 space-y-3">
        <h2 className="text-2xl text-[#2e2145]">Walk-in registration, automatic messages &amp; Reminder + QR</h2>
        <p className="text-sm text-[#656c78]">
          {loadFailed ? 'Could not load this box. ' : 'Loading... '}
          {loadFailed && (
            <button type="button" onClick={() => void load()} className="text-[#4e0e96] underline cursor-pointer">
              Try again
            </button>
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="sso-panel p-6 sm:p-8 space-y-5">
      <h2 className="text-2xl text-[#2e2145]">Walk-in registration, automatic messages &amp; Reminder + QR</h2>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-[#2e2145]">Walk-in registration form</h3>
            <p className="text-xs text-[#656c78]">
              For guests who are not on the list. They scan this QR, type their name, WhatsApp number and
              speciality, and are added to the guest list and Google Sheet. Below, choose what they get on WhatsApp.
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

        {!isViewer && (
          <div className="p-3 rounded-xl bg-[#faf9fd] border border-[#e0e4ea] space-y-2">
            <p className="text-xs font-semibold text-[#2e2145]">After someone registers, send them:</p>
            <select
              value={replyMode}
              onChange={(e) => setReplyMode(e.target.value as 'qr' | 'message' | 'none')}
              className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
            >
              <option value="qr">Their own QR pass (for door scanning)</option>
              <option value="message">A WhatsApp message only - no QR pass</option>
              <option value="none">Nothing - just add them to the list</option>
            </select>
            {replyMode === 'message' && (
              <input
                type="text"
                value={replyTemplate}
                onChange={(e) => setReplyTemplate(e.target.value)}
                placeholder="Template name (leave blank to use the Thank-you template)"
                className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void save(
                    { walkinReplyMode: replyMode, walkinReplyTemplate: replyTemplate.trim() },
                    'Saved what is sent after registration.',
                  )
                }
                className="px-4 py-1.5 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
              >
                Save
              </button>
              <span className="text-[11px] text-[#656c78]">
                Saved now:{' '}
                {info.walkinReplyMode === 'qr'
                  ? 'QR pass'
                  : info.walkinReplyMode === 'message'
                    ? `message only (${info.walkinReplyTemplate || 'Thank-you template'}), no QR`
                    : 'nothing is sent'}
                {(replyMode !== info.walkinReplyMode || replyTemplate.trim() !== (info.walkinReplyTemplate || '')) && (
                  <span className="text-[#d24a00]"> - not saved yet, press Save</span>
                )}
              </span>
            </div>
          </div>
        )}
        {(info.recentWalkins?.length ?? 0) > 0 && (
          <div className="p-3 rounded-xl bg-white border border-[#e0e4ea] space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-[#2e2145]">Last registrations and what went out</p>
              <button type="button" onClick={() => void load()} className="text-[11px] text-[#4e0e96] underline cursor-pointer">
                Refresh
              </button>
            </div>
            {info.recentWalkins!.map((w, i) => (
              <p key={`${w.phoneTail}-${i}`} className="text-[11px] text-[#4a3a68]">
                <span className="font-semibold">{w.name}</span> (…{w.phoneTail}), {w.whenIst}:{' '}
                <span className={w.ok ? 'text-[#297a31]' : 'text-[#ce0035]'}>{w.result}</span>
              </p>
            ))}
          </div>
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

      <Reminder4Panel eventId={eventId} isViewer={isViewer} />

      {notice && <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{notice}</p>}
      {error && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{error}</p>}
    </div>
  );
}
