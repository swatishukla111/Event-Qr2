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
      title: 'Sign in with an allowed Google account',
      body: 'Only Google accounts on the organiser list can open this tool. The owner adds or removes people in Settings. Everyone on the list sees the same events, guests and QR passes.',
    },
    {
      num: '02',
      title: 'Prepare your event and templates',
      body: 'Review the date, venue, pass artwork, and WhatsApp template names (Invite, Pass, Reminders 1–3, Check-in Welcome, and Thank-you) in Settings, and test each one on your own phone first.',
    },
    {
      num: '03',
      title: 'Connect Tubelight and its reply address',
      body: 'Save your Tubelight username and password in Settings and press Test connection. In the Tubelight portal (Settings → Webhook settings) the WhatsApp reply address must be this tool’s webhook address, so that every Yes/No reply reaches this tool and the QR pass is sent by itself — no laptop and no Google script needed.',
    },
    {
      num: '04',
      title: 'Google Sheet (connected by default for the Andheri event)',
      body: 'The Andheri event is already connected to its Google Sheet, tab "Sheet1", and stays connected after a restart or a new publish. Sign in here with a Google account that can edit that sheet. Changes are written to the sheet while an organiser has this dashboard open (and for about 50 minutes after); otherwise they wait in a queue and are written the next time someone opens it. For other events, paste the sheet link under Run Event → Google Sheets. The Apps Script below is optional: add it only if the sheet must update at all times with nobody signed in.',
    },
    {
      num: '05',
      title: 'Load the guest list (up to 20,000+ doctors)',
      body: 'Add guests individually, paste lines, upload CSV/Excel, or let the connected sheet bring in new rows. To bring guests from the previous tool, use "Import from previous tool": it keeps every Pass ID, Yes/No and QR-sent status exactly as it was and sends no messages.',
    },
    {
      num: '06',
      title: 'Send invitations and automatic QR passes',
      body: 'Keep the event status Live (and Practice Mode off) before sending. Invitations go out at your configured pace. Whenever a guest taps Yes, exactly one QR pass is sent, also for guests who were invited from the previous tool.',
    },
    {
      num: '07',
      title: 'Personalised invites',
      body: 'Choose your personalised Tubelight template. If the template has a picture at the top, a picture must be sent with it: upload it under "Upload personalised image". The tool never falls back to the common invite template or common invite picture, and it tells you plainly if a picture is missing.',
    },
    {
      num: '08',
      title: 'Send Reminder 1, Reminder 2, and Reminder 3',
      body: 'Send up to three reminder waves (to all invited, Yes guests only, or guests not yet checked in). Every wave keeps each doctor’s exact same Pass ID and QR code.',
    },
    {
      num: '09',
      title: 'Check guests in at the door (with optional WhatsApp welcome)',
      body: `Share the Door Scanner link and fixed 6-digit PIN (${staffPin}) with reception staff. Each event has its own scanner link and PIN, so a pass is only accepted for its own event. Each scan marks check-in once, triggers the Check-in Welcome message if enabled, and updates "Checked in" in your Google Sheet.`,
    },
    {
      num: '10',
      title: 'Track live arrivals & send Thank-you messages',
      body: 'Monitor real-time conversion funnels and arrival velocity on the Analytics Dashboard, then send post-event Thank-you messages to checked-in doctors (recorded in the "Thank-you Sent" sheet column).',
    },
  ];

  const savedPlaces = [
    {
      title: 'This tool’s own working copy',
      body: 'Kept on the server while it is running. It is cleared whenever the server restarts or a new version is published, so it is never the only copy.',
    },
    {
      title: 'Cloud backup (Google Firestore)',
      body: `The permanent copy. Each event is saved under shared_events → ${eventSlug} (event settings, message history) with its guests in the "chunks" folder below it; the organiser list and workspace settings are saved under shared_events → workspace-metadata. The bar at the top of the dashboard shows "Last saved to cloud" with the time. After a restart the tool restores itself from here.`,
    },
    {
      title: 'Google Sheet',
      body: 'A readable copy for the team: name, phone, Invite status (RSVP), QR sent, Pass ID, check-in and reminder columns. The Remarks column and any other columns are never changed by this tool.',
    },
  ];
  const saveMoments = [
    {
      when: 'Every time you open the dashboard',
      what: 'Look at the bar at the top. "Last saved to cloud" should show a recent time with no red warning, and "Sheet" should say connected. Saving happens by itself while the dashboard is open.',
    },
    {
      when: 'Right after loading or importing guests',
      what: 'Press "Save to cloud now", wait for the time to change, then press "Write everything to sheet now" so the Google Sheet gets every guest.',
    },
    {
      when: 'After sending invitations or a reminder wave',
      what: 'Wait until the sending bar finishes, then press "Save to cloud now". The sheet updates by itself; if it shows "changes waiting" for more than 5 minutes, press "Write everything to sheet now".',
    },
    {
      when: 'Before publishing a new version from AI Studio',
      what: 'Always press "Save to cloud now" first and wait for a time with no warning. Publishing restarts the tool and clears its working copy, so anything not saved to cloud is lost.',
    },
    {
      when: 'After publishing or any restart',
      what: 'Sign in again and check the guest numbers at the top are the same as before. If they show zero, wait a minute and refresh — the tool restores itself from the cloud.',
    },
    {
      when: 'Before closing the dashboard for the day',
      what: 'Press "Save to cloud now" and check "0 change(s) waiting" for the sheet. Replies still arrive and QR passes still go out while the dashboard is closed; the sheet catches up the next time someone opens it.',
    },
    {
      when: 'The evening before the event',
      what: 'Press both buttons, then open the Door Scanner on the reception phone, enter the PIN, and test one pass (or type a Pass ID in the scanner search box). Undo that test check-in from the guest list afterwards.',
    },
    {
      when: 'On event day',
      what: 'Keep one organiser dashboard open on a laptop the whole day so cloud saves and sheet updates keep running. Press "Save to cloud now" once when the doors close.',
    },
  ];

  const headerRowTabDelimited = SHEET_HEADER_COLUMNS.join('\t');

  return (
    <div className="max-w-[960px] mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="sso-panel p-6 sm:p-8">
        <p className="font-label text-xs text-[#4e0e96] mb-2">Organiser guide</p>
        <h1 className="text-3xl text-[#2e2145] mb-2">How to run an event</h1>
        <p className="text-[16px] text-[#4a3a68]">
          Specialised cancer care, shaped around you. Follow these ten calm steps from sign-in to reception check-in for <strong className="text-[#2e2145]">{eventName}</strong>. The Google Apps Script at the bottom is optional.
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

      {/* Where the data is saved */}
      <section className="sso-panel p-6 sm:p-8 space-y-4">
        <div>
          <p className="font-label text-xs text-[#4e0e96] mb-1">Saving</p>
          <h2 className="text-2xl text-[#2e2145]">Where your data is saved</h2>
          <p className="text-sm text-[#4a3a68] mt-1">
            Before publishing a new version, press <strong>Save to cloud now</strong> at the top of the dashboard and wait until
            &ldquo;Last saved to cloud&rdquo; shows a time with no warning.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {savedPlaces.map((place) => (
            <div key={place.title} className="p-4 rounded-2xl bg-[#f6f7f9] border border-[#e0e4ea]">
              <h3 className="text-sm font-semibold text-[#2e2145] mb-1.5">{place.title}</h3>
              <p className="text-xs text-[#4a3a68] leading-relaxed">{place.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* When to press the save buttons */}
      <section className="sso-panel p-6 sm:p-8 space-y-4">
        <div>
          <p className="font-label text-xs text-[#4e0e96] mb-1">Checklist</p>
          <h2 className="text-2xl text-[#2e2145]">When to press &ldquo;Save to cloud now&rdquo; and &ldquo;Write everything to sheet now&rdquo;</h2>
          <p className="text-sm text-[#4a3a68] mt-1">
            Both buttons are in the bar at the top of the dashboard. Pressing them more often never does any harm and never sends a message.
          </p>
        </div>
        <ol className="space-y-2">
          {saveMoments.map((m, i) => (
            <li key={m.when} className="p-4 rounded-2xl bg-[#f6f7f9] border border-[#e0e4ea] flex gap-3">
              <span className="font-mono-num text-sm font-semibold text-[#4e0e96] shrink-0">{i + 1}.</span>
              <div>
                <h3 className="text-sm font-semibold text-[#2e2145]">{m.when}</h3>
                <p className="text-xs text-[#4a3a68] leading-relaxed mt-0.5">{m.what}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* Embedded Google Apps Script Bridge inside "How to run an event" */}
      <section className="sso-panel p-6 sm:p-8 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-label text-xs text-[#4e0e96] mb-1 flex items-center gap-1.5">
              <Code2 className="w-3.5 h-3.5" />
              <span>Google Sheet Bridge Script ({eventName})</span>
            </p>
            <h2 className="text-2xl text-[#2e2145]">Optional: Google Apps Script (`Code.gs`) — Save &amp; Setup Steps</h2>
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
                Step A — Sheet tab <code className="font-mono-num text-[#4e0e96]">{bridgeData?.sheetTab || 'qr_invite'}</code> Row 1 columns (13 columns):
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
