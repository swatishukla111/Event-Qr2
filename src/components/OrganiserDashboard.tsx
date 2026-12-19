import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  History,
  Image as ImageIcon,
  LogIn,
  LogOut,
  MessageSquare,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Trash2,
  Upload,
  Usb,
  UserCheck,
  Users,
} from 'lucide-react';
import { onAuthStateChanged } from 'firebase/auth';
import {
  apiFetch,
  auth,
  authorizeGoogleSheets,
  clearCachedSheetsAccessToken,
  forceSheetsConsentNextTime,
  getCachedSheetsAccessToken,
} from '../lib/firebase.ts';
import {
  backupSnapshotToFirestore,
  deleteEventBackupFromFirestore,
  getLastBackupSummary,
  restoreFromFirestoreIfNeeded,
} from '../lib/firestoreBackup.ts';
import type {
  AllowlistMember,
  EventItem,
  GuestCounts,
  GuestItem,
  NeedsAttentionReplyItem,
  OrganiserInfo,
  PaginationInfo,
  PersonalInviteHeaderMode,
  RejectedImportItem,
  SendBatchItem,
  SendKind,
  TemplateBodyVars,
  WebhookStatusSummary,
} from '../types.ts';
import { AnalyticsDashboard } from './AnalyticsDashboard.tsx';
import { FirstRunSetup } from './FirstRunSetup.tsx';
import { EventExtrasPanel } from './EventExtrasPanel.tsx';
import { Reminder4Panel } from './Reminder4Panel.tsx';
import { ReminderPhotosPanel } from './ReminderPhotosPanel.tsx';
import { HowToGuide } from './HowToGuide.tsx';
import { PassLayoutEditor } from './PassLayoutEditor.tsx';
import { SsoLogo } from './SsoLogo.tsx';

type NavTab = 'flow' | 'analytics' | 'delivery' | 'activity' | 'settings' | 'guide';
type FlowSection = 'guests' | 'messaging' | 'door_sheets' | 'webhook';

interface OrganiserDashboardProps {
  organiser: OrganiserInfo;
  events: EventItem[];
  onReloadOrganiser: (opts?: { silent?: boolean }) => Promise<void>;
  onSignIn?: () => Promise<void> | void;
  onSignOut?: () => Promise<void> | void;
}

interface PreviewImportRow {
  rowNum: number;
  name: string;
  phone: string;
  remarks: string;
  passId?: string;
  inviteSent?: boolean;
  inviteStatus?: string;
  inviteAt?: string | null;
  rsvp?: '' | 'yes' | 'no';
  rsvpAt?: string | null;
  passSent?: boolean;
  passStatus?: string;
  passAt?: string | null;
  reminderSent?: boolean;
  reminderStatus?: string;
  reminderAt?: string | null;
  checkedIn?: boolean;
  checkedInAt?: string | null;
  checkedInBy?: string | null;
}

interface PreviewImportDuplicateRow extends PreviewImportRow {
  reason: string;
  existingGuestId?: number;
  hasUpdatableStatuses?: boolean;
}

interface PreviewImportResult {
  newRows: PreviewImportRow[];
  duplicateRows: PreviewImportDuplicateRow[];
  invalidRows: Array<{ rowNum: number; rawName: string; rawPhone: string; reason: string }>;
  sheetName?: string;
  availableSheets?: string[];
  detectedHistory?: {
    hasHistoryColumns: boolean;
    passIdsFound: number;
    invitesSent: number;
    saidYes: number;
    saidNo: number;
    qrPassesSent: number;
    remindersSent: number;
    checkedIn: number;
  };
}

interface LegacyImportResult {
  ok: boolean;
  eventName: string;
  eventSlug: string;
  sheetName?: string;
  availableSheets?: string[];
  passIdSecretSource: 'env' | 'custom' | 'server_default';
  summary: {
    totalRows: number;
    imported: number;
    updated: number;
    skipped: number;
    rejectedCount: number;
    invitesSent: number;
    saidYes: number;
    saidNo: number;
    qrPassesSent: number;
    remindersSent: number;
    checkedIn: number;
    passIdTotal: number;
    passIdMatched: number;
    passIdMismatchCount: number;
    passIdMismatches: Array<{
      rowNum: number;
      name: string;
      phone: string;
      filePassId: string;
      expectedPassId: string;
    }>;
    rejectedRows: Array<{
      rowNum: number;
      rawName: string;
      rawPhone: string;
      rawPassId: string;
      reason: string;
    }>;
  };
  eventCounts?: GuestCounts;
}

interface DeliveryLogItem {
  id: number;
  guestName: string;
  phone: string;
  kind: string;
  templateName: string;
  providerMessageId: string;
  status: string;
  errorCode: string;
  errorDetail: string;
  rawResponse?: string;
  createdIst: string;
  updatedIst: string;
}

interface ActivityItem {
  id: number;
  actor: string;
  action: string;
  details: string;
  createdIst: string;
}

function formatBodyVarsLabel(mode: TemplateBodyVars | undefined, fallback: TemplateBodyVars): string {
  const m = mode ?? fallback;
  if (m === 'none') return 'None';
  if (m === 'guest_name_and_note') return 'Guest name + note ({{1}}, {{2}})';
  return 'Guest name ({{1}})';
}

function StatusLabel({ status, kind }: { status: string; kind?: 'rsvp' | 'delivery' | 'checkin' }) {
  const s = status.toLowerCase();
  if (kind === 'rsvp') {
    if (s === 'yes') return <span className="text-xs font-semibold text-[#297a31] bg-[#edf9ee] px-2.5 py-1 rounded-md">Yes</span>;
    if (s === 'no') return <span className="text-xs font-semibold text-[#ce0035] bg-[#fdeef1] px-2.5 py-1 rounded-md">No</span>;
    return <span className="text-xs text-[#656c78]">No answer</span>;
  }
  if (s === 'delivered' || s === 'read') {
    return <span className="text-xs font-semibold text-[#297a31] bg-[#edf9ee] px-2.5 py-1 rounded-md capitalize">{s}</span>;
  }
  if (s === 'sent') {
    return (
      <span
        title="Accepted by Tubelight; waiting for WhatsApp delivery report"
        className="text-xs font-semibold text-[#4e0e96] bg-[#f4efff] px-2.5 py-1 rounded-md inline-block"
      >
        Accepted by Tubelight
      </span>
    );
  }
  if (s === 'practice') {
    return <span className="text-xs font-semibold text-[#0d6fa8] bg-[#eaf5fb] px-2.5 py-1 rounded-md">Practice</span>;
  }
  if (s === 'retry_wait' || s === 'claiming' || s === 'queued') {
    return <span className="text-xs font-semibold text-[#d24a00] bg-[#fff2ea] px-2.5 py-1 rounded-md">Waiting / Retrying</span>;
  }
  if (s === 'failed') {
    return <span className="text-xs font-semibold text-[#ce0035] bg-[#fdeef1] px-2.5 py-1 rounded-md">Failed</span>;
  }
  return <span className="text-xs text-[#656c78]">Waiting</span>;
}

export const OrganiserDashboard: React.FC<OrganiserDashboardProps> = ({
  organiser,
  events,
  onReloadOrganiser,
  onSignIn,
  onSignOut,
}) => {
  const [navTab, setNavTab] = useState<NavTab>('flow');
  const [flowSection, setFlowSection] = useState<FlowSection>('guests');
  const [needsAttentionOpen, setNeedsAttentionOpen] = useState(false);
  const [recheckInfo, setRecheckInfo] = useState<{ yes: number; no: number; qrToSend: number; names: string[] } | null>(null);
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [showSetupWizard, setShowSetupWizard] = useState(false);
  const [selectedEventId, setSelectedEventId] = useState<number>(events[0]?.id ?? 0);

  useEffect(() => {
    if (events.length === 0) {
      if (selectedEventId !== 0) setSelectedEventId(0);
    } else if (!events.some((e) => e.id === selectedEventId)) {
      setSelectedEventId(events[0].id);
    }
  }, [events, selectedEventId]);

  const currentEvent = events.find((e) => e.id === selectedEventId) ?? null;

  // Guests & live dashboard state (server-side pagination for 20,000+ scale)
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [pagination, setPagination] = useState<PaginationInfo>({
    page: 1,
    pageSize: 50,
    totalFiltered: 0,
    totalPages: 1,
  });
  const [guests, setGuests] = useState<GuestItem[]>([]);
  const [counts, setCounts] = useState<GuestCounts>({
    total: 0,
    inviteSent: 0,
    inviteDelivered: 0,
    inviteFailed: 0,
    inviteUnreceived: 0,
    saidYes: 0,
    saidNo: 0,
    noAnswer: 0,
    qrSent: 0,
    qrDelivered: 0,
    qrFailed: 0,
    qrUnreceived: 0,
    reminder1Sent: 0,
    reminder2Sent: 0,
    reminder3Sent: 0,
    reminder1Unreceived: 0,
    reminder2Unreceived: 0,
    reminder3Unreceived: 0,
    checkedIn: 0,
    checkinMsgSent: 0,
    thankyouSent: 0,
    checkedInLast15m: 0,
    checkedInLast60m: 0,
  });
  const [sentToday, setSentToday] = useState(0);
  const [remainingDailyCap, setRemainingDailyCap] = useState<number | null>(null);
  const [needsAttention, setNeedsAttention] = useState<{
    failedInvites: GuestItem[];
    failedPasses: GuestItem[];
    failedReminders?: GuestItem[];
    rejectedNumbers: RejectedImportItem[];
    replies?: NeedsAttentionReplyItem[];
  }>({ failedInvites: [], failedPasses: [], failedReminders: [], rejectedNumbers: [], replies: [] });
  const [batches, setBatches] = useState<SendBatchItem[]>([]);
  const [selectedGuestIds, setSelectedGuestIds] = useState<Set<number>>(new Set());
  const [loadingGuests, setLoadingGuests] = useState(false);

  // Team Allowlist state (Owner only)
  const [allowlistMembers, setAllowlistMembers] = useState<AllowlistMember[]>([]);
  const [allowEmail, setAllowEmail] = useState('');
  const [allowRole, setAllowRole] = useState<'organiser' | 'viewer'>('organiser');
  const [allowBusy, setAllowBusy] = useState(false);
  const [allowError, setAllowError] = useState('');
  const [allowNotice, setAllowNotice] = useState('');
  const [nowTickMs, setNowTickMs] = useState(() => Date.now());
  const [cloudSaveBusy, setCloudSaveBusy] = useState(false);
  const [bringBackConfirm, setBringBackConfirm] = useState(false);
  const [bringBackBusy, setBringBackBusy] = useState(false);
  const [sheetWriteAllBusy, setSheetWriteAllBusy] = useState(false);
  const [attentionActionId, setAttentionActionId] = useState<number | null>(null);

  // Quick single guest add
  const [addName, setAddName] = useState('');
  const [addPhone, setAddPhone] = useState('');
  const [addRemarks, setAddRemarks] = useState('');
  const [addError, setAddError] = useState('');
  const [addingGuest, setAddingGuest] = useState(false);

  // Bulk import modal
  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<'paste' | 'file'>('paste');
  const [pasteText, setPasteText] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importSheetName, setImportSheetName] = useState('');
  const [importPreview, setImportPreview] = useState<PreviewImportResult | null>(null);
  const [importMarkAsInvited, setImportMarkAsInvited] = useState(false);
  const [importApplyStatuses, setImportApplyStatuses] = useState(true);
  const [importUpdateExisting, setImportUpdateExisting] = useState(true);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState('');
  const [sheetAssumeAllInvited, setSheetAssumeAllInvited] = useState(false);

  // One-time "Import from previous tool" modal
  const [legacyImportOpen, setLegacyImportOpen] = useState(false);
  const [legacyCsvFile, setLegacyCsvFile] = useState<File | null>(null);
  const [legacySheetName, setLegacySheetName] = useState('');
  const [legacyCsvText, setLegacyCsvText] = useState('');
  const [legacyPassIdSecret, setLegacyPassIdSecret] = useState('');
  const [legacyAssumeAllInvited, setLegacyAssumeAllInvited] = useState(false);
  const [legacyImportBusy, setLegacyImportBusy] = useState(false);
  const [legacyImportError, setLegacyImportError] = useState('');
  const [legacyImportResult, setLegacyImportResult] = useState<LegacyImportResult | null>(null);

  // History-only "Mark already invited (no WhatsApp send)" confirmation modal
  const [markInvitedModal, setMarkInvitedModal] = useState<{
    scope: 'all_unreceived' | 'selected';
    count: number;
    guestIds?: number[];
  } | null>(null);
  const [markingInvitedBusy, setMarkingInvitedBusy] = useState(false);

  // Personalised Invite Modal (few guests, same scanner Pass ID)
  const [personalInviteOpen, setPersonalInviteOpen] = useState(false);
  const [piSelectedGuests, setPiSelectedGuests] = useState<GuestItem[]>([]);
  const [piSearch, setPiSearch] = useState('');
  const [piSearchResults, setPiSearchResults] = useState<GuestItem[]>([]);
  const [piSearchLoading, setPiSearchLoading] = useState(false);
  const [piTemplateName, setPiTemplateName] = useState('');
  const [piLanguage, setPiLanguage] = useState('en');
  const [piBodyVarsMode, setPiBodyVarsMode] = useState<TemplateBodyVars>('guest_name');
  const [piPersonalNote, setPiPersonalNote] = useState('');
  const [piHeaderMode, setPiHeaderMode] = useState<PersonalInviteHeaderMode>('no_image');
  const [piCustomHeaderUrl, setPiCustomHeaderUrl] = useState('');
  const [piConfirmRegularTemplate, setPiConfirmRegularTemplate] = useState(false);
  const [piClearedCommonDefault, setPiClearedCommonDefault] = useState('');
  const [piUploadBusy, setPiUploadBusy] = useState(false);
  const [piUploadError, setPiUploadError] = useState('');
  const [piUploadedImageReady, setPiUploadedImageReady] = useState(false);
  const [piUploadedImageVersion, setPiUploadedImageVersion] = useState('');
  const [piSaveDefault, setPiSaveDefault] = useState(false);
  const [piAutoTriggerQr, setPiAutoTriggerQr] = useState(false);
  const [piCsvBusy, setPiCsvBusy] = useState(false);
  const [piCsvSummary, setPiCsvSummary] = useState<{
    loadedCount: number;
    addedCount: number;
    matchedExistingCount: number;
    invalidCount: number;
  } | null>(null);
  const [piTestPhone, setPiTestPhone] = useState('');
  const [piTestFeedback, setPiTestFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [piBusy, setPiBusy] = useState(false);
  const [piError, setPiError] = useState('');
  const [piResult, setPiResult] = useState<{
    mode: 'immediate' | 'batch';
    batchId?: number;
    totalCount: number;
    sentCount?: number;
    failedCount?: number;
    qrSentCount?: number;
    qrFailedCount?: number;
    errors?: string[];
  } | null>(null);
  const [piAddName, setPiAddName] = useState('');
  const [piAddPhone, setPiAddPhone] = useState('');
  const [piAddRemarks, setPiAddRemarks] = useState('');
  const [piAddBusy, setPiAddBusy] = useState(false);

  // Edit / Delete / Bulk Confirm Modals
  const [editingGuest, setEditingGuest] = useState<GuestItem | null>(null);
  const [editName, setEditName] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editRemarks, setEditRemarks] = useState('');
  const [editSendNewPass, setEditSendNewPass] = useState(true);
  const [editError, setEditError] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [deletingGuest, setDeletingGuest] = useState<GuestItem | null>(null);
  const [deleteTypedConfirm, setDeleteTypedConfirm] = useState('');
  const [deletingBusy, setDeletingBusy] = useState(false);

  const [deleteAllOpen, setDeleteAllOpen] = useState(false);
  const [deleteAllTypedConfirm, setDeleteAllTypedConfirm] = useState('');
  const [deletingAllBusy, setDeletingAllBusy] = useState(false);
  const [deleteAllError, setDeleteAllError] = useState('');

  const [deletingEvent, setDeletingEvent] = useState<EventItem | null>(null);
  const [deleteEventTypedConfirm, setDeleteEventTypedConfirm] = useState('');
  const [deletingEventBusy, setDeletingEventBusy] = useState(false);
  const [deleteEventError, setDeleteEventError] = useState('');

  const [reminderWave, setReminderWave] = useState<'reminder_1' | 'reminder_2' | 'reminder_3'>('reminder_1');
  const [reminderAudience, setReminderAudience] = useState<'all_invited' | 'yes_only' | 'not_checked_in'>('all_invited');
  const [thankyouAudience, setThankyouAudience] = useState<'checked_in' | 'yes_only' | 'all_invited'>('checked_in');
  const [bulkConfirm, setBulkConfirm] = useState<{
    kind: 'invite' | 'pass' | 'reminder' | 'reminder_1' | 'reminder_2' | 'reminder_3' | 'reminder_4' | 'checkin_msg' | 'thankyou';
    scope: 'pending' | 'selected';
    audience?: string;
    recipientCount: number;
    guestIds?: number[];
  } | null>(null);

  // Test template phones
  const [testPhones, setTestPhones] = useState({
    invite: '',
    pass: '',
    reminder: '',
    reminder_2: '',
    reminder_3: '',
    checkin_msg: '',
    thankyou: '',
  });
  const [testFeedback, setTestFeedback] = useState<{ kind: string; ok: boolean; text: string } | null>(null);

  // Apps Script 4-Flow Bridge Modal
  const [bridgeModalOpen, setBridgeModalOpen] = useState(false);
  const [bridgeLoading, setBridgeLoading] = useState(false);
  const [bridgeData, setBridgeData] = useState<{
    code: string;
    syncUrl: string;
    bridgeToken: string;
    sheetTab: string;
  } | null>(null);

  // Webhook Status & Simulate Reply Tool
  const [webhookStatus, setWebhookStatus] = useState<WebhookStatusSummary>({
    lastCallIst: '',
    countToday: 0,
    totalCalls: 0,
    calls: [],
  });
  const [simGuestId, setSimGuestId] = useState<number>(0);
  const [simIntent, setSimIntent] = useState<'yes' | 'no'>('yes');
  const [simBusy, setSimBusy] = useState(false);
  const [simFeedback, setSimFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [passConfirmAction, setPassConfirmAction] = useState<{
    guest: GuestItem;
    mode: 'simulate_reply' | 'test_webhook' | 'mark_yes_send_qr' | 'resend_qr' | 'reminder_qr';
    intent?: 'yes' | 'no';
  } | null>(null);

  // Delivery report & Activity log
  const [deliveryLogs, setDeliveryLogs] = useState<DeliveryLogItem[]>([]);
  const [deliveryKindFilter, setDeliveryKindFilter] = useState('all');
  const [deliveryStatusFilter, setDeliveryStatusFilter] = useState('all');
  const [activityLogs, setActivityLogs] = useState<ActivityItem[]>([]);

  // Settings form
  const [settingsForm, setSettingsForm] = useState<Partial<EventItem>>({});
  const [yesPhrasesText, setYesPhrasesText] = useState('');
  const [noPhrasesText, setNoPhrasesText] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsMsg, setSettingsMsg] = useState('');

  // Tubelight settings
  const [tlUser, setTlUser] = useState(organiser.tubelightUsername || '');
  const [tlPass, setTlPass] = useState('');
  const [tlTestMsg, setTlTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState('');
  const [bannerError, setBannerError] = useState('');
  const [bannerNotice, setBannerNotice] = useState('');

  // Sheets sync state & zero-code Connect Sheet modal
  const [sheetsTokenReady, setSheetsTokenReady] = useState(Boolean(getCachedSheetsAccessToken()));
  const [sheetsBusy, setSheetsBusy] = useState(false);
  const [sheetsStatusMsg, setSheetsStatusMsg] = useState('');
  const [connectSheetModalOpen, setConnectSheetModalOpen] = useState(false);
  const [sheetUrlInput, setSheetUrlInput] = useState('');
  const [sheetTabInput, setSheetTabInput] = useState('qr_invite');
  const [sheetModalError, setSheetModalError] = useState('');
  const [advancedBridgeOpen, setAdvancedBridgeOpen] = useState(false);

  // Quick No-Code Tubelight Templates & Reuse modal
  const [templatesModalOpen, setTemplatesModalOpen] = useState(false);
  const [savingTemplates, setSavingTemplates] = useState(false);
  const [templatesModalMsg, setTemplatesModalMsg] = useState('');
  const [copySetupSourceId, setCopySetupSourceId] = useState<number>(0);
  const [copySetupBusy, setCopySetupBusy] = useState(false);

  // New event modal & Tubelight template list
  const [newEventOpen, setNewEventOpen] = useState(false);
  const [newEventName, setNewEventName] = useState('SSO Hospital Event');
  const [newEventDate, setNewEventDate] = useState('2026-12-20');
  const [newEventStart, setNewEventStart] = useState('11:00');
  const [newEventEnd, setNewEventEnd] = useState('17:00');
  const [newEventVenue, setNewEventVenue] = useState('SSO Cancer Hospital');
  const [newEventAddress, setNewEventAddress] = useState('');
  const [newEventSheetInput, setNewEventSheetInput] = useState('');
  const [newEventCopyFromId, setNewEventCopyFromId] = useState<number>(0);
  const [newEventCopyArtwork, setNewEventCopyArtwork] = useState(true);
  const [newEventError, setNewEventError] = useState('');
  const [creatingEvent, setCreatingEvent] = useState(false);
  const [tlTemplates, setTlTemplates] = useState<
    Array<{
      name: string;
      language: string;
      status: string;
      category: string;
      bodyParamCount: number | null;
      headerFormat?: string;
    }>
  >([]);
  const [tlTemplatesLoading, setTlTemplatesLoading] = useState(false);
  const [tlTemplatesError, setTlTemplatesError] = useState('');
  const [tlTemplatesNotice, setTlTemplatesNotice] = useState('');

  // The page reloads its data in the background. That must never wipe what the organiser is typing:
  // only boxes the organiser has not touched follow the freshly loaded values.
  const lastLoadedEventRef = useRef<EventItem | null>(null);
  useEffect(() => {
    if (currentEvent) {
      const prevLoaded = lastLoadedEventRef.current;
      lastLoadedEventRef.current = currentEvent;
      if (prevLoaded && prevLoaded.id === currentEvent.id) {
        const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        const prevRec = prevLoaded as unknown as Record<string, unknown>;
        const nextRec = currentEvent as unknown as Record<string, unknown>;
        setSettingsForm((f) => {
          const form = f as unknown as Record<string, unknown>;
          let changed = false;
          const merged: Record<string, unknown> = { ...form };
          for (const key of Object.keys(nextRec)) {
            if (same(prevRec[key], nextRec[key])) continue;
            if (same(form[key], prevRec[key])) {
              merged[key] = nextRec[key];
              changed = true;
            }
          }
          return changed ? (merged as unknown as Partial<EventItem>) : f;
        });
        if (!same(prevLoaded.yesPhrases, currentEvent.yesPhrases)) {
          setYesPhrasesText((currentEvent.yesPhrases ?? []).join('\n'));
        }
        if (!same(prevLoaded.noPhrases, currentEvent.noPhrases)) {
          setNoPhrasesText((currentEvent.noPhrases ?? []).join('\n'));
        }
        if (prevLoaded.sheetId !== currentEvent.sheetId) setSheetUrlInput(currentEvent.sheetId ?? '');
        if (prevLoaded.sheetTab !== currentEvent.sheetTab) setSheetTabInput(currentEvent.sheetTab || 'qr_invite');
        return;
      }
      setSettingsForm(currentEvent);
      setYesPhrasesText((currentEvent.yesPhrases ?? []).join('\n'));
      setNoPhrasesText((currentEvent.noPhrases ?? []).join('\n'));
      setSheetUrlInput(currentEvent.sheetId ?? '');
      setSheetTabInput(currentEvent.sheetTab || 'qr_invite');
      if (currentEvent.appsScriptUrl) {
        setAdvancedBridgeOpen(true);
      }
      const fallbackOther = events.find((ev) => ev.id !== currentEvent.id)?.id ?? 0;
      setCopySetupSourceId(fallbackOther);
    }
  }, [currentEvent, events]);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 250);
    return () => window.clearTimeout(t);
  }, [search]);

  const loadGuests = useCallback(async (opts?: { silent?: boolean }) => {
    if (!currentEvent) return;
    const silent = Boolean(opts?.silent);
    if (!silent) {
      setLoadingGuests(true);
    }
    try {
      const qs = new URLSearchParams({
        search: debouncedSearch,
        filter,
        page: String(page),
        pageSize: String(pageSize),
      }).toString();
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests?${qs}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Unable to load guest list.');
      setGuests(data.guests);
      setCounts(data.counts);
      if (data.pagination) setPagination(data.pagination);
      setSentToday(data.sentToday);
      setRemainingDailyCap(data.remainingDailyCap);
      setNeedsAttention(data.needsAttention);
      setBatches(data.batches);
    } catch (err) {
      if (!silent) {
        setBannerError(err instanceof Error ? err.message : 'Unable to load guests.');
      }
    } finally {
      if (!silent) {
        setLoadingGuests(false);
      }
    }
  }, [currentEvent, debouncedSearch, filter, page, pageSize]);

  const loadWebhookStatus = useCallback(async () => {
    if (!currentEvent) return;
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/webhook-status`);
      if (res.ok) {
        const data = (await res.json()) as WebhookStatusSummary;
        setWebhookStatus(data);
      }
    } catch {
      // ignore transient poll error
    }
  }, [currentEvent]);

  useEffect(() => {
    if (guests.length > 0 && (!simGuestId || !guests.some((g) => g.id === simGuestId))) {
      setSimGuestId(guests[0].id);
    }
  }, [guests, simGuestId]);

  useEffect(() => {
    if (currentEvent && !showSetupWizard && navTab === 'flow') {
      void loadGuests();
      void loadWebhookStatus();
    }
  }, [currentEvent, showSetupWizard, navTab, loadGuests, loadWebhookStatus]);

  const isViewer = organiser.role === 'viewer';
  const isOwner = organiser.role === 'owner';

  const lastFirestoreBackupAtRef = useRef<number>(0);
  const hasRunningBatchForBackup = batches.some((b) => b.status === 'running');

  useEffect(() => {
    if (!hasRunningBatchForBackup) return;
    setNowTickMs(Date.now());
    const t = window.setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [hasRunningBatchForBackup]);

  const flushBackup = useCallback(
    (forceNotice = false) => {
      if (isViewer || !auth.currentUser?.emailVerified) return;
      lastFirestoreBackupAtRef.current = Date.now();
      if (forceNotice) setCloudSaveBusy(true);
      void backupSnapshotToFirestore(auth.currentUser)
        .then(async () => {
          await onReloadOrganiser({ silent: true });
          if (forceNotice) {
            const sum = getLastBackupSummary();
            setBannerNotice(
              sum
                ? `Saved to cloud: ${sum.events} event(s) and ${sum.guests} guest(s), at ${new Date(sum.at).toLocaleTimeString()}.`
                : 'Saved full workspace backup to cloud.',
            );
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.toLowerCase().includes('quota exceeded')) {
            setBannerError(
              'Daily Firestore free-tier backup quota reached. Your data stays on the server and backups will resume tomorrow.',
            );
          } else if (forceNotice || msg.includes('The app is showing an empty copy')) {
            // the empty-copy warning is shown even for the quiet automatic save, because the organiser must act on it
            setBannerError(msg.startsWith('NOTHING WAS SAVED') ? msg : `Cloud save failed - NOTHING WAS SAVED: ${msg}`);
          } else {
            console.warn('Firestore backup skipped:', err);
          }
          void onReloadOrganiser({ silent: true });
        })
        .finally(() => {
          if (forceNotice) setCloudSaveBusy(false);
        });
    },
    [isViewer, onReloadOrganiser],
  );

  // Loads the saved copy back into the app, for when the app is showing an empty or old copy
  const handleBringBackSavedCopy = async () => {
    const user = auth.currentUser;
    if (isViewer || !user) return;
    setBringBackBusy(true);
    setBannerError('');
    setBannerNotice('');
    try {
      const restored = await restoreFromFirestoreIfNeeded(user, { replacePristineDefault: true });
      await apiFetch('/api/organiser/cloud-restore-checked', {
        method: 'POST',
        body: JSON.stringify({ outcome: 'done' }),
      }).catch(() => {});
      await onReloadOrganiser({ silent: true });
      setBannerNotice(
        restored.restoredEvents > 0 || restored.restoredGuests > 0
          ? `Brought back your saved copy: ${restored.restoredEvents} event(s) and ${restored.restoredGuests} guest(s). Check your events and guests now.`
          : 'No saved copy was found to bring back. Nothing was changed.',
      );
    } catch (err) {
      setBannerError(`Could not bring back the saved copy: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBringBackBusy(false);
      setBringBackConfirm(false);
    }
  };
  // Poll when a batch is running, a pass is pending delivery, or silently every 10s so all signed-in organisers stay in sync
  const wasBatchRunningRef = useRef(false);
  useEffect(() => {
    const hasRunning = batches.some((b) => b.status === 'running');
    if (wasBatchRunningRef.current && !hasRunning) {
      // Batch just finished: push updates to Firestore & connected Google Sheet (for editors)
      flushBackup();
      if (!isViewer) {
        const token = getCachedSheetsAccessToken();
        const hasAppsScript = Boolean(currentEvent?.appsScriptUrl?.trim());
        if (currentEvent && ((currentEvent.sheetId.trim() && token) || hasAppsScript)) {
          const headers: Record<string, string> = {};
          if (token) headers['X-Google-Access-Token'] = token;
          void apiFetch(`/api/organiser/events/${currentEvent.id}/sheets/sync`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ autoEnableSync: true, ...(token ? { googleAccessToken: token } : {}) }),
          }).catch(() => {});
        }
      }
    }
    wasBatchRunningRef.current = hasRunning;

    if (!currentEvent || showSetupWizard) return;
    const intervalMs = hasRunning ? 2000 : 10000;
    const t = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (navTab === 'flow') {
        void loadGuests({ silent: true });
        void loadWebhookStatus();
      }
    }, intervalMs);

    const handleVisibilityRefresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void onReloadOrganiser({ silent: true });
        if (navTab === 'flow') {
          void loadGuests({ silent: true });
          void loadWebhookStatus();
        }
      }
    };
    window.addEventListener('focus', handleVisibilityRefresh);
    document.addEventListener('visibilitychange', handleVisibilityRefresh);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', handleVisibilityRefresh);
      document.removeEventListener('visibilitychange', handleVisibilityRefresh);
    };
  }, [batches, currentEvent, showSetupWizard, navTab, isViewer, loadGuests, loadWebhookStatus, flushBackup, onReloadOrganiser]);

  useEffect(() => {
    return onAuthStateChanged(auth, () => {
      setSheetsTokenReady(Boolean(getCachedSheetsAccessToken()));
    });
  }, []);

  // Debounced & throttled incremental backup to free-tier Firestore (batch-friendly at 20k+ scale).
  // Depends on the NUMBER of events, not the freshly loaded list itself: otherwise every save reloaded the
  // list, which started another save, in an endless loop every few seconds.
  const eventsCountForBackup = events.length;
  useEffect(() => {
    if (isViewer || eventsCountForBackup === 0 || !auth.currentUser?.emailVerified) return;
    const minIntervalMs = hasRunningBatchForBackup ? 25000 : 2000;
    const elapsed = Date.now() - lastFirestoreBackupAtRef.current;
    const delayMs = hasRunningBatchForBackup ? Math.max(4000, minIntervalMs - elapsed) : 1500;

    const timer = window.setTimeout(() => {
      flushBackup();
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [
    isViewer,
    eventsCountForBackup,
    currentEvent?.updatedAt,
    counts.total,
    counts.inviteSent,
    counts.saidYes,
    counts.qrSent,
    counts.reminder1Sent,
    counts.reminder2Sent,
    counts.reminder3Sent,
    counts.checkinMsgSent,
    counts.thankyouSent,
    counts.checkedIn,
    hasRunningBatchForBackup,
    flushBackup,
  ]);

  const loadDeliveryReport = useCallback(async () => {
    if (!currentEvent) return;
    const qs = new URLSearchParams({ kind: deliveryKindFilter, status: deliveryStatusFilter }).toString();
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/delivery-report?${qs}`);
    if (res.ok) {
      const data = await res.json();
      setDeliveryLogs(data.logs ?? []);
    }
  }, [currentEvent, deliveryKindFilter, deliveryStatusFilter]);

  const loadActivityLog = useCallback(async () => {
    if (!currentEvent) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/activity`);
    if (res.ok) {
      const data = await res.json();
      setActivityLogs(data.logs ?? []);
    }
  }, [currentEvent]);

  const loadAllowlist = useCallback(async () => {
    if (!isOwner) return;
    try {
      const res = await apiFetch('/api/organiser/allowlist');
      if (res.ok) {
        const data = await res.json();
        setAllowlistMembers(Array.isArray(data.members) ? data.members : []);
      }
    } catch {
      // ignore load error
    }
  }, [isOwner]);

  useEffect(() => {
    if (navTab === 'delivery') void loadDeliveryReport();
    if (navTab === 'activity') void loadActivityLog();
    if (navTab === 'settings' && isOwner) void loadAllowlist();
  }, [navTab, isOwner, loadDeliveryReport, loadActivityLog, loadAllowlist]);

  const handleAddAllowlistMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwner || !allowEmail.trim()) return;
    setAllowBusy(true);
    setAllowError('');
    setAllowNotice('');
    try {
      const res = await apiFetch('/api/organiser/allowlist', {
        method: 'POST',
        body: JSON.stringify({ email: allowEmail.trim(), role: allowRole }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not add team member.');
      if (Array.isArray(data.members)) setAllowlistMembers(data.members);
      else await loadAllowlist();
      setAllowEmail('');
      setAllowNotice(`Added ${data.member?.email || 'account'} as ${allowRole}.`);
      flushBackup();
    } catch (err) {
      setAllowError(err instanceof Error ? err.message : 'Could not add team member.');
    } finally {
      setAllowBusy(false);
    }
  };

  const handleChangeAllowlistRole = async (email: string, nextRole: 'organiser' | 'viewer') => {
    if (!isOwner) return;
    setAllowBusy(true);
    setAllowError('');
    setAllowNotice('');
    try {
      const res = await apiFetch(`/api/organiser/allowlist/${encodeURIComponent(email)}`, {
        method: 'PATCH',
        body: JSON.stringify({ email, role: nextRole }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not change role.');
      if (Array.isArray(data.members)) setAllowlistMembers(data.members);
      else await loadAllowlist();
      setAllowNotice(`Updated ${email} to ${nextRole}.`);
      flushBackup();
    } catch (err) {
      setAllowError(err instanceof Error ? err.message : 'Could not change role.');
    } finally {
      setAllowBusy(false);
    }
  };

  const handleRemoveAllowlistMember = async (email: string) => {
    if (!isOwner) return;
    setAllowBusy(true);
    setAllowError('');
    setAllowNotice('');
    try {
      const res = await apiFetch(`/api/organiser/allowlist/${encodeURIComponent(email)}`, {
        method: 'DELETE',
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not remove account.');
      if (Array.isArray(data.members)) setAllowlistMembers(data.members);
      else await loadAllowlist();
      setAllowNotice(`Removed ${email} from allowlist.`);
      flushBackup();
    } catch (err) {
      setAllowError(err instanceof Error ? err.message : 'Could not remove account.');
    } finally {
      setAllowBusy(false);
    }
  };

  const handleWriteEverythingToSheetNow = async () => {
    if (!currentEvent || isViewer) return;
    setSheetWriteAllBusy(true);
    try {
      const token = getCachedSheetsAccessToken();
      const headers: Record<string, string> = {};
      if (token) headers['X-Google-Access-Token'] = token;
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/sheets/write-all`, {
        method: 'POST',
        headers,
        body: JSON.stringify(token ? { googleAccessToken: token } : {}),
      });
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        throw new Error((typeof data.error === 'string' && data.error) || 'Could not write updates to Google Sheet.');
      }
      const queued = Number(data.queued ?? 0);
      const pending = Number(data.pendingCount ?? 0);
      setBannerNotice(
        pending === 0
          ? `Wrote all ${queued} guest record(s) to Google Sheet.`
          : `Queued ${queued} guest record(s); ${pending} change(s) still waiting for Google Sheets retry.`,
      );
      await onReloadOrganiser({ silent: true });
      await loadGuests({ silent: true });
      flushBackup();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Sheet write failed.');
    } finally {
      setSheetWriteAllBusy(false);
    }
  };

  const handleSendAttentionQr = async (replyId: number, targetEventId: number, guestId: number) => {
    if (!currentEvent || isViewer) return;
    setAttentionActionId(replyId);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/needs-attention/${replyId}/send-qr`, {
        method: 'POST',
        body: JSON.stringify({ targetEventId, guestId }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setBannerError(data.error || 'Could not send QR pass for that reply.');
      } else {
        setBannerNotice(`Sent QR pass for ${data.eventName || 'selected event'}.`);
      }
      await loadGuests();
      await onReloadOrganiser({ silent: true });
      flushBackup();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not send QR pass.');
    } finally {
      setAttentionActionId(null);
    }
  };

  const handleDismissAttentionReply = async (replyId: number) => {
    if (!currentEvent || isViewer) return;
    setAttentionActionId(replyId);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/needs-attention/${replyId}/dismiss`, {
        method: 'POST',
      });
      if (res.ok) {
        await loadGuests();
        flushBackup();
      }
    } finally {
      setAttentionActionId(null);
    }
  };

  const handleCopy = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(''), 2000);
  };

  const extractSheetIdClient = (raw: string): string => {
    const trimmed = raw.trim();
    const match = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    return match ? match[1] : trimmed;
  };

  const handleCreateNewEvent = () => {
    setNewEventName('');
    setNewEventDate(new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10));
    setNewEventStart(currentEvent?.startTime || '11:00');
    setNewEventEnd(currentEvent?.endTime || '17:00');
    setNewEventVenue(currentEvent?.venueName || 'SSO Cancer Hospital');
    setNewEventAddress(currentEvent?.venueAddress || '');
    setNewEventSheetInput('');
    setNewEventCopyFromId(currentEvent?.id ?? events[0]?.id ?? 0);
    setNewEventCopyArtwork(true);
    setNewEventError('');
    setNewEventOpen(true);
  };

  const handleConfirmCreateNewEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newEventName.trim()) return;
    setCreatingEvent(true);
    setNewEventError('');
    try {
      const parsedSheetId = extractSheetIdClient(newEventSheetInput);
      const res = await apiFetch('/api/organiser/events', {
        method: 'POST',
        body: JSON.stringify({
          name: newEventName.trim(),
          eventDate: newEventDate,
          startTime: newEventStart,
          endTime: newEventEnd,
          venueName: newEventVenue.trim() || 'SSO Cancer Hospital',
          venueAddress: newEventAddress.trim() || 'Mumbai',
          sheetId: parsedSheetId,
          sheetTab: 'qr_invite',
          copyFromEventId: newEventCopyFromId || undefined,
          copyArtwork: newEventCopyArtwork,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not create event.');
      if (data.event) {
        setNewEventOpen(false);
        await onReloadOrganiser();
        flushBackup();
        setSelectedEventId(data.event.id);
        setNavTab('flow');
        setFlowSection('guests');
        const reused = newEventCopyFromId > 0 ? ' with your saved Tubelight templates & pass design' : '';
        setBannerNotice(`Created "${data.event.name}"${reused}. Ready to connect a Google Sheet or add guests!`);
      }
    } catch (err) {
      setNewEventError(err instanceof Error ? err.message : 'Could not create event.');
    } finally {
      setCreatingEvent(false);
    }
  };

  const handleDuplicateEvent = async () => {
    if (!currentEvent) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/duplicate`, { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.event) {
      await onReloadOrganiser();
      flushBackup();
      setSelectedEventId(data.event.id);
      setBannerNotice(`Duplicated settings into "${data.event.name}".`);
    }
  };

  const openDeleteEventModal = (ev: EventItem) => {
    setDeletingEvent(ev);
    setDeleteEventTypedConfirm('');
    setDeleteEventError('');
  };

  const handleConfirmDeleteEvent = async () => {
    if (!deletingEvent || deleteEventTypedConfirm.trim().toUpperCase() !== 'DELETE') return;
    setDeletingEventBusy(true);
    setDeleteEventError('');
    try {
      const target = deletingEvent;
      const res = await apiFetch(`/api/organiser/events/${target.id}`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (!res.ok) {
        throw new Error((typeof data.error === 'string' && data.error) || 'Could not delete event.');
      }

      if (auth.currentUser?.emailVerified) {
        try {
          await deleteEventBackupFromFirestore(auth.currentUser, target.slug);
        } catch (fsErr) {
          console.warn('Firestore event backup cleanup skipped:', fsErr);
        }
      }

      const nextEv = events.find((e) => e.id !== target.id);
      setDeletingEvent(null);
      setDeleteEventTypedConfirm('');
      setGuests([]);
      setBatches([]);
      setSelectedGuestIds(new Set());
      setSelectedEventId(nextEv?.id ?? 0);
      setNavTab('flow');
      await onReloadOrganiser();
      setBannerNotice(`Deleted event "${target.name}" and its guest records.`);
    } catch (err) {
      setDeleteEventError(err instanceof Error ? err.message : 'Could not delete event.');
    } finally {
      setDeletingEventBusy(false);
    }
  };

  const handleCopySetupFromEvent = async (sourceEventId: number, includeArtwork = true) => {
    if (!currentEvent || !sourceEventId || sourceEventId === currentEvent.id) return;
    setCopySetupBusy(true);
    setTemplatesModalMsg('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/copy-setup`, {
        method: 'POST',
        body: JSON.stringify({ sourceEventId, includeArtwork }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not copy setup.');
      await onReloadOrganiser();
      flushBackup();
      const sourceName = events.find((e) => e.id === sourceEventId)?.name || 'selected event';
      const msg = `Copied Tubelight templates${includeArtwork ? ' & pass design' : ''} from "${sourceName}".`;
      setTemplatesModalMsg(msg);
      setSettingsMsg(msg);
      setBannerNotice(msg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Copy failed.';
      setTemplatesModalMsg(msg);
      setBannerError(msg);
    } finally {
      setCopySetupBusy(false);
    }
  };

  const handleLoadTubelightTemplates = async () => {
    setTlTemplatesLoading(true);
    setTlTemplatesError('');
    setTlTemplatesNotice('');
    try {
      const res = await apiFetch('/api/organiser/settings/tubelight/templates');
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || 'Could not load templates from Tubelight.');
      }
      const loaded = (data.templates ?? []) as Array<{
        name: string;
        language: string;
        status: string;
        category: string;
        bodyParamCount: number | null;
        headerFormat?: string;
      }>;
      setTlTemplates(loaded);

      const detectMode = (
        tplName: string | undefined,
        lang: string | undefined,
        allowNote = false,
      ): TemplateBodyVars | null => {
        const target = (tplName ?? '').trim().toLowerCase();
        if (!target) return null;
        const targetLang = (lang ?? 'en').trim().toLowerCase();
        const match =
          loaded.find((t) => t.name.toLowerCase() === target && t.language.toLowerCase() === targetLang) ??
          loaded.find((t) => t.name.toLowerCase() === target);
        if (!match || match.bodyParamCount === null) return null;
        if (allowNote && match.bodyParamCount >= 2) return 'guest_name_and_note';
        return match.bodyParamCount === 0 ? 'none' : 'guest_name';
      };

      let autoDetectedCount = 0;
      setSettingsForm((f) => {
        const next = { ...f };
        const invMode = detectMode(f.templateInvite, f.templateLanguage);
        const personalInvMode = detectMode(f.templateInvitePersonal, f.templateLanguage, true);
        const passMode = detectMode(f.templatePass, f.templateLanguage);
        const remMode = detectMode(f.templateReminder, f.templateLanguage);
        const rem2Mode = detectMode(f.templateReminder2, f.templateLanguage);
        const rem3Mode = detectMode(f.templateReminder3, f.templateLanguage);
        const checkinMode = detectMode(f.templateCheckin, f.templateLanguage);
        const tyMode = detectMode(f.templateThankyou, f.templateLanguage);
        if (invMode !== null) {
          next.templateInviteBodyVars = invMode;
          autoDetectedCount++;
        }
        if (personalInvMode !== null) {
          next.templateInvitePersonalBodyVars = personalInvMode;
          autoDetectedCount++;
        }
        if (passMode !== null) {
          next.templatePassBodyVars = passMode;
          autoDetectedCount++;
        }
        if (remMode !== null) {
          next.templateReminderBodyVars = remMode;
          autoDetectedCount++;
        }
        if (rem2Mode !== null) {
          next.templateReminder2BodyVars = rem2Mode;
          autoDetectedCount++;
        }
        if (rem3Mode !== null) {
          next.templateReminder3BodyVars = rem3Mode;
          autoDetectedCount++;
        }
        if (checkinMode !== null) {
          next.templateCheckinBodyVars = checkinMode;
          autoDetectedCount++;
        }
        if (tyMode !== null) {
          next.templateThankyouBodyVars = tyMode;
          autoDetectedCount++;
        }
        return next;
      });

      if (autoDetectedCount > 0) {
        setTlTemplatesNotice(
          `Loaded ${loaded.length} template(s) and auto-detected Guest Name variables for ${autoDetectedCount} stage(s). Click Save when ready.`,
        );
      } else {
        setTlTemplatesNotice(`Loaded ${loaded.length} template(s) from Tubelight. Click a role button beside any template to assign it.`);
      }
    } catch (err) {
      setTlTemplatesError(err instanceof Error ? err.message : 'Unable to fetch templates.');
    } finally {
      setTlTemplatesLoading(false);
    }
  };

  const handleSaveQuickTemplates = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!currentEvent) return;
    setSavingTemplates(true);
    setTemplatesModalMsg('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          templateInvite: settingsForm.templateInvite ?? '',
          templateInviteBodyVars: settingsForm.templateInviteBodyVars ?? 'none',
          templateInvitePersonal: settingsForm.templateInvitePersonal ?? '',
          templateInvitePersonalBodyVars: settingsForm.templateInvitePersonalBodyVars ?? 'guest_name',
          templatePass: settingsForm.templatePass ?? '',
          templatePassBodyVars: settingsForm.templatePassBodyVars ?? 'guest_name',
          templateReminder: settingsForm.templateReminder ?? '',
          templateReminderBodyVars: settingsForm.templateReminderBodyVars ?? 'guest_name',
          templateReminder2: settingsForm.templateReminder2 ?? '',
          templateReminder2BodyVars: settingsForm.templateReminder2BodyVars ?? 'guest_name',
          templateReminder3: settingsForm.templateReminder3 ?? '',
          templateReminder3BodyVars: settingsForm.templateReminder3BodyVars ?? 'guest_name',
          templateCheckin: settingsForm.templateCheckin ?? '',
          templateCheckinBodyVars: settingsForm.templateCheckinBodyVars ?? 'guest_name',
          sendOnCheckin: Boolean(settingsForm.sendOnCheckin),
          templateThankyou: settingsForm.templateThankyou ?? '',
          templateThankyouBodyVars: settingsForm.templateThankyouBodyVars ?? 'guest_name',
          templateLanguage: settingsForm.templateLanguage ?? 'en',
          qrOnYes: Boolean(settingsForm.qrOnYes),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save templates.');
      await onReloadOrganiser();
      flushBackup();
      setTemplatesModalMsg('All WhatsApp message templates saved.');
      setBannerNotice('Updated WhatsApp message templates.');
    } catch (err) {
      setTemplatesModalMsg(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setSavingTemplates(false);
    }
  };

  const handleAddSingleGuest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent) return;
    setAddingGuest(true);
    setAddError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests`, {
        method: 'POST',
        body: JSON.stringify({ name: addName, phone: addPhone, remarks: addRemarks }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not add guest.');
      setAddName('');
      setAddPhone('');
      setAddRemarks('');
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Unable to add guest.');
    } finally {
      setAddingGuest(false);
    }
  };

  const handlePreviewPaste = async () => {
    if (!currentEvent) return;
    setImportBusy(true);
    setImportError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/preview-import`, {
        method: 'POST',
        body: JSON.stringify({ text: pasteText }),
      });
      const data = (await res.json()) as PreviewImportResult & { error?: string };
      if (!res.ok) throw new Error(data.error || 'Preview failed.');
      setImportFile(null);
      setImportSheetName('');
      setImportApplyStatuses(true);
      setImportUpdateExisting(Boolean(data.duplicateRows?.some((d) => d.hasUpdatableStatuses)));
      setImportPreview(data);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Preview failed.');
    } finally {
      setImportBusy(false);
    }
  };

  const handlePreviewFile = async (file: File | undefined, preferredSheet?: string) => {
    if (!file || !currentEvent) return;
    setImportBusy(true);
    setImportError('');
    try {
      const form = new FormData();
      form.append('file', file);
      if (preferredSheet?.trim()) {
        form.append('sheetName', preferredSheet.trim());
      }
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/preview-import`, {
        method: 'POST',
        body: form,
      });
      const data = (await res.json()) as PreviewImportResult & { error?: string };
      if (!res.ok) throw new Error(data.error || 'File preview failed.');
      setImportFile(file);
      setImportSheetName(data.sheetName || '');
      setImportApplyStatuses(true);
      setImportUpdateExisting(Boolean(data.duplicateRows?.some((d) => d.hasUpdatableStatuses)));
      setImportPreview(data);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'File preview failed.');
    } finally {
      setImportBusy(false);
    }
  };

  const handleCommitImport = async () => {
    if (!currentEvent || !importPreview) return;
    setImportBusy(true);
    setImportError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/commit-import`, {
        method: 'POST',
        body: JSON.stringify({
          rows: importPreview.newRows,
          duplicateRows: importUpdateExisting ? importPreview.duplicateRows : [],
          invalidRows: importPreview.invalidRows,
          markAsInvited: importMarkAsInvited,
          applyImportedStatuses: importApplyStatuses,
          updateExisting: importUpdateExisting,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Import failed.');
      setImportOpen(false);
      setImportPreview(null);
      setImportFile(null);
      setImportSheetName('');
      setImportMarkAsInvited(false);
      setPasteText('');
      const updatedCount = Number(data.updated ?? 0);
      setBannerNotice(
        data.markAsInvited
          ? `Added ${data.added} guest(s)${updatedCount > 0 ? ` and synced ${updatedCount} existing guest(s)` : ''} (marked already invited; zero WhatsApp messages sent).`
          : `Added ${data.added} guest(s)${updatedCount > 0 ? ` and synced ${updatedCount} existing guest(s) with imported QR/RSVP statuses` : ' to the list'}.`,
      );
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Commit failed.');
    } finally {
      setImportBusy(false);
    }
  };

  const executeLegacyImport = async (preferredSheet?: string) => {
    if (!currentEvent) return;
    if (!legacyCsvFile && !legacyCsvText.trim()) {
      setLegacyImportError('Please select the CSV or Excel file from the previous tool or paste its CSV content.');
      return;
    }
    setLegacyImportBusy(true);
    setLegacyImportError('');
    try {
      let res: Response;
      if (legacyCsvFile) {
        const form = new FormData();
        form.append('file', legacyCsvFile);
        if (preferredSheet?.trim()) {
          form.append('sheetName', preferredSheet.trim());
        }
        if (legacyPassIdSecret.trim()) {
          form.append('passIdSecret', legacyPassIdSecret.trim());
        }
        if (legacyAssumeAllInvited) {
          form.append('assumeAllInvited', 'true');
        }
        res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/import-previous`, {
          method: 'POST',
          body: form,
        });
      } else {
        res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/import-previous`, {
          method: 'POST',
          body: JSON.stringify({
            csvText: legacyCsvText,
            passIdSecret: legacyPassIdSecret.trim() || undefined,
            assumeAllInvited: legacyAssumeAllInvited,
          }),
        });
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Import from previous tool failed.');
      setLegacySheetName(data.sheetName || '');
      setLegacyImportResult(data as LegacyImportResult);
      const s = (data as LegacyImportResult).summary;
      setBannerNotice(
        `Previous-tool import complete for ${data.eventName}${data.sheetName ? ` (${data.sheetName})` : ''}: ${s.imported} imported, ${s.updated} updated, ${s.saidYes} Yes, ${s.qrPassesSent} QR passes sent (${s.passIdMatched}/${s.passIdTotal} Pass IDs matched).`,
      );
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      setLegacyImportError(err instanceof Error ? err.message : 'Import from previous tool failed.');
    } finally {
      setLegacyImportBusy(false);
    }
  };

  const handleRunLegacyImport = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeLegacyImport(legacySheetName);
  };

  const handleConfirmMarkInvited = async () => {
    if (!currentEvent || !markInvitedModal) return;
    setMarkingInvitedBusy(true);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/mark-invited`, {
        method: 'POST',
        body: JSON.stringify({
          scope: markInvitedModal.scope,
          guestIds: markInvitedModal.guestIds,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not update invite status.');
      setMarkInvitedModal(null);
      if (markInvitedModal.scope === 'selected') {
        setSelectedGuestIds(new Set());
      }
      setBannerNotice(
        `Marked ${Number(data.updatedCount ?? 0).toLocaleString()} guest(s) as already invited (history-only, zero WhatsApp messages sent).`,
      );
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not update invite status.');
    } finally {
      setMarkingInvitedBusy(false);
    }
  };

  const openPersonalInviteModal = (preselectedGuests?: GuestItem[]) => {
    if (!currentEvent) return;
    const initial = preselectedGuests && preselectedGuests.length > 0 ? preselectedGuests : [];
    const regularInvite = (currentEvent.templateInvite || '').trim();
    const rawSavedPersonal = (currentEvent.templateInvitePersonal || '').trim();
    const savedMatchedRegular =
      Boolean(regularInvite) && rawSavedPersonal.toLowerCase() === regularInvite.toLowerCase();
    const initialTpl = savedMatchedRegular ? '' : rawSavedPersonal;
    const matchedTpl = initialTpl
      ? tlTemplates.find((t) => t.name.toLowerCase() === initialTpl.toLowerCase())
      : undefined;
    const initialBodyVars: TemplateBodyVars =
      matchedTpl?.bodyParamCount === 0
        ? 'none'
        : matchedTpl?.bodyParamCount != null && matchedTpl.bodyParamCount >= 2
          ? 'guest_name_and_note'
          : matchedTpl?.bodyParamCount === 1
            ? 'guest_name'
            : initialTpl
              ? (currentEvent.templateInvitePersonalBodyVars || 'guest_name')
              : 'guest_name';
    const initialHeaderMode: PersonalInviteHeaderMode =
      matchedTpl && (matchedTpl.headerFormat === 'NONE' || matchedTpl.headerFormat === 'TEXT')
        ? 'no_image'
        : currentEvent.hasUploadedPersonalInviteImage
          ? 'custom_upload'
          : matchedTpl?.headerFormat === 'IMAGE'
            ? 'custom_upload'
            : 'no_image';
    setPiSelectedGuests(initial);
    setPiSearch('');
    setPiSearchResults(guests.slice(0, 25));
    setPiTemplateName(initialTpl);
    setPiLanguage(matchedTpl?.language || currentEvent.templateLanguage || 'en');
    setPiBodyVarsMode(initialBodyVars);
    setPiPersonalNote('');
    setPiHeaderMode(initialHeaderMode);
    setPiCustomHeaderUrl('');
    setPiConfirmRegularTemplate(false);
    setPiClearedCommonDefault(savedMatchedRegular ? rawSavedPersonal : '');
    setPiUploadBusy(false);
    setPiUploadError('');
    setPiUploadedImageReady(Boolean(currentEvent.hasUploadedPersonalInviteImage));
    setPiUploadedImageVersion(currentEvent.updatedAt || '');
    setPiSaveDefault(false);
    setPiAutoTriggerQr(false);
    setPiCsvBusy(false);
    setPiCsvSummary(null);
    setPiTestFeedback(null);
    setPiError('');
    setPiResult(null);
    setPiAddName('');
    setPiAddPhone('');
    setPiAddRemarks('');
    setPersonalInviteOpen(true);
    if (organiser.tubelightConfigured && tlTemplates.length === 0 && !tlTemplatesLoading) {
      void handleLoadTubelightTemplates();
    }
  };

  useEffect(() => {
    if (!personalInviteOpen || !piTemplateName.trim() || tlTemplates.length === 0) return;
    const matched = tlTemplates.find((t) => t.name.toLowerCase() === piTemplateName.trim().toLowerCase());
    if (!matched) return;
    setPiLanguage(matched.language || 'en');
    if (matched.bodyParamCount === 0) {
      setPiBodyVarsMode('none');
    } else if (matched.bodyParamCount === 1) {
      setPiBodyVarsMode('guest_name');
    } else if (matched.bodyParamCount != null && matched.bodyParamCount >= 2) {
      setPiBodyVarsMode('guest_name_and_note');
    }
    if (matched.headerFormat === 'NONE' || matched.headerFormat === 'TEXT') {
      setPiHeaderMode('no_image');
    } else if (matched.headerFormat === 'IMAGE') {
      // A template with a picture at the top must be sent with a picture, or WhatsApp drops it.
      setPiHeaderMode((prev) => (prev === 'no_image' ? 'custom_upload' : prev));
    }
  }, [personalInviteOpen, piTemplateName, tlTemplates]);

  useEffect(() => {
    if (!personalInviteOpen || !currentEvent) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setPiSearchLoading(true);
      try {
        const res = await apiFetch(
          `/api/organiser/events/${currentEvent.id}/guests?search=${encodeURIComponent(piSearch.trim())}&page=1&pageSize=25`,
        );
        if (!res.ok) return;
        const data = (await res.json()) as { guests?: GuestItem[] };
        if (!cancelled) {
          setPiSearchResults(Array.isArray(data.guests) ? data.guests : []);
        }
      } finally {
        if (!cancelled) setPiSearchLoading(false);
      }
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [personalInviteOpen, piSearch, currentEvent]);

  const togglePersonalInviteGuest = (guest: GuestItem) => {
    setPiSelectedGuests((prev) =>
      prev.some((g) => g.id === guest.id) ? prev.filter((g) => g.id !== guest.id) : [...prev, guest],
    );
  };

  const handlePersonalInviteAddGuest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent) return;
    setPiAddBusy(true);
    setPiError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests`, {
        method: 'POST',
        body: JSON.stringify({ name: piAddName, phone: piAddPhone, remarks: piAddRemarks }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not add guest.');
      const created = data.guest as GuestItem | undefined;
      if (created) {
        setPiSelectedGuests((prev) => (prev.some((g) => g.id === created.id) ? prev : [created, ...prev]));
        setPiSearchResults((prev) => (prev.some((g) => g.id === created.id) ? prev : [created, ...prev]));
      }
      setPiAddName('');
      setPiAddPhone('');
      setPiAddRemarks('');
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      setPiError(err instanceof Error ? err.message : 'Unable to add guest.');
    } finally {
      setPiAddBusy(false);
    }
  };

  const handlePersonalInviteCsvUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !currentEvent) return;
    setPiCsvBusy(true);
    setPiError('');
    setPiCsvSummary(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/personalised-invite/import-csv`, {
        method: 'POST',
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not read CSV/Excel file.');
      const importedGuests = Array.isArray(data.guests) ? (data.guests as GuestItem[]) : [];
      setPiSelectedGuests((prev) => {
        const byId = new Map<number, GuestItem>();
        prev.forEach((g) => byId.set(g.id, g));
        importedGuests.forEach((g) => byId.set(g.id, g));
        return Array.from(byId.values());
      });
      setPiCsvSummary({
        loadedCount: importedGuests.length,
        addedCount: Number(data.addedCount ?? 0),
        matchedExistingCount: Number(data.matchedExistingCount ?? 0),
        invalidCount: Array.isArray(data.invalidRows) ? data.invalidRows.length : 0,
      });
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      setPiError(err instanceof Error ? err.message : 'Unable to import CSV.');
    } finally {
      setPiCsvBusy(false);
    }
  };

  const handleUploadPersonalInviteImage = async (file: File) => {
    if (!currentEvent) return;
    setPiUploadBusy(true);
    setPiUploadError('');
    setPiError('');
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/personal-invite-image`, {
        method: 'POST',
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not upload personalised image.');
      setPiUploadedImageReady(true);
      setPiUploadedImageVersion(String(data.event?.updatedAt || Date.now()));
      setPiHeaderMode('custom_upload');
      await onReloadOrganiser();
    } catch (err) {
      setPiUploadError(err instanceof Error ? err.message : 'Could not upload personalised image.');
    } finally {
      setPiUploadBusy(false);
    }
  };

  const handleRemovePersonalInviteImage = async () => {
    if (!currentEvent) return;
    setPiUploadBusy(true);
    setPiUploadError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/personal-invite-image`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not remove personalised image.');
      setPiUploadedImageReady(false);
      setPiUploadedImageVersion('');
      await onReloadOrganiser();
    } catch (err) {
      setPiUploadError(err instanceof Error ? err.message : 'Could not remove personalised image.');
    } finally {
      setPiUploadBusy(false);
    }
  };

  const handlePersonalInviteTestSend = async () => {
    if (!currentEvent) return;
    setPiTestFeedback(null);
    setPiError('');
    const chosenTpl = piTemplateName.trim();
    if (!chosenTpl) {
      setPiTestFeedback({ ok: false, text: 'Choose or enter your personalised template name first.' });
      return;
    }
    const regularInviteLower = (currentEvent.templateInvite || '').trim().toLowerCase();
    if (regularInviteLower && chosenTpl.toLowerCase() === regularInviteLower && !piConfirmRegularTemplate) {
      setPiTestFeedback({
        ok: false,
        text: `"${chosenTpl}" is your regular common invite template. Select your personalised template above or tick confirmation.`,
      });
      return;
    }
    const phone = piTestPhone.trim() || testPhones.invite.trim();
    if (!phone) {
      setPiTestFeedback({ ok: false, text: 'Enter a 10-digit WhatsApp test number first.' });
      return;
    }
    if (piHeaderMode === 'custom_upload' && !(piUploadedImageReady || currentEvent.hasUploadedPersonalInviteImage)) {
      setPiTestFeedback({ ok: false, text: 'Upload a personalised PNG or JPEG image first, or switch header option.' });
      return;
    }
    if (piHeaderMode === 'custom_url' && !/^https?:\/\//i.test(piCustomHeaderUrl.trim())) {
      setPiTestFeedback({ ok: false, text: 'Enter a valid https:// custom header image URL first.' });
      return;
    }
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/test-template`, {
        method: 'POST',
        body: JSON.stringify({
          kind: 'invite_personal',
          phone,
          sampleName: piSelectedGuests[0]?.name || 'Dr. Ananya Deshmukh',
          templateName: chosenTpl,
          confirmRegularTemplate: piConfirmRegularTemplate,
          templateLanguage: piLanguage.trim() || 'en',
          bodyVarsMode: piBodyVarsMode,
          personalNote: piPersonalNote,
          headerMode: piHeaderMode,
          customHeaderImageUrl: piCustomHeaderUrl.trim(),
        }),
      });
      const data = await res.json();
      setPiTestFeedback({ ok: Boolean(data.ok), text: data.message || data.error || 'Test finished.' });
    } catch (err) {
      setPiTestFeedback({ ok: false, text: err instanceof Error ? err.message : 'Test send failed.' });
    }
  };

  const handleSendPersonalisedInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent) return;
    setPiBusy(true);
    setPiError('');
    setBannerError('');
    setPiResult(null);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/send-personalised-invite`, {
        method: 'POST',
        body: JSON.stringify({
          guestIds: piSelectedGuests.map((g) => g.id),
          templateName: piTemplateName.trim(),
          confirmRegularTemplate: piConfirmRegularTemplate,
          approvedTemplateNames: tlTemplates.map((t) => t.name),
          templateLanguage: piLanguage.trim() || 'en',
          bodyVarsMode: piBodyVarsMode,
          personalNote: piPersonalNote,
          headerMode: piHeaderMode,
          customHeaderImageUrl: piCustomHeaderUrl.trim(),
          autoTriggerQr: piHeaderMode !== 'guest_qr_pass' && piAutoTriggerQr,
          saveAsEventDefault: piSaveDefault,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const reason = data.error || 'Could not send personalised invites.';
        setPiError(reason);
        setBannerError(reason);
        await loadActivityLog();
        return;
      }
      setPiResult({
        mode: data.mode === 'batch' ? 'batch' : 'immediate',
        batchId: typeof data.batchId === 'number' ? data.batchId : undefined,
        totalCount: Number(data.totalCount ?? piSelectedGuests.length),
        sentCount: data.sentCount,
        failedCount: data.failedCount,
        qrSentCount: data.qrSentCount,
        qrFailedCount: data.qrFailedCount,
        errors: Array.isArray(data.errors)
          ? data.errors.map((item: unknown) =>
              typeof item === 'string'
                ? item
                : `${(item as { name?: string }).name ?? 'Guest'}: ${(item as { error?: string }).error ?? 'Send failed'}`,
            )
          : undefined,
      });
      if (piSaveDefault) {
        await onReloadOrganiser();
      }
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
      const qrNotice =
        data.mode === 'batch'
          ? data.autoTriggerQr
            ? ' with auto-QR'
            : ''
          : Number(data.qrSentCount ?? 0) > 0
            ? `, ${data.qrSentCount} QR pass(es) auto-triggered`
            : '';
      if (data.mode !== 'batch' && Number(data.sentCount ?? 0) === 0 && Number(data.failedCount ?? 0) > 0) {
        const firstErr = Array.isArray(data.errors) && data.errors[0]?.error ? ` (${data.errors[0].error})` : '';
        const errMsg = `Personalised invite (${piTemplateName.trim()}) was NOT sent (${data.failedCount} failed)${firstErr}.`;
        setPiError(errMsg);
        setBannerError(errMsg);
      } else if (data.practiceMode) {
        setBannerError(
          `PRACTICE MODE: no real messages are being sent. Simulated ${data.sentCount ?? data.totalCount} personalised invite(s) (${piTemplateName.trim()}).`,
        );
      } else {
        setBannerNotice(
          data.mode === 'batch'
            ? `Queued personalised invite batch (${piTemplateName.trim()}${qrNotice}) for ${data.totalCount} guest(s).`
            : `Personalised invite (${piTemplateName.trim()}): ${data.sentCount} sent${qrNotice}${data.failedCount ? `, ${data.failedCount} failed` : ''}. Saved to Google Sheet & ready for door scanner.`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Personalised invite failed.';
      setPiError(msg);
      setBannerError(msg);
    } finally {
      setPiBusy(false);
    }
  };

  const handleSaveGuestEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent || !editingGuest) return;
    setSavingEdit(true);
    setEditError('');
    const passWasSent = ['sent', 'delivered', 'read', 'practice'].includes(editingGuest.passStatus);
    const identityChanged =
      editName.trim().toLowerCase() !== editingGuest.name.trim().toLowerCase() ||
      editPhone.replace(/\D/g, '') !== editingGuest.phone;

    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/${editingGuest.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: editName,
          phone: editPhone,
          remarks: editRemarks,
          sendNewPassNow: passWasSent && identityChanged && editSendNewPass,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not update guest.');
      setEditingGuest(null);
      await loadGuests();
      flushBackup();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Update failed.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmDeleteGuest = async () => {
    if (!currentEvent || !deletingGuest || deleteTypedConfirm.trim().toUpperCase() !== 'DELETE') return;
    setDeletingBusy(true);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/${deletingGuest.id}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        setDeletingGuest(null);
        setDeleteTypedConfirm('');
        await loadGuests();
        flushBackup();
      }
    } finally {
      setDeletingBusy(false);
    }
  };

  const handleConfirmDeleteAllGuests = async () => {
    if (!currentEvent || deleteAllTypedConfirm.trim().toUpperCase() !== 'DELETE') return;
    setDeletingAllBusy(true);
    setDeleteAllError('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not delete all guests.');
      setDeleteAllOpen(false);
      setDeleteAllTypedConfirm('');
      setSelectedGuestIds(new Set());
      setPage(1);
      setBannerNotice(
        `Deleted all ${Number(data.deletedCount ?? 0).toLocaleString()} person(s) from the list.`,
      );
      await loadGuests();
      flushBackup();
    } catch (err) {
      setDeleteAllError(err instanceof Error ? err.message : 'Could not delete all guests.');
    } finally {
      setDeletingAllBusy(false);
    }
  };

  const silentSheetMirror = async () => {
    if (!currentEvent) return;
    const token = getCachedSheetsAccessToken();
    const hasAppsScript = Boolean(currentEvent.appsScriptUrl?.trim());
    if ((!currentEvent.sheetId.trim() || !token) && !hasAppsScript) return;
    try {
      const headers: Record<string, string> = {};
      if (token) headers['X-Google-Access-Token'] = token;
      await apiFetch(`/api/organiser/events/${currentEvent.id}/sheets/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ autoEnableSync: true, ...(token ? { googleAccessToken: token } : {}) }),
      });
    } catch {
      // Non-fatal background mirror
    }
  };

  const handleManualCheckIn = async (guest: GuestItem) => {
    if (!currentEvent) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/${guest.id}/checkin`, {
      method: 'POST',
      body: JSON.stringify({ checkedInBy: `Organiser (${organiser.email})` }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBannerError(data.error || `Could not check in ${guest.name}.`);
      return;
    }
    if (data.outcome === 'already_checked_in') {
      setBannerNotice(`${guest.name} is already checked in (${data.guest?.checkedInIst || ''}).`);
    } else {
      setBannerNotice(`Checked in ${guest.name} (${guest.passId}).`);
    }
    await loadGuests();
    flushBackup();
    void silentSheetMirror();
  };

  const handleUndoCheckIn = async (guest: GuestItem) => {
    if (!currentEvent) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/${guest.id}/undo-checkin`, {
      method: 'POST',
    });
    if (res.ok) {
      setBannerNotice(`Undid door check-in for ${guest.name}.`);
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    }
  };

  const handleSingleSend = async (guest: GuestItem, kind: SendKind) => {
    if (!currentEvent) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/guests/${guest.id}/send`, {
      method: 'POST',
      body: JSON.stringify({ kind }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      setBannerError(data.error || `Failed to send ${kind} to ${guest.name}.`);
    } else {
      setBannerNotice(`Sent ${kind === 'reminder_4' ? 'Reminder + QR' : kind.replace('_', ' ')} to ${guest.name}.`);
    }
    await loadGuests();
    flushBackup();
    void silentSheetMirror();
  };

  const handleOpenBridgeScript = async () => {
    if (!currentEvent) return;
    setBridgeModalOpen(true);
    setBridgeLoading(true);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/bridge-script`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to generate Apps Script code.');
      setBridgeData(data);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not load Apps Script bridge.');
      setBridgeModalOpen(false);
    } finally {
      setBridgeLoading(false);
    }
  };

  const handleRotateBridgeToken = async () => {
    if (!currentEvent) return;
    setBridgeLoading(true);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/bridge/rotate-token`, {
        method: 'POST',
      });
      if (res.ok) {
        await onReloadOrganiser();
        const scriptRes = await apiFetch(`/api/organiser/events/${currentEvent.id}/bridge-script`);
        if (scriptRes.ok) setBridgeData(await scriptRes.json());
        setBannerNotice('Bridge secret token rotated. Update the BRIDGE_TOKEN Script Property in Apps Script.');
      }
    } finally {
      setBridgeLoading(false);
    }
  };

  const handleSimulateReplyDirect = async (guest: GuestItem, intent: 'yes' | 'no') => {
    if (!currentEvent) return;
    setSimBusy(true);
    setSimFeedback(null);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/simulate-reply`, {
        method: 'POST',
        body: JSON.stringify({ guestId: guest.id, intent }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Simulation failed.');
      const text = data.outcome?.actionSummary || 'Simulated reply processed.';
      setSimFeedback({ ok: Boolean(data.ok), text });
      if (!data.ok) setBannerError(text);
      else setBannerNotice(text);
      await loadGuests();
      flushBackup();
      void silentSheetMirror();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Simulation failed.';
      setSimFeedback({ ok: false, text: msg });
      setBannerError(msg);
    } finally {
      setSimBusy(false);
    }
  };

  const handleTestOwnWebhook = async (guest: GuestItem, intent: 'yes' | 'no') => {
    if (!currentEvent) return;
    setSimBusy(true);
    setSimFeedback(null);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/test-webhook-call`, {
        method: 'POST',
        body: JSON.stringify({ guestId: guest.id, intent }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Webhook test call failed.');
      setSimFeedback({ ok: Boolean(data.ok), text: data.message });
      setBannerNotice(data.message);
      await loadGuests();
      await loadWebhookStatus();
      flushBackup();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Webhook test call failed.';
      setSimFeedback({ ok: false, text: msg });
      setBannerError(msg);
    } finally {
      setSimBusy(false);
    }
  };

  const handleConfirmPassAction = async () => {
    if (!currentEvent || !passConfirmAction) return;
    const action = passConfirmAction;
    setPassConfirmAction(null);
    if (action.mode === 'simulate_reply') {
      await handleSimulateReplyDirect(action.guest, action.intent ?? 'yes');
    } else if (action.mode === 'test_webhook') {
      await handleTestOwnWebhook(action.guest, action.intent ?? 'yes');
    } else if (action.mode === 'mark_yes_send_qr') {
      setSimBusy(true);
      try {
        const res = await apiFetch(
          `/api/organiser/events/${currentEvent.id}/guests/${action.guest.id}/mark-yes-send-qr`,
          { method: 'POST' },
        );
        const data = await res.json();
        const msg = data.outcome?.actionSummary || data.error || 'Done.';
        if (!res.ok || !data.ok) setBannerError(msg);
        else setBannerNotice(msg);
        await loadGuests();
        flushBackup();
        void silentSheetMirror();
      } finally {
        setSimBusy(false);
      }
    } else if (action.mode === 'resend_qr') {
      await handleSingleSend(action.guest, 'pass');
    } else if (action.mode === 'reminder_qr') {
      await handleSingleSend(action.guest, 'reminder_4');
    }
  };

  const handleStartBatch = async () => {
    if (!currentEvent || !bulkConfirm) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/batches`, {
      method: 'POST',
      body: JSON.stringify({
        kind: bulkConfirm.kind,
        scope: bulkConfirm.scope,
        audience: bulkConfirm.audience,
        guestIds: bulkConfirm.guestIds,
      }),
    });
    const data = await res.json();
    setBulkConfirm(null);
    if (!res.ok) {
      setBannerError(data.error || 'Could not start bulk send.');
    } else {
      setBannerNotice(`Started background send for ${data.totalCount} guest(s).`);
      await loadGuests();
    }
  };

  const handleBatchControl = async (batchId: number, action: 'stop' | 'resume') => {
    if (!currentEvent) return;
    await apiFetch(`/api/organiser/events/${currentEvent.id}/batches/${batchId}/${action}`, { method: 'POST' });
    await loadGuests();
  };

  const handleSendTestTemplate = async (kind: 'invite' | 'pass' | 'reminder' | 'reminder_2' | 'reminder_3' | 'checkin_msg' | 'thankyou') => {
    if (!currentEvent) return;
    setTestFeedback(null);
    const phone = testPhones[kind] || testPhones.reminder || testPhones.invite;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/test-template`, {
      method: 'POST',
      body: JSON.stringify({
        kind,
        phone,
        sampleName: 'Dr. Ananya Deshmukh',
        // test the name that is in the box right now, even if Save has not been pressed yet
        templateName: String(
          (kind === 'invite'
            ? settingsForm.templateInvite
            : kind === 'pass'
              ? settingsForm.templatePass
              : kind === 'reminder'
                ? settingsForm.templateReminder
                : kind === 'reminder_2'
                  ? settingsForm.templateReminder2
                  : kind === 'reminder_3'
                    ? settingsForm.templateReminder3
                    : kind === 'checkin_msg'
                      ? settingsForm.templateCheckin
                      : settingsForm.templateThankyou) ?? '',
        ).trim(),
      }),
    });
    const data = await res.json();
    setTestFeedback({ kind, ok: Boolean(data.ok), text: data.message || data.error || 'Done' });
  };

  const handleRecheckReplies = async (dryRun: boolean) => {
    if (!currentEvent) return;
    setRecheckBusy(true);
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/recheck-replies`, {
        method: 'POST',
        body: JSON.stringify({ dryRun }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not re-check replies.');
      if (dryRun) {
        setRecheckInfo({ yes: data.yes ?? 0, no: data.no ?? 0, qrToSend: data.qrToSend ?? 0, names: data.names ?? [] });
      } else {
        setRecheckInfo(null);
        setBannerNotice(`QR passes sent: ${data.qrSent ?? 0}${data.qrFailed ? `, failed: ${data.qrFailed}` : ''}.`);
        void loadGuests();
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : 'Could not re-check replies.');
    } finally {
      setRecheckBusy(false);
    }
  };

  const handlePatchEventField = async (patch: Record<string, unknown>) => {
    if (!currentEvent) return;
    const res = await apiFetch(`/api/organiser/events/${currentEvent.id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      await onReloadOrganiser();
      flushBackup();
    }
  };

  const handleDownloadExport = async (path: string, filename: string) => {
    const res = await apiFetch(path);
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleConnectAndSyncSheets = async (
    promptAuthIfMissing: boolean,
    overrides?: { sheetId?: string; sheetTab?: string; assumeAllInvited?: boolean },
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!currentEvent) return { ok: false, error: 'No active event.' };
    setSheetsBusy(true);
    setSheetsStatusMsg('');
    setSheetModalError('');
    try {
      const nextSheetId = extractSheetIdClient(
        overrides?.sheetId !== undefined ? overrides.sheetId : String(settingsForm.sheetId ?? currentEvent.sheetId ?? ''),
      );
      const nextSheetTab =
        (overrides?.sheetTab !== undefined ? overrides.sheetTab : String(settingsForm.sheetTab ?? currentEvent.sheetTab ?? '')).trim() ||
        'qr_invite';
      const savedAppsScriptUrl = (currentEvent.appsScriptUrl ?? '').trim();
      const draftAppsScriptUrl = (settingsForm.appsScriptUrl ?? currentEvent.appsScriptUrl ?? '').trim();

      if (!nextSheetId && !draftAppsScriptUrl) {
        const msg = 'Please paste your Google Sheet link or ID first.';
        setSheetsStatusMsg(msg);
        setSheetModalError(msg);
        return { ok: false, error: msg };
      }

      const hasSavedAppsScript = Boolean(draftAppsScriptUrl || savedAppsScriptUrl);
      let token = getCachedSheetsAccessToken();
      // Permanent saving is on for this same sheet: no Google sign-in window is needed at all
      const permanentReady =
        Boolean(currentEvent.sheetStatus?.permanentAccessActive) && nextSheetId === currentEvent.sheetId;
      if (!token && !permanentReady && (!hasSavedAppsScript || (promptAuthIfMissing && nextSheetId))) {
        try {
          token = await authorizeGoogleSheets();
          setSheetsTokenReady(true);
        } catch (authErr) {
          if (!hasSavedAppsScript || !savedAppsScriptUrl) throw authErr;
        }
      }

      if (!token && !hasSavedAppsScript && !permanentReady) {
        const msg = 'Click "Connect Google Sheet" to sign in and grant spreadsheet access.';
        setSheetsStatusMsg(msg);
        setSheetModalError(msg);
        return { ok: false, error: msg };
      }

      if (draftAppsScriptUrl && draftAppsScriptUrl !== savedAppsScriptUrl) {
        const patchAppRes = await apiFetch(`/api/organiser/events/${currentEvent.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ appsScriptUrl: draftAppsScriptUrl }),
        });
        if (!patchAppRes.ok) {
          const patchErr = await patchAppRes.json().catch(() => ({}));
          throw new Error(patchErr.error || 'Could not save Apps Script URL.');
        }
      }
      if (nextSheetId !== currentEvent.sheetId || nextSheetTab !== currentEvent.sheetTab) {
        const patchSheetRes = await apiFetch(`/api/organiser/events/${currentEvent.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ sheetId: nextSheetId, sheetTab: nextSheetTab, sheetAutoSync: true }),
        });
        if (!patchSheetRes.ok) {
          const patchErr = await patchSheetRes.json().catch(() => ({}));
          throw new Error(patchErr.error || 'Could not save Google Sheet ID.');
        }
      }

      if (token && nextSheetId) {
        const probeRes = await fetch(
          `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(nextSheetId)}?fields=properties.title`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        if (!probeRes.ok) {
          const probeErr = (await probeRes.json().catch(() => null)) as {
            error?: { message?: string; status?: string };
          } | null;
          const googleMsg = probeErr?.error?.message || `HTTP ${probeRes.status}`;
          if (probeRes.status === 401) {
            clearCachedSheetsAccessToken();
            setSheetsTokenReady(false);
            throw new Error(`Google sign-in token was rejected (${googleMsg}). Please sign in again.`);
          }
          if (probeRes.status === 403 && googleMsg.toLowerCase().includes('insufficient')) {
            forceSheetsConsentNextTime();
            clearCachedSheetsAccessToken();
            setSheetsTokenReady(false);
            throw new Error(
              'Google Sheets permission box was not checked. Please click "Connect Google Sheet" and tick the Google Sheets checkbox.',
            );
          }
          if (probeRes.status === 403) {
            throw new Error(`Google Sheets access denied: ${googleMsg}`);
          }
          if (probeRes.status === 404) {
            throw new Error('Google Sheet not found. Please check that the pasted link or Sheet ID is right.');
          }
          throw new Error(`Google Sheets check failed (${probeRes.status}): ${googleMsg}`);
        }
      }

      const headers: Record<string, string> = {};
      if (token) headers['X-Google-Access-Token'] = token;
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/sheets/sync`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          autoEnableSync: true,
          ...(token ? { googleAccessToken: token } : {}),
          ...(overrides?.assumeAllInvited ? { assumeAllInvited: true } : {}),
        }),
      });

      const data = await res.json().catch(() => ({} as Record<string, unknown>));
      if (res.status === 401) {
        forceSheetsConsentNextTime();
        clearCachedSheetsAccessToken();
        setSheetsTokenReady(false);
        const serverErr = typeof data.error === 'string' && data.error.trim() ? data.error : '';
        throw new Error(
          serverErr || 'Google Sheets authorization is required. Please click "Connect Google Sheet" to sign in again.',
        );
      }

      if (!res.ok) throw new Error((typeof data.error === 'string' && data.error) || 'Google Sheets sync failed.');
      const markedCount = Number(data.markedInvited ?? 0);
      const summary =
        data.via === 'apps_script'
          ? `Pushed ${data.mirrored} guest(s) to Google Sheet tab "${data.tab}".`
          : `Connected & synced "${data.tab}": ${data.imported} imported, ${data.mirrored} updated, ${data.appendedToSheet ?? 0} added to sheet${markedCount > 0 ? `, ${markedCount} marked already invited (no WhatsApp sent)` : ''}.`;
      const tm = data.timing as
        | { totalMs: number; readMs: number; writeMs: number; sheetRows: number; cellsWritten: number }
        | undefined;
      const secs = (ms: number) => (ms / 1000).toFixed(1);
      const timingNote = tm
        ? ` Took ${secs(tm.totalMs)}s (reading ${tm.sheetRows} sheet rows ${secs(tm.readMs)}s, writing ${tm.cellsWritten} cells ${secs(tm.writeMs)}s).`
        : '';
      setSheetsStatusMsg(summary + timingNote);
      setBannerNotice(summary + timingNote);
      if (overrides?.assumeAllInvited) {
        setSheetAssumeAllInvited(false);
      }
      await onReloadOrganiser();
      await loadGuests();
      if (Number(data.imported ?? 0) > 0 || markedCount > 0 || Number(data.removedUntouched ?? 0) > 0) {
        flushBackup();
      }
      return { ok: true };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Google Sheets sync failed.';
      setSheetsStatusMsg(errMsg);
      setSheetModalError(errMsg);
      setBannerError(errMsg);
      return { ok: false, error: errMsg };
    } finally {
      setSheetsBusy(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentEvent) return;
    setSavingSettings(true);
    setSettingsMsg('');
    try {
      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...settingsForm,
          yesPhrases: yesPhrasesText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          noPhrases: noPhrasesText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not save event settings.');
      await onReloadOrganiser();
      flushBackup();
      setSettingsMsg('Event settings saved.');
    } catch (err) {
      setSettingsMsg(err instanceof Error ? err.message : 'Save failed.');
    } finally {
      setSavingSettings(false);
    }
  };

  if (showSetupWizard || !currentEvent) {
    return (
      <div className="min-h-screen bg-[#f6f7f9]">
        <header className="bg-white border-b border-[#e0e4ea] px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
          <SsoLogo />
          <div className="flex flex-wrap items-center gap-2">
            <span className="hidden sm:inline text-xs text-[#656c78] truncate max-w-[200px]" title={organiser.email}>
              {organiser.email}
            </span>
            {onSignOut && (
              <button
                type="button"
                onClick={() => void onSignOut()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-xs font-ui font-medium text-[#2e2145] cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5 text-[#4e0e96]" />
                <span>Sign out</span>
              </button>
            )}
          </div>
        </header>
        {bannerError && (
          <div className="max-w-4xl mx-auto px-4 sm:px-6 pt-4">
            <div className="px-4 py-2.5 rounded-xl bg-[#fdeef1] text-[#ce0035] text-xs flex flex-wrap items-center justify-between gap-3">
              <span>{bannerError}</span>
              <div className="flex items-center gap-3">
                {bannerError.toLowerCase().includes('popup') && (
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-label text-[#4e0e96] underline"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open in New Tab</span>
                  </a>
                )}
                <button type="button" onClick={() => setBannerError('')} className="font-label cursor-pointer">
                  Dismiss
                </button>
              </div>
            </div>
          </div>
        )}
        <FirstRunSetup
          organiser={organiser}
          events={events}
          onRefresh={onReloadOrganiser}
          onFinishSetup={(evId) => {
            setSelectedEventId(evId);
            setShowSetupWizard(false);
            setNavTab('flow');
            flushBackup();
          }}
        />
      </div>
    );
  }

  const scannerUrl = `${window.location.origin}/scan/${currentEvent.slug}`;
  const usbKioskUrl = `${window.location.origin}/scan/${currentEvent.slug}?mode=usb`;
  const activeInviteBatch = batches.find((b) => b.kind === 'invite' && b.status !== 'completed' && b.status !== 'stopped');
  const activePersonalInviteBatch = batches.find(
    (b) => b.kind === 'invite_personal' && b.status !== 'completed' && b.status !== 'stopped',
  );
  const activePassBatch = batches.find((b) => b.kind === 'pass' && b.status !== 'completed' && b.status !== 'stopped');
  const activeReminderBatch = batches.find(
    (b) => (b.kind === 'reminder' || b.kind.startsWith('reminder_')) && b.status !== 'completed' && b.status !== 'stopped',
  );
  const activeThankyouBatch = batches.find((b) => b.kind === 'thankyou' && b.status !== 'completed' && b.status !== 'stopped');
  const pausedCapBatches = batches.filter((b) => b.status === 'paused_cap');

  const pendingInviteCount = counts.inviteUnreceived ?? Math.max(0, counts.total - counts.inviteSent);
  const qrUnreceivedCount = counts.qrUnreceived ?? Math.max(0, counts.saidYes - counts.qrSent);
  const waveUnreceivedBase =
    reminderWave === 'reminder_2'
      ? (counts.reminder2Unreceived ?? Math.max(0, counts.inviteSent - counts.reminder2Sent))
      : reminderWave === 'reminder_3'
        ? (counts.reminder3Unreceived ?? Math.max(0, counts.inviteSent - counts.reminder3Sent))
        : (counts.reminder1Unreceived ?? Math.max(0, counts.inviteSent - counts.reminder1Sent));
  const eligibleReminderCount =
    reminderAudience === 'yes_only'
      ? Math.min(counts.saidYes, waveUnreceivedBase)
      : reminderAudience === 'not_checked_in'
        ? Math.min(Math.max(0, counts.inviteSent - counts.checkedIn), waveUnreceivedBase)
        : waveUnreceivedBase;
  const eligibleCheckinMsgCount = Math.max(0, counts.checkedIn - counts.checkinMsgSent);
  const eligibleThankyouCount =
    thankyouAudience === 'all_invited'
      ? Math.max(0, counts.inviteSent - counts.thankyouSent)
      : thankyouAudience === 'yes_only'
        ? Math.max(0, counts.saidYes - counts.thankyouSent)
        : Math.max(0, counts.checkedIn - counts.thankyouSent);
  const totalNeedsAttention =
    needsAttention.failedInvites.length +
    needsAttention.failedPasses.length +
    (needsAttention.failedReminders?.length ?? 0) +
    needsAttention.rejectedNumbers.length +
    (needsAttention.replies?.length ?? 0);
  const cloudStatus = organiser.cloudBackupStatus;
  const sheetStatus = currentEvent.sheetStatus;
  const modalBackdropActive = Boolean(personalInviteOpen || bulkConfirm || passConfirmAction || needsAttentionOpen);

  return (
    <div className="min-h-screen bg-[#f6f7f9]">
      {/* Strict 3-Zone Top Bar */}
      <header className="bg-white border-b border-[#e0e4ea] sticky top-0 z-30">
        <div className="max-w-[1320px] mx-auto px-4 sm:px-6 min-h-[64px] py-2 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => setNavTab('flow')}
            className="text-left cursor-pointer whitespace-nowrap shrink-0"
          >
            <SsoLogo compact />
          </button>

          <nav className="hidden xl:flex items-center gap-4 text-[14px] font-ui font-medium text-[#4a3a68]">
            {(
              [
                ['flow', 'Event flow'],
                ['analytics', 'Dashboard'],
                ['delivery', 'Delivery report'],
                ['activity', 'Activity log'],
                ['settings', 'Settings'],
                ['guide', 'How to run an event'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setNavTab(id)}
                className={`py-2 border-b-2 whitespace-nowrap shrink-0 cursor-pointer sso-transition inline-flex items-center gap-1.5 ${
                  navTab === id
                    ? 'border-[#4e0e96] text-[#2e2145] font-semibold'
                    : 'border-transparent hover:text-[#2e2145]'
                }`}
              >
                {id === 'analytics' && <BarChart3 className="w-4 h-4 text-[#4e0e96]" />}
                <span>{label}</span>
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2 shrink-0 min-w-0">
            <select
              aria-label="Select event"
              value={currentEvent.id}
              onChange={(e) => setSelectedEventId(Number(e.target.value))}
              className="max-w-[135px] sm:max-w-[180px] px-2.5 sm:px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs sm:text-sm bg-white text-[#2e2145] truncate"
            >
              {events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.name}
                </option>
              ))}
            </select>
            {onSignOut && (
              <button
                type="button"
                onClick={() => void onSignOut()}
                title={`Signed in as ${organiser.email}. Click to sign out.`}
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-xs font-ui font-medium text-[#2e2145] cursor-pointer whitespace-nowrap"
              >
                <LogOut className="w-3.5 h-3.5 text-[#4e0e96]" />
                <span>Sign out</span>
              </button>
            )}
          </div>
        </div>

        {/* Tablet & Mobile Secondary Nav */}
        <div className="xl:hidden px-4 pb-2 flex gap-2 overflow-x-auto border-t border-[#e0e4ea]/60 pt-2">
          {(
            [
              ['flow', 'Event flow'],
              ['analytics', 'Dashboard'],
              ['delivery', 'Delivery'],
              ['activity', 'Activity'],
              ['settings', 'Settings'],
              ['guide', 'How to run an event'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setNavTab(id)}
              className={`px-3 py-1.5 rounded-full text-xs font-ui whitespace-nowrap shrink-0 cursor-pointer ${
                navTab === id ? 'bg-[#4e0e96] text-white' : 'bg-[#f4efff] text-[#4e0e96]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {/* Global Top-of-Screen Error Banner (visible across all tabs AND above open modals) */}
      {bannerError && (
        <div
          className={
            modalBackdropActive
              ? 'fixed top-3 left-1/2 -translate-x-1/2 w-[calc(100%-2rem)] max-w-[1000px] z-[70]'
              : 'max-w-[1280px] mx-auto px-4 sm:px-6 pt-3'
          }
        >
          <div className="px-4 py-2.5 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs font-medium shadow-sm flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{bannerError}</span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              {bannerError.toLowerCase().includes('popup') && (
                <a
                  href={window.location.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-label text-[#4e0e96] underline"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open in New Tab</span>
                </a>
              )}
              <button type="button" onClick={() => setBannerError('')} className="font-label cursor-pointer">
                Dismiss
              </button>
            </div>
          </div>
        </div>
      )}

      {bannerNotice && !modalBackdropActive && (
        <div className="max-w-[1280px] mx-auto px-4 sm:px-6 pt-2.5">
          <div className="px-4 py-2 rounded-xl bg-[#edf9ee] border border-[#297a31]/30 text-[#297a31] text-xs flex items-center justify-between gap-3">
            <span>{bannerNotice}</span>
            <button type="button" onClick={() => setBannerNotice('')} className="font-label cursor-pointer shrink-0">
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Environment Secrets / Cloud Backup / Connected Sheet Status Strip */}
      <div className="max-w-[1280px] mx-auto px-4 sm:px-6 pt-2.5 space-y-2">
        {(organiser.missingSecrets?.length ?? 0) > 0 && (
          <div className="px-4 py-2 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              <strong>Missing required environment setting(s):</strong> {organiser.missingSecrets!.join(', ')}. Configure them before generating new Pass IDs or accepting webhook calls.
            </span>
          </div>
        )}

        <div className="bg-white border border-[#e0e4ea] rounded-xl px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#4a3a68]">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="inline-flex items-center gap-1.5">
              <Cloud
                className={`w-3.5 h-3.5 ${
                  cloudStatus?.lastSaveError || (cloudStatus?.staleOver5Min && cloudStatus?.hasUnsavedChanges)
                    ? 'text-[#ce0035]'
                    : 'text-[#297a31]'
                }`}
              />
              <span>
                Last saved to cloud:{' '}
                <strong className="font-mono-num text-[#2e2145]">
                  {cloudStatus?.lastSavedIst ? `${cloudStatus.lastSavedIst} IST` : 'Not yet saved'}
                </strong>
              </span>
              {(cloudStatus?.lastSaveError || (cloudStatus?.staleOver5Min && cloudStatus?.hasUnsavedChanges)) && (
                <span className="text-[#ce0035] font-semibold">
                  · Warning: {cloudStatus.lastSaveError || 'Unsaved changes older than 5 minutes'}
                </span>
              )}
            </span>

            <span className="inline-flex items-center gap-1.5">
              <FileSpreadsheet
                className={`w-3.5 h-3.5 ${
                  sheetStatus?.permissionLost || sheetStatus?.waitingOver5Min || sheetStatus?.lastError
                    ? 'text-[#ce0035]'
                    : sheetStatus?.connected
                      ? 'text-[#297a31]'
                      : 'text-[#656c78]'
                }`}
              />
              {sheetStatus?.connected ? (
                <span>
                  Sheet: connected to{' '}
                  <strong className="text-[#2e2145]">{sheetStatus.sheetName || sheetStatus.sheetId}</strong>
                  {' · '}Last written to sheet:{' '}
                  <strong className="font-mono-num text-[#2e2145]">
                    {sheetStatus.lastWrittenIst ? `${sheetStatus.lastWrittenIst} IST` : 'Not yet'}
                  </strong>
                  {' · '}
                  <span className={sheetStatus.pendingCount > 0 ? 'font-semibold text-[#d24a00]' : 'text-[#656c78]'}>
                    {sheetStatus.pendingCount} change(s) waiting
                  </span>
                  {(sheetStatus.permissionLost || sheetStatus.waitingOver5Min || sheetStatus.lastError) && (
                    <span className="text-[#ce0035] font-semibold">
                      {' · '}
                      {sheetStatus.permissionLost
                        ? 'Warning: sheet permission lost — reconnect sheet'
                        : sheetStatus.waitingOver5Min
                          ? 'Warning: sheet changes waiting >5 minutes'
                          : `Warning: ${sheetStatus.lastError}`}
                    </span>
                  )}
                </span>
              ) : (
                <span>Sheet: not connected</span>
              )}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {isViewer ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#f4efff] text-[#4e0e96] font-label">
                <Eye className="w-3 h-3" />
                <span>Viewer (read-only)</span>
              </span>
            ) : (
              <>
                <button
                  type="button"
                  disabled={cloudSaveBusy}
                  onClick={() => flushBackup(true)}
                  className="px-2.5 py-1 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] font-label cursor-pointer disabled:opacity-50"
                >
                  {cloudSaveBusy ? 'Saving...' : 'Save to cloud now'}
                </button>
                {!bringBackConfirm ? (
                  <button
                    type="button"
                    disabled={bringBackBusy}
                    onClick={() => setBringBackConfirm(true)}
                    className="px-2.5 py-1 rounded-full border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] font-label cursor-pointer disabled:opacity-50"
                  >
                    Bring back saved copy
                  </button>
                ) : (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span className="text-[#d24a00]">Load your last saved copy into the app? Anything not saved since then is replaced.</span>
                    <button
                      type="button"
                      disabled={bringBackBusy}
                      onClick={() => void handleBringBackSavedCopy()}
                      className="px-2.5 py-1 rounded-full bg-[#4e0e96] text-white font-label cursor-pointer disabled:opacity-50"
                    >
                      {bringBackBusy ? 'Loading...' : 'Yes, bring it back'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setBringBackConfirm(false)}
                      className="px-2.5 py-1 rounded-full border border-[#e0e4ea] font-label cursor-pointer"
                    >
                      Cancel
                    </button>
                  </span>
                )}
                {sheetStatus?.connected && (
                  <button
                    type="button"
                    disabled={sheetWriteAllBusy}
                    onClick={() => void handleWriteEverythingToSheetNow()}
                    className="px-2.5 py-1 rounded-full border border-[#297a31]/40 bg-[#edf9ee] hover:bg-[#dff4e1] text-[#297a31] font-label cursor-pointer disabled:opacity-50"
                  >
                    {sheetWriteAllBusy ? 'Writing...' : 'Write everything to sheet now'}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Main Content */}
      {navTab === 'guide' && (
        <HowToGuide
          eventId={currentEvent.id}
          eventName={currentEvent.name}
          eventSlug={currentEvent.slug}
          staffPin={currentEvent.staffPin}
        />
      )}

      {navTab === 'analytics' && (
        <AnalyticsDashboard
          event={currentEvent}
          refreshSignal={counts.checkedIn + counts.inviteSent + counts.saidYes + counts.thankyouSent}
        />
      )}

      {navTab === 'flow' && (
        <main className="max-w-[1280px] mx-auto px-4 sm:px-6 py-3 flex flex-col gap-2.5 lg:h-[calc(100vh-116px)] lg:overflow-hidden">
          {organiser.appUrlWarning?.unsafe && (
            <div className="px-4 py-2 rounded-xl bg-[#fff2ea] border border-[#d24a00]/40 text-[#9c3600] text-xs flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-[#d24a00] shrink-0" />
                <p className="truncate">
                  <strong>Public APP_URL needed:</strong> WhatsApp needs a public URL for pass PNGs ({organiser.appUrlWarning.resolvedAppUrl || 'empty'}).
                </p>
              </div>
            </div>
          )}

          {currentEvent.status !== 'live' && (
            <div className="px-4 py-3 rounded-2xl bg-[#fdeef1] border-2 border-[#ce0035] flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <p className="text-base font-semibold text-[#ce0035]">This event is NOT LIVE</p>
                <p className="text-xs text-[#2e2145]">
                  While it is not Live, guests who tap Yes get no QR pass and the door scanner does not work.
                </p>
              </div>
              {!isViewer && (
                <button
                  type="button"
                  onClick={() => void handlePatchEventField({ status: 'live' })}
                  className="px-8 py-3.5 rounded-full bg-[#297a31] hover:bg-[#1f5f26] text-white text-base font-semibold cursor-pointer shadow"
                >
                  MAKE EVENT LIVE
                </button>
              )}
            </div>
          )}
          {currentEvent.status === 'live' && !isViewer && (
            <div className="px-4 py-2 rounded-2xl bg-[#edf9ee] border border-[#297a31]/40 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <span className="text-xs text-[#297a31] font-semibold">Event is LIVE</span>
              {recheckInfo === null ? (
                <button
                  type="button"
                  disabled={recheckBusy}
                  onClick={() => void handleRecheckReplies(true)}
                  className="px-3 py-1.5 rounded-full border border-[#297a31]/50 bg-white hover:bg-[#dff4e1] text-[11px] font-label text-[#297a31] cursor-pointer disabled:opacity-50"
                >
                  {recheckBusy ? 'Checking...' : 'Find guests who said Yes earlier but got no QR'}
                </button>
              ) : (
                <div className="flex flex-wrap items-center gap-2 text-xs text-[#2e2145]">
                  <span>
                    {recheckInfo.qrToSend === 0
                      ? `Nothing to send. Earlier replies found for this event: ${recheckInfo.yes} Yes, ${recheckInfo.no} No.`
                      : `${recheckInfo.qrToSend} guest(s) said Yes earlier and have no QR pass yet${
                          recheckInfo.names.length ? ` (${recheckInfo.names.join(', ')}${recheckInfo.qrToSend > recheckInfo.names.length ? ', ...' : ''})` : ''
                        }. Send their QR pass on WhatsApp now?`}
                  </span>
                  {recheckInfo.qrToSend > 0 && (
                    <button
                      type="button"
                      disabled={recheckBusy}
                      onClick={() => void handleRecheckReplies(false)}
                      className="px-3 py-1.5 rounded-full bg-[#ce0035] text-white text-[11px] font-label cursor-pointer disabled:opacity-50"
                    >
                      {recheckBusy ? 'Sending...' : 'Yes, send QR passes'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setRecheckInfo(null)}
                    className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white text-[11px] font-label cursor-pointer"
                  >
                    Close
                  </button>
                </div>
              )}
            </div>
          )}
          {/* Compact Single-Row Event Bar + Live Mini-KPIs */}
          <div className="sso-panel px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#656c78]">
                <span className="font-label text-[#4e0e96] uppercase">{currentEvent.status}</span>
                <span>·</span>
                <span className="font-mono-num">{currentEvent.eventDate}</span>
                <span>·</span>
                <span className="truncate max-w-[200px]">{currentEvent.venueName}</span>
                {currentEvent.practiceMode && (
                  <span className="text-[#ce0035] font-semibold">· Practice mode (no real messages)</span>
                )}
              </div>
              <h1 className="text-lg sm:text-xl text-[#2e2145] leading-tight truncate">{currentEvent.name}</h1>
            </div>

            {/* 6 Live KPI Chips */}
            <div className="flex flex-wrap items-center gap-2">
              {[
                { label: 'Guests', val: counts.total, tone: 'text-[#2e2145]', bg: 'bg-[#f6f7f9]' },
                { label: 'Invited', val: counts.inviteSent, tone: 'text-[#4e0e96]', bg: 'bg-[#f4efff]' },
                { label: 'Yes', val: counts.saidYes, tone: 'text-[#297a31]', bg: 'bg-[#edf9ee]' },
                { label: 'No', val: counts.saidNo, tone: 'text-[#ce0035]', bg: 'bg-[#fdeef1]' },
                { label: 'QR sent', val: counts.qrSent, tone: 'text-[#0d6fa8]', bg: 'bg-[#eaf5fb]' },
                { label: 'Checked in', val: counts.checkedIn, tone: 'text-[#d24a00]', bg: 'bg-[#fff2ea]' },
              ].map((kpi) => (
                <div key={kpi.label} className={`px-3 py-1 rounded-xl ${kpi.bg} flex items-baseline gap-1.5`}>
                  <span className="text-[11px] text-[#656c78]">{kpi.label}</span>
                  <span className={`font-mono-num text-base font-semibold ${kpi.tone}`}>{kpi.val}</span>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {totalNeedsAttention > 0 && (
                <button
                  type="button"
                  onClick={() => setNeedsAttentionOpen(true)}
                  className="px-3 py-1.5 rounded-full bg-[#fdeef1] hover:bg-[#fbdce2] text-[#ce0035] text-[11px] font-label inline-flex items-center gap-1 cursor-pointer"
                >
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Attention ({totalNeedsAttention})</span>
                </button>
              )}
              {!isViewer && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCreateNewEvent()}
                    className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[11px] font-label text-[#2e2145] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    <span>New</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDuplicateEvent()}
                    className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[11px] font-label text-[#2e2145] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    <span>Duplicate</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openDeleteEventModal(currentEvent)}
                    title="Permanently delete this event"
                    className="px-3 py-1.5 rounded-full border border-[#ce0035]/25 bg-white hover:bg-[#fdeef1] text-[11px] font-label text-[#ce0035] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Delete</span>
                  </button>
                  {currentEvent.sheetId || currentEvent.appsScriptUrl ? (
                    <div className="inline-flex items-center">
                      <button
                        type="button"
                        disabled={sheetsBusy}
                        onClick={() => {
                          if (!sheetsTokenReady && !currentEvent.appsScriptUrl) {
                            setSheetUrlInput(currentEvent.sheetId);
                            setSheetTabInput(currentEvent.sheetTab || 'qr_invite');
                            setSheetAssumeAllInvited(false);
                            setSheetModalError('');
                            setConnectSheetModalOpen(true);
                          } else {
                            void handleConnectAndSyncSheets(false);
                          }
                        }}
                        title={
                          currentEvent.sheetLastSyncIst
                            ? `Last synced ${currentEvent.sheetLastSyncIst} IST`
                            : 'Sync all guest updates with Google Sheets'
                        }
                        className={`px-3 py-1.5 rounded-l-full border text-[11px] font-label inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 ${
                          sheetsTokenReady || currentEvent.appsScriptUrl
                            ? 'border-[#297a31]/30 bg-[#edf9ee] text-[#297a31] hover:bg-[#dff4e1]'
                            : 'border-[#d24a00]/30 bg-[#fff2ea] text-[#d24a00] hover:bg-[#ffe7d9]'
                        }`}
                      >
                        <FileSpreadsheet className="w-3 h-3" />
                        <span>
                          {sheetsBusy
                            ? 'Syncing...'
                            : sheetsTokenReady || currentEvent.appsScriptUrl
                              ? 'Sync Sheet'
                              : 'Connect Sheet'}
                        </span>
                      </button>
                      <button
                        type="button"
                        title="Change or view Google Sheet link"
                        onClick={() => {
                          setSheetUrlInput(currentEvent.sheetId);
                          setSheetTabInput(currentEvent.sheetTab || 'qr_invite');
                          setSheetAssumeAllInvited(false);
                          setSheetModalError('');
                          setConnectSheetModalOpen(true);
                        }}
                        className="px-2 py-1.5 rounded-r-full border border-l-0 border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[#4a3a68] text-[11px] cursor-pointer"
                      >
                        <SlidersHorizontal className="w-3 h-3" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setSheetUrlInput('');
                        setSheetTabInput('qr_invite');
                        setSheetAssumeAllInvited(false);
                        setSheetModalError('');
                        setConnectSheetModalOpen(true);
                      }}
                      className="px-3 py-1.5 rounded-full border border-[#297a31]/40 bg-[#edf9ee] hover:bg-[#dff4e1] text-[11px] font-label text-[#297a31] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <FileSpreadsheet className="w-3 h-3" />
                      <span>Connect Google Sheet</span>
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                onClick={() => void loadGuests()}
                title="Refresh"
                aria-label="Refresh"
                className="p-2 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[11px] font-label text-[#4e0e96] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {/* Focused Sub-View Bar (No Scrolling Between Sections) */}
          <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['guests', `Guests (${counts.total})`],
                  ['messaging', `Send WhatsApp & Unreceived`],
                  ['door_sheets', `Door Scanner & Google Sheet`],
                  ['webhook', `Webhook & Simulate Reply`],
                ] as const
              ).map(([secId, label]) => {
                const showAlertBadge =
                  secId === 'messaging' &&
                  (pausedCapBatches.length > 0 || pendingInviteCount > 0 || qrUnreceivedCount > 0);
                return (
                  <button
                    key={secId}
                    type="button"
                    onClick={() => setFlowSection(secId)}
                    className={`px-3.5 py-2 rounded-full text-xs font-label inline-flex items-center gap-1.5 cursor-pointer sso-transition ${
                      flowSection === secId
                        ? 'sso-primary-gradient text-white'
                        : 'bg-white border border-[#e0e4ea] text-[#4a3a68] hover:bg-[#f4efff]'
                    }`}
                  >
                    <span>{label}</span>
                    {showAlertBadge && (
                      <span
                        className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono-num ${
                          pausedCapBatches.length > 0
                            ? 'bg-[#d24a00] text-white'
                            : flowSection === secId
                              ? 'bg-white/20 text-white'
                              : 'bg-[#f4efff] text-[#4e0e96]'
                        }`}
                      >
                        {pausedCapBatches.length > 0 ? 'Limit Paused' : pendingInviteCount + qrUnreceivedCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {pausedCapBatches.length > 0 && flowSection !== 'messaging' && (
              <button
                type="button"
                onClick={() => setFlowSection('messaging')}
                className="px-3.5 py-1.5 rounded-full bg-[#fff2ea] border border-[#d24a00]/40 text-[#d24a00] text-xs font-label cursor-pointer"
              >
                Daily limit paused — Send to unreceived →
              </button>
            )}
          </div>

          {/* SUB-VIEW 1: GUEST LIST (Internal Scroll Table, No Outer Scroll) */}
          {flowSection === 'guests' && (
            <section className="sso-panel p-4 flex-1 min-h-0 flex flex-col gap-3">
              {/* Toolbar + Quick Add */}
              <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                {!isViewer ? (
                  <form onSubmit={handleAddSingleGuest} className="flex flex-wrap items-center gap-2 flex-1 min-w-[280px]">
                    <input
                      type="text"
                      required
                      value={addName}
                      onChange={(e) => setAddName(e.target.value)}
                      placeholder="Add guest name (e.g. Dr. Rajesh Mehta)"
                      className="w-48 sm:w-56 px-3 py-1.5 rounded-xl border border-[#e0e4ea] bg-white text-xs"
                    />
                    <input
                      type="tel"
                      required
                      value={addPhone}
                      onChange={(e) => setAddPhone(e.target.value)}
                      placeholder="10-digit phone"
                      className="w-36 px-3 py-1.5 rounded-xl border border-[#e0e4ea] bg-white text-xs font-mono-num"
                    />
                    <input
                      type="text"
                      value={addRemarks}
                      onChange={(e) => setAddRemarks(e.target.value)}
                      placeholder="Remarks"
                      className="w-32 px-3 py-1.5 rounded-xl border border-[#e0e4ea] bg-white text-xs hidden xl:block"
                    />
                    <button
                      type="submit"
                      disabled={addingGuest}
                      className="bg-[#4e0e96] hover:bg-[#3a0a71] text-white font-label text-[11px] px-4 py-1.5 rounded-full cursor-pointer"
                    >
                      {addingGuest ? 'Adding...' : '+ Add'}
                    </button>
                    {addError && <span className="text-xs text-[#ce0035]">{addError}</span>}
                  </form>
                ) : (
                  <div className="text-xs text-[#656c78] flex items-center gap-2">
                    <Eye className="w-4 h-4 text-[#4e0e96]" />
                    <span>Read-only guest view (Invite, Yes/No, QR sent, and Checked-in statuses)</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                  {!isViewer && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setImportPreview(null);
                          setImportMarkAsInvited(false);
                          setImportError('');
                          setImportOpen(true);
                        }}
                        className="sso-primary-gradient text-white font-label text-[11px] px-3.5 py-1.5 rounded-full inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Import CSV / Excel</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openPersonalInviteModal()}
                        className="px-3.5 py-1.5 rounded-full bg-[#6d28d9] hover:bg-[#5b21b6] text-white text-[11px] font-label inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>Personalised invite (CSV)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setLegacyCsvFile(null);
                          setLegacyCsvText('');
                          setLegacyPassIdSecret('');
                          setLegacyAssumeAllInvited(false);
                          setLegacyImportError('');
                          setLegacyImportResult(null);
                          setLegacyImportOpen(true);
                        }}
                        className="px-3.5 py-1.5 rounded-full border border-[#4e0e96] bg-[#f4efff] hover:bg-[#e7dcfb] text-[11px] font-label text-[#4e0e96] inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <History className="w-3.5 h-3.5" />
                        <span>Import from previous tool</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      void handleDownloadExport(
                        `/api/organiser/events/${currentEvent.id}/export.csv`,
                        `guests-${currentEvent.slug}.csv`,
                      )
                    }
                    className="px-3 py-1.5 rounded-full border border-[#e0e4ea] text-[11px] font-label text-[#2e2145] hover:bg-[#f4efff] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3 h-3" />
                    <span>CSV</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleDownloadExport(
                        `/api/organiser/events/${currentEvent.id}/export.xlsx`,
                        `guests-${currentEvent.slug}.xlsx`,
                      )
                    }
                    className="px-3 py-1.5 rounded-full border border-[#e0e4ea] text-[11px] font-label text-[#2e2145] hover:bg-[#f4efff] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3 h-3" />
                    <span>Excel</span>
                  </button>
                  {!isViewer && (
                    <button
                      type="button"
                      disabled={counts.total === 0}
                      onClick={() => {
                        setDeleteAllTypedConfirm('');
                        setDeleteAllError('');
                        setDeleteAllOpen(true);
                      }}
                      className="px-3 py-1.5 rounded-full border border-[#ce0035]/40 bg-[#fdeef1] hover:bg-[#fbdbe1] text-[11px] font-label text-[#ce0035] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete all</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Search & Filter Pills */}
              <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search by name, phone, or Pass ID"
                  className="w-full sm:w-60 px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-xs"
                />
                <div className="flex flex-wrap gap-1">
                  {[
                    ['all', 'All'],
                    ['invite_unreceived', `Inv unreceived (${pendingInviteCount})`],
                    ['qr_unreceived', `QR unreceived (${qrUnreceivedCount})`],
                    ['reminder_unreceived', 'R1 unreceived'],
                    ['invited', 'Invited'],
                    ['yes', 'Yes'],
                    ['no', 'No'],
                    ['no_answer', 'No answer'],
                    ['qr_sent', 'QR sent'],
                    ['qr_failed', 'QR failed'],
                    ['checked_in', 'Checked in'],
                    ['not_checked_in', 'Not checked in'],
                  ].map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => {
                        setFilter(val);
                        setPage(1);
                      }}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-ui cursor-pointer sso-transition ${
                        filter === val
                          ? 'bg-[#4e0e96] text-white'
                          : val.endsWith('_unreceived')
                            ? 'bg-[#fff2ea] text-[#d24a00] hover:bg-[#ffe5d4]'
                            : 'bg-[#f4efff] text-[#4a3a68] hover:bg-[#e7dcfb]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {!isViewer && pendingInviteCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#fff8f3] border border-[#f5c7a9] shrink-0">
                  <span className="text-xs text-[#2e2145]">
                    <span className="font-mono-num font-semibold text-[#d24a00]">
                      {pendingInviteCount.toLocaleString()}
                    </span>{' '}
                    guest(s) currently show <span className="font-semibold">Invite Unreceived</span>. If they already received the invite from a previous sheet/tool, mark them without sending WhatsApp.
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setMarkInvitedModal({
                          scope: 'all_unreceived',
                          count: pendingInviteCount,
                        })
                      }
                      className="px-3 py-1 rounded-full bg-[#297a31] hover:bg-[#216328] text-white font-label text-[11px] cursor-pointer"
                    >
                      Mark all {pendingInviteCount.toLocaleString()} invited (no send)
                    </button>
                    <button
                      type="button"
                      onClick={() => setFlowSection('messaging')}
                      className="px-3 py-1 rounded-full bg-white border border-[#e0e4ea] text-[#4e0e96] font-label text-[11px] cursor-pointer"
                    >
                      Send invite
                    </button>
                  </div>
                </div>
              )}

              {(needsAttention.replies?.length ?? 0) > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#fdeef1] border border-[#ce0035]/30 shrink-0">
                  <span className="text-xs text-[#ce0035] font-medium">
                    <span className="font-mono-num font-semibold">{needsAttention.replies!.length}</span>{' '}
                    WhatsApp Yes reply(s) need attention (matched multiple Live events or no guest found).
                  </span>
                  <button
                    type="button"
                    onClick={() => setNeedsAttentionOpen(true)}
                    className="px-3 py-1 rounded-full bg-[#ce0035] text-white font-label text-[11px] cursor-pointer"
                  >
                    Review &amp; Send QR
                  </button>
                </div>
              )}

              {!isViewer && selectedGuestIds.size > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#f4efff] border border-[#cdb4f4] shrink-0">
                  <span className="text-xs font-medium text-[#2e2145]">
                    {selectedGuestIds.size} guest(s) selected
                  </span>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'invite',
                          scope: 'selected',
                          recipientCount: selectedGuestIds.size,
                          guestIds: Array.from(selectedGuestIds),
                        })
                      }
                      className="px-3 py-1 rounded-full bg-[#4e0e96] text-white font-label text-[11px] cursor-pointer"
                    >
                      Send regular invite to selected
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        openPersonalInviteModal(guests.filter((g) => selectedGuestIds.has(g.id)))
                      }
                      className="px-3 py-1 rounded-full bg-[#6d28d9] text-white font-label text-[11px] cursor-pointer"
                    >
                      Send personalised invite
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setMarkInvitedModal({
                          scope: 'selected',
                          count: selectedGuestIds.size,
                          guestIds: Array.from(selectedGuestIds),
                        })
                      }
                      className="px-3 py-1 rounded-full bg-white border border-[#297a31] text-[#297a31] font-label text-[11px] cursor-pointer"
                    >
                      Mark already invited (no send)
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'pass',
                          scope: 'selected',
                          recipientCount: selectedGuestIds.size,
                          guestIds: Array.from(selectedGuestIds),
                        })
                      }
                      className="px-3 py-1 rounded-full bg-[#0d6fa8] text-white font-label text-[11px] cursor-pointer"
                    >
                      Send QR to selected
                    </button>
                    <button
                      type="button"
                      title="Sends the Reminder + QR message, with each guest's own QR pass, to the selected guests who have not had it yet"
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'reminder_4',
                          scope: 'selected',
                          recipientCount: selectedGuestIds.size,
                          guestIds: Array.from(selectedGuestIds),
                        })
                      }
                      className="px-3 py-1 rounded-full bg-[#d24a00] text-white font-label text-[11px] cursor-pointer"
                    >
                      Send Reminder + QR to selected
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedGuestIds(new Set())}
                      className="px-3 py-1 rounded-full bg-white text-[#4a3a68] font-label text-[11px] cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                </div>
              )}

              {/* Internally Scrolling Guest Table */}
              <div className="flex-1 min-h-0 overflow-auto border border-[#e0e4ea] rounded-2xl bg-white">
                <table className="w-full text-left border-collapse text-sm">
                  <thead className="bg-[#f6f7f9] text-[#4a3a68] border-b border-[#e0e4ea] sticky top-0 z-10">
                    <tr>
                      {!isViewer && (
                        <th className="p-2.5 w-9">
                          <input
                            type="checkbox"
                            aria-label="Select all visible guests"
                            checked={guests.length > 0 && guests.every((g) => selectedGuestIds.has(g.id))}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedGuestIds(new Set(guests.map((g) => g.id)));
                              } else {
                                setSelectedGuestIds(new Set());
                              }
                            }}
                          />
                        </th>
                      )}
                      <th className="p-2.5 font-label text-[11px]">Name</th>
                      <th className="p-2.5 font-label text-[11px]">Phone</th>
                      <th className="p-2.5 font-label text-[11px]">Invite</th>
                      <th className="p-2.5 font-label text-[11px]">RSVP</th>
                      <th className="p-2.5 font-label text-[11px]">QR pass</th>
                      <th className="p-2.5 font-label text-[11px]">Pass ID</th>
                      <th className="p-2.5 font-label text-[11px]">Reminder</th>
                      <th className="p-2.5 font-label text-[11px]">Checked in</th>
                      <th className="p-2.5 font-label text-[11px] text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e0e4ea] bg-white">
                    {loadingGuests && guests.length === 0 && (
                      <tr>
                        <td colSpan={10} className="p-8 text-center text-[#656c78]">
                          Loading guest list...
                        </td>
                      </tr>
                    )}
                    {!loadingGuests && guests.length === 0 && (
                      <tr>
                        <td colSpan={10} className="p-8 text-center text-[#656c78]">
                          No guests match this view yet. Add a guest above or import a list.
                        </td>
                      </tr>
                    )}
                    {guests.map((g) => (
                      <tr key={g.id} className="hover:bg-[#f6f7f9]/60">
                        {!isViewer && (
                          <td className="p-2.5">
                            <input
                              type="checkbox"
                              checked={selectedGuestIds.has(g.id)}
                              onChange={(e) => {
                                const next = new Set(selectedGuestIds);
                                if (e.target.checked) next.add(g.id);
                                else next.delete(g.id);
                                setSelectedGuestIds(next);
                              }}
                            />
                          </td>
                        )}
                        <td className="p-2.5">
                          <p className="font-semibold text-[#2e2145]">{g.name}</p>
                          {g.remarks && <p className="text-xs text-[#656c78]">{g.remarks}</p>}
                          {g.latestDelivery?.status === 'failed' ? (
                            <p className="text-xs text-[#ce0035] mt-0.5 max-w-[260px]">
                              <span className="font-semibold">
                                Failed ({g.latestDelivery.kind}
                                {g.latestDelivery.errorCode ? ` · ${g.latestDelivery.errorCode}` : ''}):
                              </span>{' '}
                              {g.latestDelivery.errorDetail || g.lastError || 'Rejected by WhatsApp'}
                            </p>
                          ) : g.lastError ? (
                            <p className="text-xs text-[#ce0035] mt-0.5 max-w-[260px]">{g.lastError}</p>
                          ) : g.latestDelivery?.status === 'delivered' || g.latestDelivery?.status === 'read' ? (
                            <p className="text-[11px] text-[#297a31] mt-0.5">
                              DLR ({g.latestDelivery.kind}): {g.latestDelivery.status} · {g.latestDelivery.updatedIst}
                            </p>
                          ) : g.latestDelivery?.status === 'sent' ? (
                            <p className="text-[11px] text-[#4e0e96] mt-0.5">
                              Accepted ({g.latestDelivery.kind}) · awaiting DLR
                            </p>
                          ) : null}
                        </td>
                        <td className="p-2.5 font-mono-num text-xs text-[#4a3a68]">{g.phone}</td>
                        <td className="p-2.5">
                          <StatusLabel status={g.inviteStatus} />
                          {g.inviteIst && <p className="text-[11px] font-mono-num text-[#656c78] mt-0.5">{g.inviteIst}</p>}
                          {g.inviteStatus === 'failed' && g.inviteError && (
                            <p className="text-[11px] text-[#ce0035] mt-0.5 max-w-[180px]">{g.inviteError}</p>
                          )}
                        </td>
                        <td className="p-2.5">
                          <StatusLabel status={g.rsvp} kind="rsvp" />
                          {g.rsvpIst && <p className="text-[11px] font-mono-num text-[#656c78] mt-0.5">{g.rsvpIst}</p>}
                        </td>
                        <td className="p-2.5">
                          <StatusLabel status={g.passStatus} />
                          {g.passIst && <p className="text-[11px] font-mono-num text-[#656c78] mt-0.5">{g.passIst}</p>}
                          {g.passStatus === 'failed' && g.passError && (
                            <p className="text-[11px] text-[#ce0035] mt-0.5 max-w-[180px]">{g.passError}</p>
                          )}
                        </td>
                        <td className="p-2.5 font-mono-num text-xs text-[#4e0e96]">{g.passId}</td>
                        <td className="p-2.5">
                          <StatusLabel status={g.reminderStatus} />
                          {g.reminderCount > 0 && (
                            <p className="text-[11px] font-mono-num text-[#4e0e96] mt-0.5">{g.reminderCount}x sent</p>
                          )}
                          {g.reminderIst && <p className="text-[11px] font-mono-num text-[#656c78] mt-0.5">{g.reminderIst}</p>}
                          {g.reminderStatus === 'failed' && g.reminderError && (
                            <p className="text-[11px] text-[#ce0035] mt-0.5 max-w-[180px]">{g.reminderError}</p>
                          )}
                        </td>
                        <td className="p-2.5">
                          {g.checkedInAt ? (
                            <div>
                              <span className="text-xs font-semibold text-[#297a31] bg-[#edf9ee] px-2 py-0.5 rounded-md">
                                Checked in
                              </span>
                              <p className="text-[11px] font-mono-num text-[#656c78] mt-0.5">{g.checkedInIst}</p>
                              <p className="text-[11px] text-[#656c78]">{g.checkedInBy}</p>
                            </div>
                          ) : (
                            <span className="text-xs text-[#656c78]">Not yet</span>
                          )}
                        </td>
                        <td className="p-2.5 text-right">
                          <div className="inline-flex flex-wrap items-center gap-1 justify-end max-w-[270px]">
                            {!isViewer && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => setPassConfirmAction({ guest: g, mode: 'mark_yes_send_qr' })}
                                  className="px-2 py-1 rounded-full bg-[#edf9ee] hover:bg-[#dbf3dd] text-[#297a31] text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                                >
                                  Mark Yes + QR
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPassConfirmAction({ guest: g, mode: 'resend_qr' })}
                                  className="px-2 py-1 rounded-full bg-[#eaf5fb] hover:bg-[#d7ecf7] text-[#0d6fa8] text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                                >
                                  Send QR
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const nextWave: SendKind =
                                      g.reminderCount === 0
                                        ? 'reminder_1'
                                        : g.reminderCount === 1
                                          ? 'reminder_2'
                                          : 'reminder_3';
                                    void handleSingleSend(g, nextWave);
                                  }}
                                  title={`Send Reminder ${Math.min(3, (g.reminderCount || 0) + 1)}`}
                                  className="px-2 py-1 rounded-full bg-[#f4efff] hover:bg-[#e7dcfb] text-[#4e0e96] text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                                >
                                  R{Math.min(3, (g.reminderCount || 0) + 1)}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPassConfirmAction({ guest: g, mode: 'reminder_qr' })}
                                  title={
                                    g.reminder4At
                                      ? `Reminder + QR already sent on ${g.reminder4Ist}. Press to send it again.`
                                      : 'Send Reminder + QR (reminder message with the QR pass of this guest)'
                                  }
                                  className="px-2 py-1 rounded-full bg-[#fff2ea] hover:bg-[#ffe2cf] text-[#d24a00] text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                                >
                                  {g.reminder4At ? 'R+QR sent' : 'R+QR'}
                                </button>
                                {currentEvent.templateThankyou && (
                                  <button
                                    type="button"
                                    onClick={() => void handleSingleSend(g, 'thankyou')}
                                    title="Send Thank-you message"
                                    className="px-2 py-1 rounded-full bg-[#edf9ee] hover:bg-[#dbf3dd] text-[#297a31] text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                                  >
                                    Thanks
                                  </button>
                                )}
                                <button
                                  type="button"
                                  title="Send personalised invite to this guest"
                                  onClick={() => openPersonalInviteModal([g])}
                                  className="px-2 py-1 rounded-full bg-[#f4efff] hover:bg-[#e7dcfb] text-[#6d28d9] text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                                >
                                  Personal
                                </button>
                                <button
                                  type="button"
                                  title="Send regular common invite"
                                  onClick={() => void handleSingleSend(g, 'invite')}
                                  className="p-1 rounded-lg hover:bg-[#f4efff] text-[#4e0e96] cursor-pointer"
                                >
                                  <Send className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                            <a
                              href={`/pass/${encodeURIComponent(g.passId)}.png?v=${Date.now()}`}
                              target="_blank"
                              rel="noreferrer"
                              title="View pass PNG"
                              className="p-1 rounded-lg hover:bg-[#f6f7f9] text-[#4a3a68]"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                            {!isViewer && (
                              <>
                                <button
                                  type="button"
                                  title="Edit guest"
                                  onClick={() => {
                                    setEditingGuest(g);
                                    setEditName(g.name);
                                    setEditPhone(g.phone);
                                    setEditRemarks(g.remarks);
                                    setEditSendNewPass(true);
                                    setEditError('');
                                  }}
                                  className="p-1 rounded-lg hover:bg-[#f6f7f9] text-[#4a3a68] cursor-pointer"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                {!g.checkedInAt ? (
                                  <button
                                    type="button"
                                    title="Manual check-in"
                                    onClick={() => void handleManualCheckIn(g)}
                                    className="px-2 py-1 rounded-full bg-[#fff2ea] hover:bg-[#ffe5d4] text-[#d24a00] text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                  >
                                    <UserCheck className="w-3 h-3" />
                                    <span>Check in</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    title="Undo check-in"
                                    onClick={() => void handleUndoCheckIn(g)}
                                    className="p-1 rounded-lg hover:bg-[#fff2ea] text-[#d24a00] cursor-pointer"
                                  >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  title="Delete guest"
                                  onClick={() => {
                                    setDeletingGuest(g);
                                    setDeleteTypedConfirm('');
                                  }}
                                  className="p-1 rounded-lg hover:bg-[#fdeef1] text-[#ce0035] cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Pinned Pagination Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#4a3a68] shrink-0">
                <p className="font-mono-num">
                  Showing {pagination.totalFiltered === 0 ? 0 : (pagination.page - 1) * pagination.pageSize + 1}–
                  {Math.min(pagination.page * pagination.pageSize, pagination.totalFiltered)} of{' '}
                  {pagination.totalFiltered.toLocaleString()} guest(s)
                </p>
                <div className="flex items-center gap-2">
                  <select
                    aria-label="Rows per page"
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                    className="px-2 py-1 rounded-lg border border-[#e0e4ea] bg-white text-xs"
                  >
                    <option value={50}>50 / page</option>
                    <option value={100}>100 / page</option>
                    <option value={200}>200 / page</option>
                  </select>
                  <button
                    type="button"
                    disabled={pagination.page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1 rounded-full border border-[#e0e4ea] bg-white disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                    <span>Prev</span>
                  </button>
                  <span className="font-mono-num px-1">
                    {pagination.page} / {pagination.totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={pagination.page >= pagination.totalPages}
                    onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
                    className="px-3 py-1 rounded-full border border-[#e0e4ea] bg-white disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <span>Next</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* SUB-VIEW 2: SEND WHATSAPP & UNRECEIVED DAILY-LIMIT RECOVERY */}
          {flowSection === 'messaging' && (
            <div className="flex-1 min-h-0 flex flex-col gap-3">
              {currentEvent.practiceMode && (
                <div className="px-4 py-2 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs font-semibold flex items-center gap-2 shrink-0">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>PRACTICE MODE: no real messages are being sent</span>
                </div>
              )}

              {/* Daily Limit / Unreceived Recovery Strip */}
              <div
                className={`sso-panel px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 shrink-0 ${
                  pausedCapBatches.length > 0 ? 'border-[#d24a00]/50 bg-[#fff2ea]/70' : 'bg-[#f4efff]/50'
                }`}
              >
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#2e2145]">
                    {isViewer
                      ? 'WhatsApp messaging summary (view-only)'
                      : pausedCapBatches.length > 0
                        ? 'Tubelight daily limit / quota reached — batch paused automatically'
                        : 'Send only to guests who have not received yet (daily-limit safe)'}
                  </p>
                  <p className="text-[11px] text-[#4a3a68]">
                    Sent today: <span className="font-mono-num font-semibold">{sentToday}</span>
                    {currentEvent.dailyCap != null ? ` / ${currentEvent.dailyCap} (${remainingDailyCap} left)` : ''}. Re-running only targets not-sent &amp; failed recipients—already-sent guests are never duplicated.
                  </p>
                </div>

                {!isViewer && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setTemplatesModalMsg('');
                        setTemplatesModalOpen(true);
                      }}
                      className="px-3 py-1.5 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] hover:bg-[#f4efff] text-[11px] font-label inline-flex items-center gap-1 cursor-pointer"
                    >
                      <MessageSquare className="w-3 h-3" />
                      <span>Message Templates</span>
                    </button>
                    <button
                      type="button"
                      disabled={pendingInviteCount === 0}
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'invite',
                          scope: 'pending',
                          recipientCount: pendingInviteCount,
                        })
                      }
                      className="px-3 py-1.5 rounded-full bg-[#4e0e96] text-white text-[11px] font-label cursor-pointer disabled:opacity-40"
                    >
                      Unreceived Invites ({pendingInviteCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => openPersonalInviteModal()}
                      className="px-3 py-1.5 rounded-full bg-[#6d28d9] hover:bg-[#5b21b6] text-white text-[11px] font-label inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Send className="w-3 h-3" />
                      <span>Personalised invite (CSV)</span>
                    </button>
                    {pendingInviteCount > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setMarkInvitedModal({
                            scope: 'all_unreceived',
                            count: pendingInviteCount,
                          })
                        }
                        className="px-3 py-1.5 rounded-full bg-white border border-[#297a31] text-[#297a31] hover:bg-[#edf9ee] text-[11px] font-label cursor-pointer"
                      >
                        Mark all invited (no send)
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={qrUnreceivedCount === 0}
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'pass',
                          scope: 'pending',
                          recipientCount: qrUnreceivedCount,
                        })
                      }
                      className="px-3 py-1.5 rounded-full bg-[#0d6fa8] text-white text-[11px] font-label cursor-pointer disabled:opacity-40"
                    >
                      Unreceived QR for Yes ({qrUnreceivedCount})
                    </button>
                    <button
                      type="button"
                      disabled={(counts.reminder1Unreceived ?? 0) === 0}
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'reminder_1',
                          scope: 'pending',
                          audience: 'all_invited',
                          recipientCount: counts.reminder1Unreceived ?? 0,
                        })
                      }
                      className="px-3 py-1.5 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer disabled:opacity-40"
                    >
                      Unreceived R1 ({counts.reminder1Unreceived ?? 0})
                    </button>
                    <button
                      type="button"
                      disabled={(counts.reminder2Unreceived ?? 0) === 0}
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'reminder_2',
                          scope: 'pending',
                          audience: 'all_invited',
                          recipientCount: counts.reminder2Unreceived ?? 0,
                        })
                      }
                      className="px-3 py-1.5 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer disabled:opacity-40"
                    >
                      Unreceived R2 ({counts.reminder2Unreceived ?? 0})
                    </button>
                    <button
                      type="button"
                      disabled={(counts.reminder3Unreceived ?? 0) === 0}
                      onClick={() =>
                        setBulkConfirm({
                          kind: 'reminder_3',
                          scope: 'pending',
                          audience: 'all_invited',
                          recipientCount: counts.reminder3Unreceived ?? 0,
                        })
                      }
                      className="px-3 py-1.5 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer disabled:opacity-40"
                    >
                      Unreceived R3 ({counts.reminder3Unreceived ?? 0})
                    </button>
                  </div>
                )}
              </div>

              {testFeedback && (
                <div
                  className={`px-4 py-2 rounded-xl text-xs flex items-center justify-between gap-3 shrink-0 ${
                    testFeedback.ok ? 'bg-[#edf9ee] text-[#297a31]' : 'bg-[#fdeef1] text-[#ce0035]'
                  }`}
                >
                  <span>{testFeedback.text}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setDeliveryStatusFilter(testFeedback.ok ? 'all' : 'failed');
                      setNavTab('delivery');
                    }}
                    className="font-label underline cursor-pointer shrink-0"
                  >
                    Delivery report
                  </button>
                </div>
              )}

              {/* Compact 5-Stage Cards Grid */}
              <div className="flex-1 min-h-0 overflow-y-auto pr-0.5 space-y-3">
                {/* Steps 2, 3, 4 */}
                <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                  {/* Step 2: Send the invite */}
                  <section className="sso-panel p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-label text-[11px] text-[#4e0e96]">Step 2 · Invite</span>
                        <span className="text-[11px] font-mono-num text-[#656c78]">
                          Unreceived: {pendingInviteCount}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-lg text-[#2e2145]">Send the invite</h2>
                        <button
                          type="button"
                          onClick={() => {
                            setTemplatesModalMsg('');
                            setTemplatesModalOpen(true);
                          }}
                          className="text-[11px] font-label text-[#4e0e96] hover:underline cursor-pointer"
                        >
                          Change template
                        </button>
                      </div>
                      <p className="text-xs text-[#4a3a68] truncate">
                        Regular: <span className="font-mono-num">{currentEvent.templateInvite || 'Not set'}</span> ({currentEvent.templateLanguage}) · {formatBodyVarsLabel(currentEvent.templateInviteBodyVars, 'none')}
                      </p>
                      {currentEvent.templateInvitePersonal &&
                        currentEvent.templateInvitePersonal.trim().toLowerCase() !==
                          (currentEvent.templateInvite || '').trim().toLowerCase() && (
                        <div className="flex items-center justify-between gap-2 text-[11px] text-[#4a3a68]">
                          <p className="truncate">
                            Personalised: <span className="font-mono-num">{currentEvent.templateInvitePersonal}</span> ·{' '}
                            {formatBodyVarsLabel(currentEvent.templateInvitePersonalBodyVars, 'guest_name')}
                          </p>
                          <button
                            type="button"
                            onClick={() => openPersonalInviteModal()}
                            className="shrink-0 font-label text-[#4e0e96] hover:underline cursor-pointer"
                          >
                            Send now
                          </button>
                        </div>
                      )}

                      {(activeInviteBatch || activePersonalInviteBatch) && (
                        <div className="space-y-1.5">
                          {[
                            { label: 'Regular invite', batch: activeInviteBatch },
                            { label: 'Personalised invite', batch: activePersonalInviteBatch },
                          ]
                            .filter((item): item is { label: string; batch: SendBatchItem } => Boolean(item.batch))
                            .map(({ label, batch }) => {
                              const queuedCount = Math.max(0, batch.totalCount - batch.processedCount);
                              const batchStartedMs = batch.createdAt ? Date.parse(batch.createdAt) : 0;
                              const delayedStart =
                                batch.status === 'running' &&
                                batch.processedCount === 0 &&
                                batchStartedMs > 0 &&
                                nowTickMs - batchStartedMs > 10_000;
                              return (
                                <div key={batch.id} className="p-2.5 rounded-xl bg-[#f4efff] space-y-1.5">
                                  <div className="flex justify-between text-[11px] font-medium text-[#2e2145]">
                                    <span>
                                      {label}:{' '}
                                      {batch.status === 'paused_cap'
                                        ? 'Daily limit paused'
                                        : batch.status.replace('_', ' ')}
                                    </span>
                                    <span className="font-mono-num">
                                      Queued: {queuedCount} · Sent: {batch.sentCount} · Failed: {batch.failedCount}
                                    </span>
                                  </div>
                                  <div className="w-full h-1.5 rounded-full bg-white overflow-hidden">
                                    <div
                                      className="h-full bg-[#4e0e96]"
                                      style={{
                                        width: `${Math.round((batch.processedCount / Math.max(1, batch.totalCount)) * 100)}%`,
                                      }}
                                    />
                                  </div>
                                  {delayedStart && (
                                    <p className="text-[11px] text-[#ce0035] font-medium">
                                      Background batch has not started processing within 10 seconds yet.
                                    </p>
                                  )}
                                  {batch.recentFailures && batch.recentFailures.length > 0 && (
                                    <ul className="text-[11px] text-[#ce0035] list-disc list-inside space-y-0.5">
                                      {batch.recentFailures.slice(0, 4).map((f, idx) => (
                                        <li key={idx}>
                                          {f.guestName}: {f.error}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  <div className="flex items-center justify-between gap-2">
                                    {batch.status === 'paused_cap' && (
                                      <span className="text-[11px] text-[#d24a00]">{batch.deferredCount} left</span>
                                    )}
                                    {!isViewer &&
                                      (batch.status === 'running' ? (
                                        <button
                                          type="button"
                                          onClick={() => void handleBatchControl(batch.id, 'stop')}
                                          className="px-3 py-1 rounded-full bg-[#ce0035] text-white text-[11px] font-label cursor-pointer"
                                        >
                                          Stop
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={() => void handleBatchControl(batch.id, 'resume')}
                                          className="px-3 py-1 rounded-full bg-[#4e0e96] text-white text-[11px] font-label cursor-pointer"
                                        >
                                          Resume batch
                                        </button>
                                      ))}
                                  </div>
                                </div>
                              );
                            })}
                        </div>
                      )}

                      {!isViewer && (
                        <div className="flex gap-2">
                          <input
                            type="tel"
                            value={testPhones.invite}
                            onChange={(e) => setTestPhones((p) => ({ ...p, invite: e.target.value }))}
                            placeholder="Test 10-digit number"
                            className="flex-1 px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSendTestTemplate('invite')}
                            className="px-3 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer"
                          >
                            Test
                          </button>
                        </div>
                      )}
                    </div>

                    {!isViewer && (
                      <div className="space-y-2">
                        <button
                          type="button"
                          disabled={pendingInviteCount === 0}
                          onClick={() =>
                            setBulkConfirm({
                              kind: 'invite',
                              scope: 'pending',
                              recipientCount: pendingInviteCount,
                            })
                          }
                          className="w-full sso-primary-gradient text-white font-label text-xs py-2.5 rounded-full cursor-pointer disabled:opacity-45"
                        >
                          Send regular invite to unreceived ({pendingInviteCount})
                        </button>
                        <button
                          type="button"
                          onClick={() => openPersonalInviteModal()}
                          className="w-full px-3 py-2 rounded-full border border-[#4e0e96] bg-[#f4efff] hover:bg-[#e7dcfb] text-[#4e0e96] font-label text-xs cursor-pointer"
                        >
                          Send personalised invite (
                          {currentEvent.templateInvitePersonal &&
                          currentEvent.templateInvitePersonal.trim().toLowerCase() !==
                            (currentEvent.templateInvite || '').trim().toLowerCase()
                            ? currentEvent.templateInvitePersonal
                            : 'CSV / VIP'}
                          )
                        </button>
                        {pendingInviteCount > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setMarkInvitedModal({
                                scope: 'all_unreceived',
                                count: pendingInviteCount,
                              })
                            }
                            className="w-full px-3 py-2 rounded-full bg-[#edf9ee] border border-[#297a31]/40 hover:bg-[#dff4e1] text-[11px] font-label text-[#297a31] cursor-pointer"
                          >
                            Already invited in previous sheet/tool? Mark all {pendingInviteCount.toLocaleString()} invited (no send)
                          </button>
                        )}
                      </div>
                    )}
                  </section>

                  {/* Step 3: QR on Yes + Catch-up Unreceived QR */}
                  <section className="sso-panel p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-label text-[11px] text-[#4e0e96]">Step 3 · QR on Yes</span>
                        <span className="text-[11px] font-mono-num text-[#656c78]">
                          Yes: {counts.saidYes} · QR sent: {counts.qrSent}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-lg text-[#2e2145]">QR Pass on Yes</h2>
                        {!isViewer && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setTemplatesModalMsg('');
                                setTemplatesModalOpen(true);
                              }}
                              className="text-[11px] font-label text-[#4e0e96] hover:underline cursor-pointer"
                            >
                              Template
                            </button>
                            <button
                              type="button"
                              onClick={() => void handlePatchEventField({ qrOnYes: !currentEvent.qrOnYes })}
                              className={`px-3 py-1 rounded-full text-[11px] font-label cursor-pointer ${
                                currentEvent.qrOnYes ? 'bg-[#297a31] text-white' : 'bg-[#e0e4ea] text-[#2e2145]'
                              }`}
                            >
                              Auto: {currentEvent.qrOnYes ? 'ON' : 'OFF'}
                            </button>
                          </div>
                        )}
                      </div>
                      <p className="text-xs text-[#4a3a68] truncate">
                        <span className="font-mono-num">{currentEvent.templatePass || 'Not set'}</span> · {formatBodyVarsLabel(currentEvent.templatePassBodyVars, 'guest_name')}
                      </p>

                      {activePassBatch && (
                        <div className="p-2.5 rounded-xl bg-[#eaf5fb] space-y-1">
                          <div className="flex justify-between text-[11px] text-[#2e2145]">
                            <span>{activePassBatch.status === 'paused_cap' ? 'Daily limit paused' : activePassBatch.status}</span>
                            <span className="font-mono-num">
                              {activePassBatch.processedCount} / {activePassBatch.totalCount}
                            </span>
                          </div>
                          {!isViewer && (
                            <div className="flex gap-2">
                              {activePassBatch.status === 'running' ? (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchControl(activePassBatch.id, 'stop')}
                                  className="px-3 py-1 rounded-full bg-[#ce0035] text-white text-[11px] font-label cursor-pointer"
                                >
                                  Stop
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchControl(activePassBatch.id, 'resume')}
                                  className="px-3 py-1 rounded-full bg-[#0d6fa8] text-white text-[11px] font-label cursor-pointer"
                                >
                                  Resume
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {!isViewer && (
                        <div className="flex gap-2">
                          <input
                            type="tel"
                            value={testPhones.pass}
                            onChange={(e) => setTestPhones((p) => ({ ...p, pass: e.target.value }))}
                            placeholder="Test 10-digit number"
                            className="flex-1 px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSendTestTemplate('pass')}
                            className="px-3 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer"
                          >
                            Test
                          </button>
                        </div>
                      )}
                    </div>

                    {!isViewer && (
                      <button
                        type="button"
                        disabled={qrUnreceivedCount === 0}
                        onClick={() =>
                          setBulkConfirm({
                            kind: 'pass',
                            scope: 'pending',
                            recipientCount: qrUnreceivedCount,
                          })
                        }
                        className="w-full px-4 py-2.5 rounded-full bg-[#0d6fa8] hover:bg-[#095683] text-white font-label text-xs cursor-pointer disabled:opacity-45"
                      >
                        Send QR to Yes unreceived ({qrUnreceivedCount})
                      </button>
                    )}
                  </section>

                  {/* Step 4: Reminders 1, 2, 3 */}
                  <section className="sso-panel p-4 flex flex-col justify-between gap-3">
                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-label text-[11px] text-[#4e0e96]">Step 4 · Reminders</span>
                        <span className="text-[11px] font-mono-num text-[#656c78]">
                          R1:{counts.reminder1Sent} R2:{counts.reminder2Sent} R3:{counts.reminder3Sent}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1.5">
                        {([
                          ['reminder_1', 'Reminder 1'],
                          ['reminder_2', 'Reminder 2'],
                          ['reminder_3', 'Reminder 3'],
                        ] as const).map(([w, lbl]) => (
                          <button
                            key={w}
                            type="button"
                            onClick={() => setReminderWave(w)}
                            className={`py-1.5 rounded-xl text-[11px] font-label cursor-pointer border ${
                              reminderWave === w
                                ? 'bg-[#4e0e96] text-white border-[#4e0e96]'
                                : 'bg-[#f6f7f9] text-[#4a3a68] border-[#e0e4ea]'
                            }`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center justify-between gap-2 text-xs text-[#4a3a68]">
                        <span className="truncate font-mono-num">
                          {(reminderWave === 'reminder_2'
                            ? currentEvent.templateReminder2 || currentEvent.templateReminder
                            : reminderWave === 'reminder_3'
                              ? currentEvent.templateReminder3 || currentEvent.templateReminder
                              : currentEvent.templateReminder) || 'Template not picked yet'}
                        </span>
                        {!isViewer && (
                          <button
                            type="button"
                            onClick={() => {
                              setTemplatesModalMsg('');
                              setTemplatesModalOpen(true);
                            }}
                            className="text-[11px] font-label text-[#4e0e96] hover:underline shrink-0 cursor-pointer"
                          >
                            Pick template
                          </button>
                        )}
                      </div>
                      <select
                        value={reminderAudience}
                        onChange={(e) => setReminderAudience(e.target.value as 'all_invited' | 'yes_only' | 'not_checked_in')}
                        className="w-full px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs bg-white"
                      >
                        <option value="all_invited">All invited (unreceived for wave)</option>
                        <option value="yes_only">Confirmed Yes only (unreceived)</option>
                        <option value="not_checked_in">Not checked in yet (unreceived)</option>
                      </select>

                      {activeReminderBatch && (
                        <div className="p-2.5 rounded-xl bg-[#f4efff] space-y-1">
                          <div className="flex justify-between text-[11px] text-[#2e2145]">
                            <span>
                              {activeReminderBatch.kind.replace('_', ' ')} ·{' '}
                              {activeReminderBatch.status === 'paused_cap' ? 'Daily limit paused' : activeReminderBatch.status}
                            </span>
                            <span className="font-mono-num">
                              {activeReminderBatch.processedCount}/{activeReminderBatch.totalCount}
                            </span>
                          </div>
                          {!isViewer && (
                            <div className="flex gap-2">
                              {activeReminderBatch.status === 'running' ? (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchControl(activeReminderBatch.id, 'stop')}
                                  className="px-3 py-1 rounded-full bg-[#ce0035] text-white text-[11px] font-label cursor-pointer"
                                >
                                  Stop
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchControl(activeReminderBatch.id, 'resume')}
                                  className="px-3 py-1 rounded-full bg-[#4e0e96] text-white text-[11px] font-label cursor-pointer"
                                >
                                  Resume
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {!isViewer && (
                        <div className="flex gap-2">
                          <input
                            type="tel"
                            value={testPhones.reminder}
                            onChange={(e) => setTestPhones((p) => ({ ...p, reminder: e.target.value }))}
                            placeholder="Test 10-digit number"
                            className="flex-1 px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSendTestTemplate(reminderWave === 'reminder_1' ? 'reminder' : reminderWave)}
                            className="px-3 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer"
                          >
                            Test
                          </button>
                        </div>
                      )}
                    </div>

                    {!isViewer && (
                      <button
                        type="button"
                        disabled={eligibleReminderCount === 0}
                        onClick={() =>
                          setBulkConfirm({
                            kind: reminderWave,
                            scope: 'pending',
                            audience: reminderAudience,
                            recipientCount: eligibleReminderCount,
                          })
                        }
                        className="w-full sso-primary-gradient text-white font-label text-xs py-2.5 rounded-full cursor-pointer disabled:opacity-45"
                      >
                        Send {reminderWave.replace('_', ' ')} unreceived ({eligibleReminderCount})
                      </button>
                    )}
                    {currentEvent && <ReminderPhotosPanel eventSlug={currentEvent.slug} isViewer={isViewer} />}
                    {currentEvent && <Reminder4Panel eventId={currentEvent.id} isViewer={isViewer} compact />}
                  </section>
                </div>

                {/* Steps 4B & 4C */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  <section className="sso-panel p-4 flex flex-col justify-between gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-label text-[11px] text-[#0d6fa8]">Step 4B · Arrival</span>
                        <h2 className="text-base text-[#2e2145]">Check-in welcome message</h2>
                      </div>
                      {!isViewer && (
                        <button
                          type="button"
                          onClick={() => void handlePatchEventField({ sendOnCheckin: !currentEvent.sendOnCheckin })}
                          className={`px-3 py-1 rounded-full text-[11px] font-label cursor-pointer ${
                            currentEvent.sendOnCheckin ? 'bg-[#297a31] text-white' : 'bg-[#e0e4ea] text-[#2e2145]'
                          }`}
                        >
                          Auto on scan: {currentEvent.sendOnCheckin ? 'ON' : 'OFF'}
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-[#656c78] flex items-center justify-between gap-2">
                      <span className="truncate">
                        Template: <span className="font-mono-num text-[#2e2145]">{currentEvent.templateCheckin || 'Not set'}</span> · Sent: {counts.checkinMsgSent} · Unreceived: {eligibleCheckinMsgCount}
                      </span>
                      {!isViewer && (
                        <button
                          type="button"
                          onClick={() => {
                            setTemplatesModalMsg('');
                            setTemplatesModalOpen(true);
                          }}
                          className="text-[11px] font-label text-[#4e0e96] hover:underline shrink-0 cursor-pointer"
                        >
                          Pick template
                        </button>
                      )}
                    </p>
                    {!isViewer && (
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="tel"
                          value={testPhones.checkin_msg}
                          onChange={(e) => setTestPhones((p) => ({ ...p, checkin_msg: e.target.value }))}
                          placeholder="Test 10-digit"
                          className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                        />
                        <button
                          type="button"
                          onClick={() => void handleSendTestTemplate('checkin_msg')}
                          className="px-3 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer"
                        >
                          Test
                        </button>
                        <button
                          type="button"
                          disabled={eligibleCheckinMsgCount === 0 || !currentEvent.templateCheckin}
                          onClick={() =>
                            setBulkConfirm({
                              kind: 'checkin_msg',
                              scope: 'pending',
                              recipientCount: eligibleCheckinMsgCount,
                            })
                          }
                          className="px-4 py-1.5 rounded-full border border-[#0d6fa8] text-[#0d6fa8] hover:bg-[#eaf5fb] font-label text-[11px] cursor-pointer disabled:opacity-45"
                        >
                          Send to unreceived ({eligibleCheckinMsgCount})
                        </button>
                      </div>
                    )}
                  </section>

                  <section className="sso-panel p-4 flex flex-col justify-between gap-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <span className="font-label text-[11px] text-[#297a31]">Step 4C · Post-event</span>
                        <h2 className="text-base text-[#2e2145]">Thank-you message</h2>
                      </div>
                      <select
                        value={thankyouAudience}
                        onChange={(e) => setThankyouAudience(e.target.value as 'checked_in' | 'yes_only' | 'all_invited')}
                        className="px-2.5 py-1 rounded-xl border border-[#e0e4ea] text-xs bg-white"
                      >
                        <option value="checked_in">Checked-in ({counts.checkedIn})</option>
                        <option value="yes_only">Confirmed Yes ({counts.saidYes})</option>
                        <option value="all_invited">All invited ({counts.inviteSent})</option>
                      </select>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#656c78]">
                      <span className="truncate">
                        Template: <span className="font-mono-num text-[#2e2145]">{currentEvent.templateThankyou || 'Not set'}</span> · Sent: {counts.thankyouSent}
                      </span>
                      {!isViewer && (
                        <button
                          type="button"
                          onClick={() => {
                            setTemplatesModalMsg('');
                            setTemplatesModalOpen(true);
                          }}
                          className="text-[11px] font-label text-[#4e0e96] hover:underline shrink-0 cursor-pointer"
                        >
                          Pick template
                        </button>
                      )}
                      {activeThankyouBatch && (
                        <span className="text-[#297a31] font-mono-num">
                          Batch: {activeThankyouBatch.processedCount}/{activeThankyouBatch.totalCount}
                          {!isViewer &&
                            (activeThankyouBatch.status === 'running' ? (
                              <button
                                type="button"
                                onClick={() => void handleBatchControl(activeThankyouBatch.id, 'stop')}
                                className="ml-2 text-[#ce0035] underline cursor-pointer"
                              >
                                Stop
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void handleBatchControl(activeThankyouBatch.id, 'resume')}
                                className="ml-2 text-[#4e0e96] underline cursor-pointer"
                              >
                                Resume
                              </button>
                            ))}
                        </span>
                      )}
                    </div>
                    {!isViewer && (
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="tel"
                          value={testPhones.thankyou}
                          onChange={(e) => setTestPhones((p) => ({ ...p, thankyou: e.target.value }))}
                          placeholder="Test 10-digit"
                          className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                        />
                        <button
                          type="button"
                          onClick={() => void handleSendTestTemplate('thankyou')}
                          className="px-3 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-[11px] font-label cursor-pointer"
                        >
                          Test
                        </button>
                        <button
                          type="button"
                          disabled={eligibleThankyouCount === 0 || !currentEvent.templateThankyou}
                          onClick={() =>
                            setBulkConfirm({
                              kind: 'thankyou',
                              scope: 'pending',
                              audience: thankyouAudience,
                              recipientCount: eligibleThankyouCount,
                            })
                          }
                          className="px-4 py-1.5 rounded-full sso-primary-gradient text-white font-label text-[11px] cursor-pointer disabled:opacity-45"
                        >
                          Send to unreceived ({eligibleThankyouCount})
                        </button>
                      </div>
                    )}
                  </section>
                </div>
              </div>
            </div>
          )}

          {/* SUB-VIEW 3: DOOR SCANNER, USB SELF CHECK-IN KIOSK & qr_invite GOOGLE SHEETS */}
          {flowSection === 'door_sheets' && (
            <section className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-2 gap-3">
              {/* Step 5: Door Scanner & USB Kiosk */}
              <div className="sso-panel p-5 flex flex-col justify-between gap-4 overflow-y-auto">
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="font-label text-[11px] text-[#4e0e96]">Step 5 · Event day</p>
                      <h2 className="text-xl text-[#2e2145]">Door scanner &amp; USB Self Check-in Kiosk</h2>
                    </div>
                    {!isViewer && (
                      <div className="flex gap-1.5">
                        {(['draft', 'live', 'closed'] as const).map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() => void handlePatchEventField({ status: st })}
                            className={`px-3 py-1.5 rounded-full text-[11px] font-label cursor-pointer ${
                              currentEvent.status === st
                                ? st === 'live'
                                  ? 'bg-[#297a31] text-white'
                                  : st === 'closed'
                                    ? 'bg-[#ce0035] text-white'
                                    : 'bg-[#4e0e96] text-white'
                                : 'bg-[#f6f7f9] text-[#4a3a68]'
                            }`}
                          >
                            {st}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <p className="text-xs text-[#4a3a68]">
                    Set event to <strong>Live</strong> for WhatsApp replies and gate check-ins. Use the <strong>USB Self Check-in Kiosk</strong> link on a desk PC/tablet with your Posiflow 2D USB barcode scanner.
                  </p>

                  <div className="p-3.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] flex items-center justify-between gap-3">
                    <div>
                      <p className="text-xs text-[#656c78]">Staff 6-digit Event PIN (fixed for team)</p>
                      <p className="font-mono-num text-2xl tracking-[0.2em] text-[#2e2145]">{currentEvent.staffPin}</p>
                    </div>
                    {!isViewer && currentEvent.staffPin !== '344004' && (
                      <button
                        type="button"
                        onClick={() => void handlePatchEventField({ staffPin: '344004' })}
                        className="px-3.5 py-1.5 rounded-full bg-white border border-[#e0e4ea] text-xs font-label text-[#4e0e96] cursor-pointer"
                      >
                        Reset to 344004
                      </button>
                    )}
                  </div>

                  <div className="p-3.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold text-[#2e2145]">Standard Door Scanner (Camera / Staff)</p>
                        <code className="text-[11px] font-mono-num text-[#656c78] block truncate">{scannerUrl}</code>
                      </div>
                      <div className="flex gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleCopy(scannerUrl, 'scanner')}
                          className="px-3 py-1.5 rounded-full bg-white border border-[#e0e4ea] text-[11px] font-ui cursor-pointer inline-flex items-center gap-1"
                        >
                          {copiedKey === 'scanner' ? <Check className="w-3 h-3 text-[#297a31]" /> : <Copy className="w-3 h-3" />}
                          <span>{copiedKey === 'scanner' ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            window.history.pushState({}, '', `/scan/${encodeURIComponent(currentEvent.slug)}`);
                            window.dispatchEvent(new PopStateEvent('popstate'));
                          }}
                          className="sso-primary-gradient text-white px-3.5 py-1.5 rounded-full text-[11px] font-label inline-flex items-center gap-1 cursor-pointer"
                        >
                          <span>Open</span>
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    <div className="pt-2.5 border-t border-[#e0e4ea] flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold text-[#4e0e96] inline-flex items-center gap-1">
                          <Usb className="w-3.5 h-3.5" />
                          <span>USB Self Check-in Kiosk (Hands-free auto-scan)</span>
                        </p>
                        <code className="text-[11px] font-mono-num text-[#656c78] block truncate">{usbKioskUrl}</code>
                      </div>
                      <div className="flex gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleCopy(usbKioskUrl, 'usb_kiosk')}
                          className="px-3 py-1.5 rounded-full bg-white border border-[#e0e4ea] text-[11px] font-ui cursor-pointer inline-flex items-center gap-1"
                        >
                          {copiedKey === 'usb_kiosk' ? <Check className="w-3 h-3 text-[#297a31]" /> : <Copy className="w-3 h-3" />}
                          <span>{copiedKey === 'usb_kiosk' ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            window.history.pushState({}, '', `/scan/${encodeURIComponent(currentEvent.slug)}?mode=usb`);
                            window.dispatchEvent(new PopStateEvent('popstate'));
                          }}
                          className="bg-[#297a31] hover:bg-[#1f6126] text-white px-3.5 py-1.5 rounded-full text-[11px] font-label inline-flex items-center gap-1 cursor-pointer"
                        >
                          <span>Launch Kiosk</span>
                          <ExternalLink className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Google Sheets Zero-Code Connect + Optional Advanced Bridge */}
              <div className="sso-panel p-5 space-y-3.5 overflow-y-auto">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="font-label text-[11px] text-[#297a31]">Two-way live sync</p>
                    <h2 className="text-xl text-[#2e2145]">Google Sheet</h2>
                  </div>
                  <FileSpreadsheet className="w-5 h-5 text-[#297a31] shrink-0" />
                </div>

                <p className="text-xs text-[#4a3a68]">
                  Paste any Google Sheet link below. We automatically create the <code className="font-mono-num text-[#4e0e96]">qr_invite</code> tab and keep names, RSVPs, QR status, reminders, and check-ins synced both ways.
                </p>

                <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] text-xs space-y-1">
                  {sheetStatus?.connected ? (
                    <>
                      <p className="text-[#2e2145]">
                        <strong>Sheet: connected to</strong> {sheetStatus.sheetName || sheetStatus.sheetId} (tab{' '}
                        <code className="font-mono-num text-[#4e0e96]">{sheetStatus.sheetTab}</code>)
                      </p>
                      <p className="text-[#4a3a68]">
                        Last written to sheet: <strong className="font-mono-num">{sheetStatus.lastWrittenIst || 'Not yet'}</strong> ·{' '}
                        <span className={sheetStatus.pendingCount > 0 ? 'font-semibold text-[#d24a00]' : ''}>
                          {sheetStatus.pendingCount} change(s) waiting
                        </span>
                      </p>
                      {(sheetStatus.permissionLost || sheetStatus.waitingOver5Min || sheetStatus.lastError) && (
                        <p className="text-[#ce0035] font-semibold">
                          Warning:{' '}
                          {sheetStatus.permissionLost
                            ? 'Google Sheet permission lost — reconnect the sheet.'
                            : sheetStatus.waitingOver5Min
                              ? 'Sheet updates have been waiting more than 5 minutes.'
                              : sheetStatus.lastError}
                        </p>
                      )}
                      {sheetStatus.permanentAccessActive ? (
                        <p className="text-[#297a31] font-semibold">
                          Permanent saving is ON — the sheet updates by itself at all times. Nobody needs to stay signed in or reconnect.
                        </p>
                      ) : sheetStatus.permanentAccountEmail ? (
                        <div className="mt-1 p-2.5 rounded-lg bg-[#fff8e6] border border-[#f0dca0] text-[#4a3a68] space-y-1">
                          <p className="font-semibold text-[#2e2145]">Make saving permanent (one time only)</p>
                          <p>
                            Open the Google Sheet, press Share, add this address as <strong>Editor</strong> and press Send:
                          </p>
                          <p className="font-mono-num text-[#4e0e96] break-all select-all">{sheetStatus.permanentAccountEmail}</p>
                          <p>
                            Within 2 minutes this box turns green. After that the sheet updates by itself, also when the dashboard is closed.
                          </p>
                          {sheetStatus.permanentAccessError && (
                            <p className="text-[#ce0035]">{sheetStatus.permanentAccessError}</p>
                          )}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <p className="text-[#656c78]">No Google Sheet connected yet.</p>                  )}
                </div>

                {!isViewer && (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <div className="sm:col-span-2">
                        <label className="block text-[11px] text-[#4a3a68] mb-1">Google Sheet link or ID</label>
                        <input
                          type="text"
                          value={settingsForm.sheetId ?? ''}
                          onChange={(e) => {
                            const extracted = extractSheetIdClient(e.target.value);
                            setSettingsForm((f) => ({ ...f, sheetId: extracted }));
                          }}
                          placeholder="https://docs.google.com/spreadsheets/d/..."
                          className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-[#4a3a68] mb-1">Sheet tab name</label>
                        <input
                          type="text"
                          value={settingsForm.sheetTab ?? 'qr_invite'}
                          onChange={(e) => setSettingsForm((f) => ({ ...f, sheetTab: e.target.value }))}
                          placeholder="qr_invite"
                          className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={sheetsBusy}
                        onClick={() =>
                          void handleConnectAndSyncSheets(!sheetsTokenReady, {
                            sheetId: settingsForm.sheetId ?? '',
                            sheetTab: settingsForm.sheetTab ?? 'qr_invite',
                            assumeAllInvited: sheetAssumeAllInvited,
                          })
                        }
                        className="sso-primary-gradient text-white px-4 py-2 rounded-full text-[11px] font-label cursor-pointer disabled:opacity-50"
                      >
                        {sheetsBusy
                          ? 'Syncing...'
                          : sheetsTokenReady
                            ? 'Sync Sheet Now'
                            : 'Connect Google Account & Sync'}
                      </button>

                      {sheetStatus?.connected && (
                        <button
                          type="button"
                          disabled={sheetWriteAllBusy}
                          onClick={() => void handleWriteEverythingToSheetNow()}
                          className="px-4 py-2 rounded-full border border-[#297a31] bg-[#edf9ee] hover:bg-[#dff4e1] text-[#297a31] text-[11px] font-label cursor-pointer disabled:opacity-50"
                        >
                          {sheetWriteAllBusy ? 'Writing...' : 'Write everything to sheet now'}
                        </button>
                      )}

                      <label className="inline-flex items-center gap-1.5 text-xs text-[#4a3a68] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={currentEvent.sheetAutoSync}
                          onChange={(e) => void handlePatchEventField({ sheetAutoSync: e.target.checked })}
                        />
                        <span>Keep synced every 30s</span>
                      </label>
                    </div>

                    <label className="flex items-start gap-2 p-2.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] text-[11px] text-[#2e2145] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={sheetAssumeAllInvited}
                        onChange={(e) => setSheetAssumeAllInvited(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        <strong className="font-semibold">Previous sheet import: mark sheet rows as already invited (history only)</strong>
                        <span className="block text-[#4a3a68]">
                          Tick before syncing if this sheet came from a previous tool and invites were already sent — preserves Yes/No, QR &amp; check-ins without sending WhatsApp.
                        </span>
                      </span>
                    </label>
                  </>
                )}

                {(sheetsStatusMsg || currentEvent.sheetLastSyncIst || currentEvent.sheetLastError) && (
                  <div className="text-[11px] space-y-1.5 text-[#4a3a68] bg-[#f6f7f9] p-2.5 rounded-xl">
                    {sheetsStatusMsg && <p className="text-[#2e2145] font-medium">{sheetsStatusMsg}</p>}
                    {sheetsStatusMsg.toLowerCase().includes('popup') && (
                      <div className="flex flex-wrap items-center gap-2 pt-0.5">
                        <a
                          href={typeof window !== 'undefined' ? window.location.href : '/'}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] font-label"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>Open in New Tab</span>
                        </a>
                      </div>
                    )}
                    {currentEvent.sheetLastSyncIst && <p>Last synced: {currentEvent.sheetLastSyncIst} IST</p>}
                    {currentEvent.sheetLastError && <p className="text-[#ce0035]">{currentEvent.sheetLastError}</p>}
                  </div>
                )}

                {/* Collapsible Advanced Bridge Section (hidden by default for non-coders) */}
                {!isViewer && (
                  <div className="pt-2 border-t border-[#e0e4ea]">
                    <button
                      type="button"
                      onClick={() => setAdvancedBridgeOpen((v) => !v)}
                      className="w-full flex items-center justify-between text-xs text-[#656c78] hover:text-[#2e2145] py-1 cursor-pointer"
                    >
                      <span>Advanced (optional): Sync &amp; auto-reply even when laptop is closed</span>
                      <ChevronDown className={`w-4 h-4 transition-transform ${advancedBridgeOpen ? 'rotate-180' : ''}`} />
                    </button>

                    {advancedBridgeOpen && (
                      <div className="mt-2 p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs font-semibold text-[#2e2145]">Apps Script Web App URL</p>
                          <button
                            type="button"
                            onClick={() => void handleOpenBridgeScript()}
                            className="px-3 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] text-[11px] font-label inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Code2 className="w-3.5 h-3.5" />
                            <span>Open Code.gs</span>
                          </button>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <input
                            type="url"
                            value={settingsForm.appsScriptUrl ?? ''}
                            onChange={(e) => setSettingsForm((f) => ({ ...f, appsScriptUrl: e.target.value }))}
                            placeholder="https://script.google.com/macros/s/.../exec"
                            className="flex-1 min-w-[200px] px-3 py-1.5 rounded-xl border border-[#e0e4ea] bg-white text-xs font-mono-num"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              await handlePatchEventField({ appsScriptUrl: settingsForm.appsScriptUrl ?? '' });
                              setSheetsStatusMsg('Saved Apps Script Web App URL.');
                            }}
                            className="px-3.5 py-1.5 rounded-full border border-[#4e0e96] bg-white text-[#4e0e96] text-[11px] font-label cursor-pointer"
                          >
                            Save URL
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {/* SUB-VIEW 4: WEBHOOK STATUS & SIMULATE REPLY */}
          {flowSection === 'webhook' && (
            <section className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-3">
              {/* Webhook Status Panel */}
              <div className="lg:col-span-7 sso-panel p-5 flex flex-col gap-3 min-h-0">
                <div className="flex items-center justify-between gap-3 shrink-0">
                  <div>
                    <p className="font-label text-[11px] text-[#4e0e96]">Incoming replies</p>
                    <h2 className="text-xl text-[#2e2145]">Webhook status</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadWebhookStatus()}
                    className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-[11px] font-label text-[#4e0e96] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Refresh</span>
                  </button>
                </div>

                <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] flex items-center justify-between gap-2 shrink-0">
                  <code className="text-xs font-mono-num text-[#2e2145] break-all">{organiser.webhookUrl}</code>
                  <button
                    type="button"
                    onClick={() => void handleCopy(organiser.webhookUrl, 'flow_webhook')}
                    className="shrink-0 px-3 py-1.5 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-xs font-ui font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    {copiedKey === 'flow_webhook' ? (
                      <Check className="w-3.5 h-3.5 text-[#297a31]" />
                    ) : (
                      <Copy className="w-3.5 h-3.5 text-[#4e0e96]" />
                    )}
                    <span>{copiedKey === 'flow_webhook' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs shrink-0">
                  <div className="p-2.5 rounded-xl bg-[#f6f7f9]">
                    <p className="text-[#656c78]">Last webhook call received</p>
                    <p className="font-mono-num font-semibold text-[#2e2145] mt-0.5">
                      {webhookStatus.lastCallIst || 'Never'}
                    </p>
                  </div>
                  <div className="p-2.5 rounded-xl bg-[#f6f7f9]">
                    <p className="text-[#656c78]">Received today</p>
                    <p className="font-mono-num font-semibold text-[#2e2145] mt-0.5">{webhookStatus.countToday}</p>
                  </div>
                </div>

                {webhookStatus.totalCalls === 0 ? (
                  <div className="p-4 rounded-xl bg-[#f4efff] border border-[#cdb4f4] text-sm text-[#2e2145]">
                    Tubelight is not sending replies to this app yet. Yes/No answers will not arrive here until this address is saved in Tubelight.
                  </div>
                ) : (
                  <div className="flex-1 min-h-0 overflow-auto border border-[#e0e4ea] rounded-xl bg-white">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="bg-[#f6f7f9] text-[#4a3a68] border-b border-[#e0e4ea] sticky top-0">
                        <tr>
                          <th className="p-2 font-label text-[10px]">Time (IST)</th>
                          <th className="p-2 font-label text-[10px]">Last 4</th>
                          <th className="p-2 font-label text-[10px]">Reply text</th>
                          <th className="p-2 font-label text-[10px]">Matched guest</th>
                          <th className="p-2 font-label text-[10px]">Action taken</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#e0e4ea] bg-white">
                        {webhookStatus.calls.map((c) => (
                          <tr key={c.id}>
                            <td className="p-2 font-mono-num text-[#656c78] whitespace-nowrap">{c.createdIst}</td>
                            <td className="p-2 font-mono-num text-[#2e2145]">{c.senderLast4}</td>
                            <td className="p-2 text-[#2e2145]">{c.replyText}</td>
                            <td className="p-2 font-medium text-[#2e2145]">{c.matchedGuest}</td>
                            <td className="p-2 text-[#4a3a68]">{c.actionTaken}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Simulate a Reply Tool (Organiser only) */}
              <div className="lg:col-span-5 sso-panel p-5 flex flex-col justify-between gap-3 overflow-y-auto">
                <div className="space-y-3">
                  {currentEvent.practiceMode && (
                    <div className="px-3.5 py-2 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs font-semibold flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0" />
                      <span>PRACTICE MODE: no real messages are being sent</span>
                    </div>
                  )}
                  <div>
                    <p className="font-label text-[11px] text-[#4e0e96]">Test Yes -&gt; QR pass chain</p>
                    <h2 className="text-xl text-[#2e2145]">Simulate a reply</h2>
                    <p className="text-xs text-[#4a3a68] mt-1">
                      Calls the exact same RSVP and QR pass sender used when a guest taps Yes or No on WhatsApp.
                    </p>
                  </div>

                  {isViewer ? (
                    <p className="text-xs text-[#656c78] p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea]">
                      Viewer accounts cannot trigger simulated WhatsApp replies or send QR passes.
                    </p>
                  ) : (
                    <>
                      <div>
                        <label className="block text-xs font-medium text-[#4a3a68] mb-1">Choose a guest</label>
                        <select
                          value={simGuestId}
                          onChange={(e) => setSimGuestId(Number(e.target.value))}
                          className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                        >
                          {guests.length === 0 && <option value={0}>Add a guest first</option>}
                          {guests.map((g) => (
                            <option key={g.id} value={g.id}>
                              {g.name} (ending {g.phone.slice(-4)})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-[#4a3a68] mb-1">Reply choice</label>
                        <div className="grid grid-cols-2 gap-2">
                          {(['yes', 'no'] as const).map((choice) => (
                            <button
                              key={choice}
                              type="button"
                              onClick={() => setSimIntent(choice)}
                              className={`py-2 rounded-xl border text-xs font-label cursor-pointer ${
                                simIntent === choice
                                  ? choice === 'yes'
                                    ? 'bg-[#297a31] text-white border-[#297a31]'
                                    : 'bg-[#ce0035] text-white border-[#ce0035]'
                                  : 'bg-white text-[#4a3a68] border-[#e0e4ea]'
                              }`}
                            >
                              {choice === 'yes' ? 'Yes' : 'No'}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex flex-col gap-2 pt-1">
                        <button
                          type="button"
                          disabled={simBusy || !simGuestId}
                          onClick={() => {
                            const target = guests.find((g) => g.id === simGuestId);
                            if (!target) return;
                            if (simIntent === 'yes') {
                              setPassConfirmAction({ guest: target, mode: 'simulate_reply', intent: 'yes' });
                            } else {
                              void handleSimulateReplyDirect(target, 'no');
                            }
                          }}
                          className="w-full sso-primary-gradient text-white font-label text-xs py-2.5 rounded-full cursor-pointer disabled:opacity-45"
                        >
                          {simBusy ? 'Running...' : 'Simulate reply'}
                        </button>
                        <button
                          type="button"
                          disabled={simBusy || !simGuestId}
                          onClick={() => {
                            const target = guests.find((g) => g.id === simGuestId);
                            if (!target) return;
                            if (simIntent === 'yes') {
                              setPassConfirmAction({ guest: target, mode: 'test_webhook', intent: 'yes' });
                            } else {
                              void handleTestOwnWebhook(target, 'no');
                            }
                          }}
                          className="w-full px-4 py-2 rounded-full border border-[#4e0e96] text-[#4e0e96] hover:bg-[#f4efff] font-label text-xs cursor-pointer disabled:opacity-45"
                        >
                          Send a test call to my own webhook
                        </button>
                      </div>
                    </>
                  )}

                  {simFeedback && (
                    <div
                      className={`p-3 rounded-xl text-xs ${
                        simFeedback.ok ? 'bg-[#edf9ee] text-[#297a31]' : 'bg-[#fdeef1] text-[#ce0035]'
                      }`}
                    >
                      {simFeedback.text}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}
        </main>
      )}

      {/* DELIVERY REPORT TAB */}
      {navTab === 'delivery' && (
        <main className="max-w-[1280px] mx-auto px-4 sm:px-6 py-3 flex flex-col gap-3 lg:h-[calc(100vh-68px)] lg:overflow-hidden">
          <div className="sso-panel px-4 py-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div>
              <h1 className="text-xl text-[#2e2145]">WhatsApp Delivery Report</h1>
              <p className="text-xs text-[#656c78]">
                Accepted by Tubelight vs live WhatsApp Delivered / Read / Failed callbacks.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void loadDeliveryReport()}
                className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-xs font-label text-[#4e0e96] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Refresh</span>
              </button>
              <select
                value={deliveryKindFilter}
                onChange={(e) => setDeliveryKindFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs bg-white"
              >
                <option value="all">All types</option>
                <option value="invite">Invite</option>
                <option value="pass">QR pass</option>
                <option value="reminder">All Reminders (1–3)</option>
                <option value="reminder_2">Reminder 2</option>
                <option value="reminder_3">Reminder 3</option>
                <option value="checkin_msg">Check-in welcome</option>
                <option value="thankyou">Thank-you</option>
                <option value="test">Test</option>
              </select>
              <select
                value={deliveryStatusFilter}
                onChange={(e) => setDeliveryStatusFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-xl border border-[#e0e4ea] text-xs bg-white"
              >
                <option value="all">All statuses</option>
                <option value="sent">Sent (accepted)</option>
                <option value="delivered">Delivered</option>
                <option value="read">Read</option>
                <option value="failed">Failed</option>
                <option value="practice">Practice</option>
              </select>
              <button
                type="button"
                onClick={() =>
                  void handleDownloadExport(
                    `/api/organiser/events/${currentEvent.id}/delivery-report.csv`,
                    `delivery-${currentEvent.slug}.csv`,
                  )
                }
                className="sso-primary-gradient text-white px-4 py-1.5 rounded-full text-xs font-label inline-flex items-center gap-1 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export CSV</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 shrink-0">
            {[
              { label: 'Shown records', val: deliveryLogs.length, filterVal: 'all', tone: 'text-[#2e2145]' },
              {
                label: 'Accepted (Sent)',
                val: deliveryLogs.filter((l) => l.status === 'sent').length,
                filterVal: 'sent',
                tone: 'text-[#4e0e96]',
              },
              {
                label: 'Delivered / Read',
                val: deliveryLogs.filter((l) => l.status === 'delivered' || l.status === 'read').length,
                filterVal: 'delivered',
                tone: 'text-[#297a31]',
              },
              {
                label: 'Failed',
                val: deliveryLogs.filter((l) => l.status === 'failed').length,
                filterVal: 'failed',
                tone: 'text-[#ce0035]',
              },
            ].map((stat) => (
              <button
                key={stat.label}
                type="button"
                onClick={() => setDeliveryStatusFilter(stat.filterVal)}
                className="sso-card px-4 py-2.5 text-left hover:border-[#4e0e96] transition-colors cursor-pointer flex items-baseline justify-between"
              >
                <span className="font-label text-[11px] text-[#656c78]">{stat.label}</span>
                <span className={`font-mono-num text-xl font-semibold ${stat.tone}`}>{stat.val}</span>
              </button>
            ))}
          </div>

          <div className="sso-card flex-1 min-h-0 overflow-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead className="bg-[#f6f7f9] border-b border-[#e0e4ea] text-[#4a3a68] sticky top-0 z-10">
                <tr>
                  <th className="p-2.5 font-label text-[11px]">Time (IST)</th>
                  <th className="p-2.5 font-label text-[11px]">Guest</th>
                  <th className="p-2.5 font-label text-[11px]">Phone</th>
                  <th className="p-2.5 font-label text-[11px]">Type</th>
                  <th className="p-2.5 font-label text-[11px]">Template</th>
                  <th className="p-2.5 font-label text-[11px]">Status</th>
                  <th className="p-2.5 font-label text-[11px]">Error / Delivery details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#e0e4ea]">
                {deliveryLogs.length === 0 && (
                  <tr>
                    <td colSpan={7} className="p-8 text-center text-[#656c78]">
                      No delivery records match these filters yet.
                    </td>
                  </tr>
                )}
                {deliveryLogs.map((log) => (
                  <tr key={log.id} className={log.status === 'failed' ? 'bg-[#fdeef1]/35' : ''}>
                    <td className="p-2.5 font-mono-num text-xs text-[#656c78]">
                      <div>{log.createdIst}</div>
                      {log.updatedIst && log.updatedIst !== log.createdIst && (
                        <div className="text-[11px] text-[#656c78]/80">Updated {log.updatedIst}</div>
                      )}
                    </td>
                    <td className="p-2.5 font-medium text-[#2e2145]">{log.guestName}</td>
                    <td className="p-2.5 font-mono-num text-xs">{log.phone}</td>
                    <td className="p-2.5 capitalize">{log.kind}</td>
                    <td className="p-2.5 font-mono-num text-xs">{log.templateName}</td>
                    <td className="p-2.5">
                      <StatusLabel status={log.status} />
                    </td>
                    <td className="p-2.5 text-xs max-w-sm">
                      {log.status === 'failed' ? (
                        <div className="space-y-0.5 text-[#ce0035]">
                          <p className="font-medium">
                            {log.errorCode ? `[Error ${log.errorCode}] ` : ''}
                            {log.errorDetail || 'Delivery failed'}
                          </p>
                          {log.rawResponse && log.rawResponse !== log.errorDetail && (
                            <p className="text-[11px] font-mono-num text-[#656c78] break-words">
                              Provider: {log.rawResponse}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="text-[#4a3a68] space-y-0.5">
                          <p>
                            {log.status === 'delivered' || log.status === 'read'
                              ? `Confirmed ${log.status} by WhatsApp`
                              : log.status === 'sent'
                                ? 'Accepted by Tubelight (awaiting delivery report)'
                                : log.status === 'practice'
                                  ? 'Recorded in practice mode'
                                  : log.status}
                          </p>
                          {log.rawResponse && (
                            <p className="text-[11px] font-mono-num text-[#656c78] break-words truncate max-w-xs" title={log.rawResponse}>
                              {log.rawResponse}
                            </p>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </main>
      )}

      {/* ACTIVITY LOG TAB */}
      {navTab === 'activity' && (
        <main className="max-w-[1000px] mx-auto px-4 sm:px-6 py-3 flex flex-col gap-3 lg:h-[calc(100vh-68px)] lg:overflow-hidden">
          <div className="sso-panel px-5 py-3 shrink-0 flex items-center justify-between">
            <div>
              <p className="font-label text-[11px] text-[#4e0e96]">Audit trail</p>
              <h1 className="text-xl text-[#2e2145]">Activity log</h1>
            </div>
            <button
              type="button"
              onClick={() => void loadActivityLog()}
              className="px-3 py-1.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f4efff] text-xs font-label text-[#4e0e96] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Refresh</span>
            </button>
          </div>
          <div className="sso-card divide-y divide-[#e0e4ea] flex-1 min-h-0 overflow-y-auto">
            {activityLogs.length === 0 && (
              <p className="p-8 text-center text-[#656c78]">No activity recorded yet.</p>
            )}
            {activityLogs.map((item) => (
              <div key={item.id} className="p-3.5 flex flex-wrap items-center justify-between gap-2 text-sm">
                <div>
                  <p className="text-[#2e2145] font-medium">{item.details}</p>
                  <p className="text-xs text-[#656c78]">{item.actor}</p>
                </div>
                <span className="font-mono-num text-xs text-[#656c78]">{item.createdIst}</span>
              </div>
            ))}
          </div>
        </main>
      )}

      {/* SETTINGS TAB */}
      {navTab === 'settings' && (
        <main className="max-w-[1200px] mx-auto px-4 sm:px-6 py-7 space-y-8">
          <form onSubmit={handleSaveSettings} className="sso-panel p-6 sm:p-8 space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <p className="font-label text-xs text-[#4e0e96]">Event configuration</p>
                <h1 className="text-3xl text-[#2e2145]">{currentEvent.name}</h1>
              </div>
              {!isViewer ? (
                <button
                  type="submit"
                  disabled={savingSettings}
                  className="sso-primary-gradient text-white font-label text-xs px-7 py-3.5 rounded-full cursor-pointer"
                >
                  {savingSettings ? 'Saving...' : 'Save event settings'}
                </button>
              ) : (
                <span className="px-4 py-2 rounded-full bg-[#f4efff] text-[#4e0e96] text-xs font-label">
                  Read-only viewer
                </span>
              )}
            </div>

            {settingsMsg && (
              <p className="text-sm px-4 py-3 rounded-xl bg-[#edf9ee] text-[#297a31]">{settingsMsg}</p>
            )}

            {events.length > 1 && (
              <div className="p-3.5 rounded-xl bg-[#f4efff] border border-[#cdb4f4] flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-[#2e2145]">
                  <p className="font-semibold">Reuse templates &amp; QR pass design from a past event</p>
                  <p className="text-[#4a3a68]">Copies all 7 Tubelight templates, body settings, artwork, and scanner PIN without affecting your guest list.</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={copySetupSourceId}
                    onChange={(e) => setCopySetupSourceId(Number(e.target.value))}
                    className="px-3 py-1.5 rounded-xl border border-[#e0e4ea] bg-white text-xs text-[#2e2145]"
                  >
                    {events
                      .filter((ev) => ev.id !== currentEvent.id)
                      .map((ev) => (
                        <option key={ev.id} value={ev.id}>
                          {ev.name} ({ev.eventDate})
                        </option>
                      ))}
                  </select>
                  <button
                    type="button"
                    disabled={copySetupBusy || !copySetupSourceId}
                    onClick={() => void handleCopySetupFromEvent(copySetupSourceId, true)}
                    className="px-4 py-1.5 rounded-full bg-[#4e0e96] text-white text-xs font-label cursor-pointer disabled:opacity-45"
                  >
                    {copySetupBusy ? 'Copying...' : 'Copy into this event'}
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Event name</label>
                <input
                  type="text"
                  value={settingsForm.name ?? ''}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, name: e.target.value }))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Date</label>
                <input
                  type="date"
                  value={settingsForm.eventDate ?? ''}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, eventDate: e.target.value }))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">Start (IST)</label>
                  <input
                    type="time"
                    value={settingsForm.startTime ?? ''}
                    onChange={(e) => setSettingsForm((f) => ({ ...f, startTime: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">End (IST)</label>
                  <input
                    type="time"
                    value={settingsForm.endTime ?? ''}
                    onChange={(e) => setSettingsForm((f) => ({ ...f, endTime: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Venue name</label>
                <input
                  type="text"
                  value={settingsForm.venueName ?? ''}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, venueName: e.target.value }))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Venue address</label>
                <input
                  type="text"
                  value={settingsForm.venueAddress ?? ''}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, venueAddress: e.target.value }))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Pass ID prefix (2-4 letters)</label>
                <input
                  type="text"
                  maxLength={4}
                  value={settingsForm.passPrefix ?? 'SSO'}
                  onChange={(e) =>
                    setSettingsForm((f) => ({
                      ...f,
                      passPrefix: e.target.value.toUpperCase().replace(/[^A-Z]/g, ''),
                    }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
            </div>

            <div className="pt-4 border-t border-[#e0e4ea] space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-xs font-label text-[#4e0e96]">WhatsApp templates (must match approved Tubelight names)</p>
                <button
                  type="button"
                  disabled={tlTemplatesLoading}
                  onClick={() => void handleLoadTubelightTemplates()}
                  className="px-4 py-2 rounded-full border border-[#4e0e96] text-[#4e0e96] hover:bg-[#f4efff] text-xs font-label cursor-pointer"
                >
                  {tlTemplatesLoading ? 'Loading templates...' : 'Load templates from Tubelight'}
                </button>
              </div>

              {tlTemplatesError && (
                <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{tlTemplatesError}</p>
              )}
              {tlTemplatesNotice && (
                <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{tlTemplatesNotice}</p>
              )}

              {tlTemplates.length > 0 && (
                <div className="p-3.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2 max-h-64 overflow-y-auto">
                  <p className="text-xs text-[#4a3a68]">
                    Click a stage button to assign any template (detected body placeholders are shown next to each name):
                  </p>
                  <div className="divide-y divide-[#e0e4ea]">
                    {tlTemplates.map((tpl) => {
                      const detectedLabel =
                        tpl.bodyParamCount === null
                          ? 'vars unknown'
                          : tpl.bodyParamCount === 0
                            ? '0 body vars (None)'
                            : tpl.bodyParamCount === 1
                              ? '1 body var ({{1}})'
                              : `${tpl.bodyParamCount} body vars`;
                      const detectedVars: TemplateBodyVars | undefined =
                        tpl.bodyParamCount === null ? undefined : tpl.bodyParamCount === 0 ? 'none' : 'guest_name';
                      return (
                        <div key={`${tpl.name}:${tpl.language}`} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-num font-semibold text-[#2e2145]">{tpl.name}</span>
                            <span className="text-[#656c78]">({tpl.language}{tpl.status ? ` · ${tpl.status}` : ''})</span>
                            <span
                              className={`font-mono-num px-2 py-0.5 rounded-md text-[11px] ${
                                tpl.bodyParamCount === 0
                                  ? 'bg-[#edf9ee] text-[#297a31]'
                                  : tpl.bodyParamCount != null
                                    ? 'bg-[#f4efff] text-[#4e0e96]'
                                    : 'bg-white text-[#656c78] border border-[#e0e4ea]'
                              }`}
                            >
                              {detectedLabel}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateInvite: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templateInviteBodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] cursor-pointer"
                            >
                              Invite
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateInvitePersonal: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(tpl.bodyParamCount != null
                                    ? {
                                        templateInvitePersonalBodyVars:
                                          tpl.bodyParamCount >= 2
                                            ? 'guest_name_and_note'
                                            : tpl.bodyParamCount === 0
                                              ? 'none'
                                              : 'guest_name',
                                      }
                                    : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#6d28d9] cursor-pointer"
                            >
                              Personal Invite
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templatePass: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templatePassBodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] cursor-pointer"
                            >
                              Pass
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateReminder: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templateReminderBodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] cursor-pointer"
                            >
                              R1
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateReminder2: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templateReminder2BodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] cursor-pointer"
                            >
                              R2
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateReminder3: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templateReminder3BodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-[#4e0e96] cursor-pointer"
                            >
                              R3
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateCheckin: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templateCheckinBodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#eaf5fb] text-[#0d6fa8] cursor-pointer"
                            >
                              Check-in
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setSettingsForm((f) => ({
                                  ...f,
                                  templateThankyou: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(detectedVars ? { templateThankyouBodyVars: detectedVars } : {}),
                                }))
                              }
                              className="px-2 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#edf9ee] text-[#297a31] cursor-pointer"
                            >
                              Thank-you
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Invite template name</label>
                    <input
                      type="text"
                      value={settingsForm.templateInvite ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templateInvite: e.target.value }))}
                      placeholder="e.g. sso_andheri_invite_ver4"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Body variables</label>
                    <select
                      aria-label="Invite template body variables"
                      value={settingsForm.templateInviteBodyVars ?? 'none'}
                      onChange={(e) =>
                        setSettingsForm((f) => ({
                          ...f,
                          templateInviteBodyVars: e.target.value as TemplateBodyVars,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                    >
                      <option value="none">None</option>
                      <option value="guest_name">{'Guest name ({{1}})'}</option>
                    </select>
                  </div>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Pass template name</label>
                    <input
                      type="text"
                      value={settingsForm.templatePass ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templatePass: e.target.value }))}
                      placeholder="e.g. sso_andheri_pass_attendance_confirm_v3"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Body variables</label>
                    <select
                      aria-label="Pass template body variables"
                      value={settingsForm.templatePassBodyVars ?? 'guest_name'}
                      onChange={(e) =>
                        setSettingsForm((f) => ({
                          ...f,
                          templatePassBodyVars: e.target.value as TemplateBodyVars,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                    >
                      <option value="none">None</option>
                      <option value="guest_name">{'Guest name ({{1}})'}</option>
                    </select>
                  </div>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Reminder 1 template</label>
                    <input
                      type="text"
                      value={settingsForm.templateReminder ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templateReminder: e.target.value }))}
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Body variables</label>
                    <select
                      aria-label="Reminder 1 template body variables"
                      value={settingsForm.templateReminderBodyVars ?? 'guest_name'}
                      onChange={(e) =>
                        setSettingsForm((f) => ({
                          ...f,
                          templateReminderBodyVars: e.target.value as TemplateBodyVars,
                        }))
                      }
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                    >
                      <option value="none">None</option>
                      <option value="guest_name">{'Guest name ({{1}})'}</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">Template language</label>
                  <input
                    type="text"
                    value={settingsForm.templateLanguage ?? 'en'}
                    onChange={(e) => setSettingsForm((f) => ({ ...f, templateLanguage: e.target.value }))}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                  />
                </div>
              </div>

              {/* Personalised Invite Default (optional) */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-[#e0e4ea]">
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">Personalised invite template (optional)</label>
                  <input
                    type="text"
                    value={settingsForm.templateInvitePersonal ?? ''}
                    onChange={(e) => setSettingsForm((f) => ({ ...f, templateInvitePersonal: e.target.value }))}
                    placeholder="e.g. sso_vip_personal_invite"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">Personalised invite body variables</label>
                  <select
                    aria-label="Personalised invite template body variables"
                    value={settingsForm.templateInvitePersonalBodyVars ?? 'guest_name'}
                    onChange={(e) =>
                      setSettingsForm((f) => ({
                        ...f,
                        templateInvitePersonalBodyVars: e.target.value as TemplateBodyVars,
                      }))
                    }
                    className="w-full px-3 py-2.5 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                  >
                    <option value="none">None</option>
                    <option value="guest_name">{'Guest name ({{1}})'}</option>
                    <option value="guest_name_and_note">{'Guest name + note ({{1}}, {{2}})'}</option>
                  </select>
                  <p className="text-[11px] text-[#656c78] mt-1">
                    Sent from <span className="font-semibold">Personalised invite (CSV)</span> — if this template has a picture at the top, pick &ldquo;Upload personalised image&rdquo; and upload the picture there.
                  </p>
                </div>
              </div>

              {/* Additional Journey Templates: Reminder 2, Reminder 3, Check-in Welcome, Thank-you */}
              <div className="grid grid-cols-1 md:grid-cols-4 gap-4 pt-3 border-t border-[#e0e4ea]">
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Reminder 2 (optional, falls back to R1)</label>
                    <input
                      type="text"
                      value={settingsForm.templateReminder2 ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templateReminder2: e.target.value }))}
                      placeholder="Defaults to Reminder 1"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <select
                    aria-label="Reminder 2 body variables"
                    value={settingsForm.templateReminder2BodyVars ?? 'guest_name'}
                    onChange={(e) =>
                      setSettingsForm((f) => ({
                        ...f,
                        templateReminder2BodyVars: e.target.value as TemplateBodyVars,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                  >
                    <option value="none">None</option>
                    <option value="guest_name">{'Guest name ({{1}})'}</option>
                  </select>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Reminder 3 (optional, falls back to R1)</label>
                    <input
                      type="text"
                      value={settingsForm.templateReminder3 ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templateReminder3: e.target.value }))}
                      placeholder="Defaults to Reminder 1"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <select
                    aria-label="Reminder 3 body variables"
                    value={settingsForm.templateReminder3BodyVars ?? 'guest_name'}
                    onChange={(e) =>
                      setSettingsForm((f) => ({
                        ...f,
                        templateReminder3BodyVars: e.target.value as TemplateBodyVars,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                  >
                    <option value="none">None</option>
                    <option value="guest_name">{'Guest name ({{1}})'}</option>
                  </select>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Check-in welcome template</label>
                    <input
                      type="text"
                      value={settingsForm.templateCheckin ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templateCheckin: e.target.value }))}
                      placeholder="e.g. sso_andheri_welcome"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <select
                    aria-label="Check-in welcome body variables"
                    value={settingsForm.templateCheckinBodyVars ?? 'guest_name'}
                    onChange={(e) =>
                      setSettingsForm((f) => ({
                        ...f,
                        templateCheckinBodyVars: e.target.value as TemplateBodyVars,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                  >
                    <option value="none">None</option>
                    <option value="guest_name">{'Guest name ({{1}})'}</option>
                  </select>
                  <label className="inline-flex items-center gap-2 text-xs text-[#2e2145] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(settingsForm.sendOnCheckin)}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, sendOnCheckin: e.target.checked }))}
                    />
                    <span>Auto-send when scanned</span>
                  </label>
                </div>
                <div className="space-y-2">
                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">Thank-you template</label>
                    <input
                      type="text"
                      value={settingsForm.templateThankyou ?? ''}
                      onChange={(e) => setSettingsForm((f) => ({ ...f, templateThankyou: e.target.value }))}
                      placeholder="e.g. sso_andheri_thankyou"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                    />
                  </div>
                  <select
                    aria-label="Thank-you body variables"
                    value={settingsForm.templateThankyouBodyVars ?? 'guest_name'}
                    onChange={(e) =>
                      setSettingsForm((f) => ({
                        ...f,
                        templateThankyouBodyVars: e.target.value as TemplateBodyVars,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-sm bg-white"
                  >
                    <option value="none">None</option>
                    <option value="guest_name">{'Guest name ({{1}})'}</option>
                  </select>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Invite picture link (or upload below)</label>
                <input
                  type="url"
                  value={settingsForm.inviteImageUrl ?? ''}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, inviteImageUrl: e.target.value }))}
                  placeholder="https://..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Daily sending cap (optional)</label>
                <input
                  type="number"
                  min={1}
                  value={settingsForm.dailyCap ?? ''}
                  onChange={(e) =>
                    setSettingsForm((f) => ({
                      ...f,
                      dailyCap: e.target.value ? Number(e.target.value) : null,
                    }))
                  }
                  placeholder="No cap"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Send pace (ms per message, min 50)</label>
                <input
                  type="number"
                  min={50}
                  max={10000}
                  step={50}
                  value={settingsForm.sendRateMs ?? 500}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, sendRateMs: Number(e.target.value) }))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Parallel workers (1–8)</label>
                <input
                  type="number"
                  min={1}
                  max={8}
                  value={settingsForm.sendConcurrency ?? 2}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, sendConcurrency: Number(e.target.value) }))}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-6 pt-2">
              <label className="inline-flex items-center gap-2 text-sm text-[#2e2145] cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(settingsForm.practiceMode)}
                  onChange={(e) => setSettingsForm((f) => ({ ...f, practiceMode: e.target.checked }))}
                />
                <span>Practice mode (record sends without calling Tubelight)</span>
              </label>

              {!isViewer && (
                <label className="inline-flex items-center gap-2 text-sm text-[#4e0e96] font-medium cursor-pointer">
                  <Upload className="w-4 h-4" />
                  <span>Upload invitation header picture</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg"
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      const form = new FormData();
                      form.append('file', file);
                      const res = await apiFetch(`/api/organiser/events/${currentEvent.id}/invite-image`, {
                        method: 'POST',
                        body: form,
                      });
                      if (res.ok) {
                        setSettingsMsg('Invitation header picture uploaded.');
                        await onReloadOrganiser();
                      }
                    }}
                  />
                </label>
              )}
            </div>

            <div className="pt-4 border-t border-[#e0e4ea] grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">
                  Phrases counted as Yes (one per line)
                </label>
                <textarea
                  rows={4}
                  value={yesPhrasesText}
                  onChange={(e) => setYesPhrasesText(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">
                  Phrases counted as No (one per line)
                </label>
                <textarea
                  rows={4}
                  value={noPhrasesText}
                  onChange={(e) => setNoPhrasesText(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                />
              </div>
            </div>
          </form>

          {/* Visual Drag-and-Resize Pass Artwork Editor */}
          {!isViewer && (
            <div className="sso-panel p-6 sm:p-8 space-y-4">
              <h2 className="text-2xl text-[#2e2145]">Pass artwork and layout</h2>
              <PassLayoutEditor
                event={currentEvent}
                onLayoutSaved={() => {
                  void onReloadOrganiser().then(() => flushBackup());
                }}
                onArtworkUploaded={() => {
                  void onReloadOrganiser().then(() => flushBackup());
                }}
              />
            </div>
          )}

          {/* Tubelight Connection & Webhook + Organiser Allowlist */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="sso-panel p-6 sm:p-8 space-y-4">
              <h2 className="text-2xl text-[#2e2145]">Tubelight connection and webhook</h2>
              <p className="text-xs text-[#656c78]">
                Give this HTTPS webhook address to Tubelight so Yes and No button taps arrive automatically:
              </p>
              <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] flex items-center justify-between gap-2">
                <code className="text-xs font-mono-num text-[#2e2145] break-all">{organiser.webhookUrl}</code>
                <button
                  type="button"
                  onClick={() => void handleCopy(organiser.webhookUrl, 'settings_webhook')}
                  className="shrink-0 px-3 py-1.5 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#f4efff] text-xs font-ui font-medium inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedKey === 'settings_webhook' ? (
                    <Check className="w-3.5 h-3.5 text-[#297a31]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-[#4e0e96]" />
                  )}
                  <span>{copiedKey === 'settings_webhook' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              {!isViewer && (
                <div className="space-y-3">
                  <input
                    type="text"
                    value={tlUser}
                    onChange={(e) => setTlUser(e.target.value)}
                    placeholder="Tubelight username"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                  />
                  <input
                    type="password"
                    value={tlPass}
                    onChange={(e) => setTlPass(e.target.value)}
                    placeholder={organiser.tubelightConfigured ? 'Password saved (enter to replace)' : 'Tubelight password'}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                  />
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await apiFetch('/api/organiser/settings/tubelight', {
                          method: 'POST',
                          body: JSON.stringify({ username: tlUser, password: tlPass }),
                        });
                        if (res.ok) {
                          setTlPass('');
                          setTlTestMsg({ ok: true, text: 'Tubelight credentials saved.' });
                          await onReloadOrganiser();
                        }
                      }}
                      className="sso-primary-gradient text-white px-5 py-2.5 rounded-full text-xs font-label cursor-pointer"
                    >
                      Save credentials
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await apiFetch('/api/organiser/settings/tubelight/test', { method: 'POST' });
                        const d = await res.json();
                        setTlTestMsg({ ok: Boolean(d.ok), text: d.message });
                      }}
                      className="px-5 py-2.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <PlugZap className="w-4 h-4" />
                      <span>Test connection</span>
                    </button>
                  </div>
                  {tlTestMsg && (
                    <p className={`text-sm px-3 py-2 rounded-xl ${tlTestMsg.ok ? 'bg-[#edf9ee] text-[#297a31]' : 'bg-[#fdeef1] text-[#ce0035]'}`}>
                      {tlTestMsg.text}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-6">
              {currentEvent && <EventExtrasPanel eventId={currentEvent.id} isViewer={isViewer} />}

              <div className="sso-panel p-6 sm:p-8 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="space-y-1">
                    <h2 className="text-2xl text-[#2e2145] flex items-center gap-2">
                      <Users className="w-5 h-5 text-[#4e0e96]" />
                      <span>Organiser access &amp; allowlist</span>
                    </h2>
                    <p className="text-sm text-[#4a3a68]">
                      Your role: <span className="font-semibold text-[#2e2145] capitalize">{organiser.role}</span> ({organiser.email})
                    </p>
                  </div>
                </div>

                {isOwner ? (
                  <div className="space-y-4">
                    <p className="text-xs text-[#656c78]">
                      Only Google accounts listed here can open the organiser dashboard. Viewers can look at every event, guest status, delivery report, and activity log, but cannot send messages, edit, import, or delete.
                    </p>

                    <form onSubmit={handleAddAllowlistMember} className="flex flex-wrap gap-2">
                      <input
                        type="email"
                        required
                        value={allowEmail}
                        onChange={(e) => setAllowEmail(e.target.value)}
                        placeholder="colleague@gmail.com"
                        className="flex-1 min-w-[200px] px-3.5 py-2 rounded-xl border border-[#e0e4ea] text-sm"
                      />
                      <select
                        value={allowRole}
                        onChange={(e) => setAllowRole(e.target.value as 'organiser' | 'viewer')}
                        className="px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-sm"
                      >
                        <option value="organiser">Organiser (send &amp; edit)</option>
                        <option value="viewer">Viewer (read-only)</option>
                      </select>
                      <button
                        type="submit"
                        disabled={allowBusy}
                        className="sso-primary-gradient text-white px-5 py-2 rounded-full text-xs font-label cursor-pointer disabled:opacity-50"
                      >
                        {allowBusy ? 'Saving...' : 'Add person'}
                      </button>
                    </form>

                    {allowError && (
                      <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{allowError}</p>
                    )}
                    {allowNotice && (
                      <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{allowNotice}</p>
                    )}

                    <div className="divide-y divide-[#e0e4ea] border border-[#e0e4ea] rounded-xl bg-white">
                      {allowlistMembers.map((m) => (
                        <div key={m.email} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <p className="font-semibold text-[#2e2145] truncate">{m.email}</p>
                            <p className="text-[11px] text-[#656c78]">
                              Added by {m.addedBy}
                            </p>
                          </div>
                          {m.role === 'owner' ? (
                            <span className="px-2.5 py-1 rounded-full bg-[#f4efff] text-[#4e0e96] font-label">
                              Owner
                            </span>
                          ) : (
                            <div className="flex items-center gap-2">
                              <select
                                value={m.role}
                                disabled={allowBusy}
                                onChange={(e) =>
                                  void handleChangeAllowlistRole(m.email, e.target.value as 'organiser' | 'viewer')
                                }
                                className="px-2.5 py-1 rounded-lg border border-[#e0e4ea] bg-white text-xs"
                              >
                                <option value="organiser">Organiser</option>
                                <option value="viewer">Viewer</option>
                              </select>
                              <button
                                type="button"
                                disabled={allowBusy}
                                onClick={() => void handleRemoveAllowlistMember(m.email)}
                                className="px-2.5 py-1 rounded-full border border-[#ce0035]/30 text-[#ce0035] hover:bg-[#fdeef1] font-label cursor-pointer"
                              >
                                Remove
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-[#656c78]">
                    Only the owner account can add or remove organiser and viewer accounts.
                  </p>
                )}
              </div>

              {(onSignIn || onSignOut) && (
                <div className="sso-panel p-6 sm:p-8 space-y-4">
                  <div className="space-y-1">
                    <h2 className="text-2xl text-[#2e2145]">Google account</h2>
                    <p className="text-sm text-[#4a3a68]">
                      Signed in as <span className="font-semibold text-[#2e2145]">{organiser.email}</span>
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-3">
                    {onSignIn && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await onSignIn();
                          } catch (err) {
                            setBannerError(err instanceof Error ? err.message : 'Google sign-in failed.');
                          }
                        }}
                        className="sso-primary-gradient text-white px-5 py-2.5 rounded-full text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <LogIn className="w-4 h-4" />
                        <span>Sign in / Switch Google account</span>
                      </button>
                    )}
                    {onSignOut && (
                      <button
                        type="button"
                        onClick={() => void onSignOut()}
                        className="px-5 py-2.5 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-[#2e2145] text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <LogOut className="w-4 h-4 text-[#4e0e96]" />
                        <span>Sign out</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!isViewer && (
                <div className="sso-panel p-6 sm:p-8 flex flex-col justify-between gap-4 border border-[#ce0035]/25">
                  <div className="space-y-2">
                    <p className="font-label text-xs text-[#ce0035]">Danger zone</p>
                    <h2 className="text-2xl text-[#2e2145]">Delete this event</h2>
                    <p className="text-sm text-[#4a3a68]">
                      Permanently remove <span className="font-semibold text-[#2e2145]">{currentEvent.name}</span>, all of its
                      guests, QR passes, delivery logs, staff scanner PIN sessions, and cloud backup. This cannot be undone.
                    </p>
                  </div>
                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={() => openDeleteEventModal(currentEvent)}
                      className="sso-crimson-gradient text-white px-5 py-2.5 rounded-full text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                      <span>Delete event permanently</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </main>
      )}

      {/* IMPORT PREVIEW MODAL */}
      {importOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="p-6 border-b border-[#e0e4ea] flex items-center justify-between">
              <h2 className="text-2xl text-[#2e2145]">Import guests</h2>
              <button type="button" onClick={() => setImportOpen(false)} className="text-xs font-label text-[#656c78] cursor-pointer">
                Close
              </button>
            </div>
            <div className="p-6 overflow-y-auto space-y-5">
              {!importPreview ? (
                <>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => setImportMode('paste')}
                      className={`px-4 py-2 rounded-full text-xs font-label cursor-pointer ${
                        importMode === 'paste' ? 'bg-[#4e0e96] text-white' : 'bg-[#f4efff] text-[#4e0e96]'
                      }`}
                    >
                      Paste lines
                    </button>
                    <button
                      type="button"
                      onClick={() => setImportMode('file')}
                      className={`px-4 py-2 rounded-full text-xs font-label cursor-pointer ${
                        importMode === 'file' ? 'bg-[#4e0e96] text-white' : 'bg-[#f4efff] text-[#4e0e96]'
                      }`}
                    >
                      Upload CSV or Excel
                    </button>
                  </div>

                  {importMode === 'paste' ? (
                    <div className="space-y-3">
                      <p className="text-sm text-[#4a3a68]">
                        Paste one guest per line (Name, Phone Number separated by comma or tab).
                      </p>
                      <textarea
                        rows={7}
                        value={pasteText}
                        onChange={(e) => setPasteText(e.target.value)}
                        placeholder={'Dr. Ananya Deshmukh, 9820123456\nDr. Vikram Kulkarni, +91 98209 87654'}
                        className="w-full px-4 py-3 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
                      />
                      <button
                        type="button"
                        disabled={importBusy || !pasteText.trim()}
                        onClick={() => void handlePreviewPaste()}
                        className="sso-primary-gradient text-white px-6 py-3 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
                      >
                        {importBusy ? 'Checking...' : 'Preview rows'}
                      </button>
                    </div>
                  ) : (
                    <label className="block border-2 border-dashed border-[#cdb4f4] rounded-2xl p-8 text-center cursor-pointer hover:bg-[#f4efff]/40">
                      <Upload className="w-8 h-8 text-[#4e0e96] mx-auto mb-2" />
                      <p className="text-sm font-medium text-[#2e2145]">Choose a .csv or .xlsx file</p>
                      <input
                        type="file"
                        accept=".csv,.xlsx,.xls"
                        className="hidden"
                        onChange={(e) => void handlePreviewFile(e.target.files?.[0])}
                      />
                    </label>
                  )}
                </>
              ) : (
                <div className="space-y-4">
                  {importPreview.sheetName && (
                    <div className="p-3 rounded-xl bg-[#f4efff] border border-[#cdb4f4] flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span>
                        Worksheet: <strong className="text-[#4e0e96]">{importPreview.sheetName}</strong>
                      </span>
                      {importPreview.availableSheets && importPreview.availableSheets.length > 1 && importFile && (
                        <label className="flex items-center gap-2">
                          <span className="text-[#4a3a68]">Switch tab:</span>
                          <select
                            value={importSheetName || importPreview.sheetName}
                            disabled={importBusy}
                            onChange={(e) => void handlePreviewFile(importFile, e.target.value)}
                            className="px-2.5 py-1 rounded-lg border border-[#cdb4f4] bg-white text-[#2e2145] text-xs"
                          >
                            {importPreview.availableSheets.map((sn) => (
                              <option key={sn} value={sn}>
                                {sn}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-3 gap-3 text-center">
                    <div className="p-3 rounded-xl bg-[#edf9ee] text-[#297a31]">
                      <p className="font-mono-num text-2xl">{importPreview.newRows.length}</p>
                      <p className="text-xs font-label">New</p>
                    </div>
                    <div className="p-3 rounded-xl bg-[#fff2ea] text-[#d24a00]">
                      <p className="font-mono-num text-2xl">{importPreview.duplicateRows.length}</p>
                      <p className="text-xs font-label">Already in event</p>
                    </div>
                    <div className="p-3 rounded-xl bg-[#fdeef1] text-[#ce0035]">
                      <p className="font-mono-num text-2xl">{importPreview.invalidRows.length}</p>
                      <p className="text-xs font-label">Invalid</p>
                    </div>
                  </div>

                  {importPreview.detectedHistory?.hasHistoryColumns && (
                    <div className="p-3.5 rounded-xl bg-[#eaf5fb] border border-[#b8ddf0] space-y-2 text-xs">
                      <p className="font-semibold text-[#0d6fa8]">
                        Detected QR Passes &amp; RSVP History in File
                      </p>
                      <div className="flex flex-wrap gap-3 text-[#2e2145] font-mono-num">
                        <span>Pass IDs: {importPreview.detectedHistory.passIdsFound}</span>
                        <span>Invites: {importPreview.detectedHistory.invitesSent}</span>
                        <span>RSVP Yes: {importPreview.detectedHistory.saidYes}</span>
                        <span>QR Passes Sent: {importPreview.detectedHistory.qrPassesSent}</span>
                        <span>Checked in: {importPreview.detectedHistory.checkedIn}</span>
                      </div>
                      <label className="flex items-start gap-2 pt-1 cursor-pointer text-[#2e2145]">
                        <input
                          type="checkbox"
                          checked={importApplyStatuses}
                          onChange={(e) => setImportApplyStatuses(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span>Connect imported Pass IDs, Invite, RSVP, QR Pass Sent, and Check-in statuses to the dashboard</span>
                      </label>
                      {importPreview.duplicateRows.some((d) => d.hasUpdatableStatuses) && (
                        <label className="flex items-start gap-2 cursor-pointer text-[#2e2145]">
                          <input
                            type="checkbox"
                            checked={importUpdateExisting}
                            onChange={(e) => setImportUpdateExisting(e.target.checked)}
                            className="mt-0.5"
                          />
                          <span>
                            Also update matching existing guests ({importPreview.duplicateRows.filter((d) => d.hasUpdatableStatuses).length}) with imported QR / RSVP / Check-in statuses
                          </span>
                        </label>
                      )}
                    </div>
                  )}

                  {importPreview.invalidRows.length > 0 && (
                    <div className="p-3.5 rounded-xl bg-[#fdeef1] space-y-1 max-h-40 overflow-y-auto">
                      <p className="font-label text-xs text-[#ce0035]">Invalid rows (will be skipped and listed in Needs attention)</p>
                      {importPreview.invalidRows.map((r) => (
                        <p key={r.rowNum} className="text-xs text-[#2e2145]">
                          Row {r.rowNum}: {r.rawName} ({r.rawPhone}) — {r.reason}
                        </p>
                      ))}
                    </div>
                  )}

                  {importPreview.duplicateRows.length > 0 && (
                    <div className="p-3.5 rounded-xl bg-[#fff2ea] space-y-1 max-h-36 overflow-y-auto">
                      <p className="font-label text-xs text-[#d24a00]">
                        {importUpdateExisting && importPreview.duplicateRows.some((d) => d.hasUpdatableStatuses)
                          ? 'Existing guests (matching statuses will be synced)'
                          : 'Duplicates skipped'}
                      </p>
                      {importPreview.duplicateRows.map((r) => (
                        <p key={r.rowNum} className="text-xs text-[#2e2145]">
                          Row {r.rowNum}: {r.name} ({r.phone})
                          {r.passSent ? ' · QR Sent' : ''}
                          {r.rsvp ? ` · RSVP ${r.rsvp.toUpperCase()}` : ''}
                        </p>
                      ))}
                    </div>
                  )}

                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] text-xs text-[#2e2145] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={importMarkAsInvited}
                      onChange={(e) => setImportMarkAsInvited(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      <strong className="font-semibold">Mark these guests as already invited (from previous sheet/tool)</strong>
                      <span className="block text-[#4a3a68] mt-0.5">
                        Tick this if they already received invites elsewhere — sets status to Invited (zero WhatsApp messages sent) so Unreceived stays 0.
                      </span>
                    </span>
                  </label>

                  <div className="flex justify-end gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => setImportPreview(null)}
                      className="px-5 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      disabled={
                        importBusy ||
                        (importPreview.newRows.length === 0 &&
                          !(importUpdateExisting && importPreview.duplicateRows.some((d) => d.hasUpdatableStatuses)))
                      }
                      onClick={() => void handleCommitImport()}
                      className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
                    >
                      {importBusy
                        ? 'Saving...'
                        : importPreview.newRows.length > 0
                          ? `Save ${importPreview.newRows.length} guest(s)`
                          : 'Sync existing guests'}
                    </button>
                  </div>
                </div>
              )}

              {importError && <p className="text-sm text-[#ce0035]">{importError}</p>}
            </div>
          </div>
        </div>
      )}

      {/* IMPORT FROM PREVIOUS TOOL MODAL */}
      {legacyImportOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="p-6 border-b border-[#e0e4ea] flex items-center justify-between gap-3">
              <div>
                <p className="font-label text-xs text-[#4e0e96]">History-only migration</p>
                <h2 className="text-2xl text-[#2e2145]">Import from previous tool</h2>
              </div>
              <button
                type="button"
                onClick={() => setLegacyImportOpen(false)}
                className="text-xs font-label text-[#656c78] cursor-pointer"
              >
                Close
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-5">
              {!legacyImportResult ? (
                <form onSubmit={handleRunLegacyImport} className="space-y-4">
                  <div className="p-4 rounded-xl bg-[#f4efff] border border-[#cdb4f4] text-xs text-[#2e2145] space-y-1.5">
                    <p className="font-semibold">
                      Target event: <span className="text-[#4e0e96]">{currentEvent.name}</span>
                    </p>
                    <ul className="list-disc list-inside space-y-1 text-[#4a3a68]">
                      <li>Keeps every Pass ID verbatim from the CSV/Excel sheet so existing QR passes keep scanning at the door.</li>
                      <li>Auto-selects the guest/QR worksheet (e.g., Main Event QR or Guest List) and connects Invite, PRO outcome/RSVP, QR sent, Reminder, and Checked-in statuses.</li>
                      <li>Safe to re-run: matches guests by phone and name and never overwrites a newer status with an older one.</li>
                    </ul>
                  </div>

                  <div>
                    <label className="block border-2 border-dashed border-[#cdb4f4] rounded-2xl p-6 text-center cursor-pointer hover:bg-[#f4efff]/40">
                      <Upload className="w-7 h-7 text-[#4e0e96] mx-auto mb-2" />
                      <p className="text-sm font-medium text-[#2e2145]">
                        {legacyCsvFile ? legacyCsvFile.name : 'Choose the previous tool .csv or Excel (.xlsx) export'}
                      </p>
                      <p className="text-xs text-[#656c78] mt-1">
                        Columns: Name, Phone, Pass ID, Invite status / sent at, PRO outcome / RSVP, Main Event QR / QR sent, Checked in
                      </p>
                      <input
                        type="file"
                        accept=".csv,.xlsx,.xls,.tsv,.txt"
                        className="hidden"
                        onChange={(e) => {
                          setLegacyCsvFile(e.target.files?.[0] ?? null);
                          setLegacySheetName('');
                          setLegacyImportError('');
                        }}
                      />
                    </label>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">
                      Or paste CSV rows directly (optional if file is chosen above)
                    </label>
                    <textarea
                      rows={4}
                      value={legacyCsvText}
                      onChange={(e) => setLegacyCsvText(e.target.value)}
                      placeholder="Name,Phone,Pass ID,Invite sent at,RSVP,RSVP at,QR pass sent at,Reminder sent at,Checked in at,Checked in by"
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[#4a3a68] mb-1">
                      PASS_ID_SECRET for verification (optional — leave blank to use server PASS_ID_SECRET)
                    </label>
                    <input
                      type="password"
                      value={legacyPassIdSecret}
                      onChange={(e) => setLegacyPassIdSecret(e.target.value)}
                      placeholder={
                        organiser.secretsConfiguredInEnv.passIdSecret
                          ? 'Using PASS_ID_SECRET from server environment'
                          : 'Enter PASS_ID_SECRET if verifying against previous tool secret'
                      }
                      className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                    />
                  </div>

                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] text-xs text-[#2e2145] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={legacyAssumeAllInvited}
                      onChange={(e) => setLegacyAssumeAllInvited(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      <strong className="font-semibold">Assume all rows in this CSV already received the invite</strong>
                      <span className="block text-[#4a3a68] mt-0.5">
                        Tick this if your previous tool CSV had no invite timestamp/status column—marks rows as invited (no WhatsApp sent) so Unreceived Invites stays 0.
                      </span>
                    </span>
                  </label>

                  {legacyImportError && (
                    <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2.5 rounded-xl">{legacyImportError}</p>
                  )}

                  <div className="flex justify-end gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => setLegacyImportOpen(false)}
                      className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={legacyImportBusy || (!legacyCsvFile && !legacyCsvText.trim())}
                      className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
                    >
                      {legacyImportBusy ? 'Importing...' : 'Run import (history only)'}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-4">
                  {legacyImportResult.sheetName && (
                    <div className="p-3 rounded-xl bg-[#f4efff] border border-[#cdb4f4] flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span>
                        Imported worksheet: <strong className="text-[#4e0e96]">{legacyImportResult.sheetName}</strong>
                      </span>
                      {legacyImportResult.availableSheets && legacyImportResult.availableSheets.length > 1 && legacyCsvFile && (
                        <label className="flex items-center gap-2">
                          <span className="text-[#4a3a68]">Import another tab:</span>
                          <select
                            value={legacySheetName || legacyImportResult.sheetName}
                            disabled={legacyImportBusy}
                            onChange={(e) => {
                              const nextSheet = e.target.value;
                              setLegacySheetName(nextSheet);
                              void executeLegacyImport(nextSheet);
                            }}
                            className="px-2.5 py-1 rounded-lg border border-[#cdb4f4] bg-white text-[#2e2145] text-xs"
                          >
                            {legacyImportResult.availableSheets.map((sn) => (
                              <option key={sn} value={sn}>
                                {sn}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-center">
                    <div className="p-3 rounded-xl bg-[#f4efff] text-[#4e0e96]">
                      <p className="font-mono-num text-2xl">{legacyImportResult.summary.imported.toLocaleString()}</p>
                      <p className="text-xs font-label">Guests imported</p>
                      {legacyImportResult.summary.updated > 0 && (
                        <p className="text-[11px] text-[#4a3a68] mt-0.5">
                          +{legacyImportResult.summary.updated.toLocaleString()} updated
                        </p>
                      )}
                    </div>
                    <div className="p-3 rounded-xl bg-[#f6f7f9] text-[#2e2145]">
                      <p className="font-mono-num text-2xl">{legacyImportResult.summary.invitesSent.toLocaleString()}</p>
                      <p className="text-xs font-label">Invites sent</p>
                    </div>
                    <div className="p-3 rounded-xl bg-[#edf9ee] text-[#297a31]">
                      <p className="font-mono-num text-2xl">{legacyImportResult.summary.saidYes.toLocaleString()}</p>
                      <p className="text-xs font-label">Said Yes</p>
                    </div>
                    <div className="p-3 rounded-xl bg-[#fdeef1] text-[#ce0035]">
                      <p className="font-mono-num text-2xl">{legacyImportResult.summary.saidNo.toLocaleString()}</p>
                      <p className="text-xs font-label">Said No</p>
                    </div>
                    <div className="p-3 rounded-xl bg-[#eaf5fb] text-[#0d6fa8]">
                      <p className="font-mono-num text-2xl">{legacyImportResult.summary.qrPassesSent.toLocaleString()}</p>
                      <p className="text-xs font-label">QR passes sent</p>
                    </div>
                    <div className="p-3 rounded-xl bg-[#fff2ea] text-[#d24a00]">
                      <p className="font-mono-num text-2xl">{legacyImportResult.summary.checkedIn.toLocaleString()}</p>
                      <p className="text-xs font-label">Checked in</p>
                    </div>
                  </div>

                  {/* Pass ID verification */}
                  <div
                    className={`p-4 rounded-xl border text-xs space-y-2 ${
                      legacyImportResult.summary.passIdMismatchCount === 0
                        ? 'bg-[#edf9ee] border-[#297a31]/30 text-[#2e2145]'
                        : 'bg-[#fff2ea] border-[#d24a00]/30 text-[#2e2145]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-semibold">
                        Pass ID Verification:{' '}
                        <span className="font-mono-num">
                          {legacyImportResult.summary.passIdMatched.toLocaleString()} /{' '}
                          {legacyImportResult.summary.passIdTotal.toLocaleString()}
                        </span>{' '}
                        match HMAC-SHA256 formula
                      </p>
                      <span className="text-[11px] font-label px-2.5 py-0.5 rounded-full bg-white border border-[#e0e4ea]">
                        {legacyImportResult.passIdSecretSource === 'env'
                          ? 'Server .env secret'
                          : legacyImportResult.passIdSecretSource === 'custom'
                            ? 'Entered secret'
                            : 'Auto-generated secret'}
                      </span>
                    </div>

                    {legacyImportResult.summary.passIdMismatchCount > 0 ? (
                      <>
                        <p className="text-[#d24a00]">
                          {legacyImportResult.summary.passIdMismatchCount} guest(s) did not match the recomputed ID. The Pass ID from your CSV file was kept for all of them:
                        </p>
                        <div className="max-h-44 overflow-y-auto bg-white rounded-lg border border-[#e0e4ea] divide-y divide-[#e0e4ea]">
                          {legacyImportResult.summary.passIdMismatches.map((m) => (
                            <div key={`${m.rowNum}-${m.filePassId}`} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <p className="font-semibold text-[#2e2145]">{m.name}</p>
                                <p className="font-mono-num text-[11px] text-[#656c78]">Row {m.rowNum} · {m.phone}</p>
                              </div>
                              <div className="text-right font-mono-num text-[11px]">
                                <p className="text-[#297a31]">Kept file ID: {m.filePassId}</p>
                                <p className="text-[#656c78]">Recomputed: {m.expectedPassId}</p>
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    ) : (
                      <p className="text-[#297a31]">All imported Pass IDs matched the recomputed secret check.</p>
                    )}
                  </div>

                  {legacyImportResult.summary.rejectedRows.length > 0 && (
                    <div className="p-3.5 rounded-xl bg-[#fdeef1] space-y-1 max-h-40 overflow-y-auto">
                      <p className="font-label text-xs text-[#ce0035]">
                        Skipped rows ({legacyImportResult.summary.rejectedRows.length})
                      </p>
                      {legacyImportResult.summary.rejectedRows.map((r) => (
                        <p key={`${r.rowNum}-${r.rawPhone}`} className="text-xs text-[#2e2145]">
                          Row {r.rowNum}: {r.rawName} ({r.rawPhone}) — {r.reason}
                        </p>
                      ))}
                    </div>
                  )}

                  {legacyImportResult.eventCounts && legacyImportResult.eventCounts.inviteUnreceived > 0 && (
                    <div className="p-3.5 rounded-xl bg-[#fff8f3] border border-[#f5c7a9] flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-[#2e2145]">
                        <strong className="font-mono-num text-[#d24a00]">
                          {legacyImportResult.eventCounts.inviteUnreceived.toLocaleString()}
                        </strong>{' '}
                        guest(s) still show <span className="font-semibold">Unreceived Invites</span> because their invite timestamp/status cell was blank.
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const cnt = legacyImportResult.eventCounts?.inviteUnreceived ?? 0;
                          setLegacyImportOpen(false);
                          setMarkInvitedModal({
                            scope: 'all_unreceived',
                            count: cnt,
                          });
                        }}
                        className="px-3.5 py-1.5 rounded-full bg-[#297a31] hover:bg-[#216328] text-white font-label text-[11px] cursor-pointer"
                      >
                        Mark all {legacyImportResult.eventCounts.inviteUnreceived.toLocaleString()} invited (no send)
                      </button>
                    </div>
                  )}

                  <div className="flex justify-between items-center gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setLegacyImportResult(null);
                        setLegacyImportError('');
                      }}
                      className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
                    >
                      Run another import
                    </button>
                    <button
                      type="button"
                      onClick={() => setLegacyImportOpen(false)}
                      className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* EDIT GUEST MODAL */}
      {editingGuest && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form onSubmit={handleSaveGuestEdit} className="sso-panel max-w-md w-full p-6 space-y-4">
            <h2 className="text-2xl text-[#2e2145]">Edit guest</h2>
            <div>
              <label className="block text-xs font-medium text-[#4a3a68] mb-1">Guest name</label>
              <input
                type="text"
                required
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4a3a68] mb-1">Phone</label>
              <input
                type="tel"
                required
                value={editPhone}
                onChange={(e) => setEditPhone(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#4a3a68] mb-1">Remarks</label>
              <input
                type="text"
                value={editRemarks}
                onChange={(e) => setEditRemarks(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
              />
            </div>

            {['sent', 'delivered', 'read', 'practice'].includes(editingGuest.passStatus) &&
              (editName.trim().toLowerCase() !== editingGuest.name.trim().toLowerCase() ||
                editPhone.replace(/\D/g, '') !== editingGuest.phone) && (
                <div className="p-3.5 rounded-xl bg-[#fff2ea] text-xs text-[#d24a00] space-y-2">
                  <p className="font-semibold">
                    Changing the name or phone updates this guest&apos;s Pass ID, so their previous QR pass will stop working.
                  </p>
                  <label className="inline-flex items-center gap-2 text-[#2e2145] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editSendNewPass}
                      onChange={(e) => setEditSendNewPass(e.target.checked)}
                    />
                    <span>Send the new QR pass now</span>
                  </label>
                </div>
              )}

            {editError && <p className="text-sm text-[#ce0035]">{editError}</p>}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setEditingGuest(null)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer"
              >
                {savingEdit ? 'Saving...' : 'Save changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* DELETE GUEST TYPED CONFIRMATION MODAL */}
      {deletingGuest && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-md w-full p-6 space-y-4">
            <h2 className="text-2xl text-[#2e2145]">Delete guest</h2>
            <p className="text-sm text-[#4a3a68]">
              Type <span className="font-mono-num font-semibold text-[#ce0035]">DELETE</span> to permanently remove{' '}
              <span className="font-semibold text-[#2e2145]">{deletingGuest.name}</span>. This action is recorded in the activity log.
            </p>
            <input
              type="text"
              value={deleteTypedConfirm}
              onChange={(e) => setDeleteTypedConfirm(e.target.value)}
              placeholder="Type DELETE"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
            />
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setDeletingGuest(null)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingBusy || deleteTypedConfirm.trim().toUpperCase() !== 'DELETE'}
                onClick={() => void handleConfirmDeleteGuest()}
                className="sso-crimson-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
              >
                {deletingBusy ? 'Deleting...' : 'Delete guest'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DELETE ALL GUESTS TYPED CONFIRMATION MODAL */}
      {deleteAllOpen && currentEvent && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-md w-full p-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-full bg-[#fdeef1] text-[#ce0035] shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-2xl text-[#2e2145]">Delete all guests</h2>
                <p className="text-xs text-[#656c78]">
                  {currentEvent.name} · {counts.total.toLocaleString()} person(s)
                </p>
              </div>
            </div>
            <p className="text-sm text-[#4a3a68]">
              This will permanently remove <span className="font-semibold text-[#ce0035]">all {counts.total.toLocaleString()}</span> people
              from the guest list (across all pages and filters). Your event settings and message templates will stay intact.
            </p>
            {batches.some((b) => b.status === 'running') && (
              <p className="text-xs text-[#d24a00] bg-[#fff2ea] p-3 rounded-xl">
                A WhatsApp send batch is currently running for this event and will be stopped immediately.
              </p>
            )}
            <p className="text-xs text-[#4a3a68]">
              Type <span className="font-mono-num font-semibold text-[#ce0035]">DELETE</span> below to confirm:
            </p>
            <input
              type="text"
              value={deleteAllTypedConfirm}
              onChange={(e) => setDeleteAllTypedConfirm(e.target.value)}
              placeholder="Type DELETE"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
            />
            {deleteAllError && (
              <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{deleteAllError}</p>
            )}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                disabled={deletingAllBusy}
                onClick={() => setDeleteAllOpen(false)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingAllBusy || deleteAllTypedConfirm.trim().toUpperCase() !== 'DELETE'}
                onClick={() => void handleConfirmDeleteAllGuests()}
                className="sso-crimson-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
              >
                {deletingAllBusy ? 'Deleting all...' : `Delete all ${counts.total.toLocaleString()}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DELETE EVENT TYPED CONFIRMATION MODAL */}
      {deletingEvent && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-md w-full p-6 space-y-4">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-full bg-[#fdeef1] text-[#ce0035] shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div>
                <h2 className="text-2xl text-[#2e2145]">Delete event</h2>
                <p className="text-xs text-[#656c78]">
                  {deletingEvent.name} · {deletingEvent.eventDate}
                </p>
              </div>
            </div>
            <p className="text-sm text-[#4a3a68]">
              This permanently removes <span className="font-semibold text-[#2e2145]">{deletingEvent.name}</span>
              {deletingEvent.id === currentEvent.id ? ` and all ${counts.total.toLocaleString()} guest record(s)` : ''},
              its QR passes, delivery reports, staff scanner access, and cloud backup.
            </p>
            {deletingEvent.id === currentEvent.id && batches.some((b) => b.status === 'running') && (
              <p className="text-xs text-[#d24a00] bg-[#fff2ea] p-3 rounded-xl">
                A WhatsApp send batch is currently running for this event and will be stopped immediately.
              </p>
            )}
            <p className="text-xs text-[#4a3a68]">
              Type <span className="font-mono-num font-semibold text-[#ce0035]">DELETE</span> below to confirm:
            </p>
            <input
              type="text"
              value={deleteEventTypedConfirm}
              onChange={(e) => setDeleteEventTypedConfirm(e.target.value)}
              placeholder="Type DELETE"
              className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm font-mono-num"
            />
            {deleteEventError && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{deleteEventError}</p>}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                disabled={deletingEventBusy}
                onClick={() => setDeletingEvent(null)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deletingEventBusy || deleteEventTypedConfirm.trim().toUpperCase() !== 'DELETE'}
                onClick={() => void handleConfirmDeleteEvent()}
                className="sso-crimson-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
              >
                {deletingEventBusy ? 'Deleting...' : 'Delete event'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* NEEDS ATTENTION MODAL */}
      {needsAttentionOpen && totalNeedsAttention > 0 && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-4xl w-full max-h-[85vh] flex flex-col overflow-hidden">
            <div className="p-5 border-b border-[#e0e4ea] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-[#ce0035]" />
                <h2 className="text-xl text-[#2e2145]">Needs attention ({totalNeedsAttention})</h2>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setNeedsAttentionOpen(false);
                    setDeliveryStatusFilter('failed');
                    setNavTab('delivery');
                  }}
                  className="px-3.5 py-1.5 rounded-full bg-[#fdeef1] hover:bg-[#fbdce2] text-[#ce0035] text-xs font-label cursor-pointer"
                >
                  Open delivery report
                </button>
                <button
                  type="button"
                  onClick={() => setNeedsAttentionOpen(false)}
                  className="px-3 py-1.5 rounded-full border border-[#e0e4ea] text-xs font-label text-[#656c78] cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>

            <div className="p-5 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-4">
              {needsAttention.failedInvites.length > 0 && (
                <div className="p-4 rounded-xl bg-[#fdeef1] space-y-2">
                  <p className="font-label text-xs text-[#ce0035]">
                    Failed invites ({needsAttention.failedInvites.length})
                  </p>
                  <ul className="space-y-2 text-sm text-[#2e2145] max-h-56 overflow-y-auto">
                    {needsAttention.failedInvites.map((g) => (
                      <li key={g.id} className="flex items-start justify-between gap-2 bg-white p-2.5 rounded-lg">
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{g.name}</p>
                          <p className="text-xs text-[#ce0035]">{g.inviteError || g.lastError || 'Send failed'}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleSingleSend(g, 'invite')}
                          className="text-xs font-label text-[#4e0e96] shrink-0 cursor-pointer"
                        >
                          Retry
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {needsAttention.failedPasses.length > 0 && (
                <div className="p-4 rounded-xl bg-[#fdeef1] space-y-2">
                  <p className="font-label text-xs text-[#ce0035]">
                    QR failed ({needsAttention.failedPasses.length})
                  </p>
                  <ul className="space-y-2 text-sm text-[#2e2145] max-h-56 overflow-y-auto">
                    {needsAttention.failedPasses.map((g) => (
                      <li key={g.id} className="flex items-start justify-between gap-2 bg-white p-2.5 rounded-lg">
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{g.name}</p>
                          <p className="text-xs text-[#ce0035]">{g.passError || g.lastError || 'Pass send failed'}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setPassConfirmAction({ guest: g, mode: 'resend_qr' })}
                          className="text-xs font-label text-[#4e0e96] shrink-0 cursor-pointer"
                        >
                          Re-send
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {(needsAttention.failedReminders?.length ?? 0) > 0 && (
                <div className="p-4 rounded-xl bg-[#fdeef1] space-y-2">
                  <p className="font-label text-xs text-[#ce0035]">
                    Failed reminders ({needsAttention.failedReminders!.length})
                  </p>
                  <ul className="space-y-2 text-sm text-[#2e2145] max-h-56 overflow-y-auto">
                    {needsAttention.failedReminders!.map((g) => (
                      <li key={g.id} className="flex items-start justify-between gap-2 bg-white p-2.5 rounded-lg">
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{g.name}</p>
                          <p className="text-xs text-[#ce0035]">{g.reminderError || g.lastError || 'Reminder send failed'}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleSingleSend(g, 'reminder')}
                          className="text-xs font-label text-[#4e0e96] shrink-0 cursor-pointer"
                        >
                          Retry
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {needsAttention.rejectedNumbers.length > 0 && (
                <div className="p-4 rounded-xl bg-[#fff2ea] space-y-2">
                  <p className="font-label text-xs text-[#d24a00]">
                    Rejected phone numbers ({needsAttention.rejectedNumbers.length})
                  </p>
                  <ul className="space-y-2 text-sm text-[#2e2145] max-h-56 overflow-y-auto">
                    {needsAttention.rejectedNumbers.map((r) => (
                      <li key={r.id} className="flex items-start justify-between gap-2 bg-white p-2.5 rounded-lg">
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{r.rawName}</p>
                          <p className="text-xs font-mono-num text-[#656c78]">{r.rawPhone}</p>
                          <p className="text-xs text-[#d24a00]">{r.reason}</p>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/organiser/events/${currentEvent.id}/rejected/${r.id}/dismiss`, {
                              method: 'POST',
                            });
                            await loadGuests();
                          }}
                          className="text-xs font-label text-[#656c78] shrink-0 cursor-pointer"
                        >
                          Dismiss
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {(needsAttention.replies?.length ?? 0) > 0 && (
                <div className="md:col-span-2 p-4 rounded-xl bg-[#fdeef1] border border-[#ce0035]/30 space-y-2">
                  <p className="font-label text-xs text-[#ce0035]">
                    Unmatched or multi-event WhatsApp replies ({needsAttention.replies!.length})
                  </p>
                  <ul className="space-y-2 text-sm text-[#2e2145] max-h-64 overflow-y-auto">
                    {needsAttention.replies!.map((rep) => (
                      <li key={rep.id} className="bg-white p-3 rounded-lg space-y-2">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="font-semibold font-mono-num text-xs text-[#2e2145]">
                              {rep.phone || `Ending ${rep.phoneLast10.slice(-4)}`} · {rep.receivedIst}
                            </p>
                            <p className="text-xs text-[#4a3a68]">
                              Reply: &ldquo;{rep.replyText}&rdquo; —{' '}
                              {rep.reason === 'ambiguous_live'
                                ? 'Matched multiple Live events with no clear most recent invite. Choose which event should receive the QR pass:'
                                : 'Matched no guest in any Live event.'}
                            </p>
                          </div>
                          {!isViewer && (
                            <button
                              type="button"
                              disabled={attentionActionId === rep.id}
                              onClick={() => void handleDismissAttentionReply(rep.id)}
                              className="text-xs font-label text-[#656c78] shrink-0 cursor-pointer"
                            >
                              Dismiss
                            </button>
                          )}
                        </div>
                        {rep.matchingEvents.length > 0 && (
                          <div className="flex flex-wrap gap-2">
                            {rep.matchingEvents.map((m) => (
                              <div
                                key={`${rep.id}-${m.eventId}-${m.guestId}`}
                                className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-[#f4efff] border border-[#cdb4f4] text-xs"
                              >
                                <span className="font-medium text-[#2e2145]">
                                  {m.eventName} · {m.guestName} ({m.passId})
                                </span>
                                {!isViewer && (
                                  <button
                                    type="button"
                                    disabled={attentionActionId === rep.id}
                                    onClick={() => void handleSendAttentionQr(rep.id, m.eventId, m.guestId)}
                                    className="px-2.5 py-1 rounded-full bg-[#0d6fa8] text-white text-[11px] font-label cursor-pointer disabled:opacity-50"
                                  >
                                    {attentionActionId === rep.id ? 'Sending...' : 'Send QR'}
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* BULK SEND CONFIRMATION MODAL */}
      {bulkConfirm && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-md w-full p-6 space-y-4">
            <h2 className="text-2xl text-[#2e2145]">
              Confirm{' '}
              {bulkConfirm.kind === 'pass'
                ? 'QR pass'
                : bulkConfirm.kind === 'reminder_4'
                  ? 'Reminder + QR'
                  : bulkConfirm.kind.replace('_', ' ')}{' '}
              send
            </h2>
            {currentEvent.practiceMode && (
              <div className="px-3.5 py-2 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs font-semibold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>PRACTICE MODE: no real messages are being sent</span>
              </div>
            )}
            <p className="text-sm text-[#4a3a68]">
              {bulkConfirm.scope === 'pending'
                ? 'Sending ONLY to guests who have not received this message yet: '
                : 'Sending to selected recipients: '}
              <span className="font-mono-num font-semibold text-[#2e2145]">{bulkConfirm.recipientCount}</span> recipient(s)
              {currentEvent.practiceMode ? ' in Practice mode (no real messages sent).' : '.'}
            </p>
            {bulkConfirm.kind === 'reminder_4' && (
              <p className="text-xs text-[#656c78]">
                Each guest gets the Reminder + QR message with their own QR pass. Guests who already received it are
                skipped.
              </p>
            )}
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setBulkConfirm(null)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleStartBatch()}
                className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer"
              >
                Confirm and start
              </button>
            </div>
          </div>
        </div>
      )}

      {/* GOOGLE APPS SCRIPT 4-FLOW BRIDGE MODAL */}
      {bridgeModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-3xl w-full max-h-[90vh] flex flex-col overflow-hidden">
            <div className="p-5 sm:p-6 border-b border-[#e0e4ea] flex items-center justify-between gap-3">
              <div>
                <p className="font-label text-xs text-[#4e0e96]">Google Sheet &ldquo;qr_invite&rdquo; Bridge</p>
                <h2 className="text-2xl text-[#2e2145]">Apps Script Code.gs (Flows 1–4)</h2>
              </div>
              <button
                type="button"
                onClick={() => setBridgeModalOpen(false)}
                className="text-xs font-label text-[#656c78] cursor-pointer"
              >
                Close
              </button>
            </div>
            <div className="p-5 sm:p-6 overflow-y-auto space-y-4">
              {bridgeLoading || !bridgeData ? (
                <p className="text-sm text-[#4a3a68]">Generating bridge script...</p>
              ) : (
                <>
                  <div className="p-4 rounded-xl bg-[#f4efff] border border-[#cdb4f4] text-xs text-[#2e2145] space-y-1.5">
                    <p className="font-semibold">Setup steps (works even with your laptop closed):</p>
                    <ol className="list-decimal list-inside space-y-1 text-[#4a3a68]">
                      <li>
                        Create or rename a sheet tab to <code className="font-mono-num text-[#4e0e96] font-semibold">qr_invite</code> with headers:
                        <div className="mt-1 flex items-center gap-2">
                          <code className="bg-white px-2 py-1 rounded border border-[#e0e4ea] text-[11px] font-mono-num break-all">
                            Name{'\t'}Phone Number{'\t'}Invite status (RSVP){'\t'}QR sent{'\t'}Pass ID{'\t'}Checked in{'\t'}Check-in time{'\t'}Checked in by{'\t'}Reminder Sent{'\t'}Remarks{'\t'}Check-in Welcome{'\t'}Thank-you Sent{'\t'}Invite Sent
                          </code>
                        </div>
                      </li>
                      <li>Open <strong>Extensions → Apps Script</strong>, paste the code below into <code className="font-mono-num">Code.gs</code>, and click Save.</li>
                      <li>
                        Open <strong>Project Settings → Script Properties</strong> and add: <code className="font-mono-num">BRIDGE_TOKEN</code> (shown below), <code className="font-mono-num">WEBHOOK_SECRET</code> (any secret string for Tubelight webhook), <code className="font-mono-num">TUBELIGHT_USERNAME</code>, and <code className="font-mono-num">TUBELIGHT_PASSWORD</code>. (<code className="font-mono-num">SYNC_URL</code> and <code className="font-mono-num">APP_URL</code> are already embedded inside <code className="font-mono-num">Code.gs</code>.)
                      </li>
                      <li>Deploy → <strong>New deployment → Web app</strong> (Execute as <em>Me</em>, Access <em>Anyone</em>), paste that Web App URL into the dashboard box, and add a 1-minute time-driven trigger on <code className="font-mono-num">syncWithTool</code>.</li>
                    </ol>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-1">
                      <p className="text-[#656c78]">SYNC_URL (already in Code.gs)</p>
                      <div className="flex items-center justify-between gap-2">
                        <code className="font-mono-num break-all text-[#2e2145]">{bridgeData.syncUrl}</code>
                        <button
                          type="button"
                          onClick={() => void handleCopy(bridgeData.syncUrl, 'bridge_url')}
                          className="shrink-0 px-2.5 py-1 rounded-full bg-white border border-[#e0e4ea] text-[11px] cursor-pointer"
                        >
                          {copiedKey === 'bridge_url' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-1">
                      <div className="flex items-center justify-between">
                        <p className="text-[#656c78]">BRIDGE_TOKEN (Script Property)</p>
                        <button
                          type="button"
                          onClick={() => void handleRotateBridgeToken()}
                          className="text-[11px] text-[#ce0035] hover:underline cursor-pointer"
                        >
                          Rotate
                        </button>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <code className="font-mono-num break-all text-[#2e2145]">{bridgeData.bridgeToken}</code>
                        <button
                          type="button"
                          onClick={() => void handleCopy(bridgeData.bridgeToken, 'bridge_tok')}
                          className="shrink-0 px-2.5 py-1 rounded-full bg-white border border-[#e0e4ea] text-[11px] cursor-pointer"
                        >
                          {copiedKey === 'bridge_tok' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-label text-[#4e0e96]">Code.gs</p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const blob = new Blob([bridgeData.code], { type: 'text/javascript;charset=utf-8' });
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `${currentEvent?.slug || 'sso-events'}-Code.gs`;
                            document.body.appendChild(a);
                            a.click();
                            a.remove();
                            URL.revokeObjectURL(url);
                          }}
                          className="px-3.5 py-2 rounded-full border border-[#e0e4ea] bg-white hover:bg-[#f6f7f9] text-[#2e2145] text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Save Code.gs</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCopy(bridgeData.code, 'bridge_code')}
                          className="sso-primary-gradient text-white px-4 py-2 rounded-full text-xs font-label inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          {copiedKey === 'bridge_code' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          <span>{copiedKey === 'bridge_code' ? 'Copied Code.gs' : 'Copy Code.gs'}</span>
                        </button>
                      </div>
                    </div>
                    <pre className="p-4 rounded-xl bg-[#150e24] text-[#e7dcfb] text-[11px] font-mono-num overflow-x-auto max-h-72">
                      {bridgeData.code}
                    </pre>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* REUSABLE NEW EVENT MODAL */}
      {newEventOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form onSubmit={handleConfirmCreateNewEvent} className="sso-panel max-w-xl w-full p-6 space-y-4 max-h-[92vh] overflow-y-auto">
            <div>
              <p className="font-label text-xs text-[#4e0e96]">Ready in 1 click</p>
              <h2 className="text-2xl text-[#2e2145]">Create new event</h2>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Event name</label>
                <input
                  type="text"
                  required
                  value={newEventName}
                  onChange={(e) => setNewEventName(e.target.value)}
                  placeholder="e.g. SSO Borivali Launch"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Event date</label>
                <input
                  type="date"
                  required
                  value={newEventDate}
                  onChange={(e) => setNewEventDate(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">Start (IST)</label>
                  <input
                    type="time"
                    required
                    value={newEventStart}
                    onChange={(e) => setNewEventStart(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#4a3a68] mb-1">End (IST)</label>
                  <input
                    type="time"
                    required
                    value={newEventEnd}
                    onChange={(e) => setNewEventEnd(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Venue name</label>
                <input
                  type="text"
                  required
                  value={newEventVenue}
                  onChange={(e) => setNewEventVenue(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[#4a3a68] mb-1">Venue address</label>
                <input
                  type="text"
                  value={newEventAddress}
                  onChange={(e) => setNewEventAddress(e.target.value)}
                  placeholder="Optional"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-sm"
                />
              </div>
            </div>

            {events.length > 0 && (
              <div className="p-3.5 rounded-xl bg-[#f4efff] border border-[#cdb4f4] space-y-2">
                <label className="block text-xs font-semibold text-[#2e2145]">
                  Reuse WhatsApp templates &amp; setup from an existing event
                </label>
                <select
                  value={newEventCopyFromId}
                  onChange={(e) => setNewEventCopyFromId(Number(e.target.value))}
                  className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-sm text-[#2e2145]"
                >
                  <option value={0}>Start fresh with default templates</option>
                  {events.map((ev) => (
                    <option key={ev.id} value={ev.id}>
                      Copy from: {ev.name} ({ev.eventDate})
                    </option>
                  ))}
                </select>
                {newEventCopyFromId > 0 && (
                  <label className="inline-flex items-center gap-2 text-xs text-[#4a3a68] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newEventCopyArtwork}
                      onChange={(e) => setNewEventCopyArtwork(e.target.checked)}
                    />
                    <span>Also reuse pass artwork &amp; QR placement (starts with 0 guests)</span>
                  </label>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-[#4a3a68] mb-1">
                Google Sheet link for this event (optional — you can also add it later)
              </label>
              <input
                type="text"
                value={newEventSheetInput}
                onChange={(e) => setNewEventSheetInput(e.target.value)}
                placeholder="Paste Google Sheet URL..."
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
              />
            </div>

            {newEventError && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{newEventError}</p>}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setNewEventOpen(false)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={creatingEvent}
                className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer"
              >
                {creatingEvent ? 'Creating...' : 'Create event'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ZERO-CODE CONNECT GOOGLE SHEET MODAL */}
      {connectSheetModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await handleConnectAndSyncSheets(true, {
                sheetId: sheetUrlInput,
                sheetTab: sheetTabInput,
                assumeAllInvited: sheetAssumeAllInvited,
              });
              if (res.ok) {
                setConnectSheetModalOpen(false);
              }
            }}
            className="sso-panel max-w-lg w-full p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-label text-xs text-[#297a31]">No coding required</p>
                <h2 className="text-2xl text-[#2e2145]">Connect Google Sheet</h2>
              </div>
              <FileSpreadsheet className="w-6 h-6 text-[#297a31] shrink-0" />
            </div>

            <div className="p-3.5 rounded-xl bg-[#edf9ee] border border-[#297a31]/25 text-xs text-[#2e2145] space-y-1.5">
              <p className="font-semibold">How it works (3 quick steps):</p>
              <ol className="list-decimal list-inside space-y-1 text-[#4a3a68]">
                <li>Open your Google Sheet (or create a blank Google Sheet) and copy its web link.</li>
                <li>Paste that link below. We automatically create the <code className="font-mono-num text-[#2e2145] font-semibold">qr_invite</code> tab &amp; columns.</li>
                <li>New doctors added in the Sheet appear here, and every WhatsApp RSVP, QR pass, Reminder &amp; Check-in updates the Sheet automatically.</li>
              </ol>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#4a3a68] mb-1">Paste Google Sheet link or ID</label>
              <input
                type="text"
                required
                value={sheetUrlInput}
                onChange={(e) => setSheetUrlInput(e.target.value)}
                placeholder="https://docs.google.com/spreadsheets/d/1abc.../edit"
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#4a3a68] mb-1">Sheet tab name (keep default unless needed)</label>
              <input
                type="text"
                value={sheetTabInput}
                onChange={(e) => setSheetTabInput(e.target.value)}
                placeholder="qr_invite"
                className="w-full px-3.5 py-2.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
              />
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] text-xs text-[#2e2145] cursor-pointer">
              <input
                type="checkbox"
                checked={sheetAssumeAllInvited}
                onChange={(e) => setSheetAssumeAllInvited(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold">Previous sheet: rows already received the invite</strong>
                <span className="block text-[#4a3a68] mt-0.5">
                  Tick this if importing a sheet from a previous event/tool — marks rows as invited and keeps Yes/No, QR sent, Reminder &amp; Check-in columns as history (zero WhatsApp messages sent).
                </span>
              </span>
            </label>

            {sheetModalError && (
              <div className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2.5 rounded-xl space-y-2">
                <p>{sheetModalError}</p>
                {sheetModalError.toLowerCase().includes('popup') && (
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={typeof window !== 'undefined' ? window.location.href : '/'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] font-label text-[11px]"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Open in New Tab</span>
                    </a>
                    <button
                      type="button"
                      onClick={() => {
                        void handleConnectAndSyncSheets(true, {
                          sheetId: sheetUrlInput,
                          sheetTab: sheetTabInput,
                          assumeAllInvited: sheetAssumeAllInvited,
                        }).then((r) => {
                          if (r.ok) setConnectSheetModalOpen(false);
                        });
                      }}
                      className="px-3 py-1.5 rounded-full bg-white border border-[#e0e4ea] text-[#2e2145] font-label text-[11px] cursor-pointer"
                    >
                      Try Sign-In Again
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setConnectSheetModalOpen(false)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={sheetsBusy}
                className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-50"
              >
                {sheetsBusy ? 'Connecting & syncing...' : 'Connect & Sync Now'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* NO-CODE TUBELIGHT MESSAGE TEMPLATES MODAL */}
      {templatesModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-4xl w-full max-h-[92vh] flex flex-col overflow-hidden">
            <div className="p-5 border-b border-[#e0e4ea] flex items-center justify-between gap-3">
              <div>
                <p className="font-label text-xs text-[#4e0e96]">Point-and-click WhatsApp setup</p>
                <h2 className="text-2xl text-[#2e2145]">Tubelight Message Templates</h2>
              </div>
              <button
                type="button"
                onClick={() => setTemplatesModalOpen(false)}
                className="px-3.5 py-1.5 rounded-full border border-[#e0e4ea] text-xs font-label text-[#656c78] cursor-pointer"
              >
                Close
              </button>
            </div>

            <form onSubmit={handleSaveQuickTemplates} className="p-5 overflow-y-auto space-y-4">
              {/* Step A: Connect Tubelight if needed, or load approved templates */}
              {!organiser.tubelightConfigured ? (
                <div className="p-4 rounded-xl bg-[#fff2ea] border border-[#d24a00]/30 space-y-2.5">
                  <p className="text-xs font-semibold text-[#9c3600]">
                    First, enter your Tubelight sign-in once so we can load your approved WhatsApp templates:
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={tlUser}
                      onChange={(e) => setTlUser(e.target.value)}
                      placeholder="Tubelight username"
                      className="px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs"
                    />
                    <input
                      type="password"
                      value={tlPass}
                      onChange={(e) => setTlPass(e.target.value)}
                      placeholder="Tubelight password"
                      className="px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await apiFetch('/api/organiser/settings/tubelight', {
                          method: 'POST',
                          body: JSON.stringify({ username: tlUser, password: tlPass }),
                        });
                        if (res.ok) {
                          setTlPass('');
                          await onReloadOrganiser();
                          await handleLoadTubelightTemplates();
                        }
                      }}
                      className="sso-primary-gradient text-white px-4 py-2 rounded-full text-xs font-label cursor-pointer"
                    >
                      Save &amp; Load Templates
                    </button>
                  </div>
                </div>
              ) : (
                <div className="p-3.5 rounded-xl bg-[#f4efff] border border-[#cdb4f4] flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs text-[#2e2145]">
                    <p className="font-semibold">Pick directly from your Tubelight account</p>
                    <p className="text-[#4a3a68]">Click Load, then tap a button next to any template to assign it—no typing needed.</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={tlTemplatesLoading}
                      onClick={() => void handleLoadTubelightTemplates()}
                      className="sso-primary-gradient text-white px-4 py-2 rounded-full text-xs font-label cursor-pointer"
                    >
                      {tlTemplatesLoading ? 'Loading...' : 'Load My Tubelight Templates'}
                    </button>
                    {events.length > 1 && (
                      <button
                        type="button"
                        disabled={copySetupBusy || !copySetupSourceId}
                        onClick={() => void handleCopySetupFromEvent(copySetupSourceId, false)}
                        className="px-3.5 py-2 rounded-full bg-white border border-[#4e0e96] text-[#4e0e96] text-xs font-label cursor-pointer disabled:opacity-45"
                      >
                        Copy from previous event
                      </button>
                    )}
                  </div>
                </div>
              )}

              {tlTemplatesError && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2 rounded-xl">{tlTemplatesError}</p>}
              {tlTemplatesNotice && <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{tlTemplatesNotice}</p>}
              {templatesModalMsg && <p className="text-xs text-[#297a31] bg-[#edf9ee] px-3 py-2 rounded-xl">{templatesModalMsg}</p>}

              {/* Loaded Tubelight Template Picker */}
              {tlTemplates.length > 0 && (
                <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] max-h-52 overflow-y-auto divide-y divide-[#e0e4ea]">
                  {tlTemplates.map((tpl) => {
                    const detectedVars: TemplateBodyVars | undefined =
                      tpl.bodyParamCount === null ? undefined : tpl.bodyParamCount === 0 ? 'none' : 'guest_name';
                    return (
                      <div key={`modal-${tpl.name}:${tpl.language}`} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="font-mono-num font-semibold text-[#2e2145]">{tpl.name}</span>
                          <span className="text-[#656c78]">({tpl.language})</span>
                          <span
                            className={`px-2 py-0.5 rounded-md text-[11px] ${
                              tpl.bodyParamCount === 0
                                ? 'bg-[#edf9ee] text-[#297a31]'
                                : tpl.bodyParamCount != null
                                  ? 'bg-[#f4efff] text-[#4e0e96]'
                                  : 'bg-white text-[#656c78] border border-[#e0e4ea]'
                            }`}
                          >
                            {tpl.bodyParamCount === 0
                              ? 'No name fill-in'
                              : tpl.bodyParamCount != null
                                ? `Uses Guest Name ({{1}})`
                                : 'Check variables'}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {(
                            [
                              ['Invite', 'templateInvite', 'templateInviteBodyVars'],
                              ['Personal Invite', 'templateInvitePersonal', 'templateInvitePersonalBodyVars'],
                              ['QR Pass', 'templatePass', 'templatePassBodyVars'],
                              ['R1', 'templateReminder', 'templateReminderBodyVars'],
                              ['R2', 'templateReminder2', 'templateReminder2BodyVars'],
                              ['R3', 'templateReminder3', 'templateReminder3BodyVars'],
                              ['Check-in', 'templateCheckin', 'templateCheckinBodyVars'],
                              ['Thank-you', 'templateThankyou', 'templateThankyouBodyVars'],
                            ] as const
                          ).map(([label, nameKey, varsKey]) => (
                            <button
                              key={label}
                              type="button"
                              onClick={() => {
                                const personalVars: TemplateBodyVars | undefined =
                                  nameKey === 'templateInvitePersonal' && tpl.bodyParamCount != null
                                    ? tpl.bodyParamCount >= 2
                                      ? 'guest_name_and_note'
                                      : tpl.bodyParamCount === 0
                                        ? 'none'
                                        : 'guest_name'
                                    : detectedVars;
                                setSettingsForm((f) => ({
                                  ...f,
                                  [nameKey]: tpl.name,
                                  templateLanguage: tpl.language,
                                  ...(personalVars ? { [varsKey]: personalVars } : {}),
                                }));
                              }}
                              className="px-2.5 py-1 rounded-full bg-white border border-[#e0e4ea] hover:bg-[#4e0e96] hover:text-white text-[#4e0e96] text-[11px] cursor-pointer"
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Friendly Stage Template Assignment Grid */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(
                  [
                    ['1. Event Invite (initial invitation)', 'templateInvite', 'templateInviteBodyVars', 'none', 'e.g. sso_andheri_invite_ver4', false],
                    ['1b. Personalised Invite (few guests, optional)', 'templateInvitePersonal', 'templateInvitePersonalBodyVars', 'guest_name', 'e.g. sso_vip_personal_invite', true],
                    ['2. QR Entry Pass (auto-sent on Yes)', 'templatePass', 'templatePassBodyVars', 'guest_name', 'e.g. sso_andheri_pass_attendance_confirm_v3', false],
                    ['3. Reminder 1 (first nudge)', 'templateReminder', 'templateReminderBodyVars', 'guest_name', 'e.g. sso_reminder_1', false],
                    ['4. Reminder 2 (optional)', 'templateReminder2', 'templateReminder2BodyVars', 'guest_name', 'Defaults to Reminder 1 if blank', false],
                    ['5. Reminder 3 (final call, optional)', 'templateReminder3', 'templateReminder3BodyVars', 'guest_name', 'Defaults to Reminder 1 if blank', false],
                    ['6. Check-in Welcome (at venue gate)', 'templateCheckin', 'templateCheckinBodyVars', 'guest_name', 'e.g. sso_welcome_msg', false],
                    ['7. Post-event Thank-you', 'templateThankyou', 'templateThankyouBodyVars', 'guest_name', 'e.g. sso_thankyou_msg', false],
                  ] as const
                ).map(([label, nameField, varsField, defaultVars, placeholder, allowNote]) => (
                  <div key={nameField} className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2">
                    <label className="block text-xs font-semibold text-[#2e2145]">{label}</label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <input
                        type="text"
                        value={(settingsForm[nameField] as string | undefined) ?? ''}
                        onChange={(e) => setSettingsForm((f) => ({ ...f, [nameField]: e.target.value }))}
                        placeholder={placeholder}
                        className="sm:col-span-2 px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs font-mono-num"
                      />
                      <select
                        value={(settingsForm[varsField] as TemplateBodyVars | undefined) ?? defaultVars}
                        onChange={(e) =>
                          setSettingsForm((f) => ({ ...f, [varsField]: e.target.value as TemplateBodyVars }))
                        }
                        className="px-2.5 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs"
                      >
                        <option value="none">No name variable</option>
                        <option value="guest_name">{'Guest name ({{1}})'}</option>
                        {allowNote && (
                          <option value="guest_name_and_note">{'Guest name + note ({{1}}, {{2}})'}</option>
                        )}
                      </select>
                    </div>
                    {nameField === 'templateInvitePersonal' && (
                      <p className="text-[11px] text-[#656c78]">
                        Sent via <span className="font-semibold">Personalised invite (CSV / VIP)</span> (not the regular Invite button).
                      </p>
                    )}
                  </div>
                ))}

                <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2 flex flex-col justify-between">
                  <div>
                    <label className="block text-xs font-semibold text-[#2e2145] mb-1">Language &amp; Automations</label>
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-[#4a3a68]">Language code:</span>
                      <input
                        type="text"
                        value={settingsForm.templateLanguage ?? 'en'}
                        onChange={(e) => setSettingsForm((f) => ({ ...f, templateLanguage: e.target.value }))}
                        className="w-24 px-3 py-1.5 rounded-xl border border-[#e0e4ea] bg-white text-xs font-mono-num"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-4 text-xs text-[#2e2145]">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(settingsForm.qrOnYes)}
                        onChange={(e) => setSettingsForm((f) => ({ ...f, qrOnYes: e.target.checked }))}
                      />
                      <span>Auto-send QR Pass on Yes</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(settingsForm.sendOnCheckin)}
                        onChange={(e) => setSettingsForm((f) => ({ ...f, sendOnCheckin: e.target.checked }))}
                      />
                      <span>Auto-send Welcome on scan</span>
                    </label>
                  </div>
                </div>
              </div>

              <div className="flex justify-end gap-3 pt-2 border-t border-[#e0e4ea]">
                <button
                  type="button"
                  onClick={() => setTemplatesModalOpen(false)}
                  className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingTemplates}
                  className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer"
                >
                  {savingTemplates ? 'Saving...' : 'Save Templates'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* CONFIRM PASS SEND MODAL */}
      {passConfirmAction && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-md w-full p-6 space-y-4">
            <h2 className="text-2xl text-[#2e2145]">
              {passConfirmAction.mode === 'reminder_qr' ? 'Confirm Reminder + QR send' : 'Confirm QR pass send'}
            </h2>
            {passConfirmAction.mode === 'reminder_qr' && passConfirmAction.guest.reminder4At && (
              <p className="text-xs text-[#d24a00] bg-[#fff2ea] px-3 py-2 rounded-xl">
                This guest already received Reminder + QR on {passConfirmAction.guest.reminder4Ist}. Confirming sends it
                again.
              </p>
            )}
            <p className="text-sm text-[#4a3a68]">
              {passConfirmAction.mode === 'reminder_qr'
                ? 'This sends a real WhatsApp reminder, with the QR pass, to'
                : 'This sends a real WhatsApp QR pass to'}{' '}
              <span className="font-semibold text-[#2e2145]">{passConfirmAction.guest.name}</span>, number ending{' '}
              <span className="font-mono-num font-semibold text-[#2e2145]">
                {passConfirmAction.guest.phone.slice(-4)}
              </span>
              .
            </p>
            {currentEvent.practiceMode && (
              <div className="px-3.5 py-2 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs font-semibold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>PRACTICE MODE: no real messages are being sent</span>
              </div>
            )}
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setPassConfirmAction(null)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmPassAction()}
                className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer"
              >
                Confirm and send
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MARK ALREADY INVITED (HISTORY-ONLY) CONFIRMATION MODAL */}
      {markInvitedModal && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-md w-full p-6 space-y-4">
            <h2 className="text-2xl text-[#2e2145]">Mark already invited</h2>
            <p className="text-sm text-[#4a3a68]">
              This will mark{' '}
              <span className="font-mono-num font-semibold text-[#2e2145]">
                {markInvitedModal.count.toLocaleString()}
              </span>{' '}
              {markInvitedModal.scope === 'all_unreceived'
                ? 'unreceived / failed guest(s)'
                : 'selected guest(s)'}{' '}
              as <span className="font-semibold text-[#297a31]">already invited</span> in history so{' '}
              <span className="font-semibold">Unreceived Invites</span> clears cleanly.
            </p>
            <div className="p-3 rounded-xl bg-[#edf9ee] border border-[#297a31]/30 text-xs text-[#297a31] space-y-1">
              <p className="font-semibold">Zero WhatsApp messages will be sent.</p>
              <p>All existing Pass IDs remain unchanged so door QR scanning continues working as normal.</p>
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={markingInvitedBusy}
                onClick={() => setMarkInvitedModal(null)}
                className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={markingInvitedBusy}
                onClick={() => void handleConfirmMarkInvited()}
                className="px-6 py-2.5 rounded-full bg-[#297a31] hover:bg-[#216328] text-white text-xs font-label cursor-pointer disabled:opacity-50"
              >
                {markingInvitedBusy ? 'Updating...' : 'Confirm (no send)'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SEND PERSONALISED INVITE MODAL (CSV / SELECTED GUESTS, SAME QR SCANNER PASS ID) */}
      {personalInviteOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="sso-panel max-w-3xl w-full max-h-[92vh] flex flex-col overflow-hidden">
            <div className="p-6 border-b border-[#e0e4ea] flex items-center justify-between gap-3">
              <div>
                <p className="font-label text-xs text-[#4e0e96]">Separate VIP / Personalised list · Same GSheet &amp; Pass ID</p>
                <h2 className="text-2xl text-[#2e2145]">Send personalised invite (CSV / VIP)</h2>
              </div>
              <button
                type="button"
                onClick={() => setPersonalInviteOpen(false)}
                className="text-xs font-label text-[#656c78] cursor-pointer"
              >
                Close
              </button>
            </div>

            <form onSubmit={handleSendPersonalisedInviteSubmit} className="p-6 overflow-y-auto space-y-5">
              {currentEvent.practiceMode && (
                <div className="px-4 py-2.5 rounded-xl bg-[#fdeef1] border border-[#ce0035]/40 text-[#ce0035] text-xs font-semibold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>PRACTICE MODE: no real messages are being sent</span>
                </div>
              )}
              <div className="p-3.5 rounded-xl bg-[#f4efff] border border-[#cdb4f4] text-xs text-[#2e2145] space-y-1.5">
                <p>
                  Upload your separate <span className="font-semibold">Name &amp; Contact CSV</span> (e.g. 30 VIP guests), choose your personalised WhatsApp template, and click <span className="font-semibold">Send</span>.
                </p>
                <p className="text-[#4a3a68]">
                  Their names, phone numbers &amp; Pass IDs sync into the <span className="font-semibold">same connected Google Sheet</span>, you control whether to send only this invite or also auto-trigger QR Passes, they are marked invited so <span className="font-semibold">Send invite to unreceived</span> only goes to your remaining regular guests, and Reminders, Check-in &amp; Thank-you include everyone.
                </p>
                {currentEvent && (currentEvent.sheetId || currentEvent.appsScriptUrl) && (
                  <p className={`text-[11px] font-medium ${sheetsTokenReady || currentEvent.appsScriptUrl ? 'text-[#297a31]' : 'text-[#d24a00]'}`}>
                    {sheetsTokenReady || currentEvent.appsScriptUrl
                      ? 'Google Sheet auto-sync active — new CSV rows & QR statuses push automatically.'
                      : 'Google Sheet link saved — click Connect Sheet in the top bar once in this browser session so new CSV rows push immediately.'}
                  </p>
                )}
              </div>

              {/* 1. Recipients: Search across 20k+ guests + selected chips + inline add */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-semibold text-[#2e2145]">
                    1. Upload CSV or select recipients ({piSelectedGuests.length} selected)
                  </label>
                  {piSelectedGuests.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setPiSelectedGuests([]);
                        setPiCsvSummary(null);
                      }}
                      className="text-[11px] font-label text-[#ce0035] hover:underline cursor-pointer"
                    >
                      Clear recipients
                    </button>
                  )}
                </div>

                {/* Upload Name & Contact CSV / Excel */}
                <div className="p-3.5 rounded-xl bg-[#f8f5ff] border border-dashed border-[#4e0e96]/50 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-[#2e2145]">Upload Name &amp; Contact CSV / Excel</p>
                    <p className="text-[11px] text-[#656c78]">
                      Columns: <span className="font-mono-num text-[#2e2145]">Name, Contact</span> (or Phone/Mobile, plus optional Note). Added to your Google Sheet automatically.
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-2 px-3.5 py-2 rounded-full bg-[#4e0e96] text-white text-xs font-label cursor-pointer hover:opacity-95 shrink-0">
                    <span>{piCsvBusy ? 'Uploading...' : 'Choose CSV / Excel'}</span>
                    <input
                      type="file"
                      accept=".csv,.xlsx,.xls,text/csv"
                      disabled={piCsvBusy}
                      onChange={(e) => void handlePersonalInviteCsvUpload(e)}
                      className="hidden"
                    />
                  </label>
                </div>

                {piCsvSummary && (
                  <div className="px-3 py-2 rounded-xl bg-[#edf9ee] border border-[#297a31]/30 text-xs text-[#297a31]">
                    Loaded {piCsvSummary.loadedCount} guest(s) from CSV ({piCsvSummary.addedCount} added &amp; queued for Google Sheet
                    {piCsvSummary.matchedExistingCount > 0 ? `, ${piCsvSummary.matchedExistingCount} matched from existing list` : ''}
                    {piCsvSummary.invalidCount > 0 ? `, ${piCsvSummary.invalidCount} skipped due to missing/invalid contact` : ''}).
                  </div>
                )}

                {piSelectedGuests.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto p-2.5 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea]">
                    {piSelectedGuests.map((g) => (
                      <span
                        key={g.id}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white border border-[#cdb4f4] text-xs text-[#2e2145]"
                      >
                        <span className="font-medium">{g.name}</span>
                        <span className="font-mono-num text-[10px] text-[#4e0e96]">{g.passId}</span>
                        <button
                          type="button"
                          onClick={() => togglePersonalInviteGuest(g)}
                          aria-label={`Remove ${g.name}`}
                          className="text-[#656c78] hover:text-[#ce0035] cursor-pointer ml-0.5"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="border border-[#e0e4ea] rounded-xl overflow-hidden bg-white">
                  <div className="p-2.5 border-b border-[#e0e4ea] bg-[#f6f7f9] flex items-center gap-2">
                    <input
                      type="text"
                      value={piSearch}
                      onChange={(e) => setPiSearch(e.target.value)}
                      placeholder="Search guest by name, phone, or Pass ID..."
                      className="flex-1 px-3 py-1.5 rounded-lg border border-[#e0e4ea] bg-white text-xs"
                    />
                    {piSearchLoading && <span className="text-[11px] text-[#656c78]">Searching...</span>}
                  </div>
                  <div className="max-h-44 overflow-y-auto divide-y divide-[#e0e4ea]">
                    {piSearchResults.length === 0 ? (
                      <p className="p-3 text-xs text-[#656c78] text-center">No matching guests found.</p>
                    ) : (
                      piSearchResults.map((g) => {
                        const checked = piSelectedGuests.some((s) => s.id === g.id);
                        return (
                          <label
                            key={g.id}
                            className="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-[#f4efff]/60 cursor-pointer"
                          >
                            <span className="flex items-center gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => togglePersonalInviteGuest(g)}
                              />
                              <span className="font-medium text-[#2e2145] truncate">{g.name}</span>
                              <span className="font-mono-num text-[#656c78]">{g.phone}</span>
                            </span>
                            <span className="flex items-center gap-2 shrink-0">
                              {g.inviteStatus !== 'not_invited' && (
                                <span className="px-2 py-0.5 rounded-md bg-[#edf9ee] text-[#297a31] text-[10px] font-semibold">
                                  {g.inviteStatus}
                                </span>
                              )}
                              <span className="font-mono-num text-[11px] text-[#4e0e96] bg-[#f4efff] px-2 py-0.5 rounded-md">
                                {g.passId}
                              </span>
                            </span>
                          </label>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Inline add new VIP guest */}
                <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-2">
                  <p className="text-[11px] font-semibold text-[#4a3a68]">
                    Need to invite someone not on the list yet? Add them &amp; get their scanner Pass ID automatically:
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                    <input
                      type="text"
                      value={piAddName}
                      onChange={(e) => setPiAddName(e.target.value)}
                      placeholder="Full name"
                      className="px-2.5 py-1.5 rounded-lg border border-[#e0e4ea] bg-white text-xs"
                    />
                    <input
                      type="tel"
                      value={piAddPhone}
                      onChange={(e) => setPiAddPhone(e.target.value)}
                      placeholder="10-digit WhatsApp"
                      className="px-2.5 py-1.5 rounded-lg border border-[#e0e4ea] bg-white text-xs font-mono-num"
                    />
                    <input
                      type="text"
                      value={piAddRemarks}
                      onChange={(e) => setPiAddRemarks(e.target.value)}
                      placeholder="VIP / Keynote (optional)"
                      className="px-2.5 py-1.5 rounded-lg border border-[#e0e4ea] bg-white text-xs"
                    />
                    <button
                      type="button"
                      disabled={piAddBusy || !piAddName.trim() || !piAddPhone.trim()}
                      onClick={(e) => void handlePersonalInviteAddGuest(e)}
                      className="px-3 py-1.5 rounded-lg bg-[#4e0e96] text-white text-xs font-label cursor-pointer disabled:opacity-45"
                    >
                      {piAddBusy ? 'Adding...' : 'Add & select'}
                    </button>
                  </div>
                </div>
              </div>

              {/* 2. Personalised Template Settings */}
              <div className="space-y-3 pt-2 border-t border-[#e0e4ea]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="block text-xs font-semibold text-[#2e2145]">2. Personalised WhatsApp template &amp; QR trigger</label>
                  <button
                    type="button"
                    disabled={tlTemplatesLoading}
                    onClick={() => void handleLoadTubelightTemplates()}
                    className="text-[11px] font-label text-[#4e0e96] hover:underline cursor-pointer disabled:opacity-45"
                  >
                    {tlTemplatesLoading
                      ? 'Loading templates...'
                      : tlTemplates.length > 0
                        ? 'Refresh Tubelight templates'
                        : 'Load approved Tubelight templates'}
                  </button>
                </div>

                {piClearedCommonDefault && !piTemplateName.trim() && (
                  <p className="text-[11px] text-[#9c3600] bg-[#fff2ea] border border-[#d24a00]/30 px-3 py-2 rounded-xl">
                    Your saved regular invite template (<span className="font-mono-num font-semibold">{piClearedCommonDefault}</span>) was cleared here so Personalised Invite does not send the common invite by default. Select your personalised Tubelight template below.
                  </p>
                )}

                {tlTemplates.length > 0 && (() => {
                  const regularLower = (currentEvent?.templateInvite || '').trim().toLowerCase();
                  const stageLowers = new Set(
                    [
                      currentEvent?.templateInvite,
                      currentEvent?.templatePass,
                      currentEvent?.templateReminder,
                      currentEvent?.templateReminder2,
                      currentEvent?.templateReminder3,
                      currentEvent?.templateCheckin,
                      currentEvent?.templateThankyou,
                    ]
                      .map((s) => (s || '').trim().toLowerCase())
                      .filter(Boolean),
                  );
                  const quickPickCandidates = tlTemplates.filter(
                    (t) => t.name.trim().toLowerCase() !== regularLower,
                  );
                  const orderedTemplates = [
                    ...tlTemplates.filter((t) => !stageLowers.has(t.name.trim().toLowerCase())),
                    ...tlTemplates.filter(
                      (t) =>
                        stageLowers.has(t.name.trim().toLowerCase()) &&
                        t.name.trim().toLowerCase() !== regularLower,
                    ),
                    ...tlTemplates.filter((t) => t.name.trim().toLowerCase() === regularLower),
                  ];
                  const applySelectedPersonalTpl = (tpl: (typeof tlTemplates)[number]) => {
                    setPiTemplateName(tpl.name);
                    setPiLanguage(tpl.language);
                    setPiConfirmRegularTemplate(false);
                    setPiClearedCommonDefault('');
                    if (tpl.bodyParamCount === 0) setPiBodyVarsMode('none');
                    else if (tpl.bodyParamCount != null && tpl.bodyParamCount >= 2) setPiBodyVarsMode('guest_name_and_note');
                    else if (tpl.bodyParamCount === 1) setPiBodyVarsMode('guest_name');
                    if (tpl.headerFormat === 'NONE' || tpl.headerFormat === 'TEXT') {
                      setPiHeaderMode('no_image');
                    } else if (tpl.headerFormat === 'IMAGE') {
                      if (piUploadedImageReady || currentEvent?.hasUploadedPersonalInviteImage) {
                        setPiHeaderMode('custom_upload');
                      } else if (piHeaderMode === 'no_image' || piHeaderMode === 'invite_image') {
                        // A picture template must go out with a picture, or WhatsApp drops it.
                        setPiHeaderMode('custom_upload');
                      }
                    } else if (piHeaderMode === 'invite_image') {
                      setPiHeaderMode('no_image');
                    }
                  };
                  return (
                    <div className="space-y-2">
                      <div>
                        <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">
                          Select approved Tubelight template
                        </label>
                        <select
                          value={
                            tlTemplates.some((t) => t.name === piTemplateName) ? piTemplateName : ''
                          }
                          onChange={(e) => {
                            const tpl = tlTemplates.find((t) => t.name === e.target.value);
                            if (tpl) applySelectedPersonalTpl(tpl);
                          }}
                          className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs font-mono-num"
                        >
                          <option value="">-- Choose an approved personalised Tubelight template --</option>
                          {orderedTemplates.map((tpl) => {
                            const isReg = tpl.name.trim().toLowerCase() === regularLower;
                            return (
                              <option key={`pi-opt-${tpl.name}:${tpl.language}`} value={tpl.name}>
                                {tpl.name} ({tpl.language}
                                {tpl.bodyParamCount != null ? ` · ${tpl.bodyParamCount} var` : ''}
                                {isReg ? ' · regular common invite' : ''})
                              </option>
                            );
                          })}
                        </select>
                      </div>
                      {quickPickCandidates.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] text-[#656c78]">Quick pick:</span>
                          {quickPickCandidates.slice(0, 12).map((tpl) => (
                            <button
                              key={`pi-${tpl.name}:${tpl.language}`}
                              type="button"
                              onClick={() => applySelectedPersonalTpl(tpl)}
                              className={`px-2.5 py-1 rounded-full text-[11px] font-mono-num border cursor-pointer ${
                                piTemplateName === tpl.name
                                  ? 'bg-[#4e0e96] text-white border-[#4e0e96]'
                                  : 'bg-white text-[#4e0e96] border-[#e0e4ea] hover:bg-[#f4efff]'
                              }`}
                            >
                              {tpl.name}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {currentEvent?.templateInvite &&
                  piTemplateName.trim().toLowerCase() === currentEvent.templateInvite.trim().toLowerCase() && (
                    <div className="text-[11px] text-[#ce0035] bg-[#fdeef1] border border-[#ce0035]/30 px-3 py-2.5 rounded-xl space-y-2">
                      <p>
                        Warning: <span className="font-mono-num font-semibold">{piTemplateName}</span> is your regular common Event Invite template. Select your personalised Tubelight template above so you do not send the common invite.
                      </p>
                      <label className="inline-flex items-center gap-2 font-medium text-[#2e2145] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={piConfirmRegularTemplate}
                          onChange={(e) => setPiConfirmRegularTemplate(e.target.checked)}
                        />
                        <span>I intentionally want to send the regular common invite template here</span>
                      </label>
                    </div>
                  )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">Approved Tubelight template name</label>
                    <input
                      type="text"
                      value={piTemplateName}
                      onChange={(e) => {
                        setPiTemplateName(e.target.value);
                        setPiConfirmRegularTemplate(false);
                        setPiClearedCommonDefault('');
                      }}
                      placeholder="Choose from dropdown above or type template name"
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                    />
                    {tlTemplates.length > 0 &&
                      piTemplateName.trim() &&
                      !tlTemplates.some((t) => t.name.toLowerCase() === piTemplateName.trim().toLowerCase()) && (
                        <p className="mt-1.5 text-[11px] text-[#ce0035] bg-[#fdeef1] px-2.5 py-1.5 rounded-lg">
                          Warning: &ldquo;{piTemplateName.trim()}&rdquo; was not found in approved Tubelight templates.
                        </p>
                      )}
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">Language code</label>
                    <input
                      type="text"
                      value={piLanguage}
                      onChange={(e) => setPiLanguage(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">Body variables</label>
                    <select
                      value={piBodyVarsMode}
                      onChange={(e) => setPiBodyVarsMode(e.target.value as TemplateBodyVars)}
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs"
                    >
                      <option value="none">None (no variables)</option>
                      <option value="guest_name">{'Guest name ({{1}})'}</option>
                      <option value="guest_name_and_note">{'Guest name + personal note ({{1}}, {{2}})'}</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">Header image / QR attachment</label>
                    <select
                      value={piHeaderMode}
                      onChange={(e) => setPiHeaderMode(e.target.value as PersonalInviteHeaderMode)}
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] bg-white text-xs"
                    >
                      <option value="no_image">No image (only for templates without a picture)</option>
                      <option value="custom_upload">Upload personalised image (PNG / JPEG)</option>
                      <option value="guest_qr_pass">Guest&apos;s own scannable QR Pass PNG</option>
                      <option value="custom_url">Custom header image URL</option>
                      <option value="invite_image">Regular common event invitation image</option>
                    </select>
                  </div>
                </div>

                {piBodyVarsMode === 'guest_name_and_note' && (
                  <div>
                    <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">
                      Personal note ({'{{2}}'})
                    </label>
                    <textarea
                      rows={2}
                      value={piPersonalNote}
                      onChange={(e) => setPiPersonalNote(e.target.value)}
                      placeholder="e.g. We would be honoured to host you as our Chief Guest at the Opening Ceremony."
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs"
                    />
                  </div>
                )}

                {piHeaderMode === 'custom_upload' && currentEvent && (
                  <div className="p-3 rounded-xl bg-[#faf8fd] border border-[#e7dcfb] space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-[#2e2145]">
                          Upload image for this personalised invite
                        </p>
                        <p className="text-[11px] text-[#656c78]">
                          PNG or JPEG (max 8 MB). Kept separate from your regular event invitation header picture.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#4e0e96] text-white text-xs font-label cursor-pointer">
                          <Upload className="w-3.5 h-3.5" />
                          <span>
                            {piUploadBusy
                              ? 'Uploading...'
                              : piUploadedImageReady || currentEvent.hasUploadedPersonalInviteImage
                                ? 'Replace image'
                                : 'Choose PNG / JPEG'}
                          </span>
                          <input
                            type="file"
                            accept="image/png,image/jpeg"
                            disabled={piUploadBusy}
                            className="hidden"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = '';
                              if (file) void handleUploadPersonalInviteImage(file);
                            }}
                          />
                        </label>
                        {(piUploadedImageReady || currentEvent.hasUploadedPersonalInviteImage) && (
                          <button
                            type="button"
                            disabled={piUploadBusy}
                            onClick={() => void handleRemovePersonalInviteImage()}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full border border-[#e0e4ea] bg-white text-[#ce0035] text-xs cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Remove</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {piUploadError && (
                      <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-2.5 py-1.5 rounded-lg">{piUploadError}</p>
                    )}

                    {piUploadedImageReady || currentEvent.hasUploadedPersonalInviteImage ? (
                      <div className="flex items-center gap-3 p-2 rounded-lg bg-white border border-[#e0e4ea]">
                        <img
                          src={`/api/public/events/${encodeURIComponent(currentEvent.slug)}/personal-invite-image.png?v=${encodeURIComponent(
                            piUploadedImageVersion || currentEvent.updatedAt || '1',
                          )}`}
                          alt="Uploaded personalised invite header"
                          className="w-16 h-16 rounded-lg object-cover border border-[#e0e4ea] bg-[#f6f7f9]"
                        />
                        <div className="text-[11px] text-[#297a31] font-medium">
                          Personalised image ready and will be attached as the WhatsApp header.
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 text-[11px] text-[#656c78]">
                        <ImageIcon className="w-3.5 h-3.5 text-[#4e0e96]" />
                        <span>No personalised image uploaded yet. Choose a PNG or JPEG above before sending.</span>
                      </div>
                    )}
                  </div>
                )}

                {piHeaderMode === 'custom_url' && (
                  <div>
                    <label className="block text-[11px] font-medium text-[#4a3a68] mb-1">Custom HTTPS header image URL</label>
                    <input
                      type="url"
                      value={piCustomHeaderUrl}
                      onChange={(e) => setPiCustomHeaderUrl(e.target.value)}
                      placeholder="https://..."
                      className="w-full px-3 py-2 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                    />
                  </div>
                )}

                {piHeaderMode === 'no_image' && (
                  <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] text-xs text-[#4a3a68]">
                    Uses your template&apos;s own image already saved inside Tubelight (or sends text-only if the template has no header image). No extra image URL is sent from here.
                  </div>
                )}

                <div className="p-3 rounded-xl bg-[#f6f7f9] border border-[#e0e4ea] space-y-1.5">
                  {piHeaderMode === 'guest_qr_pass' ? (
                    <p className="text-xs text-[#297a31] font-medium">
                      Each guest&apos;s scannable QR Pass PNG will be sent directly as the header of this invite.
                    </p>
                  ) : (
                    <>
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-[#2e2145] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={piAutoTriggerQr}
                          disabled={!currentEvent?.templatePass?.trim()}
                          onChange={(e) => setPiAutoTriggerQr(e.target.checked)}
                        />
                        <span>Also auto-trigger QR Pass right after clicking Send (do not wait for Yes reply)</span>
                      </label>
                      <p className="text-[11px] text-[#656c78]">
                        {!currentEvent?.templatePass?.trim()
                          ? 'Set your QR Pass template in Settings first to auto-trigger QR Passes immediately.'
                          : piAutoTriggerQr
                            ? `Sends your invite template (${piTemplateName.trim() || 'selected'}) first, then immediately auto-sends their scannable QR Pass (${currentEvent.templatePass}).`
                            : `Sends ONLY the invite (${piTemplateName.trim() || 'selected'}); QR Pass will auto-trigger when the guest replies Yes on WhatsApp.`}
                      </p>
                    </>
                  )}
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-[#2e2145] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={piSaveDefault}
                    onChange={(e) => setPiSaveDefault(e.target.checked)}
                  />
                  <span>Save this template as default personalised invite for this event</span>
                </label>

                {/* Optional test send */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    type="tel"
                    value={piTestPhone}
                    onChange={(e) => setPiTestPhone(e.target.value)}
                    placeholder="Test 10-digit WhatsApp number"
                    className="w-56 px-3 py-1.5 rounded-xl border border-[#e0e4ea] text-xs font-mono-num"
                  />
                  <button
                    type="button"
                    onClick={() => void handlePersonalInviteTestSend()}
                    className="px-3.5 py-1.5 rounded-full border border-[#4e0e96] text-[#4e0e96] text-xs font-label cursor-pointer"
                  >
                    Send test first
                  </button>
                  {piTestFeedback && (
                    <span className={`text-xs ${piTestFeedback.ok ? 'text-[#297a31]' : 'text-[#ce0035]'}`}>
                      {piTestFeedback.text}
                    </span>
                  )}
                </div>
              </div>

              {piError && <p className="text-xs text-[#ce0035] bg-[#fdeef1] px-3 py-2.5 rounded-xl">{piError}</p>}

              {piResult && (() => {
                const trackedBatch = piResult.batchId
                  ? batches.find((b) => b.id === piResult.batchId)
                  : activePersonalInviteBatch;
                const batchQueuedCount = trackedBatch
                  ? Math.max(0, trackedBatch.totalCount - trackedBatch.processedCount)
                  : piResult.totalCount;
                const batchCreatedMs = trackedBatch?.createdAt ? Date.parse(trackedBatch.createdAt) : 0;
                const batchDelayed10s =
                  trackedBatch?.status === 'running' &&
                  trackedBatch.processedCount === 0 &&
                  batchCreatedMs > 0 &&
                  nowTickMs - batchCreatedMs > 10_000;
                const allImmediateFailed =
                  piResult.mode === 'immediate' &&
                  Number(piResult.sentCount ?? 0) === 0 &&
                  Number(piResult.failedCount ?? 0) > 0;
                const hasPartialWarning =
                  (piResult.mode === 'immediate' && (Number(piResult.failedCount ?? 0) > 0 || Number(piResult.qrFailedCount ?? 0) > 0)) ||
                  (trackedBatch?.status === 'completed' && (trackedBatch.failedCount ?? 0) > 0);
                const boxStyle = allImmediateFailed || batchDelayed10s
                  ? 'bg-[#fdeef1] border-[#ce0035]/30'
                  : hasPartialWarning
                    ? 'bg-[#fff2ea] border-[#d24a00]/30'
                    : 'bg-[#edf9ee] border-[#297a31]/30';
                const headingStyle = allImmediateFailed || batchDelayed10s
                  ? 'text-[#ce0035]'
                  : hasPartialWarning
                    ? 'text-[#9c3600]'
                    : 'text-[#297a31]';
                return (
                  <div className={`p-3.5 rounded-xl border text-xs text-[#2e2145] space-y-2 ${boxStyle}`}>
                    {piResult.mode === 'batch' ? (
                      <>
                        <p className={`font-semibold ${headingStyle}`}>
                          {trackedBatch?.status === 'completed'
                            ? `Completed ${trackedBatch.sentCount} of ${trackedBatch.totalCount} personalised invite(s)${trackedBatch.failedCount ? ` (${trackedBatch.failedCount} failed)` : ''}.`
                            : trackedBatch
                              ? `Background batch live status — Queued: ${batchQueuedCount} · Sent: ${trackedBatch.sentCount} · Failed: ${trackedBatch.failedCount}`
                              : `Queued background personalised invite batch for ${piResult.totalCount} guest(s).`}
                        </p>
                        {batchDelayed10s && (
                          <p className="text-[#ce0035] font-semibold">
                            Background batch has not started processing within 10 seconds yet.
                          </p>
                        )}
                        {trackedBatch && trackedBatch.recentFailures && trackedBatch.recentFailures.length > 0 && (
                          <ul className="list-disc list-inside text-[#ce0035] mt-1">
                            {trackedBatch.recentFailures.map((f, idx) => (
                              <li key={idx}>
                                {f.guestName}: {f.error}
                              </li>
                            ))}
                          </ul>
                        )}
                        {trackedBatch && trackedBatch.status !== 'completed' && (
                          <div className="space-y-1.5">
                            <div className="w-full h-1.5 rounded-full bg-white overflow-hidden">
                              <div
                                className="h-full bg-[#4e0e96]"
                                style={{
                                  width: `${Math.round((trackedBatch.processedCount / Math.max(1, trackedBatch.totalCount)) * 100)}%`,
                                }}
                              />
                            </div>
                            <div className="flex items-center gap-2">
                              {trackedBatch.status === 'running' ? (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchControl(trackedBatch.id, 'stop')}
                                  className="px-3 py-1 rounded-full bg-[#ce0035] text-white text-[11px] font-label cursor-pointer"
                                >
                                  Stop
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleBatchControl(trackedBatch.id, 'resume')}
                                  className="px-3 py-1 rounded-full bg-[#4e0e96] text-white text-[11px] font-label cursor-pointer"
                                >
                                  Resume batch
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    ) : allImmediateFailed ? (
                      <p className={`font-semibold ${headingStyle}`}>
                        Personalised invite was NOT sent ({piResult.failedCount} failed). See the Tubelight error below:
                      </p>
                    ) : (
                      <p className={`font-semibold ${headingStyle}`}>
                        Sent {piResult.sentCount ?? 0} of {piResult.totalCount} personalised invite(s)
                        {Number(piResult.qrSentCount ?? 0) > 0 ? ` and auto-triggered ${piResult.qrSentCount} QR Pass(es)` : ''}
                        {piResult.failedCount ? ` (${piResult.failedCount} failed)` : ''}. Saved to Google Sheet, ready for door QR scanning, and included in Reminders / Check-in / Thank-you.
                      </p>
                    )}
                    {piResult.errors && piResult.errors.length > 0 && (
                      <ul className="list-disc list-inside text-[#ce0035] mt-1">
                        {piResult.errors.map((er, idx) => (
                          <li key={idx}>{er}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })()}

              <div className="flex justify-end gap-3 pt-2 border-t border-[#e0e4ea]">
                <button
                  type="button"
                  onClick={() => setPersonalInviteOpen(false)}
                  className="px-4 py-2.5 rounded-full border border-[#e0e4ea] text-xs font-label cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="submit"
                  disabled={piBusy}
                  className="sso-primary-gradient text-white px-6 py-2.5 rounded-full text-xs font-label cursor-pointer disabled:opacity-45"
                >
                  {piBusy
                    ? 'Sending...'
                    : `Send personalised invite (${piSelectedGuests.length})`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
