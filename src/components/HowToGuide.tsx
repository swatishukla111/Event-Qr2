import React from 'react';

interface HowToGuideProps {
  staffPin?: string;
}

export const HowToGuide: React.FC<HowToGuideProps> = ({
  staffPin = '344004',
}) => {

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
