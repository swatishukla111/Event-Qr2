import React, { useEffect, useRef, useState } from 'react';
import { Eye, Move, Upload } from 'lucide-react';
import { apiFetch } from '../lib/firebase.ts';
import type { EventItem, PassLayout } from '../types.ts';

interface PassLayoutEditorProps {
  event: EventItem;
  onLayoutSaved: (updated: EventItem) => void;
  onArtworkUploaded: () => void;
}

type BoxKey = 'qrBox' | 'nameBox' | 'passIdBox';

export const PassLayoutEditor: React.FC<PassLayoutEditorProps> = ({
  event,
  onLayoutSaved,
  onArtworkUploaded,
}) => {
  const [layout, setLayout] = useState<PassLayout>(event.passLayout);
  const [selectedBox, setSelectedBox] = useState<BoxKey>('qrBox');
  const [sampleName, setSampleName] = useState('Dr. Ananya Deshmukh');
  const [artworkUrl, setArtworkUrl] = useState<string>('');
  const [serverPreviewUrl, setServerPreviewUrl] = useState<string>('');
  const [renderingPreview, setRenderingPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const stageRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    key: BoxKey;
    mode: 'move' | 'resize';
    startX: number;
    startY: number;
    origBox: { x: number; y: number; width: number; height: number };
  } | null>(null);

  useEffect(() => {
    setLayout(event.passLayout);
  }, [event.id, event.passLayout]);

  const loadArtworkObjectUrl = async () => {
    try {
      const res = await apiFetch(`/api/organiser/events/${event.id}/artwork.png?t=${Date.now()}`);
      if (!res.ok) return;
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      setArtworkUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return objUrl;
      });
    } catch {
      // ignore transient error
    }
  };

  useEffect(() => {
    void loadArtworkObjectUrl();
    return () => {
      if (artworkUrl) URL.revokeObjectURL(artworkUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.id, event.hasUploadedArtwork]);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      const stage = stageRef.current;
      if (!drag || !stage) return;

      const rect = stage.getBoundingClientRect();
      const scale = 1600 / rect.width;
      const dx = (e.clientX - drag.startX) * scale;
      const dy = (e.clientY - drag.startY) * scale;

      setLayout((prev) => {
        const next = { ...prev };
        const cur = { ...next[drag.key] };
        if (drag.mode === 'move') {
          cur.x = Math.max(0, Math.min(1600 - cur.width, Math.round(drag.origBox.x + dx)));
          cur.y = Math.max(0, Math.min(1600 - cur.height, Math.round(drag.origBox.y + dy)));
        } else {
          if (drag.key === 'qrBox') {
            const delta = Math.max(dx, dy);
            const size = Math.max(160, Math.min(1200, Math.round(drag.origBox.width + delta)));
            cur.width = Math.min(size, 1600 - cur.x);
            cur.height = Math.min(size, 1600 - cur.y);
          } else {
            cur.width = Math.max(200, Math.min(1600 - cur.x, Math.round(drag.origBox.width + dx)));
            cur.height = Math.max(50, Math.min(1600 - cur.y, Math.round(drag.origBox.height + dy)));
          }
        }
        return { ...next, [drag.key]: cur };
      });
    };

    const onPointerUp = () => {
      dragStateRef.current = null;
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  const beginDrag = (key: BoxKey, mode: 'move' | 'resize', e: React.PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedBox(key);
    dragStateRef.current = {
      key,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origBox: { ...layout[key] },
    };
  };

  const handleUploadArtwork = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError('');
    setMessage('');
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await apiFetch(`/api/organiser/events/${event.id}/artwork`, {
        method: 'POST',
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed.');
      await loadArtworkObjectUrl();
      onArtworkUploaded();
      setMessage('Pass artwork saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to upload artwork.');
    } finally {
      setUploading(false);
    }
  };

  const handleSaveLayout = async () => {
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const res = await apiFetch(`/api/organiser/events/${event.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ passLayout: layout }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save pass layout.');
      onLayoutSaved(data.event);
      setMessage('Pass layout saved.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save layout.');
    } finally {
      setSaving(false);
    }
  };

  const handleRenderServerPreview = async () => {
    setRenderingPreview(true);
    setError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${event.id}/preview-pass`, {
        method: 'POST',
        body: JSON.stringify({ sampleName, layout }),
      });
      if (!res.ok) throw new Error('Could not generate pass preview.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      setServerPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to render preview.');
    } finally {
      setRenderingPreview(false);
    }
  };

  const toPct = (val: number) => `${(val / 1600) * 100}%`;
  const activeTextBox = selectedBox === 'nameBox' || selectedBox === 'passIdBox' ? layout[selectedBox] : null;
  const samplePassId = `${event.passPrefix || 'SSO'}0798ksb`;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <div className="lg:col-span-7 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-label text-xs text-[#656c78]">1600 x 1600 Pass Artwork Canvas</p>
            <p className="text-[15px] text-[#4a3a68]">Drag boxes to position them, or drag bottom-right corners to resize.</p>
          </div>
          <label className="inline-flex items-center gap-2 px-4 py-2.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[#2e2145] text-sm font-ui font-medium cursor-pointer sso-transition">
            <Upload className="w-4 h-4 text-[#4e0e96]" />
            <span>{uploading ? 'Uploading...' : 'Upload 1600 x 1600 artwork'}</span>
            <input
              type="file"
              accept="image/png,image/jpeg"
              className="hidden"
              onChange={(e) => void handleUploadArtwork(e.target.files?.[0])}
            />
          </label>
        </div>

        <div
          ref={stageRef}
          className="relative w-full aspect-square rounded-2xl overflow-hidden border border-[#e0e4ea] bg-[#f6f7f9] select-none touch-none"
        >
          {artworkUrl && (
            <img
              src={artworkUrl}
              alt="Event pass artwork"
              className="w-full h-full object-cover pointer-events-none"
              referrerPolicy="no-referrer"
            />
          )}

          {/* QR Box */}
          <div
            onPointerDown={(e) => beginDrag('qrBox', 'move', e)}
            style={{
              left: toPct(layout.qrBox.x),
              top: toPct(layout.qrBox.y),
              width: toPct(layout.qrBox.width),
              height: toPct(layout.qrBox.height),
            }}
            className={`absolute bg-white/95 border-2 flex flex-col items-center justify-center cursor-move ${
              selectedBox === 'qrBox' ? 'border-[#4e0e96] ring-2 ring-[#4e0e96]/30' : 'border-[#0d6fa8]'
            }`}
          >
            <div className="w-3/4 h-3/4 border-2 border-dashed border-[#2e2145]/40 grid grid-cols-3 grid-rows-3 gap-1 p-2">
              <div className="bg-[#2e2145]/80 rounded-xs" />
              <div className="bg-transparent" />
              <div className="bg-[#2e2145]/80 rounded-xs" />
              <div className="bg-transparent" />
              <div className="bg-[#2e2145]/60 rounded-xs" />
              <div className="bg-transparent" />
              <div className="bg-[#2e2145]/80 rounded-xs" />
              <div className="bg-transparent" />
              <div className="bg-[#2e2145]/40 rounded-xs" />
            </div>
            <span className="text-[11px] font-label text-[#4e0e96] mt-1">QR Area</span>
            <button
              type="button"
              aria-label="Resize QR box"
              onPointerDown={(e) => beginDrag('qrBox', 'resize', e)}
              className="absolute -right-2 -bottom-2 w-5 h-5 rounded-full bg-[#4e0e96] border-2 border-white cursor-nwse-resize"
            />
          </div>

          {/* Guest Name Box */}
          <div
            onPointerDown={(e) => beginDrag('nameBox', 'move', e)}
            style={{
              left: toPct(layout.nameBox.x),
              top: toPct(layout.nameBox.y),
              width: toPct(layout.nameBox.width),
              height: toPct(layout.nameBox.height),
              justifyContent:
                layout.nameBox.align === 'left'
                  ? 'flex-start'
                  : layout.nameBox.align === 'right'
                    ? 'flex-end'
                    : 'center',
            }}
            className={`absolute flex items-center px-2 border-2 backdrop-blur-[1px] cursor-move ${
              layout.nameBox.color.toLowerCase() === '#ffffff' ? 'bg-[#2e2145]/45' : 'bg-white/60'
            } ${
              selectedBox === 'nameBox' ? 'border-[#4e0e96] ring-2 ring-[#4e0e96]/30' : 'border-[#3eac47]'
            }`}
          >
            <span
              style={{
                fontFamily: '"Montserrat", sans-serif',
                fontWeight: 700,
                color: layout.nameBox.color,
                fontSize: `${Math.max(11, Math.round(layout.nameBox.fontSize * 0.34))}px`,
                textAlign: layout.nameBox.align,
              }}
              className="leading-tight line-clamp-2 w-full"
            >
              {sampleName || 'Guest Name'}
            </span>
            <button
              type="button"
              aria-label="Resize guest name box"
              onPointerDown={(e) => beginDrag('nameBox', 'resize', e)}
              className="absolute -right-2 -bottom-2 w-5 h-5 rounded-full bg-[#3eac47] border-2 border-white cursor-nwse-resize"
            />
          </div>

          {/* Pass ID Box */}
          <div
            onPointerDown={(e) => beginDrag('passIdBox', 'move', e)}
            style={{
              left: toPct(layout.passIdBox.x),
              top: toPct(layout.passIdBox.y),
              width: toPct(layout.passIdBox.width),
              height: toPct(layout.passIdBox.height),
            }}
            className={`absolute flex items-center justify-center px-2 border-2 cursor-move ${
              layout.passIdBox.color.toLowerCase() === '#ffffff' ? 'bg-[#2e2145]/45' : 'bg-white/60'
            } ${
              selectedBox === 'passIdBox' ? 'border-[#4e0e96] ring-2 ring-[#4e0e96]/30' : 'border-[#ec5a06]'
            }`}
          >
            <span
              style={{
                fontFamily: '"Montserrat", sans-serif',
                fontWeight: 700,
                color: layout.passIdBox.color,
                fontSize: `${Math.max(10, Math.round(layout.passIdBox.fontSize * 0.34))}px`,
                textAlign: layout.passIdBox.align,
              }}
              className="w-full truncate"
            >
              {samplePassId}
            </span>
            <button
              type="button"
              aria-label="Resize Pass ID box"
              onPointerDown={(e) => beginDrag('passIdBox', 'resize', e)}
              className="absolute -right-2 -bottom-2 w-5 h-5 rounded-full bg-[#ec5a06] border-2 border-white cursor-nwse-resize"
            />
          </div>
        </div>
      </div>

      {/* Right Controls & Live PNG Verification */}
      <div className="lg:col-span-5 space-y-5">
        <div className="sso-card p-5 space-y-4">
          <div>
            <p className="font-label text-xs text-[#656c78] mb-2">Selected area</p>
            <div className="grid grid-cols-3 gap-2">
              {(['qrBox', 'nameBox', 'passIdBox'] as BoxKey[]).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setSelectedBox(key)}
                  className={`py-2 px-3 rounded-xl text-xs font-ui font-semibold cursor-pointer sso-transition ${
                    selectedBox === key
                      ? 'bg-[#4e0e96] text-white'
                      : 'bg-[#f4efff] text-[#4e0e96] hover:bg-[#e7dcfb]'
                  }`}
                >
                  {key === 'qrBox' ? 'QR Code' : key === 'nameBox' ? 'Guest Name' : 'Pass ID'}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">X Position (px)</label>
              <input
                type="number"
                value={layout[selectedBox].x}
                onChange={(e) =>
                  setLayout((prev) => ({
                    ...prev,
                    [selectedBox]: { ...prev[selectedBox], x: Math.max(0, Math.min(1500, Number(e.target.value))) },
                  }))
                }
                className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">Y Position (px)</label>
              <input
                type="number"
                value={layout[selectedBox].y}
                onChange={(e) =>
                  setLayout((prev) => ({
                    ...prev,
                    [selectedBox]: { ...prev[selectedBox], y: Math.max(0, Math.min(1500, Number(e.target.value))) },
                  }))
                }
                className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">Width (px)</label>
              <input
                type="number"
                value={layout[selectedBox].width}
                onChange={(e) =>
                  setLayout((prev) => {
                    const w = Math.max(100, Math.min(1600, Number(e.target.value)));
                    return {
                      ...prev,
                      [selectedBox]: {
                        ...prev[selectedBox],
                        width: w,
                        height: selectedBox === 'qrBox' ? w : prev[selectedBox].height,
                      },
                    };
                  })
                }
                className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">Height (px)</label>
              <input
                type="number"
                value={layout[selectedBox].height}
                disabled={selectedBox === 'qrBox'}
                onChange={(e) =>
                  setLayout((prev) => ({
                    ...prev,
                    [selectedBox]: { ...prev[selectedBox], height: Math.max(40, Math.min(1600, Number(e.target.value))) },
                  }))
                }
                className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm font-mono-num disabled:bg-[#f6f7f9]"
              />
            </div>
          </div>

          {activeTextBox && (
            <div className="grid grid-cols-3 gap-3 pt-2 border-t border-[#e0e4ea]">
              <div>
                <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">Max Font (px)</label>
                <input
                  type="number"
                  min={20}
                  max={140}
                  value={activeTextBox.fontSize}
                  onChange={(e) => {
                    const key = selectedBox as 'nameBox' | 'passIdBox';
                    setLayout((prev) => ({
                      ...prev,
                      [key]: { ...prev[key], fontSize: Math.max(20, Math.min(140, Number(e.target.value))) },
                    }));
                  }}
                  className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">Align</label>
                <select
                  value={activeTextBox.align}
                  onChange={(e) => {
                    const key = selectedBox as 'nameBox' | 'passIdBox';
                    setLayout((prev) => ({
                      ...prev,
                      [key]: { ...prev[key], align: e.target.value as 'left' | 'center' | 'right' },
                    }));
                  }}
                  className="w-full px-2.5 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                >
                  <option value="left">Left</option>
                  <option value="center">Center</option>
                  <option value="right">Right</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">Color</label>
                <input
                  type="color"
                  value={activeTextBox.color}
                  onChange={(e) => {
                    const key = selectedBox as 'nameBox' | 'passIdBox';
                    setLayout((prev) => ({
                      ...prev,
                      [key]: { ...prev[key], color: e.target.value },
                    }));
                  }}
                  className="w-full h-[38px] rounded-xl border border-[#e0e4ea] p-1 bg-white cursor-pointer"
                />
              </div>
            </div>
          )}

          <div className="pt-2 border-t border-[#e0e4ea] space-y-3">
            <div>
              <label className="block text-xs font-ui font-medium text-[#4a3a68] mb-1">
                Sample guest name (Montserrat Bold preview)
              </label>
              <input
                type="text"
                value={sampleName}
                onChange={(e) => setSampleName(e.target.value)}
                placeholder="Dr. Ananya Deshmukh"
                className="w-full px-3 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
              />
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => void handleSaveLayout()}
                disabled={saving}
                className="sso-primary-gradient text-white font-label text-xs px-5 py-3 rounded-full cursor-pointer inline-flex items-center gap-2 disabled:opacity-60"
              >
                <Move className="w-4 h-4" />
                <span>{saving ? 'Saving...' : 'Save pass layout'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRenderServerPreview()}
                disabled={renderingPreview}
                className="px-5 py-3 rounded-full border border-[#4e0e96] text-[#4e0e96] hover:bg-[#f4efff] font-label text-xs cursor-pointer inline-flex items-center gap-2 sso-transition"
              >
                <Eye className="w-4 h-4" />
                <span>{renderingPreview ? 'Rendering...' : 'Test final PNG'}</span>
              </button>
            </div>

            {message && <p className="text-sm text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{message}</p>}
            {error && <p className="text-sm text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{error}</p>}
          </div>
        </div>

        {serverPreviewUrl && (
          <div className="sso-card p-4 space-y-2">
            <p className="font-label text-xs text-[#656c78]">Actual 1600 x 1600 PNG output</p>
            <img
              src={serverPreviewUrl}
              alt="Rendered pass PNG preview"
              className="w-full rounded-xl border border-[#e0e4ea]"
            />
          </div>
        )}
      </div>
    </div>
  );
};
