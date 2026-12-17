import React from 'react';

interface HowToGuideProps {
  eventId?: number;
  eventName?: string;
  eventSlug?: string;
  staffPin?: string;
}

interface GuideStep {
  title: string;
  where?: string;
  points: string[];
}

interface GuidePart {
  label: string;
  heading: string;
  intro: string;
  steps: GuideStep[];
}

/**
 * "How to run an event" — written for an organiser with no technical background.
 * Every step says where to click and what you should see. No code, no scripts.
 */
export const HowToGuide: React.FC<HowToGuideProps> = ({ eventName = 'Current Event', staffPin = '344004' }) => {
  const parts: GuidePart[] = [
    {
      label: 'Part 1',
      heading: 'Set up once (about 20 minutes)',
      intro: 'Do these in order before you send anything. You only do them once per event.',
      steps: [
        {
          title: 'Sign in',
          points: [
            'Open the tool and press "Sign in with Google". Use a Google account that the owner has added.',
            'To let a colleague help: Settings → organiser list → add their Google email. "Organiser" can do everything; "Viewer" can only look.',
          ],
        },
        {
          title: 'Pick ONE event and make it Live',
          where: 'Top of the screen (event name) and the Run Event screen',
          points: [
            'Choose your event from the list at the top. Use only one event for one function. If you have a copy of the same event, set the copy to "draft".',
            'If you see a red box "This event is NOT LIVE", press the big green button MAKE EVENT LIVE.',
            'Why it matters: while an event is not Live, guests who tap Yes get no QR pass and the door scanner does not work.',
            'You set it Live once. It stays Live until you set it to "closed" after the event.',
          ],
        },
        {
          title: 'Connect WhatsApp (Tubelight)',
          where: 'Settings → Tubelight',
          points: [
            'Type your Tubelight username and password and press "Test connection". You should see "Tubelight connection succeeded".',
            'Open Run Event → "Webhook & Simulate Reply". Press Copy next to the address shown there.',
            'In the Tubelight portal, paste that address as the WhatsApp reply (webhook) address. This is how a guest\'s Yes or No reaches this tool.',
            'Check: after any guest replies, "Last webhook call received" on that same screen shows the time. If it says "Never", the address in Tubelight is wrong.',
          ],
        },
        {
          title: 'Fill in the WhatsApp template names',
          where: 'Settings → WhatsApp templates',
          points: [
            'Each kind of message needs the name of a template that is APPROVED in Tubelight: Invite, Personalised invite, QR Entry Pass, Reminder 1 / 2 / 3, Check-in Welcome, Thank-you.',
            'The name must match Tubelight exactly, letter for letter. The safest way is to load the template list from Tubelight on that screen and pick the name from it.',
            'The QR Entry Pass template and the reminder templates must have a picture at the top, because the guest\'s QR pass is sent as that picture.',
            'Press Save. Then press Test beside each one and send it to your own phone.',
            'Important: a Test message does not add you to the guest list. Tapping Yes on a Test message will not send a QR pass.',
          ],
        },
        {
          title: 'Connect the Google Sheet',
          where: 'Run Event → "Door Scanner & Google Sheet"',
          points: [
            'Paste your Google Sheet link and the tab name, then press Connect / Sync.',
            'Look for the yellow box "Make saving permanent". It shows an email address. Open your Google Sheet → Share → paste that address → choose Editor → Send.',
            'Do this once. After that the sheet keeps updating by itself, even when nobody has the tool open.',
            'The sheet is a readable copy for your team. Your own Remarks column and any extra columns are never changed by the tool.',
          ],
        },
        {
          title: 'Upload the pass design and invite picture',
          where: 'Settings → Pass artwork / Invite image',
          points: [
            'Upload the QR pass design and the invite picture, then look at the preview to check the name and QR sit in the right place.',
            'Check these two pictures again any time the tool has been updated, and upload them again if they are missing.',
          ],
        },
      ],
    },
    {
      label: 'Part 2',
      heading: 'Add your guests',
      intro: 'A guest must be in the tool\'s guest list before the tool can send them a QR pass.',
      steps: [
        {
          title: 'Three ways to add guests',
          where: 'Run Event → Guests',
          points: [
            'One by one: use the add-guest box and type the name and WhatsApp number.',
            'Many at once: upload an Excel / CSV file, or paste a list of names and numbers.',
            'From the Google Sheet: add rows in the sheet (Name, Phone Number), then press Sync in the tool. Rows added in the sheet appear in the tool only after a Sync.',
            'Names are kept exactly as you type them. The tool never adds or removes "Dr.".',
          ],
        },
        {
          title: 'Check the list',
          points: [
            'Use the search box to find a guest by name or number. If a guest is not found here, the tool does not know them.',
            'Rows with a wrong or missing number are listed under "Needs attention" so you can correct them.',
            'Press "Save to cloud now" after adding guests.',
          ],
        },
      ],
    },
    {
      label: 'Part 3',
      heading: 'Send invitations and QR passes',
      intro: 'Nothing is sent until you press a Send button and confirm. The tool never sends by itself, except the replies described below.',
      steps: [
        {
          title: 'Send the invitation',
          where: 'Run Event → "Send WhatsApp & Unreceived"',
          points: [
            'Make sure the event is Live and "Practice mode" is off (in practice mode nothing is really sent).',
            'Press Send invite, read the number of guests, and confirm. The tool sends at a steady pace and skips anyone who already received it.',
            'If it stops with "Daily limit", it continues the next day; press Resume.',
          ],
        },
        {
          title: 'Personalised invitations (for selected guests)',
          where: 'Run Event → Guests → tick the guests → Personalised invite',
          points: [
            'Tick the guests, choose your personalised template, and add the personal line if your template has one.',
            'If the template has a picture at the top, upload it under "Upload personalised image".',
            'Send from this screen to the ticked guests. Do not use the Test button for real guests.',
          ],
        },
        {
          title: 'What happens when a guest replies',
          points: [
            'Guest taps "Yes, I will attend": the tool marks Yes and sends that guest their own QR pass on WhatsApp, once.',
            'Guest taps "No": the tool marks No. No pass is sent.',
            'This happens by itself, day or night. You do not need to press anything.',
            'You can see every reply and what the tool did with it under Run Event → "Webhook & Simulate Reply".',
          ],
        },
        {
          title: 'If a guest said Yes but got no QR pass',
          points: [
            'Look at the red bar "reply(s) need attention" on the Guests screen and press "Review & Send QR". Each line says why the reply was not matched.',
            'Most common reasons: the event was not Live at that time, or the number was not in the guest list.',
            'Fix the reason (make the event Live, or add the guest). Then, in the green "Event is LIVE" bar, press "Find guests who said Yes earlier but got no QR". The tool shows how many it found and asks before sending their passes.',
            'For one guest: open their row and press "Mark Yes + QR".',
          ],
        },
      ],
    },
    {
      label: 'Part 4',
      heading: 'Reminders',
      intro: 'A guest never gets the same reminder twice. The QR pass is sent only by "Reminder + QR".',
      steps: [
        {
          title: 'Reminder 1, 2 and 3',
          where: 'Run Event → "Send WhatsApp & Unreceived" → Reminders',
          points: [
            'Choose Reminder 1, 2 or 3, then who should get it: everyone invited, only guests who said Yes, or guests not checked in yet.',
            'Press Test to send it to your own phone first. Then press Send and confirm.',
            'To send your own photo with a reminder: in the box "Your own photo for Reminder 1, 2, 3" press "Upload photo" next to that reminder. Check the small photo is shown there before you send.',
            'Reminder 1, 2 and 3 never send the QR pass. If the template has a picture at the top and no photo is uploaded, the app will not send and will ask for the photo.',
          ],
        },
        {
          title: 'Reminder + QR (sends each guest\'s QR pass)',
          where: 'Same screen, the box "Reminder + QR" under the reminder button',
          points: [
            'Type the template name. This reminder always carries each guest\'s own QR pass picture.',
            'Press Save. A "Test Reminder + QR" box and the Send button appear after saving.',
            'Test it on your own number, choose who should get it, press "Send Reminder + QR" and then "Yes, send now".',
          ],
        },
      ],
    },
    {
      label: 'Part 5',
      heading: 'On the event day',
      intro: 'Do the first two steps the evening before.',
      steps: [
        {
          title: 'Give reception the door scanner',
          where: 'Run Event → "Door Scanner & Google Sheet"',
          points: [
            `Copy the Door Scanner link and send it to the reception phones. The PIN for this event is ${staffPin}.`,
            'Staff open the link, enter the PIN and their name, and point the camera at a guest\'s QR pass. Green means welcome; it also says if the pass was already used.',
            'A guest without their phone: type their name or number in the scanner\'s search box and check them in from there.',
            'For a desk with a USB barcode scanner, use the "USB Self Check-in Kiosk" link instead.',
            'Test one pass the evening before, then undo that test check-in from the guest list.',
          ],
        },
        {
          title: 'Guests who are not on the list (walk-ins)',
          where: 'Settings → "Walk-in registration, automatic messages & Reminder + QR"',
          points: [
            'Switch the walk-in form ON. Download the QR picture shown there, print it and keep it at reception.',
            'The guest scans it, types name, WhatsApp number and hospital / organisation, and receives a QR pass on WhatsApp. Then check them in like everyone else.',
            'Switch the form OFF after the event.',
          ],
        },
        {
          title: 'Welcome message at check-in',
          where: 'Settings → WhatsApp templates → Check-in Welcome',
          points: [
            'If a Check-in Welcome template is saved and "Send on check-in" is on, each guest gets the welcome message the moment they are checked in.',
            'A text-only template works; no picture is needed.',
          ],
        },
        {
          title: 'During the event',
          points: [
            'Keep the tool open on one laptop at the organiser desk for the whole event.',
            'The numbers at the top (Guests, Invited, Yes, QR sent, Checked in) update by themselves. The Analytics screen shows arrivals over time.',
            'When the doors close, press "Save to cloud now" once.',
          ],
        },
      ],
    },
    {
      label: 'Part 6',
      heading: 'After the event',
      intro: '',
      steps: [
        {
          title: 'Thank-you message',
          points: [
            'If a Thank-you template is saved, each guest who checked in gets it by itself 8 hours after their check-in. Nothing to press.',
            'To change the hours or switch it off: Settings → "Walk-in registration, automatic messages & Reminder + QR" → Thank-you message.',
          ],
        },
        {
          title: 'Close the event',
          points: [
            'Once the thank-you messages have gone, set the event to "closed" (Run Event → "Door Scanner & Google Sheet" → draft · live · closed).',
            'A closed event keeps all its records but no longer answers replies or scans.',
          ],
        },
      ],
    },
  ];

  const saveMoments = [
    {
      when: 'When you open the tool',
      what: 'Look at the bar at the top. "Last saved to cloud" should show a recent time with no red warning, and "Sheet" should say connected.',
    },
    {
      when: 'After adding guests or changing Settings',
      what: 'Press "Save to cloud now" and wait for the time to change. Then press "Write everything to sheet now".',
    },
    {
      when: 'After sending invitations or a reminder',
      what: 'Wait until sending finishes, then press "Save to cloud now".',
    },
    {
      when: 'Before you close the tool for the day',
      what: 'Press "Save to cloud now" and check the sheet shows "0 change(s) waiting".',
    },
    {
      when: 'If you see "Your saved data is still loading"',
      what: 'Refresh the page, wait about 10 seconds, and try again. Do not re-type everything.',
    },
    {
      when: 'If you see a red warning',
      what: 'Press the same button once more. If it stays red, keep the tool open and tell the event owner.',
    },
  ];

  const troubles = [
    {
      problem: 'A guest tapped Yes but got no QR pass',
      fix: 'Check the event is Live and the guest\'s number is in the Guests list. Then press "Find guests who said Yes earlier but got no QR" in the green bar. The Needs attention list states the exact reason for each reply.',
    },
    {
      problem: 'I tapped Yes on a Test message and nothing came',
      fix: 'That is expected. A Test message does not add you as a guest. Add your number as a guest and send the invite from the guest list.',
    },
    {
      problem: 'A message shows "Failed"',
      fix: 'Open Delivery report to read the reason. Usual causes: the template name does not match Tubelight exactly, the template is not approved yet, or a template with a picture was sent without one.',
    },
    {
      problem: '"Template name is empty. Set it first."',
      fix: 'Type or pick the template name in Settings → WhatsApp templates and press Save. Refresh the page and check the name is still there.',
    },
    {
      problem: 'The Google Sheet is not updating',
      fix: 'Check the sheet is shared as Editor with the address in the yellow "Make saving permanent" box. Then press "Write everything to sheet now".',
    },
    {
      problem: 'A new guest in the sheet does not appear in the tool',
      fix: 'Press Sync. Check the row has both a name and a phone number.',
    },
    {
      problem: 'A colleague sees "Not authorised"',
      fix: 'Add their exact Google email in Settings → organiser list, press "Save to cloud now", and ask them to sign in again.',
    },
    {
      problem: 'The scanner says the pass is not valid',
      fix: 'The pass belongs to a different event, or the event is not Live. Search the guest by name in the scanner and check them in from there.',
    },
    {
      problem: 'Nothing is being sent at all',
      fix: 'Check "Practice mode" is off, the event is Live, and "Test connection" for Tubelight succeeds.',
    },
  ];

  return (
    <div className="max-w-[960px] mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="sso-panel p-6 sm:p-8">
        <p className="font-label text-xs text-[#4e0e96] mb-2">Organiser guide</p>
        <h1 className="text-3xl text-[#2e2145] mb-2">How to run an event</h1>
        <p className="text-[16px] text-[#4a3a68]">
          Everything you need to run <strong className="text-[#2e2145]">{eventName}</strong> yourself, from setting up to
          the thank-you message. Follow the parts in order. Each step says where to click and what you should see.
        </p>
        <div className="mt-4 p-4 rounded-2xl bg-[#f4efff] border border-[#cdb4f4] text-sm text-[#2e2145] space-y-1">
          <p className="font-semibold">The short version</p>
          <p>
            1. Make the event Live. 2. Connect WhatsApp and the Google Sheet. 3. Save the template names and test them.
            4. Add guests. 5. Send invites. 6. QR passes go out by themselves when guests tap Yes. 7. Send reminders. 8.
            Scan passes at the door. 9. Thank-you goes by itself.
          </p>
        </div>
      </div>

      {parts.map((part) => (
        <section key={part.label} className="space-y-3">
          <div className="sso-panel p-5 sm:p-6">
            <p className="font-label text-xs text-[#4e0e96] mb-1">{part.label}</p>
            <h2 className="text-2xl text-[#2e2145]">{part.heading}</h2>
            {part.intro && <p className="text-sm text-[#4a3a68] mt-1">{part.intro}</p>}
          </div>
          {part.steps.map((s, i) => (
            <div key={s.title} className="sso-card p-5 sm:p-6 flex gap-4 items-start">
              <span className="font-mono-num text-lg font-medium text-[#4e0e96] shrink-0 pt-0.5">{i + 1}</span>
              <div className="min-w-0">
                <h3 className="text-lg text-[#2e2145]">{s.title}</h3>
                {s.where && (
                  <p className="text-xs text-[#4e0e96] font-medium mt-0.5">Where: {s.where}</p>
                )}
                <ul className="mt-2 space-y-1.5 list-disc list-outside pl-5 text-[14px] text-[#4a3a68] leading-relaxed">
                  {s.points.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </div>
            </div>
          ))}
        </section>
      ))}

      <section className="sso-panel p-6 sm:p-8 space-y-4">
        <div>
          <p className="font-label text-xs text-[#4e0e96] mb-1">Saving</p>
          <h2 className="text-2xl text-[#2e2145]">Keeping your work safe</h2>
          <p className="text-sm text-[#4a3a68] mt-1">
            Your work is saved by itself while the tool is open. Both buttons below are in the bar at the top. Pressing
            them never sends a message and never does harm.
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

      <section className="sso-panel p-6 sm:p-8 space-y-4">
        <div>
          <p className="font-label text-xs text-[#4e0e96] mb-1">Help</p>
          <h2 className="text-2xl text-[#2e2145]">If something does not work</h2>
        </div>
        <div className="space-y-2">
          {troubles.map((t) => (
            <div key={t.problem} className="p-4 rounded-2xl bg-[#f6f7f9] border border-[#e0e4ea]">
              <h3 className="text-sm font-semibold text-[#2e2145]">{t.problem}</h3>
              <p className="text-xs text-[#4a3a68] leading-relaxed mt-0.5">{t.fix}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
