import React, { useState } from 'react';
import { Check, Copy, PlugZap, ArrowRight } from 'lucide-react';
import { apiFetch } from '../lib/firebase.ts';
import type { EventItem, OrganiserInfo } from '../types.ts';
import { PassLayoutEditor } from './PassLayoutEditor.tsx';

interface FirstRunSetupProps {
  organiser: OrganiserInfo;
  events: EventItem[];
  onRefresh: () => Promise<void>;
  onFinishSetup: (eventId: number) => void;
}

export const FirstRunSetup: React.FC<FirstRunSetupProps> = ({
  organiser,
  events,
  onRefresh,
  onFinishSetup,
}) => {
  const [step, setStep] = useState<1 | 2 | 3>(events.length > 0 ? 2 : 1);
  const [createdEvent, setCreatedEvent] = useState<EventItem | null>(events[0] ?? null);

  // Step 1 form
  const [name, setName] = useState('Andheri Centre Inauguration');
  const [eventDate, setEventDate] = useState(new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10));
  const [startTime, setStartTime] = useState('18:00');
  const [endTime, setEndTime] = useState('21:30');
  const [venueName, setVenueName] = useState('SSO Cancer Hospital');
  const [venueAddress, setVenueAddress] = useState('Andheri West, Mumbai');
  const [passPrefix, setPassPrefix] = useState('SSO');
  const [creating, setCreating] = useState(false);
  const [step1Error, setStep1Error] = useState('');

  // Step 3 Tubelight setup
  const [tlUsername, setTlUsername] = useState(organiser.tubelightUsername || '');
  const [tlPassword, setTlPassword] = useState('');
  const [tlSaving, setTlSaving] = useState(false);
  const [tlTesting, setTlTesting] = useState(false);
  const [tlFeedback, setTlFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  const handleCreateFirstEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setStep1Error('');
    try {
      const res = await apiFetch('/api/organiser/events', {
        method: 'POST',
        body: JSON.stringify({
          name,
          eventDate,
          startTime,
          endTime,
          venueName,
          venueAddress,
          passPrefix,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to create event.');
      setCreatedEvent(data.event);
      await onRefresh();
      setStep(2);
    } catch (err) {
      setStep1Error(err instanceof Error ? err.message : 'Unable to create event.');
    } finally {
      setCreating(false);
    }
  };

  const handleSaveTubelight = async (e: React.FormEvent) => {
    e.preventDefault();
    setTlSaving(true);
    setTlFeedback(null);
    try {
      const res = await apiFetch('/api/organiser/settings/tubelight', {
        method: 'POST',
        body: JSON.stringify({ username: tlUsername, password: tlPassword }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to save Tubelight credentials.');
      setTlPassword('');
      await onRefresh();
      setTlFeedback({ ok: true, text: 'Tubelight sign-in saved securely on the server.' });
    } catch (err) {
      setTlFeedback({ ok: false, text: err instanceof Error ? err.message : 'Save failed.' });
    } finally {
      setTlSaving(false);
    }
  };

  const handleTestTubelight = async () => {
    setTlTesting(true);
    setTlFeedback(null);
    try {
      const res = await apiFetch('/api/organiser/settings/tubelight/test', { method: 'POST' });
      const data = await res.json();
      setTlFeedback({ ok: Boolean(data.ok), text: data.message });
    } catch (err) {
      setTlFeedback({ ok: false, text: err instanceof Error ? err.message : 'Connection test failed.' });
    } finally {
      setTlTesting(false);
    }
  };

  const copyWebhook = async () => {
    await navigator.clipboard.writeText(organiser.webhookUrl);
    setCopiedWebhook(true);
    setTimeout(() => setCopiedWebhook(false), 2000);
  };

  return (
    <div className="max-w-[1120px] mx-auto px-4 sm:px-6 py-8 space-y-8">
      <div className="sso-panel p-6 sm:p-8">
        <p className="font-label text-xs text-[#4e0e96] mb-2">First-run setup</p>
        <h1 className="text-3xl sm:text-4xl text-[#2e2145] mb-2">Prepare your first hospital event</h1>
        <p className="text-[16px] text-[#4a3a68] max-w-2xl">
          Complete these three steps to configure the event details, pass layout, and WhatsApp connection.
        </p>

        {/* Stepper Tabs */}
        <div className="flex flex-wrap gap-2 mt-6 pt-6 border-t border-[#e0e4ea]">
          {[
            { id: 1 as const, label: '1. Event details' },
            { id: 2 as const, label: '2. Pass artwork and layout' },
            { id: 3 as const, label: '3. Tubelight and webhook' },
          ].map((s) => (
            <button
              key={s.id}
              type="button"
              disabled={s.id > 1 && !createdEvent}
              onClick={() => setStep(s.id)}
              className={`px-5 py-2.5 rounded-full text-sm font-ui font-medium sso-transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                step === s.id
                  ? 'bg-[#4e0e96] text-white'
                  : 'bg-[#f4efff] text-[#4e0e96] hover:bg-[#e7dcfb]'
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>
      </div>

      {step === 1 && (
        <form onSubmit={handleCreateFirstEvent} className="sso-panel p-6 sm:p-8 space-y-5">
          <h2 className="text-2xl text-[#2e2145]">Create your first event</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Event name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea] focus:outline-none focus:border-[#4e0e96]"
              />
            </div>
            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Pass ID prefix (2-4 letters)</label>
              <input
                type="text"
                required
                minLength={2}
                maxLength={4}
                value={passPrefix}
                onChange={(e) => setPassPrefix(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea] font-mono-num uppercase"
              />
            </div>
            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Event date</label>
              <input
                type="date"
                required
                value={eventDate}
                onChange={(e) => setEventDate(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Start time (IST)</label>
                <input
                  type="time"
                  required
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
                />
              </div>
              <div>
                <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">End time (IST)</label>
                <input
                  type="time"
                  required
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
                />
              </div>
            </div>
            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Venue name</label>
              <input
                type="text"
                required
                value={venueName}
                onChange={(e) => setVenueName(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
              />
            </div>
            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Venue address</label>
              <input
                type="text"
                required
                value={venueAddress}
                onChange={(e) => setVenueAddress(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
              />
            </div>
          </div>

          {step1Error && <p className="text-sm text-[#ce0035] bg-[#fdeef1] px-4 py-2.5 rounded-xl">{step1Error}</p>}

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={creating}
              className="sso-primary-gradient text-white font-label text-xs px-7 py-3.5 rounded-full cursor-pointer inline-flex items-center gap-2"
            >
              <span>{creating ? 'Creating...' : 'Save and place pass boxes'}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </form>
      )}

      {step === 2 && createdEvent && (
        <div className="sso-panel p-6 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-2xl text-[#2e2145]">Pass artwork and QR placement</h2>
              <p className="text-[15px] text-[#4a3a68]">Upload your 1600 x 1600 artwork and position the QR, name, and Pass ID.</p>
            </div>
            <button
              type="button"
              onClick={() => setStep(3)}
              className="sso-primary-gradient text-white font-label text-xs px-6 py-3 rounded-full cursor-pointer inline-flex items-center gap-2"
            >
              <span>Continue to Tubelight setup</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>

          <PassLayoutEditor
            event={createdEvent}
            onLayoutSaved={(updated) => setCreatedEvent(updated)}
            onArtworkUploaded={() => void onRefresh()}
          />
        </div>
      )}

      {step === 3 && createdEvent && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form onSubmit={handleSaveTubelight} className="sso-panel p-6 sm:p-8 space-y-5">
            <div>
              <p className="font-label text-xs text-[#4e0e96] mb-1">WhatsApp portal</p>
              <h2 className="text-2xl text-[#2e2145]">Tubelight sign-in</h2>
              <p className="text-[15px] text-[#4a3a68] mt-1">
                {organiser.secretsConfiguredInEnv.tubelight
                  ? 'Credentials are active from server environment secrets.'
                  : 'Enter your Tubelight portal username and password. The password is encrypted and never shown again.'}
              </p>
            </div>

            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Tubelight username</label>
              <input
                type="text"
                required
                value={tlUsername}
                onChange={(e) => setTlUsername(e.target.value)}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
              />
            </div>

            <div>
              <label className="block text-sm font-ui font-medium text-[#2e2145] mb-1.5">Tubelight password</label>
              <input
                type="password"
                value={tlPassword}
                onChange={(e) => setTlPassword(e.target.value)}
                placeholder={organiser.tubelightConfigured ? 'Saved on server (leave blank to keep)' : 'Enter password'}
                className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea]"
              />
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="submit"
                disabled={tlSaving}
                className="sso-primary-gradient text-white font-label text-xs px-6 py-3 rounded-full cursor-pointer"
              >
                {tlSaving ? 'Saving...' : 'Save sign-in'}
              </button>
              <button
                type="button"
                onClick={() => void handleTestTubelight()}
                disabled={tlTesting}
                className="px-5 py-3 rounded-full border border-[#4e0e96] text-[#4e0e96] hover:bg-[#f4efff] font-label text-xs cursor-pointer inline-flex items-center gap-2"
              >
                <PlugZap className="w-4 h-4" />
                <span>{tlTesting ? 'Testing...' : 'Test connection'}</span>
              </button>
            </div>

            {tlFeedback && (
              <p
                className={`text-sm px-4 py-3 rounded-xl ${
                  tlFeedback.ok ? 'bg-[#edf9ee] text-[#297a31]' : 'bg-[#fdeef1] text-[#ce0035]'
                }`}
              >
                {tlFeedback.text}
              </p>
            )}
          </form>

          <div className="sso-panel p-6 sm:p-8 flex flex-col justify-between space-y-6">
            <div className="space-y-4">
              <div>
                <p className="font-label text-xs text-[#4e0e96] mb-1">Incoming replies</p>
                <h2 className="text-2xl text-[#2e2145]">Webhook address for Tubelight</h2>
                <p className="text-[15px] text-[#4a3a68] mt-1">
                  Paste this HTTPS address into your Tubelight WhatsApp webhook settings so Yes and No replies arrive automatically.
                </p>
              </div>

              <div className="p-4 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] flex items-center justify-between gap-3">
                <code className="text-xs font-mono-num text-[#2e2145] break-all">{organiser.webhookUrl}</code>
                <button
                  type="button"
                  onClick={() => void copyWebhook()}
                  className="shrink-0 px-3.5 py-2 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-xs font-ui font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedWebhook ? <Check className="w-3.5 h-3.5 text-[#297a31]" /> : <Copy className="w-3.5 h-3.5 text-[#4e0e96]" />}
                  <span>{copiedWebhook ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>

            <div className="pt-4 border-t border-[#e0e4ea] flex items-center justify-between gap-4">
              <p className="text-sm text-[#656c78]">You can reopen any of these settings later.</p>
              <button
                type="button"
                onClick={() => onFinishSetup(createdEvent.id)}
                className="sso-primary-gradient text-white font-label text-xs px-7 py-3.5 rounded-full cursor-pointer inline-flex items-center gap-2 shrink-0"
              >
                <span>Open event dashboard</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
