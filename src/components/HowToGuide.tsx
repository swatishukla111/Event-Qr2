import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface HowToGuideProps {
  currentEventSlug?: string;
  staffPin?: string;
}

export const HowToGuide: React.FC<HowToGuideProps> = ({
  currentEventSlug = 'sso-andheri',
  staffPin = '344004',
}) => {
  const [copied, setCopied] = useState('');
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const dashboardUrl = `${origin}/`;
  const scannerUrl = `${origin}/scan/${encodeURIComponent(currentEventSlug)}`;

  const copyText = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(''), 2000);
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
      body: 'Save your Tubelight credentials in Settings. If you want Yes replies and QR passes to work even with your laptop closed, connect your Google Sheet tab named "qr_invite" and paste the generated Apps Script bridge.',
    },
    {
      num: '03',
      title: 'Load the guest list (up to 20,000+ doctors)',
      body: 'Add guests individually, paste lines, upload CSV/Excel, or let "qr_invite" sync new rows automatically every ~30 seconds. Pre-existing Yes/No values in uninvited sheet rows are safely wiped.',
    },
    {
      num: '04',
      title: 'Send invitations and automatic QR passes',
      body: 'Keep the event status Live before sending. Invitations go out at your configured pace and concurrency. Whenever a guest taps Yes, exactly one 1600×1600 QR pass is sent.',
    },
    {
      num: '05',
      title: 'Send Reminder 1, Reminder 2, and Reminder 3',
      body: 'Send up to three reminder waves (to all invited, Yes guests only, or guests not yet checked in). Every wave keeps each doctor’s exact same Pass ID and QR code.',
    },
    {
      num: '06',
      title: 'Check guests in at the door (with optional WhatsApp welcome)',
      body: `Share the Door Scanner link and fixed 6-digit PIN (${staffPin}) with reception staff. Each scan marks check-in once, triggers the Check-in Welcome message in the background if enabled, and posts the signed check-in tick to your sheet.`,
    },
    {
      num: '07',
      title: 'Track live arrivals & send Thank-you messages',
      body: 'Monitor real-time conversion funnels and arrival velocity on the Analytics Dashboard, then send post-event Thank-you messages to checked-in doctors.',
    },
  ];

  return (
    <div className="max-w-[920px] mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="sso-panel p-6 sm:p-8">
        <p className="font-label text-xs text-[#4e0e96] mb-2">Organiser guide</p>
        <h1 className="text-3xl text-[#2e2145] mb-2">How to run an event</h1>
        <p className="text-[16px] text-[#4a3a68]">
          Specialised cancer care, shaped around you. Follow these seven calm steps from guest upload to reception check-in.
        </p>
      </div>

      {/* Quick links & Team QR Scanner info */}
      <div className="sso-panel p-6 space-y-4">
        <p className="font-label text-xs text-[#4e0e96]">Links to bookmark and share</p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2">
            <p className="text-xs font-semibold text-[#2e2145]">Organiser dashboard (for you)</p>
            <div className="flex items-center justify-between gap-2">
              <code className="text-xs font-mono-num text-[#4a3a68] break-all">{dashboardUrl}</code>
              <button
                type="button"
                onClick={() => void copyText(dashboardUrl, 'dash')}
                className="shrink-0 px-3 py-1.5 rounded-full bg-white border border-[#e0e4ea] text-xs font-ui inline-flex items-center gap-1 cursor-pointer"
              >
                {copied === 'dash' ? <Check className="w-3.5 h-3.5 text-[#297a31]" /> : <Copy className="w-3.5 h-3.5 text-[#4e0e96]" />}
                <span>{copied === 'dash' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[#f4efff] border border-[#cdb4f4] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-[#2e2145]">Team QR Door Scanner (share with staff)</p>
              <span className="font-mono-num text-xs font-semibold text-[#4e0e96] bg-white px-2.5 py-0.5 rounded-md border border-[#cdb4f4]">
                PIN: {staffPin}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <code className="text-xs font-mono-num text-[#2e2145] break-all">{scannerUrl}</code>
              <button
                type="button"
                onClick={() => void copyText(scannerUrl, 'scan')}
                className="shrink-0 px-3 py-1.5 rounded-full bg-white border border-[#cdb4f4] text-xs font-ui inline-flex items-center gap-1 cursor-pointer"
              >
                {copied === 'scan' ? <Check className="w-3.5 h-3.5 text-[#297a31]" /> : <Copy className="w-3.5 h-3.5 text-[#4e0e96]" />}
                <span>{copied === 'scan' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        </div>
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
    </div>
  );
};
