import React, { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw, ShieldAlert, TrendingUp, Users } from 'lucide-react';
import { apiFetch } from '../lib/firebase.ts';
import type { AnalyticsSummary, EventItem } from '../types.ts';

interface AnalyticsDashboardProps {
  event: EventItem;
  refreshSignal: number;
}

function pct(part: number, whole: number): string {
  if (!whole) return '0%';
  return `${Math.round((part / whole) * 100)}%`;
}

export const AnalyticsDashboard: React.FC<AnalyticsDashboardProps> = ({ event, refreshSignal }) => {
  const [data, setData] = useState<AnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [autoRefreshMs, setAutoRefreshMs] = useState<number>(15000);

  const loadAnalytics = useCallback(async () => {
    try {
      const res = await apiFetch(`/api/organiser/events/${event.id}/analytics`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not load analytics.');
      setData(json as AnalyticsSummary);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load analytics.');
    } finally {
      setLoading(false);
    }
  }, [event.id]);

  useEffect(() => {
    setLoading(true);
    void loadAnalytics();
  }, [loadAnalytics, refreshSignal]);

  useEffect(() => {
    if (!autoRefreshMs) return;
    const t = window.setInterval(() => void loadAnalytics(), autoRefreshMs);
    return () => window.clearInterval(t);
  }, [autoRefreshMs, loadAnalytics]);

  const counts = data?.counts;
  const total = counts?.total ?? 0;

  const effectivePerSec =
    event.sendConcurrency > 0 && event.sendRateMs > 0
      ? Math.min(20, (1000 / Math.max(50, event.sendRateMs)) * Math.max(1, event.sendConcurrency))
      : 2;
  const estHoursFor20k = Math.round((20000 / effectivePerSec / 3600) * 10) / 10;

  const funnelRows = counts
    ? [
        { label: 'Registered doctors', value: counts.total, color: 'bg-[#4e0e96]' },
        { label: 'Invites sent', value: counts.inviteSent, color: 'bg-[#6a2cb6]' },
        { label: 'Invites delivered / read', value: counts.inviteDelivered, color: 'bg-[#0d6fa8]' },
        { label: 'RSVP Yes', value: counts.saidYes, color: 'bg-[#297a31]' },
        { label: 'QR passes sent', value: counts.qrSent, color: 'bg-[#297a31]' },
        { label: 'Reminder 1 sent', value: counts.reminder1Sent, color: 'bg-[#4e0e96]' },
        { label: 'Reminder 2 sent', value: counts.reminder2Sent, color: 'bg-[#6a2cb6]' },
        { label: 'Reminder 3 sent', value: counts.reminder3Sent, color: 'bg-[#8048cc]' },
        { label: 'Checked in at door', value: counts.checkedIn, color: 'bg-[#d24a00]' },
        { label: 'Check-in welcome sent', value: counts.checkinMsgSent, color: 'bg-[#0d6fa8]' },
        { label: 'Thank-you sent', value: counts.thankyouSent, color: 'bg-[#297a31]' },
      ]
    : [];

  const maxHourly = Math.max(1, ...(data?.hourlyCheckins.map((h) => h.count) ?? [1]));

  return (
    <div className="max-w-[1280px] mx-auto px-4 sm:px-6 py-3 flex flex-col gap-3 lg:h-[calc(100vh-68px)] lg:overflow-hidden">
      {/* Compact Header & live controls */}
      <div className="sso-panel px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0">
          <h1 className="text-lg sm:text-xl text-[#2e2145] truncate">{event.name} — Live Command Center</h1>
          <span className="text-xs text-[#656c78] truncate">
            {event.eventDate} · {event.venueName}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="inline-flex rounded-full border border-[#e0e4ea] bg-[#f6f7f9] p-0.5">
            {[
              { label: '5s', ms: 5000 },
              { label: '15s', ms: 15000 },
              { label: 'Off', ms: 0 },
            ].map((opt) => (
              <button
                key={opt.label}
                type="button"
                onClick={() => setAutoRefreshMs(opt.ms)}
                className={`px-2.5 py-1 rounded-full text-[11px] font-label cursor-pointer ${
                  autoRefreshMs === opt.ms ? 'bg-[#4e0e96] text-white' : 'text-[#4a3a68] hover:text-[#2e2145]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void loadAnalytics()}
            className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white text-[11px] font-label text-[#2e2145] inline-flex items-center gap-1 cursor-pointer hover:bg-[#f6f7f9]"
          >
            <RefreshCw className="w-3 h-3 text-[#4e0e96]" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="px-4 py-2 rounded-xl bg-[#fdeef1] border border-[#f5c0cb] text-xs text-[#ce0035] shrink-0">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="sso-panel p-8 text-center text-sm text-[#656c78]">Loading live analytics...</div>
      ) : counts ? (
        <>
          {/* Compact KPI + Journey Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-12 gap-2.5 shrink-0">
            <div className="lg:col-span-2 sso-card px-3.5 py-2.5">
              <p className="font-label text-[10px] text-[#656c78]">Registered</p>
              <p className="text-2xl font-mono-num font-semibold text-[#2e2145] leading-tight">
                {counts.total.toLocaleString()}
              </p>
              <p className="text-[11px] text-[#4a3a68] truncate">
                Inv: {counts.inviteSent.toLocaleString()} ({pct(counts.inviteSent, total)}) ·{' '}
                <span className="text-[#ce0035]">{counts.inviteFailed} fail</span>
              </p>
            </div>

            <div className="lg:col-span-2 sso-card px-3.5 py-2.5">
              <p className="font-label text-[10px] text-[#297a31]">RSVP Yes</p>
              <p className="text-2xl font-mono-num font-semibold text-[#297a31] leading-tight">
                {counts.saidYes.toLocaleString()}
              </p>
              <p className="text-[11px] text-[#4a3a68] truncate">
                {pct(counts.saidYes, total)} · <span className="text-[#ce0035]">{counts.saidNo} No</span> ·{' '}
                {counts.noAnswer} wait
              </p>
            </div>

            <div className="lg:col-span-2 sso-card px-3.5 py-2.5">
              <p className="font-label text-[10px] text-[#0d6fa8]">QR Passes</p>
              <p className="text-2xl font-mono-num font-semibold text-[#0d6fa8] leading-tight">
                {counts.qrSent.toLocaleString()}
              </p>
              <p className="text-[11px] text-[#4a3a68] truncate">
                Deliv: {counts.qrDelivered.toLocaleString()} ·{' '}
                <span className="text-[#ce0035]">{counts.qrFailed} fail</span>
              </p>
            </div>

            <div className="lg:col-span-2 sso-card px-3.5 py-2.5 border-[#cdb4f4] bg-[#f4efff]/40">
              <p className="font-label text-[10px] text-[#d24a00]">Checked in</p>
              <p className="text-2xl font-mono-num font-semibold text-[#d24a00] leading-tight">
                {counts.checkedIn.toLocaleString()}
              </p>
              <p className="text-[11px] text-[#4a3a68] truncate">
                +15m: <span className="font-mono-num font-semibold">{counts.checkedInLast15m}</span> · +60m:{' '}
                <span className="font-mono-num font-semibold">{counts.checkedInLast60m}</span>
              </p>
            </div>

            {/* 5-Stage Journey + Unreceived Summary */}
            <div className="col-span-2 lg:col-span-4 sso-card px-3.5 py-2.5 flex flex-col justify-between">
              <div className="grid grid-cols-5 gap-1.5 text-center">
                {[
                  { label: 'R1', val: counts.reminder1Sent, tone: 'text-[#2e2145]' },
                  { label: 'R2', val: counts.reminder2Sent, tone: 'text-[#2e2145]' },
                  { label: 'R3', val: counts.reminder3Sent, tone: 'text-[#2e2145]' },
                  { label: 'Welcome', val: counts.checkinMsgSent, tone: 'text-[#0d6fa8]' },
                  { label: 'Thanks', val: counts.thankyouSent, tone: 'text-[#297a31]' },
                ].map((stage) => (
                  <div key={stage.label} className="rounded-lg bg-[#f6f7f9] px-1.5 py-1">
                    <p className="text-[10px] text-[#656c78] truncate">{stage.label}</p>
                    <p className={`text-sm font-mono-num font-semibold ${stage.tone}`}>{stage.val}</p>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#4a3a68] pt-1 border-t border-[#e0e4ea] mt-1">
                <span>
                  Unreceived: <strong className="font-mono-num">{counts.inviteUnreceived ?? 0}</strong> inv ·{' '}
                  <strong className="font-mono-num">{counts.qrUnreceived ?? 0}</strong> QR ·{' '}
                  <strong className="font-mono-num">{counts.reminder1Unreceived ?? 0}</strong> R1
                </span>
                <span className="font-mono-num text-[#4e0e96]">
                  Today: {data?.batchActivity.sentToday.toLocaleString() ?? 0}
                </span>
              </div>
            </div>
          </div>

          {/* 3-Column Bento Workspace (No Outer Scroll) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 flex-1 min-h-0">
            {/* Conversion Funnel */}
            <div className="lg:col-span-5 sso-panel p-4 flex flex-col min-h-0">
              <div className="flex items-center justify-between mb-2 shrink-0">
                <div className="flex items-center gap-1.5">
                  <TrendingUp className="w-4 h-4 text-[#4e0e96]" />
                  <h2 className="text-base text-[#2e2145]">End-to-End Guest Funnel</h2>
                </div>
                {data && data.batchActivity.runningBatches > 0 && (
                  <span className="text-[11px] font-label text-[#4e0e96] bg-[#f4efff] px-2 py-0.5 rounded-full">
                    {data.batchActivity.runningBatches} active batch
                  </span>
                )}
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-2">
                {funnelRows.map((row) => {
                  const widthPct = total > 0 ? Math.max(row.value > 0 ? 3 : 0, Math.round((row.value / total) * 100)) : 0;
                  return (
                    <div key={row.label} className="space-y-0.5">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-[#2e2145] font-medium">{row.label}</span>
                        <span className="font-mono-num text-[#4a3a68]">
                          {row.value.toLocaleString()} ({pct(row.value, total)})
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-[#f0f2f5] overflow-hidden">
                        <div className={`h-full rounded-full ${row.color}`} style={{ width: `${widthPct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Hourly Arrivals + Staff Gate Breakdown */}
            <div className="lg:col-span-4 flex flex-col gap-3 min-h-0">
              <div className="sso-panel p-4 flex-1 min-h-0 flex flex-col">
                <div className="flex items-center gap-1.5 mb-2 shrink-0">
                  <Activity className="w-4 h-4 text-[#d24a00]" />
                  <h2 className="text-base text-[#2e2145]">Arrivals by Hour (IST)</h2>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto pr-1">
                  {data && data.hourlyCheckins.length > 0 ? (
                    <div className="space-y-1.5">
                      {data.hourlyCheckins.map((h) => (
                        <div key={h.hourIst} className="flex items-center gap-2.5 text-[11px]">
                          <span className="w-11 font-mono-num text-[#656c78] shrink-0">{h.hourIst}</span>
                          <div className="flex-1 h-3.5 bg-[#f6f7f9] rounded overflow-hidden">
                            <div
                              className="h-full bg-[#d24a00] rounded"
                              style={{ width: `${Math.max(5, Math.round((h.count / maxHourly) * 100))}%` }}
                            />
                          </div>
                          <span className="w-8 text-right font-mono-num font-semibold text-[#2e2145]">{h.count}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[#656c78]">No door check-ins recorded yet.</p>
                  )}
                </div>
              </div>

              <div className="sso-panel p-4 flex-1 min-h-0 flex flex-col">
                <div className="flex items-center gap-1.5 mb-2 shrink-0">
                  <Users className="w-4 h-4 text-[#4e0e96]" />
                  <h2 className="text-base text-[#2e2145]">Check-in by Gate / Kiosk</h2>
                </div>
                <div className="flex-1 min-h-0 overflow-y-auto pr-1">
                  {data && data.gateBreakdown.length > 0 ? (
                    <div className="divide-y divide-[#e0e4ea]">
                      {data.gateBreakdown.map((g) => (
                        <div key={g.staffName} className="py-1.5 flex items-center justify-between text-xs">
                          <span className="text-[#2e2145] font-medium truncate">{g.staffName}</span>
                          <span className="font-mono-num font-semibold text-[#4e0e96]">{g.count.toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[#656c78]">Gate totals will appear once scanning starts.</p>
                  )}
                </div>
              </div>
            </div>

            {/* Latest Check-ins + Load & Limit Readiness */}
            <div className="lg:col-span-3 flex flex-col gap-3 min-h-0">
              <div className="sso-panel p-4 flex-1 min-h-0 flex flex-col">
                <h2 className="text-base text-[#2e2145] mb-2 shrink-0">Latest Check-ins</h2>
                <div className="flex-1 min-h-0 overflow-y-auto pr-1">
                  {data && data.recentCheckins.length > 0 ? (
                    <div className="divide-y divide-[#e0e4ea]">
                      {data.recentCheckins.map((c) => (
                        <div key={c.id} className="py-1.5 flex items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <p className="font-medium text-[#2e2145] truncate">{c.name}</p>
                            <p className="text-[11px] text-[#656c78] font-mono-num truncate">
                              {c.passId} · {c.checkedInBy}
                            </p>
                          </div>
                          <span className="text-[11px] font-mono-num text-[#297a31] shrink-0">{c.checkedInIst}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-[#656c78]">Recent door scans will appear here live.</p>
                  )}
                </div>
              </div>

              <div className="sso-panel p-3.5 space-y-1.5 bg-[#f9fafb] shrink-0">
                <div className="flex items-center gap-1.5">
                  <ShieldAlert className="w-3.5 h-3.5 text-[#4e0e96]" />
                  <h2 className="text-sm font-semibold text-[#2e2145]">Scale & Daily Limit Protection</h2>
                </div>
                <p className="text-[11px] text-[#4a3a68] leading-snug">
                  Speed:{' '}
                  <span className="font-mono-num font-semibold text-[#2e2145]">
                    {event.sendConcurrency}×{event.sendRateMs}ms ≈ {effectivePerSec.toFixed(1)} msg/s
                  </span>{' '}
                  (~{estHoursFor20k}h / 20k).
                </p>
                <p className="text-[11px] text-[#4a3a68] leading-snug">
                  If Tubelight&apos;s daily quota expires mid-batch, sending auto-pauses and Event Flow →{' '}
                  <strong>Send &amp; Unreceived</strong> sends only to guests who missed it.
                </p>
              </div>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
};
