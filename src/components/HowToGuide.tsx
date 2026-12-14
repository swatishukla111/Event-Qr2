import React, { useCallback, useEffect, useState } from 'react';
import { Check, Code2, Copy, Download, RefreshCw } from 'lucide-react';
import { apiFetch } from '../lib/firebase.ts';

interface HowToGuideProps {
  eventId?: number;
  eventName?: string;
  eventSlug?: string;
  staffPin?: string;
}

interface BridgeScriptPayload {
  code: string;
  syncUrl: string;
  bridgeToken: string;
  sheetTab: string;
}

const SHEET_HEADER_COLUMNS = [
  'Name',
  'Phone Number',
  'Invite status (RSVP)',
  'QR sent',
  'Pass ID',
  'Checked in',
  'Check-in time',
  'Checked in by',
  'Reminder Sent',
  'Remarks',
  'Check-in Welcome',
  'Thank-you Sent',
  'Invite Sent',
];

export const HowToGuide: React.FC<HowToGuideProps> = ({
  eventId,
  eventName = 'Current Event',
  eventSlug = 'sso-events',
  staffPin = '344004',
}) => {
  const [bridgeData, setBridgeData] = useState<BridgeScriptPayload | null>(null);
  const [bridgeLoading, setBridgeLoading] = useState(false);
  const [bridgeError, setBridgeError] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const [showScriptCode, setShowScriptCode] = useState(true);

  const loadBridgeScript = useCallback(async () => {
    if (!eventId) return;
    setBridgeLoading(true);
    setBridgeError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${eventId}/bridge-script`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load Google Apps Script.');
      setBridgeData(data as BridgeScriptPayload);
    } catch (err) {
      setBridgeError(err instanceof Error ? err.message : 'Could not load Google Apps Script.');
    } finally {
      setBridgeLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    void loadBridgeScript();
  }, [loadBridgeScript]);

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? '' : prev));
      }, 2000);
    } catch {
      // Clipboard fallback not required; preformatted text remains selectable
    }
  };

  const handleSaveFile = () => {
    if (!bridgeData?.code) return;
    const blob = new Blob([bridgeData.code], { type: 'text/javascript;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${eventSlug || 'sso-events'}-Code.gs`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const steps = [
    {
      num: '01',
      title: 'Prepare your event and templates',
      body: 'Review the date, venue, pass artwork, and WhatsApp template names (Invite, Pass, Reminders 1–3, Check-in Welcome, and Thank-you) in Settings, and test each one on your own phone first.',
    },
    {
      num: '02',
      title: 'Connect Tubelight and optional Apps Script "qr_invite" bridge',
      body: 'Save your Tubelight credentials in Settings. Connect your Google Sheet tab named "qr_invite" and save the ready-to-paste Google Apps Script below so new guests, RSVPs, QR passes, reminders, check-ins, Check-in Welcome, and Thank-you statuses all stay synced—even with your laptop closed.',
    },
    {
      num: '03',
      title: 'Load the guest list (up to 20,000+ doctors)',
      body: 'Add guests individually, paste lines, upload CSV/Excel, or let "qr_invite" sync new rows automatically every ~30 seconds. Pre-existing Yes/No values in uninvited sheet rows are safely wiped.',
    },
    {
      num: '04',
      title: 'Send invitations and automatic QR passes',
      body: 'Keep the event status Live (and Practice Mode off) before sending. Invitations go out at your configured pace and concurrency. Whenever a guest taps Yes, exactly one 1600×1600 QR pass is sent.',
    },
    {
      num: '05',
      title: 'Send Reminder 1, Reminder 2, and Reminder 3',
      body: 'Send up to three reminder waves (to all invited, Yes guests only, or guests not yet checked in). Every wave keeps each doctor’s exact same Pass ID and QR code.',
    },
    {
      num: '06',
      title: 'Check guests in at the door (with optional WhatsApp welcome)',
      body: `Share the Door Scanner link and fixed 6-digit PIN (${staffPin}) with reception staff. Each scan marks check-in once, triggers the Check-in Welcome message in the background if enabled, and updates both "Checked in" and "Check-in Welcome" in your Google Sheet.`,
    },
    {
      num: '07',
      title: 'Track live arrivals & send Thank-you messages',
      body: 'Monitor real-time conversion funnels and arrival velocity on the Analytics Dashboard, then send post-event Thank-you messages to checked-in doctors (recorded in the "Thank-you Sent" sheet column).',
    },
  ];

  const headerRowTabDelimited = SHEET_HEADER_COLUMNS.join('\t');

  return (
    <div className="max-w-[960px] mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="sso-panel p-6 sm:p-8">
        <p className="font-label text-xs text-[#4e0e96] mb-2">Organiser guide</p>
        <h1 className="text-3xl text-[#2e2145] mb-2">How to run an event</h1>
        <p className="text-[16px] text-[#4a3a68]">
          Specialised cancer care, shaped around you. Follow these seven calm steps from guest upload to reception check-in, including the ready-to-save Google Apps Script for <strong className="text-[#2e2145]">{eventName}</strong>.
        </p>
      </div>

      <div className="space-y-4">
        {steps.map((s) => (
          <div key={s.num} className="sso-card p-6 flex gap-5 items-start">
            <span className="font-mono-num text-xl font-medium text-[#4e0e96] shrink-0 pt-0.5">{s.num}</span>
            <div>
              <h2 className="text-xl text-[#2e2145] mb-1.5">{s.title}</h2>
              <p className="text-[15px] text-[#4a3a68] leading-relaxed">{s.body}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Embedded Google Apps Script Bridge inside "How to run an event" */}
      <section className="sso-panel p-6 sm:p-8 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-label text-xs text-[#4e0e96] mb-1 flex items-center gap-1.5">
              <Code2 className="w-3.5 h-3.5" />
              <span>Google Sheet Bridge Script ({eventName})</span>
            </p>
            <h2 className="text-2xl text-[#2e2145]">Google Apps Script (`Code.gs`) — Save &amp; Setup Steps</h2>
            <p className="text-sm text-[#4a3a68] mt-1">
              Pre-configured for your event with all 13 columns (including <strong>Check-in Welcome</strong>, <strong>Thank-you Sent</strong>, and <strong>Invite Sent</strong>).
            </p>
          </div>
          {eventId && (
            <button
              type="button"
              onClick={() => void loadBridgeScript()}
              disabled={bridgeLoading}
              className="px-3.5 py-2 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-xs font-label text-[#2e2145] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${bridgeLoading ? 'animate-spin' : ''}`} />
              <span>Refresh script</span>
            </button>
          )}
        </div>

        {/* Sheet Columns & Setup Steps */}
        <div className="p-4 sm:p-5 rounded-2xl bg-[#f4efff] border border-[#cdb4f4] text-xs text-[#2e2145] space-y-3">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold text-[#2e2145]">
                Step A — Sheet tab <code className="font-mono-num text-[#4e0e96]">qr_invite</code> Row 1 columns (13 columns):
              </p>
              <button
                type="button"
                onClick={() => void handleCopy(headerRowTabDelimited, 'guide_headers')}
                className="px-3 py-1 rounded-full bg-white border border-[#cdb4f4] text-[11px] font-label text-[#4e0e96] inline-flex items-center gap-1 cursor-pointer"
              >
                {copiedKey === 'guide_headers' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                <span>{copiedKey === 'guide_headers' ? 'Copied row 1 headers' : 'Copy row 1 headers'}</span>
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {SHEET_HEADER_COLUMNS.map((col, idx) => (
                <span
                  key={col}
                  className="px-2 py-0.5 rounded-md bg-white border border-[#e0e4ea] font-mono-num text-[11px] text-[#2e2145]"
                >
                  {String.fromCharCode(65 + idx)}: {col}
                </span>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="font-semibold text-[#2e2145]">Step B — Save &amp; deploy the script in Google Sheets:</p>
            <ol className="list-decimal list-inside space-y-1 text-[#4a3a68] leading-relaxed">
              <li>
                Open your Google Sheet → <strong>Extensions → Apps Script</strong>, paste the code below into{' '}
                <code className="font-mono-num text-[#2e2145]">Code.gs</code>, and press <strong>Save</strong>.
              </li>
              <li>
                Open <strong>Project Settings → Script Properties → Add script property</strong> and save these 4 values:{' '}
                <code className="font-mono-num text-[#2e2145]">BRIDGE_TOKEN</code> (shown below),{' '}
                <code className="font-mono-num text-[#2e2145]">WEBHOOK_SECRET</code> (any random secret for Tubelight webhook),{' '}
                <code className="font-mono-num text-[#2e2145]">TUBELIGHT_USERNAME</code>, and{' '}
                <code className="font-mono-num text-[#2e2145]">TUBELIGHT_PASSWORD</code>.
              </li>
              <li>
                Click <strong>Deploy → New deployment → Web app</strong> (Execute as <em>Me</em>, Who has access: <em>Anyone</em>), authorize permissions, and paste the Web App <code className="font-mono-num text-[#2e2145]">/exec</code> URL into <strong>Run Event → Google Sheets → Advanced → Apps Script Web App URL → Save URL</strong>.
              </li>
              <li>
                Open <strong>Triggers (alarm icon) → Add Trigger</strong> and set <code className="font-mono-num text-[#2e2145]">syncWithTool</code> to run <strong>Time-driven → Minutes timer → Every minute</strong>.
              </li>
            </ol>
          </div>
        </div>

        {bridgeError && (
          <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-4 py-3 rounded-xl">{bridgeError}</p>
        )}

        {bridgeLoading && !bridgeData ? (
          <p className="text-sm text-[#4a3a68]">Loading event script...</p>
        ) : bridgeData ? (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-1">
                <p className="text-[#656c78]">SYNC_URL (already embedded in Code.gs)</p>
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono-num break-all text-[#2e2145]">{bridgeData.syncUrl}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(bridgeData.syncUrl, 'guide_sync_url')}
                    className="shrink-0 px-2.5 py-1 rounded-full bg-white border border-[#e0e4ea] text-[11px] cursor-pointer"
                  >
                    {copiedKey === 'guide_sync_url' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-1">
                <p className="text-[#656c78]">BRIDGE_TOKEN (add in Script Properties)</p>
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono-num break-all text-[#2e2145]">{bridgeData.bridgeToken}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(bridgeData.bridgeToken, 'guide_bridge_tok')}
                    className="shrink-0 px-2.5 py-1 rounded-full bg-white border border-[#e0e4ea] text-[11px] cursor-pointer"
                  >
                    {copiedKey === 'guide_bridge_tok' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setShowScriptCode((v) => !v)}
                  className="text-xs font-label text-[#4e0e96] hover:underline cursor-pointer"
                >
                  {showScriptCode ? 'Hide Code.gs preview' : 'Show Code.gs preview'}
                </button>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleSaveFile}
                    className="px-4 py-2 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-[#2e2145] text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save Code.gs</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopy(bridgeData.code, 'guide_code')}
                    className="sso-primary-gradient text-white px-4 py-2 rounded-full text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {copiedKey === 'guide_code' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    <span>{copiedKey === 'guide_code' ? 'Copied Code.gs' : 'Copy Code.gs'}</span>
                  </button>
                </div>
              </div>

              {showScriptCode && (
                <pre className="p-4 rounded-2xl bg-[#150e24] text-[#e7dcfb] text-[11px] font-mono-num overflow-x-auto max-h-96 leading-relaxed">
                  {bridgeData.code}
                </pre>
              )}
            </div>
          </>
        ) : (
          <p className="text-sm text-[#4a3a68]">Select or create an event to load its pre-configured Apps Script.</p>
        )}
      </section>
    </div>
  );
};
