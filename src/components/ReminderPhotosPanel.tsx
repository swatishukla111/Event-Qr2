import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch, auth } from '../lib/firebase.ts';
import { deleteReminderPhotoFromCloud, saveReminderPhotoToCloud } from '../lib/firestoreBackup.ts';

interface PhotoRow {
  wave: number;
  hasPhoto: boolean;
  url: string;
}

/** Shrinks any phone or camera photo to a JPG small enough for WhatsApp and for the saved copy. */
async function shrinkPhoto(file: File): Promise<Blob> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('This file could not be opened as a picture. Please use a JPG or PNG photo.'));
      el.src = objectUrl;
    });
    let maxSide = 1280;
    let quality = 0.86;
    for (let attempt = 0; attempt < 7; attempt++) {
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('This browser could not prepare the photo.');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= 450 * 1024) return blob;
      if (quality > 0.62) quality -= 0.08;
      else maxSide = Math.round(maxSide * 0.8);
    }
    throw new Error('This photo could not be made small enough. Please try a different photo.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) {
    bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * Your own photo for Reminder 1, 2 and 3. With a photo, that reminder carries the photo;
 * without one, it carries the guest's QR pass as before. "Reminder + QR" always carries the QR pass.
 */
export function ReminderPhotosPanel({ eventSlug, isViewer }: { eventSlug: string; isViewer: boolean }) {
  const [rows, setRows] = useState<PhotoRow[] | null>(null);
  const [busyWave, setBusyWave] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const fileInputs = useRef<Record<number, HTMLInputElement | null>>({});

  const load = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/organiser/reminder-photos/${encodeURIComponent(eventSlug)}`);
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.photos)) setRows(data.photos as PhotoRow[]);
    } catch {
      // keep what is shown
    }
  }, [eventSlug]);

  useEffect(() => {
    setRows(null);
    setNotice('');
    setError('');
    void load();
  }, [load]);

  const upload = async (wave: number, file: File | undefined) => {
    if (!file) return;
    setBusyWave(wave);
    setError('');
    setNotice('');
    try {
      const small = await shrinkPhoto(file);
      const form = new FormData();
      form.append('file', small, `reminder-${wave}.jpg`);
      const res = await apiFetch(`/api/organiser/reminder-photos/${encodeURIComponent(eventSlug)}/${wave}`, {
        method: 'POST',
        body: form,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save the photo.');
      if (Array.isArray(data.photos)) setRows(data.photos as PhotoRow[]);
      // Keep it in the saved copy too, so it is still there after the app has been asleep
      let keptSafe = false;
      try {
        const user = auth.currentUser;
        if (user) {
          await saveReminderPhotoToCloud(user, eventSlug, wave, 'image/jpeg', await blobToBase64(small));
          keptSafe = true;
        }
      } catch {
        keptSafe = false;
      }
      setNotice(
        keptSafe
          ? `Photo saved for Reminder ${wave}. It will be sent in place of the QR pass.`
          : `Photo set for Reminder ${wave}, but it could not be kept in the saved copy. Press "Save to cloud now" and then upload this photo once more, and check it is still shown here before you send.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the photo.');
    } finally {
      setBusyWave(0);
      const input = fileInputs.current[wave];
      if (input) input.value = '';
    }
  };

  const remove = async (wave: number) => {
    setBusyWave(wave);
    setError('');
    setNotice('');
    try {
      const res = await apiFetch(`/api/organiser/reminder-photos/${encodeURIComponent(eventSlug)}/${wave}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not remove the photo.');
      if (Array.isArray(data.photos)) setRows(data.photos as PhotoRow[]);
      try {
        await deleteReminderPhotoFromCloud(eventSlug, wave);
      } catch {
        // the photo is already gone from the app; nothing more to do
      }
      setNotice(`Photo removed. Reminder ${wave} will carry the guest's QR pass again.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the photo.');
    } finally {
      setBusyWave(0);
    }
  };

  return (
    <div className="p-3 rounded-xl border border-[#e0e4ea] bg-white space-y-2">
      <h3 className="text-xs font-semibold text-[#2e2145]">Your own photo for Reminder 1, 2, 3</h3>
      <p className="text-xs text-[#656c78]">
        Upload a photo and that reminder is sent with your photo. With no photo, it is sent with the guest&apos;s QR pass.
        To send the QR pass, use &quot;Reminder + QR&quot; below. Always check the photo is shown here before you send.
      </p>
      {!rows ? (
        <p className="text-xs text-[#656c78]">Loading...</p>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => (
            <div key={row.wave} className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-[#2e2145] w-[78px]">Reminder {row.wave}</span>
              {row.hasPhoto ? (
                <img
                  src={row.url}
                  alt={`Photo for Reminder ${row.wave}`}
                  className="w-14 h-14 object-cover rounded-lg border border-[#e0e4ea]"
                />
              ) : (
                <span className="text-[11px] text-[#656c78] flex-1 min-w-[120px]">No photo - sends the QR pass</span>
              )}
              {row.hasPhoto && <span className="text-[11px] text-[#297a31] flex-1 min-w-[80px]">Sends this photo</span>}
              {!isViewer && (
                <>
                  <input
                    ref={(el) => {
                      fileInputs.current[row.wave] = el;
                    }}
                    type="file"
                    accept="image/jpeg,image/png"
                    className="hidden"
                    onChange={(e) => void upload(row.wave, e.target.files?.[0])}
                  />
                  <button
                    type="button"
                    disabled={busyWave !== 0}
                    onClick={() => fileInputs.current[row.wave]?.click()}
                    className="px-3 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-50"
                  >
                    {busyWave === row.wave ? 'Saving...' : row.hasPhoto ? 'Change photo' : 'Upload photo'}
                  </button>
                  {row.hasPhoto && (
                    <button
                      type="button"
                      disabled={busyWave !== 0}
                      onClick={() => void remove(row.wave)}
                      className="px-3 py-1.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer disabled:opacity-50"
                    >
                      Remove
                    </button>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}
      {notice && <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{notice}</p>}
      {error && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{error}</p>}
    </div>
  );
}
